import { describe, expect, it, vi } from "vitest";
import { SyncStateTracker } from "../src/triggers/sync-state";

describe("SyncStateTracker", () => {
	it("is idle until something changes on this device", () => {
		expect(new SyncStateTracker().state).toBe("idle");
	});

	it("shows an edit as pending, syncing during the pass, idle once the pass succeeds", () => {
		const onChange = vi.fn();
		const t = new SyncStateTracker(onChange);
		t.noteLocalChange();
		expect(t.state).toBe("pending");
		t.passStarted();
		expect(t.state).toBe("syncing");
		t.passFinished(true);
		expect(t.state).toBe("idle");
		expect(t.hasUnsyncedChanges).toBe(false);
		expect(onChange).toHaveBeenCalledTimes(3);
	});

	it("keeps an edit made during a pass pending until the next pass", () => {
		const t = new SyncStateTracker();
		t.noteLocalChange("a.md");
		t.passStarted();
		t.noteLocalChange("b.md");
		t.passFinished(true);
		expect(t.state).toBe("pending");
		t.passStarted();
		t.passFinished(true);
		expect(t.state).toBe("idle");
	});

	it("shows a poll with nothing of this device's to upload as idle", () => {
		const t = new SyncStateTracker();
		t.passStarted();
		expect(t.isRunning).toBe(true);
		expect(t.state).toBe("idle");
		t.passFinished(true);
	});

	it("ignores the vault events of the pass's own writes", () => {
		const t = new SyncStateTracker();
		t.passStarted();
		t.noteOwnWrite("Daily/2026-12-18.md");
		t.noteLocalChange("Daily/2026-12-18.md");
		t.passFinished(true);
		expect(t.state).toBe("idle");
		// After the pass, the same path is a real edit again.
		t.noteLocalChange("Daily/2026-12-18.md");
		expect(t.state).toBe("pending");
	});

	it("doesn't take own writes outside a pass", () => {
		const t = new SyncStateTracker();
		t.noteOwnWrite("a.md");
		t.noteLocalChange("a.md");
		expect(t.state).toBe("pending");
	});

	it("keeps a failed pass's edits unsynced and shows the error until a pass succeeds", () => {
		const t = new SyncStateTracker();
		t.noteLocalChange();
		t.passStarted();
		t.passFinished(false);
		expect(t.state).toBe("error");
		expect(t.hasUnsyncedChanges).toBe(true);
		t.passStarted();
		expect(t.state).toBe("syncing");
		t.passFinished(true);
		expect(t.state).toBe("idle");
	});

	it("shows a failed poll as an error even with nothing pending", () => {
		const t = new SyncStateTracker();
		t.passStarted();
		t.passFinished(false);
		expect(t.state).toBe("error");
		expect(t.hasUnsyncedChanges).toBe(false);
	});
});
