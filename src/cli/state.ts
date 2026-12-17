import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { SerializedBaseCache } from "../sync/base-cache";

/**
 * Per-vault sync state for the CLI: what the plugin keeps in its data.json
 * next to the settings (sync manifest, remote metadata cache, encrypted base
 * cache), minus the secrets. Lives outside the vault, so it never syncs.
 */
export interface CliState {
	/** Absolute vault folder this state belongs to; a mismatch is refused. */
	vault: string;
	/** endpoint|region|bucket the caches were built against. */
	target?: string;
	saltBase64?: string;
	manifest: unknown;
	remoteMetaCache: unknown;
	baseCache?: SerializedBaseCache;
	lastSyncedAt?: number;
}

/** `$XDG_STATE_HOME/twine/<hash of the vault path>.json`, falling back to
 * `~/.local/state/twine/…`. */
export function defaultStatePath(vaultDir: string, env: NodeJS.ProcessEnv = process.env): string {
	const base = env.XDG_STATE_HOME || nodePath.join(os.homedir(), ".local", "state");
	const hash = createHash("sha256").update(nodePath.resolve(vaultDir)).digest("hex").slice(0, 16);
	return nodePath.join(base, "twine", `${hash}.json`);
}

/** True when `path` is the vault folder or inside it. */
export function isInside(dir: string, path: string): boolean {
	const relative = nodePath.relative(nodePath.resolve(dir), nodePath.resolve(path));
	return relative === "" || (!relative.startsWith("..") && !nodePath.isAbsolute(relative));
}

export async function readState(path: string, vaultDir: string): Promise<CliState> {
	const vault = nodePath.resolve(vaultDir);
	let text: string;
	try {
		text = await fs.readFile(path, "utf8");
	} catch (e) {
		if ((e as { code?: string }).code === "ENOENT") return { vault, manifest: [], remoteMetaCache: {} };
		throw e;
	}
	let state: CliState;
	try {
		state = JSON.parse(text) as CliState;
	} catch {
		throw new Error(`State file ${path} is not valid JSON. Move it away to start over.`);
	}
	if (state.vault !== vault) {
		throw new Error(`State file ${path} belongs to another vault (${state.vault}). Pass --state or use a different file.`);
	}
	return state;
}

/** Atomic write (temp file + rename), readable by the owner only. */
export async function writeState(path: string, state: CliState): Promise<void> {
	await fs.mkdir(nodePath.dirname(path), { recursive: true, mode: 0o700 });
	const temp = `${path}.${process.pid}.tmp`;
	await fs.writeFile(temp, JSON.stringify(state), { mode: 0o600 });
	await fs.rename(temp, path);
}
