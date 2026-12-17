import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, loadCliConfig, parseCliConfig, redactSecrets } from "../src/cli/config";
import { acquireLock, LockHeldError } from "../src/cli/lock";
import { defaultStatePath, isInside, readState, writeState } from "../src/cli/state";

let dir: string;

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "twine-cli-"));
});
afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

const SECRETS = {
	accessKeyId: "AKID-sensitive-1234",
	secretAccessKey: "SECRET-sensitive-5678",
	passphrase: "correct horse battery",
};
const validConfig = {
	endpoint: "https://acct.r2.cloudflarestorage.com",
	bucket: "vault",
	deviceName: "vps",
	...SECRETS,
};

async function writeConfig(content: string, mode = 0o600): Promise<string> {
	const file = path.join(dir, "config.json");
	await fs.writeFile(file, content, { mode });
	await fs.chmod(file, mode);
	return file;
}

describe("lock", () => {
	it("is exclusive until released", async () => {
		const file = path.join(dir, "state.json.lock");
		const lock = await acquireLock(file);
		await expect(acquireLock(file)).rejects.toBeInstanceOf(LockHeldError);
		await lock.release();
		const again = await acquireLock(file);
		await again.release();
		await expect(fs.stat(file)).rejects.toThrow();
	});

	it("takes over a lock whose owner is gone", async () => {
		const file = path.join(dir, "state.json.lock");
		await fs.writeFile(file, "999999\n");
		const lock = await acquireLock(file, () => false);
		expect((await fs.readFile(file, "utf8")).trim()).toBe(String(process.pid));
		await lock.release();
	});

	it("leaves a live owner's lock alone", async () => {
		const file = path.join(dir, "state.json.lock");
		await fs.writeFile(file, "4242\n");
		await expect(acquireLock(file, (pid) => pid === 4242)).rejects.toMatchObject({ pid: 4242 });
		expect((await fs.readFile(file, "utf8")).trim()).toBe("4242");
	});
});

describe("config", () => {
	it("loads the plugin's field names and defaults config sync off", async () => {
		const file = await writeConfig(JSON.stringify({ ...validConfig, notificationLevel: "all" }));
		// Windows has no POSIX modes to check; elsewhere chmod 600 passes.
		const config = await loadCliConfig(file);
		expect(config).toMatchObject({ ...validConfig, region: "auto", syncConfigFolder: false, configDir: ".obsidian" });
		expect(config.configExcludePatterns).toContain("workspace.json");
	});

	it("refuses a config file other users can read", async () => {
		const file = await writeConfig(JSON.stringify(validConfig), 0o644);
		if (process.platform === "win32") {
			// Windows modes are synthetic (always 0o666/0o444), so the POSIX check is simulated.
			await expect(loadCliConfig(file, "linux")).rejects.toThrow(/chmod 600/);
		} else {
			await expect(loadCliConfig(file)).rejects.toThrow(/chmod 600/);
		}
	});

	it("never puts secret values in errors", async () => {
		const bad = await writeConfig(`{"passphrase": "${SECRETS.passphrase}", oops`);
		const error = await loadCliConfig(bad).catch((e: Error) => e);
		expect(error).toBeInstanceOf(ConfigError);
		expect(String(error)).not.toContain(SECRETS.passphrase);

		expect(() => parseCliConfig({ ...validConfig, passphrase: 12345 })).toThrow(/"passphrase" must be a string/);
		expect(() => parseCliConfig({ ...validConfig, secretAccessKey: "" })).toThrow(/missing: secretAccessKey/);
		const missing = (() => {
			try {
				parseCliConfig({ endpoint: validConfig.endpoint, bucket: "b", accessKeyId: SECRETS.accessKeyId });
			} catch (e) {
				return String(e);
			}
		})();
		expect(missing).toMatch(/secretAccessKey, passphrase/);
		expect(missing).not.toContain(SECRETS.accessKeyId);
	});

	it("accepts a recovery key instead of a passphrase, and exclude patterns as an array", () => {
		const config = parseCliConfig({ ...validConfig, passphrase: "", importedRecoveryKey: "a.b.c", configExcludePatterns: ["a.json", "b/"] });
		expect(config.importedRecoveryKey).toBe("a.b.c");
		expect(config.configExcludePatterns).toBe("a.json\nb/");
	});

	it("redacts secret values from any text", () => {
		const config = parseCliConfig(validConfig);
		const message = `403 for ${SECRETS.accessKeyId} using ${SECRETS.secretAccessKey} and ${SECRETS.passphrase}`;
		const redacted = redactSecrets(message, config);
		for (const value of Object.values(SECRETS)) expect(redacted).not.toContain(value);
		expect(redacted).toBe("403 for [redacted] using [redacted] and [redacted]");
	});
});

describe("state file", () => {
	it("defaults outside the vault, under XDG_STATE_HOME", () => {
		const vault = path.join(dir, "vault");
		const state = defaultStatePath(vault, { XDG_STATE_HOME: path.join(dir, "xdg") });
		expect(state.startsWith(path.join(dir, "xdg", "twine"))).toBe(true);
		expect(isInside(vault, state)).toBe(false);
		expect(isInside(vault, path.join(vault, "x.json"))).toBe(true);
		expect(defaultStatePath(vault, {})).not.toBe(defaultStatePath(path.join(dir, "other"), {}));
	});

	it("round-trips and refuses another vault's state", async () => {
		const file = path.join(dir, "state", "s.json");
		const vault = path.join(dir, "vault");
		expect(await readState(file, vault)).toEqual({ vault: path.resolve(vault), manifest: [], remoteMetaCache: {} });
		await writeState(file, { vault: path.resolve(vault), manifest: [{ path: "a.md" }], remoteMetaCache: {} });
		expect((await readState(file, vault)).manifest).toEqual([{ path: "a.md" }]);
		await expect(readState(file, path.join(dir, "other"))).rejects.toThrow(/another vault/);
	});
});
