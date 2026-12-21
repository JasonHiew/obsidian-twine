import { App, Vault, TFile } from "obsidian";
import { VaultAdapter, VaultFileMeta } from "./sync/adapters";
import { ConfigSyncScope } from "./sync/config-scope";
import { normalizePath } from "./util/path";

export class ObsidianVaultAdapter implements VaultAdapter {
	/** Without a scope, the config folder is never synced (upstream behaviour). */
	constructor(
		private readonly app: App,
		private readonly configScope?: ConfigSyncScope,
		/** Told before each write or delete, so the vault events the sync pass
		 * causes itself aren't shown as edits made on this device. */
		private readonly onOwnWrite?: (path: string) => void
	) {}

	private get vault(): Vault {
		return this.app.vault;
	}

	/** Paths never handed to the sync engine from the file index: trash and
	 * config-folder state. Config files reach the engine only through
	 * listConfigFiles(), and only when the config scope includes them. */
	private isIgnored(path: string): boolean {
		return this.isConfigPath(path) || path.startsWith(".trash/");
	}

	private isConfigPath(path: string): boolean {
		const configDir = this.vault.configDir;
		return path === configDir || path.startsWith(`${configDir}/`);
	}

	/** Whether a path (local or remote) takes part in sync on this device.
	 * Remote objects outside this scope are left alone: never downloaded,
	 * and never deleted because they are missing locally. */
	shouldSync(path: string): boolean {
		const normalized = normalizePath(path);
		if (this.isConfigPath(normalized)) return this.configScope?.includesConfigPath(normalized) ?? false;
		return !this.isIgnored(normalized);
	}

	async listFiles(): Promise<VaultFileMeta[]> {
		// Normalized so the same logical file reports the same path regardless
		// of which OS's filesystem API produced it (see util/path.ts). Note this
		// doesn't fully close the Unicode gap: getAbstractFileByPath() below
		// still looks the file up by whatever form the OS/Obsidian actually
		// indexed it under, which is a residual platform risk we can't resolve
		// from here — see BACKLOG.md #3.
		const indexed = this.vault
			.getFiles()
			.filter((f) => !this.isIgnored(f.path))
			.map((f) => ({ path: normalizePath(f.path), mtime: f.stat.mtime, size: f.stat.size }));

		if (!this.configScope?.enabled) return indexed;
		return indexed.concat(await this.listConfigFiles());
	}

	/** Obsidian's file index never contains the config folder, so walk it on disk. */
	private async listConfigFiles(): Promise<VaultFileMeta[]> {
		const adapter = this.vault.adapter;
		const out: VaultFileMeta[] = [];
		const pending = [this.vault.configDir];

		while (pending.length > 0) {
			const dir = pending.pop()!;
			if (!(await adapter.exists(dir))) continue;
			const listed = await adapter.list(dir);
			pending.push(...listed.folders);

			for (const raw of listed.files) {
				const path = normalizePath(raw);
				if (!this.shouldSync(path)) continue;
				const stat = await adapter.stat(raw);
				if (stat && stat.type === "file") out.push({ path, mtime: stat.mtime, size: stat.size });
			}
		}
		return out;
	}

	async readFile(path: string): Promise<Uint8Array> {
		const normalized = normalizePath(path);
		if (this.isConfigPath(normalized)) {
			return new Uint8Array(await this.vault.adapter.readBinary(normalized));
		}
		const file = this.vault.getAbstractFileByPath(normalized);
		if (!(file instanceof TFile)) throw new Error(`Not a file: ${path}`);
		return new Uint8Array(await this.vault.readBinary(file));
	}

	async writeFile(path: string, data: Uint8Array, mtime?: number): Promise<void> {
		const normalized = normalizePath(path);
		this.onOwnWrite?.(normalized);
		const options = mtime !== undefined ? { mtime } : undefined;
		if (this.isConfigPath(normalized)) {
			if (!this.shouldSync(normalized)) throw new Error(`Config path is outside the sync scope: ${path}`);
			await this.ensureConfigParentFolders(normalized);
			await this.vault.adapter.writeBinary(normalized, toArrayBuffer(data), options);
			return;
		}

		const existing = this.vault.getAbstractFileByPath(normalized);
		if (existing instanceof TFile) {
			await this.vault.modifyBinary(existing, toArrayBuffer(data), options);
			return;
		}

		await this.ensureParentFolders(normalized);
		await this.vault.createBinary(normalized, toArrayBuffer(data), options);
	}

	async deleteFile(path: string): Promise<void> {
		const normalized = normalizePath(path);
		this.onOwnWrite?.(normalized);
		if (this.isConfigPath(normalized)) {
			if (!this.shouldSync(normalized)) return;
			// Into the vault's .trash folder rather than gone for good, so a
			// deletion arriving from another device can still be undone.
			if (await this.vault.adapter.exists(normalized)) await this.vault.adapter.trashLocal(normalized);
			return;
		}

		const file = this.vault.getAbstractFileByPath(normalized);
		// trashFile() (not vault.delete()) respects the user's configured
		// deletion preference — permanent, system trash, or Obsidian's .trash.
		if (file instanceof TFile) await this.app.fileManager.trashFile(file);
	}

	async stat(path: string): Promise<VaultFileMeta> {
		const normalized = normalizePath(path);
		if (this.isConfigPath(normalized)) {
			const stat = await this.vault.adapter.stat(normalized);
			if (!stat || stat.type !== "file") throw new Error(`Not a file: ${path}`);
			return { path: normalized, mtime: stat.mtime, size: stat.size };
		}
		const file = this.vault.getAbstractFileByPath(normalized);
		if (!(file instanceof TFile)) throw new Error(`Not a file: ${path}`);
		return { path: normalized, mtime: file.stat.mtime, size: file.stat.size };
	}

	private async ensureParentFolders(path: string): Promise<void> {
		const parts = path.split("/").slice(0, -1);
		let current = "";
		for (const part of parts) {
			current = current ? `${current}/${part}` : part;
			if (!this.vault.getAbstractFileByPath(current)) {
				await this.vault.createFolder(current).catch(() => {
					/* race with another createFolder call; folder now exists either way */
				});
			}
		}
	}

	private async ensureConfigParentFolders(path: string): Promise<void> {
		const parts = path.split("/").slice(0, -1);
		let current = "";
		for (const part of parts) {
			current = current ? `${current}/${part}` : part;
			if (!(await this.vault.adapter.exists(current))) {
				await this.vault.adapter.mkdir(current).catch(() => {
					/* created meanwhile; exists either way */
				});
			}
		}
	}
}

/** The exact bytes of a view: `data.buffer` alone can be larger than the view. */
function toArrayBuffer(data: Uint8Array): ArrayBuffer {
	return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
}
