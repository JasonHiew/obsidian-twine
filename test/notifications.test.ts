import { beforeEach, describe, expect, it } from "vitest";
import { App, Notice, Platform, PluginManifest } from "obsidian";
import TwinePlugin from "../main";
import { DEFAULT_SETTINGS, NotificationLevel } from "../src/settings-schema";

type Notifier = {
	notifyError(key: string, message: string): void;
	notifySuccess(message: string): void;
	lastErrorKey?: string;
};

const shown = () => (Notice as unknown as { shown: string[] }).shown;

function plugin(level: NotificationLevel): Notifier {
	const p = new TwinePlugin(null as unknown as App, null as unknown as PluginManifest);
	p.settings = { ...DEFAULT_SETTINGS, notificationLevel: level };
	return p as unknown as Notifier;
}

describe("sync notifications", () => {
	beforeEach(() => {
		shown().length = 0;
	});

	it("shows successes and errors at level all, but a repeated error once", () => {
		const p = plugin("all");
		p.notifySuccess("synced 2 files");
		p.notifyError("failed:offline", "Twine failed: offline");
		p.notifyError("failed:offline", "Twine failed: offline");
		expect(shown()).toEqual(["synced 2 files", "Twine failed: offline"]);
	});

	it("shows the same error again after a successful pass cleared it", () => {
		const p = plugin("errors");
		p.notifyError("failed:offline", "Twine failed: offline");
		p.lastErrorKey = undefined; // what a successful pass does
		p.notifyError("failed:offline", "Twine failed: offline");
		expect(shown()).toEqual(["Twine failed: offline", "Twine failed: offline"]);
	});

	it("hides success notices at level errors", () => {
		const p = plugin("errors");
		p.notifySuccess("synced 2 files");
		p.notifyError("passphrase", "bad passphrase");
		expect(shown()).toEqual(["bad passphrase"]);
	});

	it("shows nothing at level none", () => {
		const p = plugin("none");
		p.notifySuccess("synced 2 files");
		p.notifyError("passphrase", "bad passphrase");
		expect(shown()).toEqual([]);
	});

	it("defaults to upstream behaviour", () => {
		expect(DEFAULT_SETTINGS.notificationLevel).toBe("all");
		expect(DEFAULT_SETTINGS.syncConfigFolder).toBe(false);
	});
});

describe("conflict and keep-open notices", () => {
	type Indicator = {
		notifyConflict(path: string, copyPath: string): void;
		syncState: import("../src/triggers/sync-state").SyncStateTracker;
	};
	const open = () => (Notice as unknown as { open: { message: string; duration?: number }[] }).open;

	beforeEach(() => {
		shown().length = 0;
		open().length = 0;
		Platform.isMobile = false;
	});

	it("names the note and its copy at the errors-only level, and stays until tapped", () => {
		const p = plugin("errors") as unknown as Indicator;
		p.notifyConflict("Daily/2026-12-18.md", "Daily/2026-12-18 (conflicted copy iphone 2026-12-18 101500 abcd1234).md");
		expect(shown()).toEqual([
			'🧵 Twine: "2026-12-18.md" changed on another device too. This device\'s version is kept as "2026-12-18 (conflicted copy iphone 2026-12-18 101500 abcd1234).md".',
		]);
		expect(open()[0].duration).toBe(0);
	});

	it("shows no conflict notice at level none", () => {
		const p = plugin("none") as unknown as Indicator;
		p.notifyConflict("a.md", "a (conflicted copy).md");
		expect(shown()).toEqual([]);
	});

	it("on mobile, shows a keep-open notice while edits upload and hides it once synced", () => {
		Platform.isMobile = true;
		const p = plugin("errors") as unknown as Indicator;
		p.syncState.noteLocalChange("a.md");
		expect(open()).toEqual([]); // typing: the bar only, no notice
		p.syncState.passStarted();
		expect(open().map((n) => n.message)).toEqual(["🧵 Twine: syncing your edits, keep Obsidian open."]);
		p.syncState.passFinished(true);
		expect(open()).toEqual([]);
	});

	it("on mobile, keeps the notice up after a failed pass with edits left", () => {
		Platform.isMobile = true;
		const p = plugin("all") as unknown as Indicator;
		p.syncState.noteLocalChange("a.md");
		p.syncState.passStarted();
		p.syncState.passFinished(false);
		expect(open().map((n) => n.message)).toEqual(["🧵 Twine: your edits haven't synced yet. Keep Obsidian open while it retries."]);
	});

	it("shows no keep-open notice on desktop, or when turned off", () => {
		const desktop = plugin("all") as unknown as Indicator;
		desktop.syncState.noteLocalChange("a.md");
		desktop.syncState.passStarted();
		expect(open()).toEqual([]);

		Platform.isMobile = true;
		const off = plugin("all") as unknown as Indicator & { settings: { mobileSyncNotice: boolean } };
		off.settings.mobileSyncNotice = false;
		off.syncState.noteLocalChange("a.md");
		off.syncState.passStarted();
		expect(open()).toEqual([]);
	});
});

describe("debounce defaults", () => {
	it("waits less on mobile unless set", async () => {
		const { effectiveDebounceMs } = await import("../src/settings-schema");
		expect(effectiveDebounceMs({ fileChangeDebounceSeconds: null }, true)).toBe(500);
		expect(effectiveDebounceMs({ fileChangeDebounceSeconds: null }, false)).toBe(1_200);
		expect(effectiveDebounceMs({ fileChangeDebounceSeconds: 2 }, true)).toBe(2_000);
	});
});
