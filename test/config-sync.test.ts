import { describe, expect, it, vi } from "vitest";
import { App, TFile } from "obsidian";
import { ObsidianVaultAdapter } from "../src/obsidian-vault-adapter";
import { ConfigSyncScope, DEFAULT_CONFIG_EXCLUDES } from "../src/sync/config-scope";
import { SyncManifest } from "../src/sync/manifest";
import { runSyncPass } from "../src/sync/sync-engine";
import { sha256Hex } from "../src/util/hash";
import { InMemoryRemote, InMemoryVault } from "./mock-adapters";

const text = (s: string) => new TextEncoder().encode(s);

/** A fake Obsidian app: an indexed file list plus a raw on-disk map that also
 * holds the config folder, which (like real Obsidian) the index never lists. */
function fakeApp(disk: Map<string, Uint8Array>, indexed: string[]) {
	const folders = new Set<string>();
	const addFolders = (path: string) => {
		const parts = path.split("/");
		for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join("/"));
	};
	for (const path of disk.keys()) addFolders(path);
	const trashed: string[] = [];

	const adapter = {
		exists: vi.fn(async (p: string) => disk.has(p) || folders.has(p)),
		list: vi.fn(async (dir: string) => {
			const childOf = (p: string) => p.startsWith(`${dir}/`) && !p.slice(dir.length + 1).includes("/");
			return { files: [...disk.keys()].filter(childOf), folders: [...folders].filter(childOf) };
		}),
		stat: vi.fn(async (p: string) =>
			disk.has(p) ? { type: "file", mtime: 1, ctime: 1, size: disk.get(p)!.byteLength } : folders.has(p) ? { type: "folder", mtime: 1, ctime: 1, size: 0 } : null
		),
		readBinary: vi.fn(async (p: string) => {
			const bytes = disk.get(p)!;
			return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
		}),
		writeBinary: vi.fn(async (p: string, data: ArrayBuffer) => {
			disk.set(p, new Uint8Array(data));
			addFolders(p);
		}),
		mkdir: vi.fn(async (p: string) => {
			folders.add(p);
		}),
		trashLocal: vi.fn(async (p: string) => {
			disk.delete(p);
			trashed.push(p);
		}),
	};

	const app = {
		vault: {
			configDir: ".obsidian",
			adapter,
			getFiles: () => indexed.map((path) => Object.assign(new TFile(), { path, stat: { mtime: 1, size: disk.get(path)?.byteLength ?? 0 } })),
		},
	} as unknown as App;
	return { app, adapter, trashed };
}

