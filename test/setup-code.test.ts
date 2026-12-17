import { scryptSync } from "node:crypto";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { App, PluginManifest } from "obsidian";
import { describe, expect, it } from "vitest";
import TwinePlugin from "../main";
import { loadCliConfig } from "../src/cli/config";
import { EXIT_ERROR, EXIT_OK, runCli } from "../src/cli/twine-cli";
import { DEFAULT_SETTINGS, TwineSettings } from "../src/settings-schema";
import { scrypt } from "../src/setup-code/scrypt";
import {
	createSetupCode,
	generateSetupPassword,
	normalizeSetupPassword,
	payloadFromSettings,
	readSetupCode,
	SetupCodeError,
	SetupPayload,
	WrongSetupPasswordError,
} from "../src/setup-code/setup-code";
import { SETUP_WORDS } from "../src/setup-code/wordlist";
import { SyncManifest } from "../src/sync/manifest";
import { FakeS3Bucket } from "./fake-s3-bucket";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const enc = (s: string) => new TextEncoder().encode(s);

const PASSWORD = "lighthouse-waterfall-pistachio-dragonfly-turquoise";
const FAST = { logN: 14, r: 8, p: 1 };

const settings: TwineSettings = {
	...DEFAULT_SETTINGS,
	endpoint: "https://acct.r2.cloudflarestorage.com",
	bucket: "vault-bucket",
	accessKeyId: "AKID-setup-0001",
	secretAccessKey: "SECRET-setup-0002",
	passphrase: "the shared passphrase",
	saltBase64: "c2FsdA==",
	deviceName: "pc",
	syncConfigFolder: true,
	notificationLevel: "errors",
};

/** Made once by createSetupCode() (0.4.1) and kept as is: every later
 * version, plugin and CLI alike, must still read it. */
const FIXTURE_CODE =
	"twine-setup-v1:14.8.1.68dZcT5qiWZsgbaud3JziA.EQXXMKa4g67A7txC.v-ME4l2haUxkSxePFBCKq0iLM95tM29ktysxPmisxUK70fMvDHkmqElj1ifdFQw4A8t9BFHCSvkCXwUMm9XztrDmgG8TGYg-C94L7qOI7dq4wqke6wueEIRuhnpM8PcfLLJyfzTARqCfSCzcX6aKcenK3tBE_g9qmVJi_jfSv4-_52xi_7CdQf-ZK4-a9Zab2ka8naXeTDa4TY8Nmpb048q2nThSO467Szj2EEPCVWHGComDp3Za7zgjZDN7dl8DU3TCX1KEeDITa4E74I_EjOD_QqPXxx0L38hafEw1a7tAuGbLWco_x11sKfdSM9jTKTFsdhPXyG4pgDQLZ_-WHYpsWAevkB7PVIaA22lkqbUPMy2CsKwRpSWJz3BBkmdu5OrGA1H-Rm_7Z2sqUFH3jiqJ0Dp0OwVyqfiF_E5gGTToB5pMASpzi086LC8Eo7pxIJXUzFJSV-6-lwmTfa5WaZoEvW_MUfhomKQp5Ui-FbUGwKZriDIUbroPTULiFj5oafG-NLWNxBKBGGCj";

