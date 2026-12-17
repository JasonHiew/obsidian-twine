import { promises as fs } from "node:fs";
import * as nodePath from "node:path";

export class LockHeldError extends Error {
	constructor(readonly path: string, readonly pid: number | undefined) {
		super(`Another twine-cli run${pid ? ` (pid ${pid})` : ""} holds the lock ${path}.`);
		this.name = "LockHeldError";
	}
}

export interface Lock {
	release(): Promise<void>;
}

/**
 * Exclusive lock file holding the owner's pid, created with O_EXCL so two runs
 * can never both get it. A lock left behind by a run that crashed (its pid no
 * longer alive) is taken over; a live one throws LockHeldError at once, so an
 * overlapping timer run exits instead of waiting.
 */
export async function acquireLock(path: string, isAlive: (pid: number) => boolean = processIsAlive): Promise<Lock> {
	await fs.mkdir(nodePath.dirname(path), { recursive: true, mode: 0o700 });

	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const handle = await fs.open(path, "wx", 0o600);
			await handle.writeFile(`${process.pid}\n`);
			await handle.close();
			let released = false;
			return {
				release: async () => {
					if (released) return;
					released = true;
					await fs.rm(path, { force: true });
				},
			};
		} catch (e) {
			if ((e as { code?: string }).code !== "EEXIST") throw e;
		}

		const pid = await readPid(path);
		if (pid !== undefined && isAlive(pid)) throw new LockHeldError(path, pid);
		if (pid === undefined && (await ageMs(path)) < 10_000) {
			// Just created by another run that hasn't written its pid yet.
			throw new LockHeldError(path, undefined);
		}
		// Stale: its owner is gone. Remove it and try once more; if another run
		// takes it over in between, that run wins and this one exits.
		await fs.rm(path, { force: true });
	}
	throw new LockHeldError(path, await readPid(path));
}

async function readPid(path: string): Promise<number | undefined> {
	try {
		const pid = Number.parseInt((await fs.readFile(path, "utf8")).trim(), 10);
		return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
	} catch {
		return undefined;
	}
}

async function ageMs(path: string): Promise<number> {
	try {
		return Date.now() - (await fs.stat(path)).mtimeMs;
	} catch {
		return Number.POSITIVE_INFINITY;
	}
}

function processIsAlive(pid: number): boolean {
	if (pid === process.pid) return true;
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		// EPERM: alive, owned by someone else.
		return (e as { code?: string }).code === "EPERM";
	}
}
