import { RemoteAdapter, VaultAdapter } from "./adapters";
import { buildSyncPlan } from "./change-detector";
import { resolveConflict } from "./conflict";
import { SyncManifest } from "./manifest";
import { LocalFileState, RemoteFileState, SyncPlanEntry } from "./types";
import { PreconditionFailedError } from "../store/s3-client";
import { sha256Hex } from "../util/hash";
import { BaseContentCache, isBaseCacheEligibleBytes, isBaseCacheEligiblePath } from "./base-cache";
import { mergeText } from "./text-merge";
import { lineEndingOnlyWinner } from "./line-endings";

export interface SyncEngineContext {
	vault: VaultAdapter;
	remote: RemoteAdapter;
	manifest: SyncManifest;
	deviceName: string;
	hashFn: (bytes: Uint8Array) => Promise<string>;
	/** Persist the manifest after every transfer, not just at pass end — so a
	 * crash mid-pass doesn't lose progress already made (Spike 3 test case).
	 * Bookkeeping for files that already match is saved once per pass. */
	persistManifest: () => Promise<void>;
	baseCache?: BaseContentCache;
	log?: (message: string) => void;
	/** Paths this device syncs. Remote objects outside it are invisible to the
	 * pass: never downloaded, and never deleted for being missing locally (for
	 * example config-folder files while config sync is off on this device).
	 * Omitted means every path is in scope. */
	shouldSync?: (path: string) => boolean;
	/** Whether the note is open in an editor on this device. Its mtime is not
	 * repaired until it is closed: that rewrites the file under the user's
	 * cursor for no change in content. */
	isOpen?: (path: string) => boolean;
	/** Most mtime repairs and mtime uploads in one pass; the rest wait for the
	 * next passes. Omitted means no limit. A phone sets it, so the one-time
	 * migration of a whole vault doesn't freeze the app. */
	maxMtimeFixesPerPass?: number;
}

export interface SyncPassResult {
	plan: SyncPlanEntry[];
	errors: { path: string; error: unknown }[];
	/** Notes this device changed that changed in the bucket too and could not
	 * be merged: the bucket's version is now at `path`, this device's at
	 * `copyPath`. Only copies this pass wrote, not ones already there. */
	conflictCopies: { path: string; copyPath: string }[];
}

/**
 * A local file changed between the pass reading it and the pass writing to
 * it, usually because the editor saved while the user kept typing. The entry
 * is skipped, like a concurrent remote write: the next pass sees the new
 * content and decides again, so the save is never overwritten.
 */
export class LocalChangedError extends Error {
	constructor(path: string) {
		super(`${path} changed on this device during the sync pass`);
		this.name = "LocalChangedError";
	}
}

/** One pass's context: the caller's, plus what the pass reports back. */
interface PassContext extends SyncEngineContext {
	conflictCopies: { path: string; copyPath: string }[];
	/** mtime repairs and mtime uploads done so far in this pass. */
	mtimeFixes: number;
	/** Set once a repair shows that this vault keeps its own mtimes. */
	mtimeRestoreUnsupported: boolean;
}

/** Builds fresh local file states, rehashing only files whose mtime/size changed
 * since the last sync (the manifest's cheap check), per plan section 2.2. */
async function computeLocalStates(ctx: SyncEngineContext): Promise<LocalFileState[]> {
	const files = await ctx.vault.listFiles();
	const states: LocalFileState[] = [];

	for (const file of files) {
		const manifestEntry = ctx.manifest.get(file.path);
		const unchangedSinceSync =
			manifestEntry !== undefined &&
			manifestEntry.mtime === file.mtime &&
			manifestEntry.size === file.size;

		if (unchangedSinceSync) {
			states.push({
				path: file.path,
				contentHash: manifestEntry.contentHash,
				mtime: file.mtime,
				size: file.size,
			});
			continue;
		}

		const bytes = await ctx.vault.readFile(file.path);
		const contentHash = await ctx.hashFn(bytes);

		// No manifest baseline for this path means change-detector.ts may need to
		// compare directly against a remote object's hash with no prior sync to
		// anchor the comparison. If that remote object predates the keyed
		// content-hash migration (BACKLOG.md #2), its stored hash is a bare
		// SHA-256 — compute that here too (bytes are already in hand) so
		// identical content isn't misclassified as a conflict. Cheap: this branch
		// only runs for genuinely new-to-this-device paths, not the common
		// unchanged-file steady state above.
		const legacyContentHash = manifestEntry === undefined ? await sha256Hex(bytes) : undefined;

		states.push({ path: file.path, contentHash, mtime: file.mtime, size: file.size, legacyContentHash });
	}

	return states;
}

