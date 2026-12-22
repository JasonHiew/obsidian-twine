import { describe, expect, it, vi } from "vitest";
import { SyncManifest } from "../src/sync/manifest";
import { runSyncPass, SyncEngineContext } from "../src/sync/sync-engine";
import { sha256Hex } from "../src/util/hash";
import { RemoteAdapter } from "../src/sync/adapters";
import { InMemoryRemote, InMemoryVault } from "./mock-adapters";
import { BaseContentCache } from "../src/sync/base-cache";
import { PreconditionFailedError } from "../src/store/s3-client";

function makeCtx(
	vault: InMemoryVault,
	remote: RemoteAdapter,
	manifest: SyncManifest,
	deviceName: string,
	baseCache?: BaseContentCache
): SyncEngineContext {
	return {
		vault,
		remote,
		manifest,
		deviceName,
		hashFn: sha256Hex,
		persistManifest: async () => {},
		baseCache,
	};
}

async function makeCache(): Promise<BaseContentCache> {
	const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
	return new BaseContentCache(key as CryptoKey);
}

describe("conservative text merge integration", () => {
	it("merges non-overlapping edits without a conflict copy", async () => {
		const remote = new InMemoryRemote(); const vault = new InMemoryVault(); const manifest = new SyncManifest(); const cache = await makeCache();
		vault.seed("note.md", "a\nb\nc\nd\n", 1); await runSyncPass(makeCtx(vault, remote, manifest, "a", cache));
		expect(new TextDecoder().decode((await cache.get("note.md"))!)).toBe("a\nb\nc\nd\n");
		await remote.seed("note.md", "a\nb\nC\nd\n", new Date(2_000_000).toISOString()); vault.seed("note.md", "A\nb\nc\nd\n", 3);
		await runSyncPass(makeCtx(vault, remote, manifest, "a", cache));
		expect(vault.readText("note.md")).toBe("A\nb\nC\nd\n"); expect(vault.allPaths()).toEqual(["note.md"]); expect(remote.readText("note.md")).toBe("A\nb\nC\nd\n");
		expect(new TextDecoder().decode((await cache.get("note.md"))!)).toBe("A\nb\nC\nd\n");
	});

	it("preserves overlapping edits and missing/binary bases", async () => {
		for (const [base, local, remoteText] of [["a\n", "L\n", "R\n"], ["base", "local", "remote"]]) {
			const remote = new InMemoryRemote(); const vault = new InMemoryVault(); const manifest = new SyncManifest(); const cache = await makeCache();
			vault.seed("note.md", base, 1); await runSyncPass(makeCtx(vault, remote, manifest, "a", cache)); vault.seed("note.md", local, 2); await remote.seed("note.md", remoteText, new Date(2_000_000).toISOString());
			await runSyncPass(makeCtx(vault, remote, manifest, "a", cache)); expect(vault.allPaths().some((p) => p.includes("conflicted copy"))).toBe(true);
		}
		const remote = new InMemoryRemote(); const vault = new InMemoryVault(); const manifest = new SyncManifest(); const cache = await makeCache();
		vault.seed("bin.md", "base", 1); await runSyncPass(makeCtx(vault, remote, manifest, "a", cache)); vault.seed("bin.md", "local", 2); await remote.seed("bin.md", "remote", new Date(2_000_000).toISOString()); await cache.set("bin.md", new Uint8Array([255, 0]));
		await runSyncPass(makeCtx(vault, remote, manifest, "a", cache)); expect(vault.allPaths().some((p) => p.includes("conflicted copy"))).toBe(true);
	});

	it("falls back when the base is missing or current text is oversized", async () => {
		const remote = new InMemoryRemote(); const vault = new InMemoryVault(); const manifest = new SyncManifest(); const cache = await makeCache();
		vault.seed("note.md", "base", 1); await runSyncPass(makeCtx(vault, remote, manifest, "a")); vault.seed("note.md", "local", 2); await remote.seed("note.md", "remote", new Date(2_000_000).toISOString());
		await runSyncPass(makeCtx(vault, remote, manifest, "a", cache)); expect(vault.allPaths().some((p) => p.includes("conflicted copy"))).toBe(true);
		const big = Array.from({ length: 40000 }, (_, i) => `line-${i}`).join("\n") + "\n"; const remote2 = new InMemoryRemote(); const vault2 = new InMemoryVault(); const manifest2 = new SyncManifest(); const cache2 = await makeCache();
		vault2.seed("big.md", big, 1); await runSyncPass(makeCtx(vault2, remote2, manifest2, "a", cache2)); vault2.seed("big.md", big + "l", 2); await remote2.seed("big.md", big + "r", new Date(2_000_000).toISOString());
		await runSyncPass(makeCtx(vault2, remote2, manifest2, "a", cache2)); expect(vault2.allPaths().some((p) => p.includes("conflicted copy"))).toBe(true);
	});

	it("refreshes and removes cache entries across download and deletion", async () => {
		const remote = new InMemoryRemote(); const vault = new InMemoryVault(); const manifest = new SyncManifest(); const cache = await makeCache();
		await remote.seed("note.md", "remote", new Date().toISOString()); await runSyncPass(makeCtx(vault, remote, manifest, "a", cache));
		expect(new TextDecoder().decode((await cache.get("note.md"))!)).toBe("remote");
		await vault.deleteFile("note.md"); await runSyncPass(makeCtx(vault, remote, manifest, "a", cache));
		expect(await cache.get("note.md")).toBeUndefined();
	});
	it("falls back for malformed current-side UTF-8", async () => {
		const remote = new InMemoryRemote(); const vault = new InMemoryVault(); const manifest = new SyncManifest(); const cache = await makeCache();
		vault.seed("bad.md", "base", 1); await runSyncPass(makeCtx(vault, remote, manifest, "a", cache));
		await vault.writeFile("bad.md", new Uint8Array([0xff, 0x00]), 2); await remote.seed("bad.md", "remote edit", new Date(2_000_000).toISOString());
		await runSyncPass(makeCtx(vault, remote, manifest, "a", cache)); expect(vault.allPaths().some((p) => p.includes("conflicted copy"))).toBe(true);
	});

	it("preserves both edits when merged conditional write races", async () => {
		const remote = new InMemoryRemote(); const vault = new InMemoryVault(); const manifest = new SyncManifest(); const cache = await makeCache();
		vault.seed("note.md", "a\nb\n", 1); await runSyncPass(makeCtx(vault, remote, manifest, "a", cache)); vault.seed("note.md", "A\nb\n", 2);
		await remote.seed("note.md", "a\nB\n", new Date(2_000_000).toISOString()); vault.seed("note.md", "A\nb\n", 3);
		const racing: RemoteAdapter = { list: () => remote.list(), get: (p) => remote.get(p), delete: (p, e) => remote.delete(p, e), put: async () => { throw new PreconditionFailedError(); } };
		await runSyncPass(makeCtx(vault, racing, manifest, "a", cache)); expect(vault.allPaths().some((p) => p.includes("conflicted copy"))).toBe(true);
	});
});

