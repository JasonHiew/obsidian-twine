import { describe, expect, it, vi } from "vitest";
import { App, TFile } from "obsidian";
import type { DataWriteOptions } from "obsidian";
import { ObsidianVaultAdapter } from "../src/obsidian-vault-adapter";
import { ConfigSyncScope, DEFAULT_CONFIG_EXCLUDES } from "../src/sync/config-scope";

const text = (s: string) => new TextEncoder().encode(s);
const MTIME = 1_700_000_123_456;

function makeApp(existing: string[]) {
	const existingSet = new Set(existing);
	const adapter = {
		exists: vi.fn(async (path: string) => existingSet.has(path)),
		mkdir: vi.fn(async () => {}),
		writeBinary: vi.fn(async (_path: string, _data: ArrayBuffer, _options?: DataWriteOptions) => {}),
	};
	const createFolder = vi.fn(async () => {});
	const createBinary = vi.fn(async (_path: string, _data: ArrayBuffer, _options?: DataWriteOptions) => new TFile());
	const modifyBinary = vi.fn(async (_file: TFile, _data: ArrayBuffer, _options?: DataWriteOptions) => {});
	const getAbstractFileByPath = vi.fn((path: string) =>
		existingSet.has(path) ? Object.assign(new TFile(), { path }) : null
	);
	const vault = {
		configDir: ".obsidian",
		adapter,
		getAbstractFileByPath,
		createFolder,
		createBinary,
		modifyBinary,
	};
	return {
		app: { vault } as unknown as App,
		adapter,
		createBinary,
		modifyBinary,
	};
}

describe("ObsidianVaultAdapter mtime write options", () => {
	const scope = () => new ConfigSyncScope(".obsidian", true, DEFAULT_CONFIG_EXCLUDES, "twine");

	it("passes { mtime } to adapter.writeBinary for config paths", async () => {
		const { app, adapter } = makeApp([]);
		const vault = new ObsidianVaultAdapter(app, scope());

		await vault.writeFile(".obsidian/snippets/new.css", text("body {}"), MTIME);

		expect(adapter.writeBinary).toHaveBeenCalledTimes(1);
		const [path, data, options] = adapter.writeBinary.mock.calls[0];
		expect(path).toBe(".obsidian/snippets/new.css");
		expect(data).toBeInstanceOf(ArrayBuffer);
		expect(options).toEqual({ mtime: MTIME });
		expect(options).not.toHaveProperty("ctime");
	});

	it("passes { mtime } to vault.modifyBinary for an existing file", async () => {
		const { app, modifyBinary, createBinary } = makeApp(["Note.md"]);
		const vault = new ObsidianVaultAdapter(app, scope());

		await vault.writeFile("Note.md", text("updated"), MTIME);

		expect(modifyBinary).toHaveBeenCalledTimes(1);
		const [file, data, options] = modifyBinary.mock.calls[0];
		expect(file).toBeInstanceOf(TFile);
		expect(file.path).toBe("Note.md");
		expect(data).toBeInstanceOf(ArrayBuffer);
		expect(options).toEqual({ mtime: MTIME });
		expect(options).not.toHaveProperty("ctime");
		expect(createBinary).not.toHaveBeenCalled();
	});

	it("passes { mtime } to vault.createBinary for a new file", async () => {
		const { app, createBinary, modifyBinary } = makeApp([]);
		const vault = new ObsidianVaultAdapter(app, scope());

		await vault.writeFile("Folder/New.md", text("new"), MTIME);

		expect(createBinary).toHaveBeenCalledTimes(1);
		const [path, data, options] = createBinary.mock.calls[0];
		expect(path).toBe("Folder/New.md");
		expect(data).toBeInstanceOf(ArrayBuffer);
		expect(options).toEqual({ mtime: MTIME });
		expect(options).not.toHaveProperty("ctime");
		expect(modifyBinary).not.toHaveBeenCalled();
	});

	it("leaves write options undefined when no mtime is supplied", async () => {
		const { app, createBinary } = makeApp([]);
		const vault = new ObsidianVaultAdapter(app, scope());

		await vault.writeFile("NoMtime.md", text("plain"));

		expect(createBinary.mock.calls[0][2]).toBeUndefined();
	});
});