async function computeRemoteStates(ctx: SyncEngineContext): Promise<RemoteFileState[]> {
	const objects = await ctx.remote.list();
	const inScope = ctx.shouldSync ? objects.filter((o) => ctx.shouldSync!(o.path)) : objects;
	return inScope.map((o) => ({
		path: o.path,
		contentHash: o.contentHash,
		etag: o.etag,
		lastModified: o.lastModified,
		mtime: o.mtime,
	}));
}

export async function runSyncPass(callerCtx: SyncEngineContext): Promise<SyncPassResult> {
	const ctx: PassContext = { ...callerCtx, conflictCopies: [], mtimeFixes: 0, mtimeRestoreUnsupported: false };
	const [localStates, remoteStates] = await Promise.all([
		computeLocalStates(ctx),
		computeRemoteStates(ctx),
	]);

	const plan = buildSyncPlan(ctx.manifest, localStates, remoteStates);
	const errors: { path: string; error: unknown }[] = [];
	// Noop entries only change bookkeeping, so they are saved once, after the
	// loop (or with the next transfer). Saving after each one made the mtime
	// migration rewrite the whole plugin data file, over 1 MB, once per note,
	// which could freeze a phone for minutes. A pass cut off before the save loses
	// nothing: the next one rehashes those files and records them again.
	let unsavedNoops = false;

	for (const entry of plan) {
		if (entry.action === "noop") {
			// Capture the manifest entry as it was before reconcileNoopManifest()
			// possibly rewrites it for a first-time agreement or convergence.
			const previousEntry = entry.manifestEntry;
			let manifestChanged = reconcileNoopManifest(ctx.manifest, entry);
			if (entry.local && entry.remote) {
				try {
					if (entry.remote.mtime === undefined) {
						if (await backfillNoopMtime(ctx, entry)) manifestChanged = true;
					} else if (await repairNoopMtime(ctx, entry)) {
						manifestChanged = true;
					}
				} catch (error) {
					if (error instanceof LocalChangedError) {
						ctx.log?.(`${entry.path} changed on this device mid-pass, will reconcile next pass`);
					} else {
						ctx.log?.(`Sync error for ${entry.path}: ${String(error)}`);
						errors.push({ path: entry.path, error });
					}
				}
			}
			if (manifestChanged) unsavedNoops = true;
			const localChanged =
				previousEntry === undefined || previousEntry.contentHash !== entry.local?.contentHash;
			if (entry.local && entry.remote && ctx.baseCache && localChanged && isBaseCacheEligiblePath(entry.path)) {
				try {
					await ctx.baseCache.set(entry.path, await ctx.vault.readFile(entry.path));
				} catch {
					// Cache refresh is best-effort and must not fail a sync pass.
				}
			}
			continue;
		}

		try {
			await applyEntry(ctx, entry);
			await ctx.persistManifest();
			unsavedNoops = false;
		} catch (error) {
			if (error instanceof LocalChangedError) {
				ctx.log?.(`${entry.path} changed on this device mid-pass, will reconcile next pass`);
			} else if (error instanceof PreconditionFailedError) {
				// Remote changed concurrently since we listed it. Don't update the
				// manifest for this path — leaving it stale means next pass will
				// re-list, re-classify, and reconcile against the current remote state.
				ctx.log?.(`Conflict on concurrent write for ${entry.path}, will reconcile next pass`);
			} else {
				ctx.log?.(`Sync error for ${entry.path}: ${String(error)}`);
				errors.push({ path: entry.path, error });
			}
		}
	}

	if (unsavedNoops) await ctx.persistManifest();
	return { plan, errors, conflictCopies: ctx.conflictCopies };
}

/**
 * A "noop" classification means local and remote already agree — but that
 * can be true the very first time this device ever sees the path (e.g. two
 * devices independently syncing identical baseline content, or a prior pass
 * converged both sides to the same hash after a would-be conflict). Without
 * recording that agreement in the manifest, this device would treat the path
 * as "never synced" forever, breaking all future divergence detection for
 * it. Returns true if the manifest was changed (caller persists only then).
 */