describe("ObsidianVaultAdapter config folder", () => {
	const disk = () =>
		new Map<string, Uint8Array>([
			["Notes/a.md", text("note")],
			[".obsidian/app.json", text("{}")],
			[".obsidian/workspace.json", text("{}")],
			[".obsidian/plugins/dataview/main.js", text("code")],
			[".obsidian/plugins/twine/data.json", text("secret keys")],
			[".obsidian/plugins/twine/main.js", text("twine")],
		]);

	it("lists only indexed files while config sync is off", async () => {
		const { app } = fakeApp(disk(), ["Notes/a.md"]);
		const vault = new ObsidianVaultAdapter(app, new ConfigSyncScope(".obsidian", false, DEFAULT_CONFIG_EXCLUDES, "twine"));
		expect((await vault.listFiles()).map((f) => f.path)).toEqual(["Notes/a.md"]);
		expect(vault.shouldSync(".obsidian/app.json")).toBe(false);
	});

	it("walks the config folder when on, skipping exclusions and its own plugin folder", async () => {
		const { app } = fakeApp(disk(), ["Notes/a.md"]);
		const vault = new ObsidianVaultAdapter(app, new ConfigSyncScope(".obsidian", true, DEFAULT_CONFIG_EXCLUDES, "twine"));
		const paths = (await vault.listFiles()).map((f) => f.path).sort();
		expect(paths).toEqual([".obsidian/app.json", ".obsidian/plugins/dataview/main.js", "Notes/a.md"]);
		expect(vault.shouldSync(".obsidian/plugins/twine/main.js")).toBe(false);
	});

	it("reads, writes into new folders, and trashes config files on disk", async () => {
		const files = disk();
		const { app, adapter, trashed } = fakeApp(files, ["Notes/a.md"]);
		const vault = new ObsidianVaultAdapter(app, new ConfigSyncScope(".obsidian", true, DEFAULT_CONFIG_EXCLUDES, "twine"));

		expect(new TextDecoder().decode(await vault.readFile(".obsidian/app.json"))).toBe("{}");

		const view = new Uint8Array([0, 1, 2, 3, 4]).subarray(1, 3);
		await vault.writeFile(".obsidian/snippets/new.css", view);
		expect(adapter.mkdir).toHaveBeenCalledWith(".obsidian/snippets");
		expect(Array.from(files.get(".obsidian/snippets/new.css")!)).toEqual([1, 2]);
		expect((await vault.stat(".obsidian/snippets/new.css")).size).toBe(2);

		await vault.deleteFile(".obsidian/app.json");
		expect(trashed).toEqual([".obsidian/app.json"]);
	});

	it("refuses to write or delete config paths outside the scope", async () => {
		const files = disk();
		const { app, trashed } = fakeApp(files, []);
		const vault = new ObsidianVaultAdapter(app, new ConfigSyncScope(".obsidian", true, DEFAULT_CONFIG_EXCLUDES, "twine"));
		await expect(vault.writeFile(".obsidian/plugins/twine/data.json", text("x"))).rejects.toThrow(/outside the sync scope/);
		await vault.deleteFile(".obsidian/workspace.json");
		expect(trashed).toEqual([]);
		expect(new TextDecoder().decode(files.get(".obsidian/plugins/twine/data.json")!)).toBe("secret keys");
	});
});

describe("sync engine with a sync scope", () => {
	const ctx = (vault: InMemoryVault, remote: InMemoryRemote, manifest: SyncManifest, shouldSync?: (p: string) => boolean) => ({
		vault,
		remote,
		manifest,
		deviceName: "test",
		hashFn: sha256Hex,
		persistManifest: async () => {},
		shouldSync,
	});
	const notConfig = (p: string) => !p.startsWith(".obsidian/");

	it("never downloads remote objects outside the scope", async () => {
		const remote = new InMemoryRemote();
		await remote.seed(".obsidian/app.json", "{}", new Date().toISOString());
		await remote.seed("Notes/a.md", "note", new Date().toISOString());
		const vault = new InMemoryVault();

		await runSyncPass(ctx(vault, remote, new SyncManifest(), notConfig));
		expect(vault.allPaths()).toEqual(["Notes/a.md"]);
		expect(remote.has(".obsidian/app.json")).toBe(true);
	});

	it("does not delete remote objects that left the scope", async () => {
		const remote = new InMemoryRemote();
		const vault = new InMemoryVault();
		const manifest = new SyncManifest();
		vault.seed(".obsidian/app.json", "{}", 1);
		await runSyncPass(ctx(vault, remote, manifest));
		expect(remote.has(".obsidian/app.json")).toBe(true);

		// Config sync turned off on this device: the local file is no longer listed.
		await vault.deleteFile(".obsidian/app.json");
		await runSyncPass(ctx(vault, remote, manifest, notConfig));
		expect(remote.has(".obsidian/app.json")).toBe(true);
		expect(manifest.has(".obsidian/app.json")).toBe(false);
	});

	it("syncs config files between two devices that both include them", async () => {
		const remote = new InMemoryRemote();
		const a = new InMemoryVault();
		const b = new InMemoryVault();
		a.seed(".obsidian/plugins/dataview/data.json", '{"x":1}', 1);
		await runSyncPass(ctx(a, remote, new SyncManifest(), () => true));
		await runSyncPass(ctx(b, remote, new SyncManifest(), () => true));
		expect(b.readText(".obsidian/plugins/dataview/data.json")).toBe('{"x":1}');
	});
});
