import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FsVaultAdapter, isSafeRelativePath } from "../src/cli/fs-vault-adapter";
import { ConfigSyncScope, DEFAULT_CONFIG_EXCLUDES } from "../src/sync/config-scope";
import { SyncManifest } from "../src/sync/manifest";
import { runSyncPass } from "../src/sync/sync-engine";
import { sha256Hex } from "../src/util/hash";
import { InMemoryRemote } from "./mock-adapters";

const text = (s: string) => new TextEncoder().encode(s);
const decode = (b: Uint8Array) => new TextDecoder().decode(b);

let root: string;

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "twine-fs-"));
});
afterEach(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

async function put(rel: string, content: string): Promise<void> {
	const abs = path.join(root, ...rel.split("/"));
	await fs.mkdir(path.dirname(abs), { recursive: true });
	await fs.writeFile(abs, content);
}

const scope = (enabled: boolean) => new ConfigSyncScope(".obsidian", enabled, DEFAULT_CONFIG_EXCLUDES, "twine");

describe("FsVaultAdapter", () => {
	it("lists vault files with / paths and skips hidden folders, .trash and the config folder", async () => {
		await put("Note.md", "a");
		await put("Folder/Sub/Deep.md", "bb");
		await put(".trash/Old.md", "x");
		await put(".git/HEAD", "x");
		await put("Folder/.hidden.md", "x");
		await put(".obsidian/app.json", "{}");

		const vault = new FsVaultAdapter(root, scope(false));
		const files = (await vault.listFiles()).sort((a, b) => a.path.localeCompare(b.path));
		expect(files.map((f) => f.path)).toEqual(["Folder/Sub/Deep.md", "Note.md"]);
		expect(files[0].size).toBe(2);
		expect(files[0].mtime).toBeGreaterThan(0);
	});

	it("lists config files only when config sync is on, and never Twine's own plugin folder", async () => {
		await put(".obsidian/app.json", "{}");
		await put(".obsidian/workspace.json", "{}");
		await put(".obsidian/plugins/twine/data.json", "secret");
		await put(".obsidian/plugins/twine/main.js", "code");
		await put(".obsidian/plugins/dataview/main.js", "code");

		const vault = new FsVaultAdapter(root, scope(true));
		const paths = (await vault.listFiles()).map((f) => f.path).sort();
		expect(paths).toEqual([".obsidian/app.json", ".obsidian/plugins/dataview/main.js"]);
		expect(vault.shouldSync(".obsidian/plugins/twine/data.json")).toBe(false);
		await expect(vault.writeFile(".obsidian/plugins/twine/data.json", text("x"))).rejects.toThrow(/outside the sync scope/);
	});

	it("reads and writes bytes, creating parent folders", async () => {
		const vault = new FsVaultAdapter(root, scope(false));
		await vault.writeFile("New/Folder/Note.md", text("hello"));
		expect(decode(await vault.readFile("New/Folder/Note.md"))).toBe("hello");
		await vault.writeFile("New/Folder/Note.md", text("changed"));
		expect(await fs.readFile(path.join(root, "New", "Folder", "Note.md"), "utf8")).toBe("changed");
		expect(await fs.readdir(path.join(root, "New", "Folder"))).toEqual(["Note.md"]);

		const stat = await vault.stat("New/Folder/Note.md");
		expect(stat).toMatchObject({ path: "New/Folder/Note.md", size: 7 });
	});

	it("applies an explicit mtime after writing, like Obsidian's writeBinary options", async () => {
		const vault = new FsVaultAdapter(root, scope(false));
		const mtime = 1_700_000_123_456;

		await vault.writeFile("Dated/Note.md", text("dated"), mtime);

		const stat = await vault.stat("Dated/Note.md");
		expect(stat.mtime).toBe(mtime);
		expect((await fs.stat(path.join(root, "Dated", "Note.md"))).mtimeMs).toBeCloseTo(mtime, 0);
	});

	it("moves deleted files into .trash, numbering repeats", async () => {
		await put("A/Note.md", "one");
		const vault = new FsVaultAdapter(root, scope(false));
		await vault.deleteFile("A/Note.md");
		await put("A/Note.md", "two");
		await vault.deleteFile("A/Note.md");
		await vault.deleteFile("A/Missing.md");

		expect(await fs.readFile(path.join(root, ".trash", "A", "Note.md"), "utf8")).toBe("one");
		expect(await fs.readFile(path.join(root, ".trash", "A", "Note 1.md"), "utf8")).toBe("two");
		expect((await vault.listFiles()).length).toBe(0);
	});

	it("refuses paths that would leave the vault", async () => {
		const vault = new FsVaultAdapter(root, scope(false));
		for (const bad of ["../escape.md", "a/../../escape.md", "/etc/passwd", "C:/x.md", "a\\b.md", "a//b.md"]) {
			expect(isSafeRelativePath(bad)).toBe(false);
			expect(vault.shouldSync(bad)).toBe(false);
			await expect(vault.writeFile(bad, text("x"))).rejects.toThrow();
		}
		expect(isSafeRelativePath("Folder/Note.md")).toBe(true);
	});

	it("runs a full sync pass against the in-memory remote", async () => {
		await put("Local.md", "from server");
		await put("Shared.md", "same");
		const remote = new InMemoryRemote();
		await remote.seed("Remote/Phone.md", "from phone", new Date().toISOString());
		await remote.seed("Shared.md", "same", new Date().toISOString());
		await remote.seed(".obsidian/plugins/twine/data.json", "never here", new Date().toISOString());

		const vault = new FsVaultAdapter(root, scope(false));
		const manifest = new SyncManifest();
		const pass = () =>
			runSyncPass({
				vault,
				remote,
				manifest,
				deviceName: "vps",
				hashFn: sha256Hex,
				persistManifest: async () => undefined,
				shouldSync: (p) => vault.shouldSync(p),
			});

		const first = await pass();
		expect(first.errors).toEqual([]);
		expect(remote.readText("Local.md")).toBe("from server");
		expect(await fs.readFile(path.join(root, "Remote", "Phone.md"), "utf8")).toBe("from phone");
		await expect(fs.stat(path.join(root, ".obsidian"))).rejects.toThrow();

		// Deleted on another device: lands in .trash here.
		await remote.delete("Remote/Phone.md");
		// Deleted here: removed from the bucket.
		await fs.rm(path.join(root, "Local.md"));
		const second = await pass();
		expect(second.errors).toEqual([]);
		expect(remote.has("Local.md")).toBe(false);
		expect(await fs.readFile(path.join(root, ".trash", "Remote", "Phone.md"), "utf8")).toBe("from phone");
		expect(remote.has(".obsidian/plugins/twine/data.json")).toBe(true);

		const third = await pass();
		expect(third.plan.every((e) => e.action === "noop")).toBe(true);
	});
});