function reconcileNoopManifest(manifest: SyncManifest, entry: SyncPlanEntry): boolean {
	if (!entry.local && !entry.remote) {
		if (manifest.has(entry.path)) {
			manifest.delete(entry.path);
			return true;
		}
		return false;
	}

	if (entry.local && entry.remote) {
		const upToDate =
			entry.manifestEntry !== undefined &&
			entry.manifestEntry.lastSyncedHash === entry.local.contentHash &&
			entry.manifestEntry.remoteEtag === entry.remote.etag;

		if (upToDate) {
			// Same content, but touched since the last sync (a git checkout, a save
			// without edits). Record the new mtime, or computeLocalStates() misses
			// its unchanged-check and rehashes the file on every pass from now on.
			const previous = entry.manifestEntry!;
			if (previous.mtime === entry.local.mtime && previous.size === entry.local.size) return false;
			manifest.set({ ...previous, mtime: entry.local.mtime, size: entry.local.size });
			return true;
		}

		manifest.set({
			path: entry.path,
			contentHash: entry.local.contentHash,
			mtime: entry.local.mtime,
			size: entry.local.size,
			remoteEtag: entry.remote.etag,
			lastSyncedHash: entry.local.contentHash,
		});
		return true;
	}

	return false;
}

/** Tolerance for comparing a local filesystem mtime with the remote source
 * mtime: platforms/filesystems round timestamps differently (e.g. to whole
 * seconds or milliseconds), so tiny differences aren't worth rewriting for. */
const MTIME_REPAIR_TOLERANCE_MS = 1000;

/**
 * One-time migration for objects written before mtime metadata existed: when
 * both sides already agree on content but the remote object has no mtime,
 * conditionally PUT the same bytes again with this file's mtime attached.
 * Once one device does this, every other device can restore its local mtime
 * from the bucket. Conditional on the listed etag so a concurrent edit is
 * never overwritten (next pass handles it).
 */
async function backfillNoopMtime(ctx: PassContext, entry: SyncPlanEntry): Promise<boolean> {
	const local = entry.local;
	const remote = entry.remote;
	if (!local || !remote || local.contentHash !== remote.contentHash) return false;
	if (mtimeFixLimitReached(ctx)) return false;
	ctx.mtimeFixes++;

	const bytes = await ctx.vault.readFile(entry.path);
	if ((await ctx.hashFn(bytes)) !== local.contentHash) throw new LocalChangedError(entry.path);
	await assertLocalUnchanged(ctx, entry.path, local.contentHash);
	const localStat = await ctx.vault.stat(entry.path);
	const { etag } = await ctx.remote.put(entry.path, bytes, {
		ifMatch: remote.etag,
		mtime: localStat.mtime,
	});
	ctx.manifest.set({
		path: entry.path,
		contentHash: local.contentHash,
		mtime: localStat.mtime,
		size: localStat.size,
		remoteEtag: etag,
		lastSyncedHash: local.contentHash,
	});
	ctx.log?.(`Stored modification time metadata for ${entry.path}`);
	return true;
}

/**
 * Existing devices that synced before mtime preservation have local files
 * carrying sync-time mtimes, and matching content hashes, so they stay noop
 * forever. When both sides exist with identical content and the remote object
 * knows its source mtime, restore that mtime locally without changing bytes.
 * Not every platform honours the requested mtime. The first repair that
 * doesn't take is remembered for the object's etag, and so is every other
 * candidate of the pass without being written, so an unsupported vault gets
 * one pointless write instead of a rewrite of every note on every pass.
 * Returns true if the manifest was updated (caller persists only then).
 */
async function repairNoopMtime(ctx: PassContext, entry: SyncPlanEntry): Promise<boolean> {
	const local = entry.local;
	const remote = entry.remote;
	if (!local || !remote || remote.mtime === undefined) return false;
	if (local.contentHash !== remote.contentHash) return false;
	if (Math.abs(local.mtime - remote.mtime) <= MTIME_REPAIR_TOLERANCE_MS) return false;
	const known = ctx.manifest.get(entry.path);
	if (known?.mtimeRepairFailedEtag === remote.etag) return false;
	if (ctx.isOpen?.(entry.path)) return false;
	if (ctx.mtimeRestoreUnsupported) {
		if (!known) return false;
		ctx.manifest.set({ ...known, mtimeRepairFailedEtag: remote.etag });
		return true;
	}
	if (mtimeFixLimitReached(ctx)) return false;
	ctx.mtimeFixes++;

	const bytes = await ctx.vault.readFile(entry.path);
	if ((await ctx.hashFn(bytes)) !== local.contentHash) throw new LocalChangedError(entry.path);
	await assertLocalUnchanged(ctx, entry.path, local.contentHash);
	await ctx.vault.writeFile(entry.path, bytes, remote.mtime);
	const stat = await ctx.vault.stat(entry.path);
	const restored = Math.abs(stat.mtime - remote.mtime) <= MTIME_REPAIR_TOLERANCE_MS;
	ctx.manifest.set({
		path: entry.path,
		contentHash: local.contentHash,
		mtime: stat.mtime,
		size: stat.size,
		remoteEtag: remote.etag,
		lastSyncedHash: local.contentHash,
		...(restored ? {} : { mtimeRepairFailedEtag: remote.etag }),
	});
	if (restored) {
		ctx.log?.(`Restored modification time for ${entry.path}`);
	} else {
		ctx.mtimeRestoreUnsupported = true;
		ctx.log?.(`This device keeps its own modification times (tried ${entry.path}); not restoring them`);
	}
	return true;
}

