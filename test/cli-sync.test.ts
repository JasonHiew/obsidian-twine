import { promises as fs } from "node:fs";
import * as http from "node:http";
import { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createNodeFetcher } from "../src/cli/node-fetcher";
import { acquireLock } from "../src/cli/lock";
import { parseCliConfig } from "../src/cli/config";
import { CliSyncSession } from "../src/cli/sync-session";
import { EXIT_ERROR, EXIT_LOCKED, EXIT_OK, parseArgs, runCli } from "../src/cli/twine-cli";
import { deriveKeys, keyedContentHash } from "../src/crypto/crypto";
import { getObject, listObjects, S3Config } from "../src/store/s3-client";
import { S3RemoteAdapter } from "../src/store/s3-remote-adapter";
import { getOrCreateSharedSalt, verifyOrEstablishKeyCheck } from "../src/store/sync-meta";
import { SyncManifest } from "../src/sync/manifest";
import { runSyncPass } from "../src/sync/sync-engine";
import { FakeS3Bucket } from "./fake-s3-bucket";
import { InMemoryVault } from "./mock-adapters";

const PASSPHRASE = "a long shared passphrase";
const ENDPOINT = "https://acct.r2.example.com";

let dir: string;
let vaultDir: string;
let statePath: string;
let configPath: string;

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "twine-e2e-"));
	vaultDir = path.join(dir, "vault");
	statePath = path.join(dir, "state.json");
	configPath = path.join(dir, "config.json");
	await writeConfig({});
});
afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

async function writeConfig(overrides: Record<string, unknown>, endpoint = ENDPOINT): Promise<void> {
	const config = {
		endpoint,
		bucket: "vault-bucket",
		accessKeyId: "AKID-test-0001",
		secretAccessKey: "SECRET-test-0002",
		passphrase: PASSPHRASE,
		deviceName: "vps",
		...overrides,
	};
	await fs.writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
	await fs.chmod(configPath, 0o600);
}

/** The Obsidian plugin's side of the bucket: main.ts's key setup and sync
 * pass, with an in-memory vault in place of Obsidian's. */
async function pluginDevice(bucket: FakeS3Bucket) {
	const s3: S3Config = {
		endpoint: ENDPOINT,
		region: "auto",
		bucket: "vault-bucket",
		accessKeyId: "AKID-test-0001",
		secretAccessKey: "SECRET-test-0002",
		fetcher: bucket.fetcher,
	};
	const salt = await getOrCreateSharedSalt(s3);
	const keys = await deriveKeys(PASSPHRASE, salt);
	await verifyOrEstablishKeyCheck(s3, keys);
	const vault = new InMemoryVault();
	const manifest = new SyncManifest();
	const sync = () =>
		runSyncPass({
			vault,
			remote: new S3RemoteAdapter(s3, keys),
			manifest,
			deviceName: "iphone",
			hashFn: (bytes) => keyedContentHash(keys.contentHashKey, bytes),
			persistManifest: async () => undefined,
		});
	return { vault, sync, s3 };
}

function captureIo(bucket: FakeS3Bucket) {
	const out: string[] = [];
	const err: string[] = [];
	return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l), fetcher: bucket.fetcher } };
}

const cliSync = (io: Parameters<typeof runCli>[1]) =>
	runCli(["sync", "--vault", vaultDir, "--config", configPath, "--state", statePath], io);

