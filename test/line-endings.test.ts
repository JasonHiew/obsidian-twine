import { describe, expect, it } from "vitest";
import { lineEndingOnlyWinner, toLf } from "../src/sync/line-endings";
import { SyncManifest } from "../src/sync/manifest";
import { runSyncPass } from "../src/sync/sync-engine";
import { sha256Hex } from "../src/util/hash";
import { InMemoryRemote, InMemoryVault } from "./mock-adapters";

const enc = (s: string) => new TextEncoder().encode(s);

describe("lineEndingOnlyWinner", () => {
	it("prefers the plain-LF side", () => {
		expect(lineEndingOnlyWinner(enc("a\nb\n"), enc("a\r\nb\r\n"))).toBe("local");
		expect(lineEndingOnlyWinner(enc("a\r\nb\r\n"), enc("a\nb\n"))).toBe("remote");
	});

	it("keeps the remote when neither side is plain LF", () => {
		expect(lineEndingOnlyWinner(enc("a\r\nb\n"), enc("a\nb\r\n"))).toBe("remote");
	});

	it("ignores real differences, identical bytes and binary content", () => {
		expect(lineEndingOnlyWinner(enc("a\nb\n"), enc("a\r\nc\r\n"))).toBeUndefined();
		expect(lineEndingOnlyWinner(enc("same\n"), enc("same\n"))).toBeUndefined();
		const bin = new Uint8Array([0, 1, 13, 10, 2]);
		expect(lineEndingOnlyWinner(bin, new Uint8Array([0, 1, 10, 2]))).toBeUndefined();
	});

	it("only drops a CR that comes right before an LF", () => {
		expect(new TextDecoder().decode(toLf(enc("a\r\nb\rc\r\n")))).toBe("a\nb\rc\n");
	});
});

describe("sync pass with line-ending-only differences", () => {
	const ctx = (vault: InMemoryVault, remote: InMemoryRemote, manifest: SyncManifest) => ({
		vault, remote, manifest, deviceName: "pc", hashFn: sha256Hex, persistManifest: async () => {},
	});
	const copies = (vault: InMemoryVault) => vault.allPaths().filter((p) => p.includes("conflicted copy"));

	it("after a fresh setup, uploads the local LF version instead of making a copy", async () => {
		const remote = new InMemoryRemote();
		await remote.seed("note.md", "one\r\ntwo\r\n", new Date().toISOString());
		const vault = new InMemoryVault();
		vault.seed("note.md", "one\ntwo\n", 1);
		const manifest = new SyncManifest();

		await runSyncPass(ctx(vault, remote, manifest));
		expect(copies(vault)).toEqual([]);
		expect(vault.readText("note.md")).toBe("one\ntwo\n");
		expect(remote.readText("note.md")).toBe("one\ntwo\n");

		// Settled: the next pass has nothing to do.
		const second = await runSyncPass(ctx(vault, remote, manifest));
		expect(second.plan.every((e) => e.action === "noop")).toBe(true);
	});

	it("takes the bucket's LF version when the local copy has CRLF", async () => {
		const remote = new InMemoryRemote();
		await remote.seed("note.md", "one\ntwo\n", new Date().toISOString());
		const vault = new InMemoryVault();
		vault.seed("note.md", "one\r\ntwo\r\n", 1);

		await runSyncPass(ctx(vault, remote, new SyncManifest()));
		expect(copies(vault)).toEqual([]);
		expect(vault.readText("note.md")).toBe("one\ntwo\n");
		expect(remote.readText("note.md")).toBe("one\ntwo\n");
	});

	it("still keeps a conflicted copy when the text really differs", async () => {
		const remote = new InMemoryRemote();
		await remote.seed("note.md", "one\r\ntwo\r\n", new Date().toISOString());
		const vault = new InMemoryVault();
		vault.seed("note.md", "one\nTWO\n", 1);

		await runSyncPass(ctx(vault, remote, new SyncManifest()));
		expect(copies(vault)).toHaveLength(1);
	});
});