function mtimeFixLimitReached(ctx: PassContext): boolean {
	return ctx.maxMtimeFixesPerPass !== undefined && ctx.mtimeFixes >= ctx.maxMtimeFixesPerPass;
}

async function applyEntry(ctx: PassContext, entry: SyncPlanEntry): Promise<void> {
	switch (entry.action) {
		case "uploadLocal":
			return applyUploadLocal(ctx, entry);
		case "downloadRemote":
			return applyDownloadRemote(ctx, entry);
		case "conflict":
			return applyConflict(ctx, entry);
		case "deleteLocal":
			return applyDeleteLocal(ctx, entry);
		case "deleteRemote":
			return applyDeleteRemote(ctx, entry);
		case "noop":
			return;
	}
}

async function applyUploadLocal(ctx: SyncEngineContext, entry: SyncPlanEntry): Promise<void> {
	const local = entry.local!;
	const bytes = await ctx.vault.readFile(entry.path);
	// Hash what is uploaded, not what was listed: the editor may have saved
	// again since computeLocalStates() hashed the file. Recording the listed
	// hash made the next pass read the device's own upload as a remote change
	// and conflict with it (iPhone, 2026-12-18: five conflicted copies in a
	// minute of typing). When the content moved on, the listed mtime stays in
	// the manifest so the next pass rehashes the file.
	const contentHash = await ctx.hashFn(bytes);
	const localStat = await ctx.vault.stat(entry.path);

	// Condition on the etag classify() just observed THIS pass (entry.remote),
	// not the manifest's cached one — the cached value can go stale or (as
	// happened live 2026-07-09) get corrupted, and conditioning on it instead
	// of the freshly-listed remote state means a bad cached value can never
	// self-heal: every retry keeps failing against the same wrong condition.
	const options = entry.remote
		? { ifMatch: entry.remote.etag, mtime: localStat.mtime }
		: { ifNoneMatch: "*" as const, mtime: localStat.mtime };

	const { etag } = await ctx.remote.put(entry.path, bytes, options);

	ctx.manifest.set({
		path: entry.path,
		contentHash,
		mtime: local.mtime,
		size: local.size,
		remoteEtag: etag,
		lastSyncedHash: contentHash,
	});
	await ctx.baseCache?.set(entry.path, bytes);
}

async function applyDownloadRemote(ctx: SyncEngineContext, entry: SyncPlanEntry): Promise<void> {
	const result = await ctx.remote.get(entry.path);
	await assertLocalUnchanged(ctx, entry.path, entry.local?.contentHash);
	await ctx.vault.writeFile(entry.path, result.plaintext, result.mtime);
	// Real mtime the vault just assigned, not Date.now() — see adapters.ts'
	// VaultAdapter#stat doc comment (BACKLOG.md #8): using the wrong value here
	// makes computeLocalStates() miss its cheap unchanged-check on every single
	// pass after a download, forcing a needless full re-read+re-hash forever.
	const stat = await ctx.vault.stat(entry.path);

	ctx.manifest.set({
		path: entry.path,
		contentHash: result.contentHash,
		mtime: stat.mtime,
		size: stat.size,
		remoteEtag: result.etag,
		lastSyncedHash: result.contentHash,
	});
	await ctx.baseCache?.set(entry.path, result.plaintext);
}

