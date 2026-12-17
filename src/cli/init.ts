import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { readSetupCode, SetupCodeError } from "../setup-code/setup-code";
import { parseCliConfig } from "./config";
import type { CliArgs, CliIo } from "./twine-cli";

/**
 * `twine-cli init`: writes the config file from a setup code made in the
 * plugin. The code and password come from io.readSecret (a hidden prompt, or
 * stdin lines), never argv, where shell history and `ps` would keep them.
 * Config-folder sync is written as off: a server has no plugins to share.
 */
export async function runInit(args: CliArgs, io: CliIo): Promise<number> {
	if (!io.readSecret) {
		io.err("twine-cli init: no way to read the setup code here.");
		return 1;
	}
	const configPath = nodePath.resolve(args.config!);
	const vaultDir = nodePath.resolve(args.vault!);

	if (!args.force) {
		try {
			await fs.stat(configPath);
			io.err(`twine-cli init: ${configPath} already exists. Pass --force to replace it.`);
			return 1;
		} catch {
			// Doesn't exist yet: good.
		}
	}

	const code = (await io.readSecret("Setup code: ")).trim();
	const password = (await io.readSecret("Setup code password: ")).trim();
	if (!code || !password) {
		io.err("twine-cli init: the setup code and its password are both needed.");
		return 1;
	}

	let payload;
	try {
		payload = await readSetupCode(code, password);
	} catch (e) {
		io.err(`twine-cli init: ${e instanceof SetupCodeError ? e.message : "couldn't read that setup code."}`);
		return 1;
	}

	const config = {
		endpoint: payload.endpoint,
		region: payload.region,
		bucket: payload.bucket,
		accessKeyId: payload.accessKeyId,
		secretAccessKey: payload.secretAccessKey,
		passphrase: payload.passphrase,
		importedRecoveryKey: payload.importedRecoveryKey,
		deviceName: args.deviceName || os.hostname() || "server",
		syncConfigFolder: false,
		configExcludePatterns: payload.configExcludePatterns,
	};
	parseCliConfig(config); // same checks a sync run makes

	await fs.mkdir(nodePath.dirname(configPath), { recursive: true, mode: 0o700 });
	const temp = `${configPath}.${process.pid}.tmp`;
	await fs.writeFile(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: "wx" });
	await fs.chmod(temp, 0o600);
	await fs.rename(temp, configPath);

	io.out(`Wrote ${configPath} (mode 600) for bucket "${payload.bucket}", device name "${config.deviceName}".`);
	if (payload.syncConfigFolder) io.out("Config-folder sync is off on this device; set \"syncConfigFolder\": true in the file to turn it on.");
	io.out(`Next: twine-cli sync --vault ${vaultDir} --config ${configPath}`);
	io.out("Delete the setup code from wherever you pasted it.");
	return 0;
}