describe("scrypt", { timeout: 60_000 }, () => {
	it("matches the RFC 7914 test vectors", async () => {
		expect(hex(await scrypt(enc("password"), enc("NaCl"), 1024, 8, 16, 64))).toBe(
			"fdbabe1c9d3472007856e7190d01e9fe7c6ad7cbc8237830e77376634b3731622eaf30d92e22a3886ff109279d9830dac727afb94a83ee6d8360cbdfa2cc0640"
		);
		expect(hex(await scrypt(enc("pleaseletmein"), enc("SodiumChloride"), 16384, 8, 1, 64))).toBe(
			"7023bdcb3afd7348461c06cd81fd38ebfda8fbba904f8e3ea9b543f6545da1f2d5432955613f0fcf62d49705242a9af9e61e85dc0d651e40dfcf017b45575887"
		);
	});

	it("matches Node's scrypt at the setup-code parameters", async () => {
		const ours = await scrypt(enc(PASSWORD), enc("0123456789abcdef"), 2 ** 16, 8, 1, 32);
		const node = scryptSync(PASSWORD, "0123456789abcdef", 32, { N: 2 ** 16, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
		expect(hex(ours)).toBe(node.toString("hex"));
	});
});

describe("setup code", { timeout: 60_000 }, () => {
	it("round-trips the shared settings and leaves out device-specific ones", async () => {
		const code = await createSetupCode(payloadFromSettings(settings), PASSWORD);
		expect(code.startsWith("twine-setup-v1:16.8.1.")).toBe(true);
		const payload = await readSetupCode(code, PASSWORD);
		expect(payload).toEqual({
			endpoint: settings.endpoint,
			region: "auto",
			bucket: "vault-bucket",
			accessKeyId: "AKID-setup-0001",
			secretAccessKey: "SECRET-setup-0002",
			passphrase: "the shared passphrase",
			importedRecoveryKey: "",
			syncConfigFolder: true,
			configExcludePatterns: DEFAULT_SETTINGS.configExcludePatterns,
			notificationLevel: "errors",
		});
		expect(payload).not.toHaveProperty("deviceName");
		expect(payload).not.toHaveProperty("saltBase64");
	});

	it("carries an imported recovery key instead of the passphrase when one is in use", () => {
		const payload = payloadFromSettings({ ...settings, importedRecoveryKey: "a.b.c" });
		expect(payload.importedRecoveryKey).toBe("a.b.c");
		expect(payload.passphrase).toBe("");
	});

	it("never contains the password or the secrets in readable form", async () => {
		const code = await createSetupCode(payloadFromSettings(settings), PASSWORD, FAST);
		expect(code).not.toContain(PASSWORD);
		for (const word of PASSWORD.split("-")) expect(code.toLowerCase()).not.toContain(word);
		for (const secret of ["AKID-setup-0001", "SECRET-setup-0002", "the shared passphrase", "vault-bucket"]) {
			expect(code).not.toContain(secret);
			expect(Buffer.from(code.split(".").pop()!, "base64url").toString("latin1")).not.toContain(secret);
		}
	});

	it("rejects a wrong password", async () => {
		const code = await createSetupCode(payloadFromSettings(settings), PASSWORD, FAST);
		await expect(readSetupCode(code, "lighthouse-waterfall-pistachio-dragonfly-teal")).rejects.toBeInstanceOf(WrongSetupPasswordError);
	});

	it("rejects a tampered ciphertext, salt or KDF parameter", async () => {
		const code = await createSetupCode(payloadFromSettings(settings), PASSWORD, FAST);
		const flip = (s: string, i: number) => s.slice(0, i) + (s[i] === "A" ? "B" : "A") + s.slice(i + 1);
		const parts = code.split(".");
		const tamperedCt = [...parts.slice(0, 5), flip(parts[5], 10)].join(".");
		const tamperedSalt = [parts[0], parts[1], parts[2], flip(parts[3], 2), parts[4], parts[5]].join(".");
		const tamperedKdf = code.replace("twine-setup-v1:14.", "twine-setup-v1:15.");
		for (const bad of [tamperedCt, tamperedSalt, tamperedKdf, code.slice(0, -10)]) {
			await expect(readSetupCode(bad, PASSWORD)).rejects.toBeInstanceOf(WrongSetupPasswordError);
		}
		// A hostile code can't ask for gigabytes of memory.
		await expect(readSetupCode(code.replace("v1:14.", "v1:30."), PASSWORD)).rejects.toBeInstanceOf(WrongSetupPasswordError);
	});

	it("explains an unknown version or a non-code", async () => {
		await expect(readSetupCode("twine-setup-v2:16.8.1.a.b.c", PASSWORD)).rejects.toThrow(/version 2; update Twine/);
		await expect(readSetupCode("hello there", PASSWORD)).rejects.toThrow(/not a Twine setup code/);
		await expect(readSetupCode("hello there", PASSWORD)).rejects.toBeInstanceOf(SetupCodeError);
	});

	it("reads the fixed fixture, so codes stay readable across versions", async () => {
		const payload = await readSetupCode(FIXTURE_CODE, PASSWORD);
		expect(payload).toEqual({
			endpoint: "https://fixture-account.r2.cloudflarestorage.com",
			region: "auto",
			bucket: "fixture-bucket",
			accessKeyId: "FIXTUREACCESSKEY",
			secretAccessKey: "fixture-secret-access-key",
			passphrase: "fixture passphrase",
			importedRecoveryKey: "",
			syncConfigFolder: true,
			configExcludePatterns: "workspace.json\ncommunity-plugins.json",
			notificationLevel: "errors",
		});
	});

	it("accepts the password with other separators, case and spacing, and wrapped code lines", async () => {
		expect(normalizeSetupPassword("  Lighthouse Waterfall_pistachio--DRAGONFLY  turquoise ")).toBe(PASSWORD);
		const wrapped = FIXTURE_CODE.replace(/(.{60})/g, "$1\n");
		await expect(readSetupCode(wrapped, "Lighthouse Waterfall Pistachio Dragonfly Turquoise")).resolves.toMatchObject({ bucket: "fixture-bucket" });
	});

	it("generates five-word passwords from the built-in list (about 51 bits)", () => {
		expect(new Set(SETUP_WORDS).size).toBe(SETUP_WORDS.length);
		expect(SETUP_WORDS.length).toBeGreaterThanOrEqual(1024);
		for (const w of SETUP_WORDS) expect(w).toMatch(/^[a-z]{3,9}$/);
		expect(5 * Math.log2(SETUP_WORDS.length)).toBeGreaterThan(50);
		const seen = new Set<string>();
		for (let i = 0; i < 20; i++) {
			const password = generateSetupPassword();
			const words = password.split("-");
			expect(words).toHaveLength(5);
			for (const w of words) expect(SETUP_WORDS).toContain(w);
			seen.add(password);
		}
		expect(seen.size).toBe(20);
	});

	it("refuses a password shorter than four words", async () => {
		await expect(createSetupCode(payloadFromSettings(settings), "1234", FAST)).rejects.toThrow(/four words/);
	});
});

describe("plugin: applying a setup code", { timeout: 60_000 }, () => {
	type Internals = { syncManifest: SyncManifest; persist: () => Promise<void> };
	function plugin(initial: TwineSettings) {
		const p = new TwinePlugin(null as unknown as App, null as unknown as PluginManifest);
		p.settings = { ...initial };
		const internals = p as unknown as Internals;
		internals.syncManifest = new SyncManifest([{ path: "a.md", contentHash: "h", mtime: 1, size: 1, remoteEtag: "e", lastSyncedHash: "h" }]);
		internals.persist = async () => undefined;
		return { p, internals };
	}
	const payload: SetupPayload = { ...payloadFromSettings(settings), bucket: "other-bucket", passphrase: "new" };

	it("keeps the device name, clears the salt and drops another bucket's sync state", async () => {
		const { p, internals } = plugin({ ...settings, deviceName: "phone" });
		expect(p.hasBucketSettings()).toBe(true);
		await p.applySetupPayload(payload);
		expect(p.settings).toMatchObject({ deviceName: "phone", bucket: "other-bucket", passphrase: "new", saltBase64: "" });
		expect(internals.syncManifest.allPaths()).toEqual([]);
	});

	it("keeps the sync state when the bucket is the same", async () => {
		const { p, internals } = plugin(settings);
		await p.applySetupPayload({ ...payload, bucket: settings.bucket });
		expect(internals.syncManifest.allPaths()).toEqual(["a.md"]);
	});

	it("reports a fresh device as having nothing to replace", () => {
		expect(plugin(DEFAULT_SETTINGS).p.hasBucketSettings()).toBe(false);
	});
});

describe("twine-cli init", { timeout: 60_000 }, () => {
	async function setup() {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "twine-init-"));
		return { dir, configPath: path.join(dir, "cfg", "vault.json"), vaultDir: path.join(dir, "vault") };
	}
	const io = (answers: string[], bucket?: FakeS3Bucket) => {
		const out: string[] = [];
		const err: string[] = [];
		return {
			out,
			err,
			io: {
				out: (l: string) => out.push(l),
				err: (l: string) => err.push(l),
				fetcher: bucket?.fetcher,
				readSecret: async () => answers.shift() ?? "",
			},
		};
	};

	it("writes a private config from a plugin-made code, and that config syncs", async () => {
		const { dir, configPath, vaultDir } = await setup();
		try {
			const code = await createSetupCode(payloadFromSettings(settings), PASSWORD, FAST);
			const run = io([code, "Lighthouse Waterfall Pistachio Dragonfly Turquoise"]);
			expect(await runCli(["init", "--vault", vaultDir, "--config", configPath, "--device-name", "vps"], run.io)).toBe(EXIT_OK);

			const written = JSON.parse(await fs.readFile(configPath, "utf8"));
			expect(written).toMatchObject({
				endpoint: settings.endpoint,
				bucket: "vault-bucket",
				passphrase: "the shared passphrase",
				deviceName: "vps",
				syncConfigFolder: false,
			});
			if (process.platform !== "win32") expect((await fs.stat(configPath)).mode & 0o777).toBe(0o600);
			await expect(loadCliConfig(configPath)).resolves.toMatchObject({ deviceName: "vps" });

			const output = [...run.out, ...run.err].join("\n");
			for (const secret of [PASSWORD, code, "SECRET-setup-0002", "the shared passphrase", "AKID-setup-0001"]) {
				expect(output).not.toContain(secret);
			}
			expect(output).toMatch(/Config-folder sync is off/);

			// The written config works for a sync.
			const bucket = new FakeS3Bucket();
			await fs.mkdir(vaultDir, { recursive: true });
			await fs.writeFile(path.join(vaultDir, "From server.md"), "x");
			const sync = io([], bucket);
			expect(
				await runCli(["sync", "--vault", vaultDir, "--config", configPath, "--state", path.join(dir, "state.json")], sync.io)
			).toBe(EXIT_OK);
			expect(sync.out.at(-1)).toMatch(/1 uploaded/);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("changes nothing on a wrong password, and won't overwrite a config without --force", async () => {
		const { dir, configPath, vaultDir } = await setup();
		try {
			const code = await createSetupCode(payloadFromSettings(settings), PASSWORD, FAST);
			const wrong = io([code, "maple-orbit-quiet-lantern-bison"]);
			expect(await runCli(["init", "--vault", vaultDir, "--config", configPath], wrong.io)).toBe(EXIT_ERROR);
			expect(wrong.err.join("\n")).toMatch(/Wrong password/);
			await expect(fs.stat(configPath)).rejects.toThrow();

			expect(await runCli(["init", "--vault", vaultDir, "--config", configPath], io([code, PASSWORD]).io)).toBe(EXIT_OK);
			const again = io([code, PASSWORD]);
			expect(await runCli(["init", "--vault", vaultDir, "--config", configPath], again.io)).toBe(EXIT_ERROR);
			expect(again.err.join("\n")).toMatch(/already exists/);
			expect(await runCli(["init", "--vault", vaultDir, "--config", configPath, "--force"], io([code, PASSWORD]).io)).toBe(EXIT_OK);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});