async function applyConflict(ctx: PassContext, entry: SyncPlanEntry): Promise<void> {
	const remoteResult = await ctx.remote.get(entry.path);
	const localBytes = await ctx.vault.readFile(entry.path);
	const localHash = await ctx.hashFn(localBytes);

	// Same text, different line endings: not a conflict. Keep the plain-LF side
	// on both ends instead of leaving a conflicted copy behind.
	const lineEndingWinner = lineEndingOnlyWinner(localBytes, remoteResult.plaintext);
	if (lineEndingWinner === "local") {
		// A concurrent remote change makes this put fail; the next pass re-lists
		// and classifies again, so nothing is lost.
		const { etag } = await ctx.remote.put(entry.path, localBytes, {
			ifMatch: remoteResult.etag,
			mtime: entry.local?.mtime,
		});
		const stat = await ctx.vault.stat(entry.path);
		const contentHash = await ctx.hashFn(localBytes);
		ctx.manifest.set({ path: entry.path, contentHash, mtime: stat.mtime, size: stat.size, remoteEtag: etag, lastSyncedHash: contentHash });
		await ctx.baseCache?.set(entry.path, localBytes);
		ctx.log?.(`Line endings only differed for ${entry.path}; kept this device's LF version`);
		return;
	}
	if (lineEndingWinner === "remote") {
		await assertLocalUnchanged(ctx, entry.path, localHash);
		await ctx.vault.writeFile(entry.path, remoteResult.plaintext, remoteResult.mtime);
		const stat = await ctx.vault.stat(entry.path);
		ctx.manifest.set({ path: entry.path, contentHash: remoteResult.contentHash, mtime: stat.mtime, size: stat.size, remoteEtag: remoteResult.etag, lastSyncedHash: remoteResult.contentHash });
		await ctx.baseCache?.set(entry.path, remoteResult.plaintext);
		ctx.log?.(`Line endings only differed for ${entry.path}; took the bucket's LF version`);
		return;
	}

	// Attempt a diff3 merge only with an authenticated, cached text base and
	// decodable text on both current sides. Any ambiguity falls through to the
	// lossless conflict-copy behavior below.
	const baseBytes = await ctx.baseCache?.get(entry.path);
	if (baseBytes && isBaseCacheEligibleBytes(entry.path, localBytes) && isBaseCacheEligibleBytes(entry.path, remoteResult.plaintext)) {
		let base: string;
		let local: string;
		let remote: string;
		try {
			const decoder = new TextDecoder("utf-8", { fatal: true });
			base = decoder.decode(baseBytes);
			local = decoder.decode(localBytes);
			remote = decoder.decode(remoteResult.plaintext);
		} catch {
			// Unsupported/binary or malformed UTF-8 content uses preservation.
			base = local = remote = "";
		}
		if (base || local || remote || (baseBytes.byteLength === 0 && localBytes.byteLength === 0 && remoteResult.plaintext.byteLength === 0)) {
			const merged = mergeText(base, local, remote);
			if (merged.status === "merged") {
				const mergedBytes = new TextEncoder().encode(merged.text);
				const mergedMtime = entry.local?.mtime ?? Date.now();
				await assertLocalUnchanged(ctx, entry.path, localHash);
				try {
					const { etag } = await ctx.remote.put(entry.path, mergedBytes, {
						ifMatch: remoteResult.etag,
						mtime: mergedMtime,
					});
					if (!(await localStillMatches(ctx, entry.path, localHash))) {
						// Saved again while the merge uploaded. Keep that save: the bucket
						// now has this device's text as read plus the other side's edits,
						// so this device's text as read is the base the next pass merges
						// the newer save against. The manifest stays as it was.
						await ctx.baseCache?.set(entry.path, localBytes);
						ctx.log?.(`${entry.path} changed on this device while its merge uploaded, will merge again next pass`);
						return;
					}
					await ctx.vault.writeFile(entry.path, mergedBytes, mergedMtime);
					const stat = await ctx.vault.stat(entry.path);
					const contentHash = await ctx.hashFn(mergedBytes);
					ctx.manifest.set({ path: entry.path, contentHash, mtime: stat.mtime, size: stat.size, remoteEtag: etag, lastSyncedHash: contentHash });
					await ctx.baseCache?.set(entry.path, mergedBytes);
					return;
				} catch (error) {
					if (!(error instanceof PreconditionFailedError)) throw error;
					const latest = await ctx.remote.get(entry.path);
					await preserveConflict(ctx, entry, localBytes, latest);
					return;
				}
			}
		}
	}

	await preserveConflict(ctx, entry, localBytes, remoteResult);
}

