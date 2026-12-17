import { promises as fs } from "node:fs";
import { DEFAULT_CONFIG_EXCLUDES } from "../sync/config-scope";

/**
 * The CLI's config file: JSON with the same field names as the plugin's
 * settings (src/settings-schema.ts), so values can be copied across. Only the
 * fields that matter off Obsidian are read; unknown fields are ignored.
 */
export interface CliConfig {
	endpoint: string;
	region: string;
	bucket: string;
	accessKeyId: string;
	secretAccessKey: string;
	passphrase: string;
	importedRecoveryKey: string;
	/** Optional: the bucket's shared salt. Fetched from the bucket when empty. */
	saltBase64: string;
	deviceName: string;
	/** Off by default on a server: it has no plugins or themes to share. */
	syncConfigFolder: boolean;
	/** One pattern per line (a JSON array of lines works too). */
	configExcludePatterns: string;
	/** The vault's config folder name, `.obsidian` unless changed in Obsidian. */
	configDir: string;
	/** Where the sync manifest and caches live. Default: see defaultStatePath(). */
	statePath: string;
}

const DEFAULTS: CliConfig = {
	endpoint: "",
	region: "auto",
	bucket: "",
	accessKeyId: "",
	secretAccessKey: "",
	passphrase: "",
	importedRecoveryKey: "",
	saltBase64: "",
	deviceName: "",
	syncConfigFolder: false,
	configExcludePatterns: DEFAULT_CONFIG_EXCLUDES,
	configDir: ".obsidian",
	statePath: "",
};

const SECRET_FIELDS = ["accessKeyId", "secretAccessKey", "passphrase", "importedRecoveryKey"] as const;

export class ConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConfigError";
	}
}

/**
 * Reads and validates the config file. Refuses a file that group or others
 * can read (it holds the bucket keys and the passphrase), the way ssh does
 * for private keys. Error messages name fields, never their values.
 */
export async function loadCliConfig(path: string, platform: NodeJS.Platform = process.platform): Promise<CliConfig> {
	let stat;
	try {
		stat = await fs.stat(path);
	} catch {
		throw new ConfigError(`Config file not found: ${path}`);
	}
	if (!stat.isFile()) throw new ConfigError(`Config path is not a file: ${path}`);
	// Windows reports synthetic permission bits, so the check only means something on POSIX.
	if (platform !== "win32" && (stat.mode & 0o077) !== 0) {
		throw new ConfigError(
			`Config file ${path} can be read by other users (mode ${(stat.mode & 0o777).toString(8)}). Run: chmod 600 ${path}`
		);
	}

	let raw: unknown;
	try {
		raw = JSON.parse(await fs.readFile(path, "utf8"));
	} catch {
		// Not the parser's message: it can quote part of the file.
		throw new ConfigError(`Config file ${path} is not valid JSON.`);
	}
	return parseCliConfig(raw);
}

export function parseCliConfig(raw: unknown): CliConfig {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new ConfigError("Config file must hold a JSON object.");
	}
	const input = raw as Record<string, unknown>;
	const config: CliConfig = { ...DEFAULTS };

	for (const key of Object.keys(DEFAULTS) as (keyof CliConfig)[]) {
		const value = input[key];
		if (value === undefined || value === null) continue;
		if (key === "syncConfigFolder") {
			if (typeof value !== "boolean") throw new ConfigError(`Config field "${key}" must be true or false.`);
			config.syncConfigFolder = value;
		} else if (key === "configExcludePatterns" && Array.isArray(value) && value.every((v) => typeof v === "string")) {
			config.configExcludePatterns = value.join("\n");
		} else {
			if (typeof value !== "string") throw new ConfigError(`Config field "${key}" must be a string.`);
			(config as unknown as Record<string, string>)[key] = value.trim();
		}
	}

	const missing: string[] = (["endpoint", "bucket", "accessKeyId", "secretAccessKey"] as const).filter((k) => !config[k]);
	if (!config.passphrase && !config.importedRecoveryKey) missing.push("passphrase");
	if (missing.length > 0) throw new ConfigError(`Config is missing: ${missing.join(", ")}.`);
	if (!/^https?:\/\//.test(config.endpoint)) throw new ConfigError('Config field "endpoint" must start with https://.');
	if (!config.configDir || config.configDir.includes("/") || config.configDir.includes("\\")) {
		throw new ConfigError('Config field "configDir" must be a folder name such as ".obsidian".');
	}
	return config;
}

/** Replaces every secret value from the config that appears in `text`, so an
 * error from the bucket or the network can be printed safely. */
export function redactSecrets(text: string, config: Partial<CliConfig> | undefined): string {
	if (!config) return text;
	let out = text;
	for (const field of SECRET_FIELDS) {
		const value = config[field];
		if (typeof value === "string" && value.length >= 4) out = out.split(value).join("[redacted]");
	}
	return out;
}