// Every CLI run derives keys with PBKDF2 (600k iterations), as a real run does.
describe("twine-cli", { timeout: 60_000 }, () => {
	it("parses arguments", () => {
		expect(parseArgs(["sync", "--vault", "v", "--config", "c", "--watch", "60"])).toMatchObject({
			command: "sync",
			vault: "v",
			config: "c",
			watchSeconds: 60,
		});
		expect(parseArgs(["sync", "--vault", "v", "--config", "c"]).watchSeconds).toBeUndefined();
		expect(() => parseArgs(["sync", "--vault", "v"])).toThrow(/--config/);
		expect(() => parseArgs(["sync", "--vault", "v", "--config", "c", "--watch", "1"])).toThrow(/at least 5/);
		expect(() => parseArgs(["push"])).toThrow(/Unknown command/);
	});

	it("exchanges files with a plugin device both ways through the same encrypted bucket", async () => {
		const bucket = new FakeS3Bucket();
		const phone = await pluginDevice(bucket);
		phone.vault.seed("Daily/2026-12-18.md", "written on the phone", 1);
		phone.vault.seed("Attachments/pic.png", "\u0000\u0001binary", 2);
		expect((await phone.sync()).errors).toEqual([]);

		// First CLI run on an empty vault downloads everything (plugin-encrypted -> CLI-decrypted).
		const first = captureIo(bucket);
		expect(await cliSync(first.io)).toBe(EXIT_OK);
		expect(first.out.at(-1)).toMatch(/synced: 2 downloaded/);
		expect(await fs.readFile(path.join(vaultDir, "Daily", "2026-12-18.md"), "utf8")).toBe("written on the phone");
		expect(await fs.readFile(path.join(vaultDir, "Attachments", "pic.png"), "utf8")).toBe("\u0000\u0001binary");

		// An agent on the server edits and adds notes (CLI-encrypted -> plugin-decrypted).
		await fs.writeFile(path.join(vaultDir, "Daily", "2026-12-18.md"), "written on the phone\nand by the agent");
		await fs.mkdir(path.join(vaultDir, "Agent"));
		await fs.writeFile(path.join(vaultDir, "Agent", "Summary.md"), "from hermes");
		const second = captureIo(bucket);
		expect(await cliSync(second.io)).toBe(EXIT_OK);
		expect(second.out.at(-1)).toMatch(/synced: 2 uploaded/);

		expect((await phone.sync()).errors).toEqual([]);
		expect(phone.vault.readText("Daily/2026-12-18.md")).toBe("written on the phone\nand by the agent");
		expect(phone.vault.readText("Agent/Summary.md")).toBe("from hermes");

		// Nothing in the bucket is readable without the keys.
		const keys = (await listObjects(phone.s3, "")).map((o) => o.key);
		for (const key of keys) expect(key).not.toMatch(/Daily|Agent|Summary/);
		const objects = await Promise.all(keys.filter((k) => k !== "_sync-meta.json").map((k) => getObject(phone.s3, k)));
		for (const o of objects) expect(new TextDecoder().decode(o.body)).not.toContain("hermes");

		// A deletion on the phone reaches the server's .trash.
		await phone.vault.deleteFile("Agent/Summary.md");
		await phone.sync();
		const third = captureIo(bucket);
		expect(await cliSync(third.io)).toBe(EXIT_OK);
		expect(await fs.readFile(path.join(vaultDir, ".trash", "Agent", "Summary.md"), "utf8")).toBe("from hermes");

		// Steady state: no changes, and the state file stayed outside the vault.
		const fourth = captureIo(bucket);
		expect(await cliSync(fourth.io)).toBe(EXIT_OK);
		expect(fourth.out.at(-1)).toMatch(/synced: no changes/);
		const state = JSON.parse(await fs.readFile(statePath, "utf8"));
		expect(state.vault).toBe(path.resolve(vaultDir));
		expect(JSON.stringify(state)).not.toContain(PASSPHRASE);
		expect(JSON.stringify(state)).not.toContain("SECRET-test-0002");
	});

	it("never uploads Twine's plugin folder, even with config sync on", async () => {
		const bucket = new FakeS3Bucket();
		await writeConfig({ syncConfigFolder: true });
		await fs.mkdir(path.join(vaultDir, ".obsidian", "plugins", "twine"), { recursive: true });
		await fs.writeFile(path.join(vaultDir, ".obsidian", "plugins", "twine", "data.json"), "keys");
		await fs.writeFile(path.join(vaultDir, ".obsidian", "app.json"), "{}");
		await fs.writeFile(path.join(vaultDir, "Note.md"), "n");

		const run = captureIo(bucket);
		expect(await cliSync(run.io)).toBe(EXIT_OK);

		const phone = await pluginDevice(bucket);
		await phone.sync();
		expect(phone.vault.allPaths().sort()).toEqual([".obsidian/app.json", "Note.md"]);
	});

	it("exits 2 while another run holds the lock", async () => {
		const bucket = new FakeS3Bucket();
		const lock = await acquireLock(`${statePath}.lock`);
		const run = captureIo(bucket);
		expect(await cliSync(run.io)).toBe(EXIT_LOCKED);
		expect(run.err.join("\n")).toMatch(/holds the lock/);
		await lock.release();
		expect(await cliSync(captureIo(bucket).io)).toBe(EXIT_OK);
	});

	it("exits 1 on a wrong passphrase without printing secrets", async () => {
		const bucket = new FakeS3Bucket();
		await pluginDevice(bucket); // creates the salt and key check
		await writeConfig({ passphrase: "the wrong passphrase" });
		const run = captureIo(bucket);
		expect(await cliSync(run.io)).toBe(EXIT_ERROR);
		const output = [...run.out, ...run.err].join("\n");
		expect(output).toMatch(/passphrase doesn't match/);
		for (const secret of ["the wrong passphrase", "SECRET-test-0002", "AKID-test-0001"]) expect(output).not.toContain(secret);
		await expect(fs.stat(`${statePath}.lock`)).rejects.toThrow();
	});

	it("refuses a state file inside the vault", async () => {
		const run = captureIo(new FakeS3Bucket());
		const code = await runCli(["sync", "--vault", vaultDir, "--config", configPath, "--state", path.join(vaultDir, "s.json")], run.io);
		expect(code).toBe(EXIT_ERROR);
		expect(run.err.join("\n")).toMatch(/outside the vault/);
	});

	it("talks to a real HTTP endpoint through Node's fetch", async () => {
		const bucket = new FakeS3Bucket();
		// A local HTTP server in front of the fake bucket, so the request goes
		// through Node's fetch and back.
		const server = http.createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (c: Buffer) => chunks.push(c));
			req.on("end", async () => {
				const body = chunks.length ? new Uint8Array(Buffer.concat(chunks)) : undefined;
				const headers: Record<string, string> = {};
				for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
				const response = await bucket.fetcher(`${ENDPOINT}${req.url}`, { method: req.method!, headers, body });
				response.headers.forEach((value, name) => res.setHeader(name, value));
				res.statusCode = response.status;
				res.end(Buffer.from(await response.arrayBuffer()));
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		try {
			const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
			await fs.mkdir(vaultDir, { recursive: true });
			await fs.writeFile(path.join(vaultDir, "Over HTTP.md"), "hello");
			const session = new CliSyncSession({
				vaultDir,
				statePath,
				fetcher: createNodeFetcher(),
				config: parseCliConfig({
					endpoint,
					bucket: "vault-bucket",
					accessKeyId: "AKID-test-0001",
					secretAccessKey: "SECRET-test-0002",
					passphrase: PASSPHRASE,
				}),
			});
			const summary = await session.runPass();
			expect(summary.errors).toEqual([]);
			expect(summary.counts.uploadLocal).toBe(1);
			expect(bucket.requestCounts.PUT).toBeGreaterThanOrEqual(2); // salt meta + the note
		} finally {
			await new Promise((resolve) => server.close(resolve));
		}
	});
});