async function preserveConflict(
	ctx: PassContext,
	entry: SyncPlanEntry,
	localBytes: Uint8Array,
	remoteResult: { plaintext: Uint8Array; etag: string; contentHash: string; mtime?: number }
): Promise<void> {
	await assertLocalUnchanged(ctx, entry.path, await ctx.hashFn(localBytes));
	const resolution = resolveConflict(entry, ctx.deviceName);
	// The remote object remains canonical. Preserve the local divergent content
	// at a collision-proof path, then replace the local original with remote's.
	const copy = await allocateConflictCopy(ctx, resolution.conflictCopyPath, localBytes);
	if (!copy.reused) {
		await ctx.vault.writeFile(copy.path, localBytes, entry.local?.mtime);
		ctx.conflictCopies.push({ path: entry.path, copyPath: copy.path });
		ctx.log?.(`Conflict on ${entry.path}: kept the bucket's version, this device's version is now ${copy.path}`);
	}
	await ctx.vault.writeFile(entry.path, remoteResult.plaintext, remoteResult.mtime);
	// Real mtime the vault just assigned — see applyDownloadRemote's comment
	// and BACKLOG.md #8.
	const stat = await ctx.vault.stat(entry.path);

	ctx.manifest.set({
		path: entry.path,
		contentHash: remoteResult.contentHash,
		mtime: stat.mtime,
		size: stat.size,
		remoteEtag: remoteResult.etag,
		lastSyncedHash: remoteResult.contentHash,
	});
	await ctx.baseCache?.set(entry.path, remoteResult.plaintext);

	// The conflict-copy file is intentionally left untracked in the manifest:
	// the next sync pass will see it as a brand-new local file and upload it,
	// no special-casing needed.
}

async function allocateConflictCopy(
	ctx: SyncEngineContext,
	basePath: string,
	content: Uint8Array
): Promise<{ path: string; reused: boolean }> {
	const occupied = new Set((await ctx.vault.listFiles()).map((file) => file.path));

	for (let suffix = 1; suffix <= 10_000; suffix++) {
		const candidate = suffix === 1 ? basePath : appendNumericSuffix(basePath, suffix);
		if (!occupied.has(candidate)) return { path: candidate, reused: false };

		const existing = await ctx.vault.readFile(candidate);
		if (bytesEqual(existing, content)) return { path: candidate, reused: true };
	}

	throw new Error(`Unable to allocate a unique conflict-copy path for ${basePath}`);
}

function appendNumericSuffix(path: string, suffix: number): string {
	const lastDot = path.lastIndexOf(".");
	const lastSlash = path.lastIndexOf("/");
	if (lastDot > lastSlash + 1) return `${path.slice(0, lastDot)} ${suffix}${path.slice(lastDot)}`;
	return `${path} ${suffix}`;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.byteLength !== b.byteLength) return false;
	for (let i = 0; i < a.byteLength; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

async function applyDeleteLocal(ctx: SyncEngineContext, entry: SyncPlanEntry): Promise<void> {
	await assertLocalUnchanged(ctx, entry.path, entry.local?.contentHash);
	await ctx.vault.deleteFile(entry.path);
	ctx.manifest.delete(entry.path);
	ctx.baseCache?.delete(entry.path);
}

async function applyDeleteRemote(ctx: SyncEngineContext, entry: SyncPlanEntry): Promise<void> {
	// Same reasoning as applyUploadLocal: condition on the freshly-observed
	// remote etag, not a potentially stale/corrupted cached manifest value.
	await ctx.remote.delete(entry.path, entry.remote?.etag);
	ctx.manifest.delete(entry.path);
	ctx.baseCache?.delete(entry.path);
}

/** Whether the local file still has `expectedHash` (undefined: still absent). */
async function localStillMatches(ctx: SyncEngineContext, path: string, expectedHash: string | undefined): Promise<boolean> {
	let bytes: Uint8Array;
	try {
		bytes = await ctx.vault.readFile(path);
	} catch {
		return expectedHash === undefined;
	}
	if (expectedHash === undefined) return false;
	return (await ctx.hashFn(bytes)) === expectedHash;
}

/**
 * Checked right before the pass writes or deletes a local file, after any
 * network call: the user may have saved meanwhile, and that save must not be
 * overwritten. Throws {@link LocalChangedError} so the entry waits for the
 * next pass.
 */
async function assertLocalUnchanged(ctx: SyncEngineContext, path: string, expectedHash: string | undefined): Promise<void> {
	if (!(await localStillMatches(ctx, path, expectedHash))) throw new LocalChangedError(path);
}
