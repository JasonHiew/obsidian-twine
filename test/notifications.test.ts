import { beforeEach, describe, expect, it } from "vitest";
import { App, Notice, PluginManifest } from "obsidian";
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