describe("offline divergence on both sides", () => {
	it("preserves both versions as canonical + conflict-copy, no data loss", async () => {
		const remote = new InMemoryRemote();

		// Device A and B both start from the same synced baseline.
		const vaultA = new InMemoryVault();
		const manifestA = new SyncManifest();
		vaultA.seed("note.md", "original", 1);
		await runSyncPass(makeCtx(vaultA, remote, manifestA, "device-a"));

		const vaultB = new InMemoryVault();
		const manifestB = new SyncManifest();
		vaultB.seed("note.md", "original", 1);
		await runSyncPass(makeCtx(vaultB, remote, manifestB, "device-b"));

		// Now both devices go offline and edit the same file independently.
		vaultA.seed("note.md", "edited by A", 10);
		vaultB.seed("note.md", "edited by B", 20);

		// A comes back online first, syncs cleanly (no conflict yet — remote unchanged from A's perspective).
		await runSyncPass(makeCtx(vaultA, remote, manifestA, "device-a"));
		expect(remote.readText("note.md")).toBe("edited by A");

		// B comes back online: remote changed (A's edit) AND B has a local edit -> conflict.
		const result = await runSyncPass(makeCtx(vaultB, remote, manifestB, "device-b"));
		expect(result.errors).toHaveLength(0);

		// Both edits must survive somewhere in B's vault; nothing is silently discarded.
		const bContents = vaultB.allPaths().map((p) => vaultB.readText(p));
		expect(bContents).toContain("edited by A");
		expect(bContents).toContain("edited by B");

		// Exactly one conflict-copy file was created (the loser), alongside the canonical note.md.
		const conflictCopies = vaultB.allPaths().filter((p) => p.includes("conflicted copy"));
		expect(conflictCopies).toHaveLength(1);
	});

	it("preserves repeated conflicts without overwriting or duplicating copies", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-10T12:34:56.789Z"));

		try {
			const remote = new InMemoryRemote();
			const vault = new InMemoryVault();
			const manifest = new SyncManifest();

			vault.seed("note.md", "base", 1);
			await runSyncPass(makeCtx(vault, remote, manifest, "device-a"));

			const localOneHash = await sha256Hex(new TextEncoder().encode("local-one"));
			const occupiedCandidate =
				`note (conflicted copy device-a 2026-07-10 123456.789 ${localOneHash.slice(0, 8)}).md`;
			vault.seed(occupiedCandidate, "unrelated existing content", 2);

			await remote.seed("note.md", "remote-one", new Date(2_000_000).toISOString());
			vault.seed("note.md", "local-one", 3_000_000);
			await runSyncPass(makeCtx(vault, remote, manifest, "device-a"));

			const firstCopies = vault.allPaths().filter((path) => path.includes("conflicted copy"));
			expect(firstCopies).toHaveLength(2);
			expect(vault.readText(occupiedCandidate)).toBe("unrelated existing content");
			expect(firstCopies.map((path) => vault.readText(path))).toEqual(
				expect.arrayContaining(["unrelated existing content", "local-one"])
			);

			// Repeating the same losing content must reuse the first copy.
			await remote.seed("note.md", "remote-two", new Date(4_000_000).toISOString());
			vault.seed("note.md", "local-one", 5_000_000);
			await runSyncPass(makeCtx(vault, remote, manifest, "device-a"));

			const duplicateCopies = vault.allPaths().filter((path) => path.includes("conflicted copy"));
			expect(duplicateCopies).toHaveLength(2);
			expect(duplicateCopies.map((path) => vault.readText(path))).toEqual(
				expect.arrayContaining(["unrelated existing content", "local-one"])
			);

			// A distinct losing edit at the same timestamp needs its own path.
			await remote.seed("note.md", "remote-three", new Date(6_000_000).toISOString());
			vault.seed("note.md", "local-two", 7_000_000);
			await runSyncPass(makeCtx(vault, remote, manifest, "device-a"));

			const allCopies = vault.allPaths().filter((path) => path.includes("conflicted copy"));
			expect(allCopies).toHaveLength(3);
			expect(allCopies.map((path) => vault.readText(path))).toEqual(
				expect.arrayContaining(["unrelated existing content", "local-one", "local-two"])
			);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("rename-vs-edit", () => {
	it("keeps the remote edit instead of silently deleting it when a local rename races it", async () => {
		const remote = new InMemoryRemote();

		const vaultA = new InMemoryVault();
		const manifestA = new SyncManifest();
		vaultA.seed("note.md", "original", 1);
		await runSyncPass(makeCtx(vaultA, remote, manifestA, "device-a"));

		const vaultB = new InMemoryVault();
		const manifestB = new SyncManifest();
		vaultB.seed("note.md", "original", 1);
		await runSyncPass(makeCtx(vaultB, remote, manifestB, "device-b"));

		// Device B edits note.md remotely and syncs.
		vaultB.seed("note.md", "edited by B", 10);
		await runSyncPass(makeCtx(vaultB, remote, manifestB, "device-b"));

		// Meanwhile, offline, device A "renames" note.md -> note-renamed.md
		// (modeled as our vault/change-detector sees it: a delete + a new file).
		await vaultA.deleteFile("note.md");
		vaultA.seed("note-renamed.md", "original", 20);

		const result = await runSyncPass(makeCtx(vaultA, remote, manifestA, "device-a"));
		expect(result.errors).toHaveLength(0);

		// B's edit is NOT silently destroyed by A's rename-as-delete: it's restored locally.
		expect(vaultA.has("note.md")).toBe(true);
		expect(vaultA.readText("note.md")).toBe("edited by B");
		// The renamed file still uploads as a new, independent file.
		expect(vaultA.has("note-renamed.md")).toBe(true);
		expect(remote.has("note-renamed.md")).toBe(true);

		// Known limitation (documented in the plan): this does not achieve true
		// rename semantics — it produces two files instead of one renamed file.
		// That's an accepted trade-off; the safety property that matters is that
		// B's edit survives instead of vanishing.
	});
});

describe("delete-vs-edit", () => {
	it("restores a file locally when the remote edited it after local deletion", async () => {
		const remote = new InMemoryRemote();

		const vaultA = new InMemoryVault();
		const manifestA = new SyncManifest();
		vaultA.seed("note.md", "original", 1);
		await runSyncPass(makeCtx(vaultA, remote, manifestA, "device-a"));

		const vaultB = new InMemoryVault();
		const manifestB = new SyncManifest();
		vaultB.seed("note.md", "original", 1);
		await runSyncPass(makeCtx(vaultB, remote, manifestB, "device-b"));

		// A deletes locally (offline).
		await vaultA.deleteFile("note.md");

		// B edits and syncs first.
		vaultB.seed("note.md", "edited by B", 10);
		await runSyncPass(makeCtx(vaultB, remote, manifestB, "device-b"));

		// A comes back online and syncs: the edit wins over the deletion.
		const result = await runSyncPass(makeCtx(vaultA, remote, manifestA, "device-a"));
		expect(result.errors).toHaveLength(0);
		expect(vaultA.has("note.md")).toBe(true);
		expect(vaultA.readText("note.md")).toBe("edited by B");
	});
});

describe("mid-sync partial failure", () => {
	it("keeps progress already made on other files when one file's transfer fails", async () => {
		const remote = new InMemoryRemote();
		const vault = new InMemoryVault();
		const manifest = new SyncManifest();

		vault.seed("good.md", "fine", 1);
		vault.seed("bad.md", "will fail", 2);

		// Wrap the remote so puts to "bad.md" fail with a generic (non-412) error,
		// simulating e.g. a dropped connection mid-pass.
		const flakyRemote: RemoteAdapter = {
			list: () => remote.list(),
			get: (path) => remote.get(path),
			delete: (path, ifMatch) => remote.delete(path, ifMatch),
			put: (path, plaintext, options) => {
				if (path === "bad.md") throw new Error("simulated network failure");
				return remote.put(path, plaintext, options);
			},
		};

		const result = await runSyncPass(makeCtx(vault, flakyRemote, manifest, "device-a"));

		expect(result.errors).toHaveLength(1);
		expect(result.errors[0].path).toBe("bad.md");

		// good.md's progress must survive even though bad.md failed in the same pass.
		expect(remote.has("good.md")).toBe(true);
		expect(manifest.get("good.md")).toBeDefined();
		expect(manifest.get("bad.md")).toBeUndefined();

		// A later pass (after the transient failure clears) picks bad.md back up.
		const secondResult = await runSyncPass(makeCtx(vault, remote, manifest, "device-a"));
		expect(secondResult.errors).toHaveLength(0);
		expect(remote.has("bad.md")).toBe(true);
	});
});

describe("case-insensitive filesystem collisions (known limitation)", () => {
	it("documents that differently-cased paths are NOT unified across devices", async () => {
		// This test intentionally documents a known gap rather than asserting
		// correct behavior — see plan "Known Risks". Our path handling treats
		// "Note.md" and "note.md" as distinct paths (exact string match), but a
		// real case-insensitive filesystem (default on macOS/Windows) would
		// collapse them into one physical file. If device A creates "Note.md"
		// and device B independently creates "note.md" before ever syncing,
		// both currently sync as two separate remote objects — on a
		// case-insensitive local filesystem, downloading the second one would
		// silently overwrite the first with no conflict ever detected, because
		// our change-detector never sees them as the same path.
		const remote = new InMemoryRemote();

		const vaultA = new InMemoryVault();
		const manifestA = new SyncManifest();
		vaultA.seed("Note.md", "from A", 1);
		await runSyncPass(makeCtx(vaultA, remote, manifestA, "device-a"));

		const vaultB = new InMemoryVault();
		const manifestB = new SyncManifest();
		vaultB.seed("note.md", "from B", 1);
		await runSyncPass(makeCtx(vaultB, remote, manifestB, "device-b"));

		// Both objects exist independently in the remote — no conflict was ever
		// detected, because the engine has no case-folding awareness.
		expect(remote.has("Note.md")).toBe(true);
		expect(remote.has("note.md")).toBe(true);

		// This is the gap: a real case-insensitive OS would have collapsed these
		// into one file long before sync ever ran, and whichever download landed
		// last would silently clobber the other with zero conflict signal.
	});
});

describe("stale or corrupted cached remoteEtag self-heals", () => {
	it("uploads successfully by conditioning on the freshly-observed remote etag, not a stale manifest one", async () => {
		// Regression test for a live bug found 2026-07-09: applyUploadLocal used
		// to condition its If-Match on manifestEntry.remoteEtag (the LAST
		// successfully-synced value) instead of entry.remote.etag (what
		// classify() just observed THIS pass). When the cached value went bad
		// for any reason — here simulated directly, but it happened for real via
		// an ETag-header encoding bug — every retry kept failing against the
		// same wrong condition forever, with no way to self-heal.
		const remote = new InMemoryRemote();
		const vault = new InMemoryVault();
		const manifest = new SyncManifest();

		vault.seed("note.md", "original", 1);
		await runSyncPass(makeCtx(vault, remote, manifest, "device-a"));

		const goodEntry = manifest.get("note.md")!;
		manifest.set({ ...goodEntry, remoteEtag: "totally-corrupted-etag-value" });

		vault.seed("note.md", "edited after corruption", 10);
		const result = await runSyncPass(makeCtx(vault, remote, manifest, "device-a"));

		expect(result.errors).toHaveLength(0);
		expect(remote.readText("note.md")).toBe("edited after corruption");
		expect(manifest.get("note.md")?.remoteEtag).not.toBe("totally-corrupted-etag-value");
	});
});

describe("mtime bookkeeping after a download (BACKLOG.md #8)", () => {
	it("does not re-read a downloaded file on the very next pass if nothing changed", async () => {
		const remote = new InMemoryRemote();
		await remote.seed("note.md", "content from remote", new Date().toISOString(), 1_234_567);

		const vault = new InMemoryVault();
		const manifest = new SyncManifest();

		// First pass: file exists only on remote -> downloadRemote.
		const firstResult = await runSyncPass(makeCtx(vault, remote, manifest, "device-a"));
		expect(firstResult.errors).toHaveLength(0);
		expect(vault.readText("note.md")).toBe("content from remote");

		// If applyDownloadRemote recorded a wrong mtime (e.g. Date.now() instead
		// of what the vault actually assigned), this next pass's cheap
		// mtime/size check would miss, forcing computeLocalStates() to call
		// readFile() again even though nothing changed.
		const readsBefore = vault.readCounts.get("note.md") ?? 0;
		const secondResult = await runSyncPass(makeCtx(vault, remote, manifest, "device-a"));
		expect(secondResult.errors).toHaveLength(0);
		expect(vault.readCounts.get("note.md") ?? 0).toBe(readsBefore);
	});

	it("does not re-read the canonical file after a conflict resolves in favor of remote", async () => {
		const remote = new InMemoryRemote();
		const vaultA = new InMemoryVault();
		const manifestA = new SyncManifest();
		vaultA.seed("note.md", "original", 1);
		await runSyncPass(makeCtx(vaultA, remote, manifestA, "device-a"));

		const vaultB = new InMemoryVault();
		const manifestB = new SyncManifest();
		vaultB.seed("note.md", "original", 1);
		await runSyncPass(makeCtx(vaultB, remote, manifestB, "device-b"));

		// B edits and syncs, becoming the new remote canonical content.
		vaultB.seed("note.md", "edited by B", 10);
		await runSyncPass(makeCtx(vaultB, remote, manifestB, "device-b"));

		// A also edits offline, then syncs -> conflict. resolveConflict() picks
		// the winner by comparing local mtime to remote's server-side
		// LastModified (see conflict.ts); InMemoryRemote's clock is seeded far
		// above InMemoryVault's, so remote deterministically wins here — this
		// test needs a "remote wins" case, not a specific device-name tie-break.
		vaultA.seed("note.md", "edited by A", 20);
		const result = await runSyncPass(makeCtx(vaultA, remote, manifestA, "device-a"));
		expect(result.errors).toHaveLength(0);
		// Sanity: remote content actually won at the canonical path.
		expect(vaultA.readText("note.md")).toBe("edited by B");

		const readsBefore = vaultA.readCounts.get("note.md") ?? 0;
		const nextResult = await runSyncPass(makeCtx(vaultA, remote, manifestA, "device-a"));
		expect(nextResult.errors).toHaveLength(0);
		expect(vaultA.readCounts.get("note.md") ?? 0).toBe(readsBefore);
	});
});

describe("conflict keeps the remote version canonical", () => {
	it("preserves local content as a conflict-copy without changing the remote object", async () => {
		const remote = new InMemoryRemote();

		const vaultA = new InMemoryVault();
		const manifestA = new SyncManifest();
		vaultA.seed("note.md", "original", 1);
		await runSyncPass(makeCtx(vaultA, remote, manifestA, "device-a"));

		const vaultB = new InMemoryVault();
		const manifestB = new SyncManifest();
		vaultB.seed("note.md", "original", 1);
		await runSyncPass(makeCtx(vaultB, remote, manifestB, "device-b"));

		// B edits and syncs -> becomes the new remote content (with a normal,
		// small InMemoryRemote clock-derived LastModified).
		vaultB.seed("note.md", "edited by B", 10);
		await runSyncPass(makeCtx(vaultB, remote, manifestB, "device-b"));

		// A edits offline with a local mtime deliberately far in the future of
		// anything InMemoryRemote's clock will produce. The remote object remains
		// canonical because filesystem and server upload times are incomparable.
		vaultA.seed("note.md", "edited by A", 999_999_999_999);
		const result = await runSyncPass(makeCtx(vaultA, remote, manifestA, "device-a"));
		expect(result.errors).toHaveLength(0);

		// B's content remains canonical at the original path...
		expect(vaultA.readText("note.md")).toBe("edited by B");
		expect(remote.readText("note.md")).toBe("edited by B");

		// ...and A's content survives as a conflict-copy, not discarded.
		const conflictCopyPaths = vaultA.allPaths().filter((p) => p.includes("conflicted copy"));
		expect(conflictCopyPaths).toHaveLength(1);
		expect(vaultA.readText(conflictCopyPaths[0])).toBe("edited by A");

		// Manifest reflects remote's content as the freshly-synced state.
		const entry = manifestA.get("note.md");
		expect(entry?.lastSyncedHash).toBeDefined();
		expect(entry?.mtime).toBe((await vaultA.stat("note.md")).mtime);
	});
});

describe("conflict copy reporting", () => {
	it("names the note and its new conflicted copy in the pass result", async () => {
		const remote = new InMemoryRemote(); const vault = new InMemoryVault(); const manifest = new SyncManifest();
		vault.seed("Daily/note.md", "base\n", 1);
		await runSyncPass(makeCtx(vault, remote, manifest, "iphone"));
		vault.seed("Daily/note.md", "phone edit\n", 2);
		await remote.seed("Daily/note.md", "laptop edit\n", new Date(2_000_000).toISOString());
		const log = vi.fn();
		const result = await runSyncPass({ ...makeCtx(vault, remote, manifest, "iphone"), log });
		expect(result.conflictCopies).toHaveLength(1);
		const [conflict] = result.conflictCopies;
		expect(conflict.path).toBe("Daily/note.md");
		expect(conflict.copyPath).toMatch(/^Daily\/note \(conflicted copy iphone .*\)\.md$/);
		expect(vault.readText(conflict.copyPath)).toBe("phone edit\n");
		expect(log).toHaveBeenCalledWith(expect.stringContaining(conflict.copyPath));
	});

	it("reports nothing when the edits merge", async () => {
		const remote = new InMemoryRemote(); const vault = new InMemoryVault(); const manifest = new SyncManifest(); const cache = await makeCache();
		vault.seed("note.md", "a\nb\nc\nd\n", 1); await runSyncPass(makeCtx(vault, remote, manifest, "a", cache));
		await remote.seed("note.md", "a\nb\nC\nd\n", new Date(2_000_000).toISOString()); vault.seed("note.md", "A\nb\nc\nd\n", 3);
		const result = await runSyncPass(makeCtx(vault, remote, manifest, "a", cache));
		expect(result.conflictCopies).toEqual([]);
	});
});

describe("saves landing mid-pass (typing while a pass runs)", () => {
	async function setup() {
		const remote = new InMemoryRemote(); const vault = new InMemoryVault(); const manifest = new SyncManifest(); const cache = await makeCache();
		const ctx = () => makeCtx(vault, remote, manifest, "iphone", cache);
		vault.seed("n.md", "one\ntwo\nthree\n", 1);
		await runSyncPass(ctx());
		return { remote, vault, manifest, ctx };
	}

	it("doesn't conflict with its own upload when the editor saved between hashing and uploading", async () => {
		const { remote, vault, ctx } = await setup();
		vault.seed("n.md", "one\ntwo Can you\nthree\n", 2);
		const read = vault.readFile.bind(vault); let reads = 0;
		vault.readFile = async (p: string) => { if (++reads === 2) vault.seed("n.md", "one\ntwo Can you see \nthree\n", 3); return read(p); };
		await runSyncPass(ctx());
		vault.readFile = read;
		expect(remote.readText("n.md")).toBe("one\ntwo Can you see \nthree\n");

		vault.seed("n.md", "one\ntwo Can you see this?\nthree\n", 4);
		const next = await runSyncPass(ctx());
		expect(next.plan.map((e) => e.action)).toEqual(["uploadLocal"]);
		expect(next.conflictCopies).toEqual([]);
		expect(remote.readText("n.md")).toBe("one\ntwo Can you see this?\nthree\n");
		expect(vault.allPaths()).toEqual(["n.md"]);
	});

	it("records the uploaded text after a save mid-upload, so an unchanged file is a noop next", async () => {
		const { vault, ctx } = await setup();
		vault.seed("n.md", "one\ntwo!\nthree\n", 2);
		const read = vault.readFile.bind(vault); let reads = 0;
		vault.readFile = async (p: string) => { if (++reads === 2) vault.seed("n.md", "one\ntwo!!\nthree\n", 3); return read(p); };
		await runSyncPass(ctx());
		vault.readFile = read;
		const next = await runSyncPass(ctx());
		expect(next.plan.map((e) => e.action)).toEqual(["noop"]);
	});

	it("doesn't overwrite a save that lands while a download is in flight, and merges it next pass", async () => {
		const { remote, vault, ctx } = await setup();
		await remote.seed("n.md", "ONE\ntwo\nthree\n", new Date(2_000_000).toISOString());
		const get = remote.get.bind(remote);
		remote.get = async (p: string) => { const r = await get(p); vault.seed("n.md", "one\ntwo\nthree typed\n", 5); return r; };
		const first = await runSyncPass(ctx());
		remote.get = get;
		expect(first.errors).toEqual([]);
		expect(vault.readText("n.md")).toBe("one\ntwo\nthree typed\n");

		const next = await runSyncPass(ctx());
		expect(next.conflictCopies).toEqual([]);
		expect(vault.readText("n.md")).toBe("ONE\ntwo\nthree typed\n");
		expect(remote.readText("n.md")).toBe("ONE\ntwo\nthree typed\n");
	});

	it("keeps a save that lands while a merge uploads, and merges it next pass", async () => {
		const { remote, vault, ctx } = await setup();
		await remote.seed("n.md", "ONE\ntwo\nthree\n", new Date(2_000_000).toISOString());
		vault.seed("n.md", "one\ntwo\nthree typed\n", 3);
		const put = remote.put.bind(remote);
		remote.put = async (...args: Parameters<typeof put>) => { const r = await put(...args); vault.seed("n.md", "one\ntwo\nthree typed more\n", 6); return r; };
		const first = await runSyncPass(ctx());
		remote.put = put;
		expect(first.conflictCopies).toEqual([]);
		expect(vault.readText("n.md")).toBe("one\ntwo\nthree typed more\n");
		expect(remote.readText("n.md")).toBe("ONE\ntwo\nthree typed\n");

		const next = await runSyncPass(ctx());
		expect(next.conflictCopies).toEqual([]);
		expect(vault.readText("n.md")).toBe("ONE\ntwo\nthree typed more\n");
		expect(remote.readText("n.md")).toBe("ONE\ntwo\nthree typed more\n");
	});

	it("doesn't write a conflicted copy over a save that landed after it read the file", async () => {
		const { remote, vault, ctx } = await setup();
		await remote.seed("n.md", "one\nREMOTE\nthree\n", new Date(2_000_000).toISOString());
		vault.seed("n.md", "one\nlocal\nthree\n", 3);
		// Read 1 hashes the file for the plan, read 2 is the conflict's; the save lands right after it.
		const read = vault.readFile.bind(vault); let reads = 0;
		vault.readFile = async (p: string) => { const r = await read(p); if (++reads === 2) vault.seed("n.md", "one\nlocal more\nthree\n", 7); return r; };
		const first = await runSyncPass({ ...ctx(), baseCache: undefined });
		vault.readFile = read;
		expect(first.conflictCopies).toEqual([]);
		expect(vault.readText("n.md")).toBe("one\nlocal more\nthree\n");
	});
});

describe("mtime preservation in sync passes", () => {
	it("uploads the local file mtime and keeps conditional headers", async () => {
		const remote = new InMemoryRemote();
		const vault = new InMemoryVault();
		const manifest = new SyncManifest();
		const puts: { path: string; options?: Record<string, unknown> }[] = [];
		const spyRemote: RemoteAdapter = {
			list: () => remote.list(),
			get: (path) => remote.get(path),
			delete: (path, ifMatch) => remote.delete(path, ifMatch),
			put: async (path, data, options) => {
				puts.push({ path, options: options as Record<string, unknown> });
				return remote.put(path, data, options);
			},
		};

		vault.seed("note.md", "first", 111_222);
		await runSyncPass(makeCtx(vault, spyRemote, manifest, "a"));
		expect(puts).toHaveLength(1);
		expect(puts[0].options).toMatchObject({ ifNoneMatch: "*", mtime: 111_222 });
		expect((await remote.get("note.md")).mtime).toBe(111_222);

		const etagBeforeSecondPut = (await remote.list())[0].etag;
		vault.seed("note.md", "second", 333_444);
		await runSyncPass(makeCtx(vault, spyRemote, manifest, "a"));
		expect(puts).toHaveLength(2);
		expect(puts[1].options).toEqual({ ifMatch: etagBeforeSecondPut, mtime: 333_444 });
		expect((await remote.get("note.md")).mtime).toBe(333_444);
	});

	it("applies the remote mtime when downloading", async () => {
		const remote = new InMemoryRemote();
		const remoteMtime = 1_650_000_000_000;
		await remote.seed("note.md", "content from remote", new Date(1_000_000).toISOString(), remoteMtime);
		const vault = new InMemoryVault();
		const manifest = new SyncManifest();
		const writes: (number | undefined)[] = [];
		const originalWrite = vault.writeFile.bind(vault);
		vault.writeFile = async (path, data, mtime) => {
			writes.push(mtime);
			return originalWrite(path, data, mtime);
		};

		const result = await runSyncPass(makeCtx(vault, remote, manifest, "a"));
		expect(result.errors).toEqual([]);
		expect(writes).toEqual([remoteMtime]);
		expect((await vault.stat("note.md")).mtime).toBe(remoteMtime);
		expect(manifest.get("note.md")?.mtime).toBe(remoteMtime);
	});

	it("preserves remote and local mtimes in conflict resolution", async () => {
		const remote = new InMemoryRemote();
		const remoteMtime = 7_000_000;
		await remote.seed("note.md", "remote version", new Date(1_000_000).toISOString(), remoteMtime);
		const vault = new InMemoryVault();
		const localMtime = 123_456;
		vault.seed("note.md", "local version", localMtime);
		const manifest = new SyncManifest();

		const result = await runSyncPass(makeCtx(vault, remote, manifest, "a"));
		expect(result.errors).toEqual([]);
		expect(result.conflictCopies).toHaveLength(1);
		expect(vault.readText("note.md")).toBe("remote version");
		expect((await vault.stat("note.md")).mtime).toBe(remoteMtime);
		expect((await vault.stat(result.conflictCopies[0].copyPath)).mtime).toBe(localMtime);
		expect((await remote.get("note.md")).mtime).toBe(remoteMtime);
	});

	it("uses the winning side's mtime for line-ending-only conflicts", async () => {
		// Remote LF wins over local CRLF: local file gets the remote mtime.
		const remoteA = new InMemoryRemote();
		await remoteA.seed("n.md", "one\ntwo\n", new Date(1_000_000).toISOString(), 700_000);
		const vaultA = new InMemoryVault();
		vaultA.seed("n.md", "one\r\ntwo\r\n", 100);
		await runSyncPass(makeCtx(vaultA, remoteA, new SyncManifest(), "a"));
		expect((await vaultA.stat("n.md")).mtime).toBe(700_000);

		// Local LF wins over remote CRLF: uploaded object gets the local mtime.
		const remoteB = new InMemoryRemote();
		await remoteB.seed("l.md", "one\r\ntwo\r\n", new Date(1_000_000).toISOString(), 700_000);
		const vaultB = new InMemoryVault();
		vaultB.seed("l.md", "one\ntwo\n", 300_000);
		await runSyncPass(makeCtx(vaultB, remoteB, new SyncManifest(), "a"));
		expect((await remoteB.get("l.md")).mtime).toBe(300_000);
	});

	it("uploads and writes merged content with local mtime", async () => {
		const remote = new InMemoryRemote();
		const vault = new InMemoryVault();
		const manifest = new SyncManifest();
		const cache = await makeCache();

		vault.seed("note.md", "a\nb\nc\nd\n", 100);
		await runSyncPass(makeCtx(vault, remote, manifest, "a", cache));
		await remote.seed("note.md", "a\nb\nC\nd\n", new Date(2_000_000).toISOString(), 200_000);
		vault.seed("note.md", "A\nb\nc\nd\n", 300);

		const result = await runSyncPass(makeCtx(vault, remote, manifest, "a", cache));
		expect(result.errors).toEqual([]);
		expect(result.conflictCopies).toEqual([]);
		expect(vault.readText("note.md")).toBe("A\nb\nC\nd\n");
		expect((await remote.get("note.md")).mtime).toBe(300);
		expect((await vault.stat("note.md")).mtime).toBe(300);
	});
});

describe("retroactive local mtime repair on noop entries", () => {
	const content = "already synced";
	const contentBytes = new TextEncoder().encode(content);

	async function seedExistingDevice(remoteMtime: number | undefined, localMtime: number) {
		const remote = new InMemoryRemote();
		const vault = new InMemoryVault();
		const manifest = new SyncManifest();
		await remote.seed("note.md", content, new Date(1_000_000).toISOString(), remoteMtime);
		vault.seed("note.md", content, localMtime);
		const [remoteEntry] = await remote.list();
		const hash = await sha256Hex(contentBytes);
		manifest.set({
			path: "note.md",
			contentHash: hash,
			mtime: localMtime,
			size: contentBytes.byteLength,
			remoteEtag: remoteEntry.etag,
			lastSyncedHash: hash,
		});

		let writes = 0;
		const originalWrite = vault.writeFile.bind(vault);
		vault.writeFile = async (path, data, mtime) => {
			writes++;
			return originalWrite(path, data, mtime);
		};
		return { remote, vault, manifest, getWrites: () => writes };
	}

	it("rewrites the local file with the same bytes and remote mtime, then converges", async () => {
		const remoteMtime = 1_700_000_000_000;
		const { remote, vault, manifest, getWrites } = await seedExistingDevice(remoteMtime, 1_800_000_000_000);
		const log = vi.fn();

		const result = await runSyncPass({ ...makeCtx(vault, remote, manifest, "old-device"), log });
		expect(result.errors).toEqual([]);
		expect(result.conflictCopies).toEqual([]);
		expect(getWrites()).toBe(1);
		expect(vault.readText("note.md")).toBe(content);
		expect((await vault.stat("note.md")).mtime).toBe(remoteMtime);
		expect(manifest.get("note.md")?.mtime).toBe(remoteMtime);
		expect(log).toHaveBeenCalledWith(expect.stringContaining("note.md"));

		const second = await runSyncPass({ ...makeCtx(vault, remote, manifest, "old-device"), log });
		expect(second.errors).toEqual([]);
		expect(second.plan.every((e) => e.action === "noop")).toBe(true);
		expect(getWrites()).toBe(1);
	});

	it("uploads mtime metadata once for an existing object that has none, then converges", async () => {
		const remote = new InMemoryRemote();
		const vault = new InMemoryVault();
		const manifest = new SyncManifest();
		const localMtime = 1_600_000_000_000;
		vault.seed("old.md", content, localMtime);
		await remote.seed("old.md", content, new Date(1_000_000).toISOString());
		const [remoteEntry] = await remote.list();
		const hash = await sha256Hex(contentBytes);
		manifest.set({
			path: "old.md",
			contentHash: hash,
			mtime: localMtime,
			size: contentBytes.byteLength,
			remoteEtag: remoteEntry.etag,
			lastSyncedHash: hash,
		});

		let puts = 0;
		const spyRemote: RemoteAdapter = {
			list: () => remote.list(),
			get: (path) => remote.get(path),
			delete: (path, ifMatch) => remote.delete(path, ifMatch),
			put: async (path, data, options) => {
				puts++;
				return remote.put(path, data, options);
			},
		};
		const log = vi.fn();

		const first = await runSyncPass({ ...makeCtx(vault, spyRemote, manifest, "a"), log });
		expect(first.errors).toEqual([]);
		expect(first.conflictCopies).toEqual([]);
		expect(puts).toBe(1);
		expect((await remote.get("old.md")).mtime).toBe(localMtime);
		expect((await vault.stat("old.md")).mtime).toBe(localMtime);
		expect(manifest.get("old.md")?.mtime).toBe(localMtime);
		expect(log).toHaveBeenCalledWith(expect.stringContaining("modification time metadata"));

		const second = await runSyncPass({ ...makeCtx(vault, spyRemote, manifest, "a"), log });
		expect(second.errors).toEqual([]);
		expect(puts).toBe(1);
	});

	it("uploads mtime metadata instead of touching local files on old objects", async () => {
		const { remote, vault, manifest, getWrites } = await seedExistingDevice(undefined, 1_800_000_000_000);
		const log = vi.fn();

		const result = await runSyncPass({ ...makeCtx(vault, remote, manifest, "old-device"), log });
		expect(result.errors).toEqual([]);
		expect(getWrites()).toBe(0);
		expect((await vault.stat("note.md")).mtime).toBe(1_800_000_000_000);
		expect(log).not.toHaveBeenCalledWith(expect.stringContaining("Restored"));
	});

	/** A phone that synced `count` notes before mtimes were preserved. `keepsOwnMtime`:
	 * the platform ignores the mtime it is asked to set. */
	async function seedMigratingPhone(count: number, keepsOwnMtime = false) {
		const remote = new InMemoryRemote();
		const vault = new InMemoryVault();
		const manifest = new SyncManifest();
		const hash = await sha256Hex(contentBytes);
		for (let i = 0; i < count; i++) {
			await remote.seed(`${i}.md`, content, new Date(1_000_000).toISOString(), 1_700_000_000_000);
			vault.seed(`${i}.md`, content, 1_800_000_000_000);
		}
		for (const { path, etag } of await remote.list()) {
			manifest.set({ path, contentHash: hash, mtime: 1_800_000_000_000, size: contentBytes.byteLength, remoteEtag: etag, lastSyncedHash: hash });
		}
		const written: string[] = [];
		let ownClock = 1_900_000_000_000;
		const originalWrite = vault.writeFile.bind(vault);
		vault.writeFile = async (path, data, mtime) => {
			written.push(path);
			return originalWrite(path, data, keepsOwnMtime ? (ownClock += 5_000) : mtime);
		};
		const persistManifest = vi.fn(async () => {});
		return { vault, manifest, written, persistManifest, ctx: { ...makeCtx(vault, remote, manifest, "phone"), persistManifest } };
	}

	it("saves the manifest once for a pass of repairs, not once per note", async () => {
		const { ctx, written, persistManifest } = await seedMigratingPhone(50);
		await runSyncPass(ctx);
		expect(written).toHaveLength(50);
		expect(persistManifest).toHaveBeenCalledTimes(1);

		await runSyncPass(ctx);
		expect(written).toHaveLength(50);
		expect(persistManifest).toHaveBeenCalledTimes(1);
	});

	it("spreads repairs over passes when a limit is set", async () => {
		const { ctx, vault, written } = await seedMigratingPhone(50);
		const limited = { ...ctx, maxMtimeFixesPerPass: 20 };
		const totals: number[] = [];
		for (let pass = 0; pass < 4; pass++) {
			await runSyncPass(limited);
			totals.push(written.length);
		}
		expect(totals).toEqual([20, 40, 50, 50]);
		expect((await vault.listFiles()).every((f) => f.mtime === 1_700_000_000_000)).toBe(true);
	});

	it("limits mtime uploads for old objects too", async () => {
		const remote = new InMemoryRemote();
		const vault = new InMemoryVault();
		for (let i = 0; i < 5; i++) {
			await remote.seed(`${i}.md`, content, new Date(1_000_000).toISOString());
			vault.seed(`${i}.md`, content, 1_600_000_000_000);
		}
		const ctx = { ...makeCtx(vault, remote, new SyncManifest(), "phone"), maxMtimeFixesPerPass: 2 };
		const withMtime = async () => (await remote.list()).filter((o) => o.mtime !== undefined).length;
		await runSyncPass(ctx);
		expect(await withMtime()).toBe(2);
		await runSyncPass(ctx);
		await runSyncPass(ctx);
		expect(await withMtime()).toBe(5);
	});

	it("gives up after one write when the platform keeps its own mtimes", async () => {
		const { ctx, written, persistManifest } = await seedMigratingPhone(50, true);
		for (let pass = 0; pass < 3; pass++) await runSyncPass(ctx);
		expect(written).toHaveLength(1);
		expect(persistManifest).toHaveBeenCalledTimes(1);
	});

	it("leaves an open note alone and repairs it once it is closed", async () => {
		const { ctx, vault, written } = await seedMigratingPhone(2);
		await runSyncPass({ ...ctx, isOpen: (path) => path === "0.md" });
		expect(written).toEqual(["1.md"]);
		await runSyncPass(ctx);
		expect(written).toEqual(["1.md", "0.md"]);
		expect((await vault.stat("0.md")).mtime).toBe(1_700_000_000_000);
	});

	it("rehashes a file touched without edits only once", async () => {
		const mtime = 1_700_000_000_000;
		const { remote, vault, manifest } = await seedExistingDevice(mtime, mtime);
		vault.seed("note.md", content, mtime + 500);
		const ctx = makeCtx(vault, remote, manifest, "a");
		await runSyncPass(ctx);
		const readsAfterFirst = vault.readCounts.get("note.md");
		await runSyncPass(ctx);
		expect(readsAfterFirst).toBe(1);
		expect(vault.readCounts.get("note.md")).toBe(1);
	});

	it("skips repair when local and remote mtimes are within tolerance", async () => {
		const remoteMtime = 1_700_000_000_000;
		const { remote, vault, manifest, getWrites } = await seedExistingDevice(remoteMtime, remoteMtime + 900);

		const result = await runSyncPass(makeCtx(vault, remote, manifest, "old-device"));
		expect(result.errors).toEqual([]);
		expect(getWrites()).toBe(0);
		expect((await vault.stat("note.md")).mtime).toBe(remoteMtime + 900);
	});

	it("does not write when local content changed mid-pass", async () => {
		const remoteMtime = 1_700_000_000_000;
		const { remote, vault, manifest, getWrites } = await seedExistingDevice(remoteMtime, 1_800_000_000_000);
		const originalRead = vault.readFile.bind(vault);
		let firstRead = true;
		vault.readFile = async (path) => {
			if (firstRead) {
				firstRead = false;
				vault.seed("note.md", "changed mid-pass", 1_900_000_000_000);
			}
			return originalRead(path);
		};
		const log = vi.fn();

		const result = await runSyncPass({ ...makeCtx(vault, remote, manifest, "old-device"), log });
		expect(result.errors).toEqual([]);
		expect(getWrites()).toBe(0);
		expect(vault.readText("note.md")).toBe("changed mid-pass");
		expect((await vault.stat("note.md")).mtime).toBe(1_900_000_000_000);
		expect(log).toHaveBeenCalledWith(expect.stringContaining("changed on this device mid-pass"));
	});
});

describe("idle base-cache refresh", () => {
	it("does not read unchanged files on an idle second pass and keeps the cached base", async () => {
		const remote = new InMemoryRemote();
		const vault = new InMemoryVault();
		const manifest = new SyncManifest();
		const cache = await makeCache();
		vault.seed("note.md", "steady content", 1);

		await runSyncPass(makeCtx(vault, remote, manifest, "a", cache));
		expect(new TextDecoder().decode((await cache.get("note.md"))!)).toBe("steady content");
		const readsAfterFirstPass = vault.readCounts.get("note.md") ?? 0;

		await runSyncPass(makeCtx(vault, remote, manifest, "a", cache));
		expect(vault.readCounts.get("note.md") ?? 0).toBe(readsAfterFirstPass);
		expect(new TextDecoder().decode((await cache.get("note.md"))!)).toBe("steady content");
	});

	it("refreshes the cached base when both sides converge to new identical content", async () => {
		const remote = new InMemoryRemote();
		const vault = new InMemoryVault();
		const manifest = new SyncManifest();
		const cache = await makeCache();
		vault.seed("note.md", "old content", 1);
		await runSyncPass(makeCtx(vault, remote, manifest, "a", cache));
		expect(new TextDecoder().decode((await cache.get("note.md"))!)).toBe("old content");

		await remote.seed("note.md", "new content", new Date(2_000_000).toISOString());
		vault.seed("note.md", "new content", 2);
		const result = await runSyncPass(makeCtx(vault, remote, manifest, "a", cache));
		expect(result.plan.find((entry) => entry.path === "note.md")?.action).toBe("noop");
		expect(new TextDecoder().decode((await cache.get("note.md"))!)).toBe("new content");
	});
});
