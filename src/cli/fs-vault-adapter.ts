import { promises as fs } from "node:fs";
import * as nodePath from "node:path";
import { VaultAdapter, VaultFileMeta } from "../sync/adapters";
import { ConfigSyncScope } from "../sync/config-scope";
import { normalizePath } from "../util/path";

/**
 * VaultAdapter over a plain folder on disk, for the headless CLI. Mirrors what
 * ObsidianVaultAdapter hands the sync engine, so a server and the Obsidian
 * apps agree on which paths take part in sync:
 *
 * - every file outside dot-folders (Obsidian's file index skips hidden files
 *   and folders, so `.git/`, `.trash/` and friends never sync);
 * - the config folder only as far as the ConfigSyncScope allows (off unless
 *   `syncConfigFolder` is on, and never Twine's own plugin folder);
 * - deletions go to `<vault>/.trash/`, like Obsidian's "move to .trash".
 *
 * Paths are vault-relative with `/` separators and NFC-normalized, like the
 * plugin's. Symlinks are not followed.
 */
export class FsVaultAdapter implements VaultAdapter {
	private readonly root: string;

	constructor(root: string, private readonly configScope: ConfigSyncScope) {
		this.root = nodePath.resolve(root);
	}

	get configDir(): string {
		return this.configScope.configDir;
	}

	/** Whether a path (local or remote) takes part in sync on this device. */
	shouldSync(path: string): boolean {
		const normalized = normalizePath(path);
		if (!isSafeRelativePath(normalized)) return false;
		if (this.configScope.isConfigPath(normalized)) return this.configScope.includesConfigPath(normalized);
		return !normalized.split("/").some((segment) => segment.startsWith("."));
	}

	async listFiles(): Promise<VaultFileMeta[]> {
		const out: VaultFileMeta[] = [];
		const pending: string[] = [""];

		while (pending.length > 0) {
			const dir = pending.pop()!;
			let entries;
			try {
				entries = await fs.readdir(this.toAbsolute(dir), { withFileTypes: true });
			} catch (e) {
				if (isNotFound(e)) continue;
				throw e;
			}

			for (const entry of entries) {
				const path = normalizePath(dir ? `${dir}/${entry.name}` : entry.name);
				if (entry.isDirectory()) {
					if (this.shouldDescend(path)) pending.push(path);
				} else if (entry.isFile() && this.shouldSync(path)) {
					const stat = await fs.stat(this.toAbsolute(path));
					out.push({ path, mtime: Math.floor(stat.mtimeMs), size: stat.size });
				}
			}
		}
		return out;
	}

	async readFile(path: string): Promise<Uint8Array> {
		const buffer = await fs.readFile(this.toAbsolute(path));
		return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
	}

	async writeFile(path: string, data: Uint8Array, mtime?: number): Promise<void> {
		const normalized = normalizePath(path);
		if (!this.shouldSync(normalized)) throw new Error(`Path is outside the sync scope: ${path}`);
		const target = this.toAbsolute(normalized);
		await fs.mkdir(nodePath.dirname(target), { recursive: true });
		// Write beside the file and rename over it, so a reader (an agent, an
		// editor) never sees a half-written note.
		const temp = nodePath.join(nodePath.dirname(target), `.${nodePath.basename(target)}.twine-${process.pid}.tmp`);
		try {
			await fs.writeFile(temp, data);
			await fs.rename(temp, target);
		} catch (e) {
			await fs.rm(temp, { force: true });
			throw e;
		}
		if (mtime !== undefined) await fs.utimes(target, mtime / 1000, mtime / 1000);
	}

	async deleteFile(path: string): Promise<void> {
		const normalized = normalizePath(path);
		if (!this.shouldSync(normalized)) return;
		const source = this.toAbsolute(normalized);
		try {
			const stat = await fs.lstat(source);
			if (!stat.isFile()) return;
		} catch (e) {
			if (isNotFound(e)) return;
			throw e;
		}

		const trashTarget = await this.freeTrashPath(normalized);
		await fs.mkdir(nodePath.dirname(trashTarget), { recursive: true });
		await fs.rename(source, trashTarget);
	}

	async stat(path: string): Promise<VaultFileMeta> {
		const normalized = normalizePath(path);
		const stat = await fs.stat(this.toAbsolute(normalized));
		if (!stat.isFile()) throw new Error(`Not a file: ${path}`);
		return { path: normalized, mtime: Math.floor(stat.mtimeMs), size: stat.size };
	}

	/** Folders worth walking: the config folder (only when config sync is on)
	 * and any non-hidden folder. */
	private shouldDescend(path: string): boolean {
		if (this.configScope.isConfigPath(path)) return this.configScope.enabled;
		return !path.split("/").some((segment) => segment.startsWith("."));
	}

	/** `.trash/<path>`, or `.trash/<name> 1.md`, `… 2.md` if that is taken. */
	private async freeTrashPath(path: string): Promise<string> {
		const ext = nodePath.posix.extname(path);
		const base = path.slice(0, path.length - ext.length);
		for (let n = 0; ; n++) {
			const candidate = this.toAbsolute(`.trash/${n === 0 ? path : `${base} ${n}${ext}`}`);
			try {
				await fs.lstat(candidate);
			} catch (e) {
				if (isNotFound(e)) return candidate;
				throw e;
			}
		}
	}

	private toAbsolute(path: string): string {
		if (path === "") return this.root;
		if (!isSafeRelativePath(path)) throw new Error(`Unsafe vault path: ${path}`);
		const absolute = nodePath.resolve(this.root, ...path.split("/"));
		if (!absolute.startsWith(this.root + nodePath.sep)) throw new Error(`Unsafe vault path: ${path}`);
		return absolute;
	}
}

/** Vault-relative, `/`-separated, with no empty, `.` or `..` segment and no
 * drive or backslash: a remote object can never name a file outside the vault. */
export function isSafeRelativePath(path: string): boolean {
	if (path === "" || path.includes("\\") || path.includes("\0") || path.startsWith("/") || /^[A-Za-z]:/.test(path)) return false;
	return path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function isNotFound(e: unknown): boolean {
	return typeof e === "object" && e !== null && (e as { code?: string }).code === "ENOENT";
}
