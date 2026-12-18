import { App, Plugin, TAbstractFile } from "obsidian";
import { SyncQueue } from "../sync/queue";

const FOREGROUND_INTERVAL_MS_DEFAULT = 20_000;
/** visibilitychange (hidden) and pagehide usually fire together when the app
 * is left; one pass covers both. */
const LEAVE_DEDUPE_MS = 1_000;

/** The trigger settings, from engassa/obsidian-twine#2 by David Petkov. */
export interface SyncTriggerSettings {
	automaticSyncEnabled: boolean;
	intervalMs: number;
	fileChangeSyncEnabled: boolean;
}

export interface SyncTriggerHooks {
	/** An edit on this device: a vault event (with its path) or typing in an
	 * editor (no path). Feeds the unsynced-changes indicator. */
	onLocalChange?: (path?: string) => void;
	/** Runs before the pass started on leaving the app, e.g. to save open
	 * editors that Obsidian would otherwise save ~2 s later. */
	beforeLeave?: () => Promise<void>;
	/** For tests; default the real activeDocument / window / clock. */
	doc?: Document;
	win?: Window;
	now?: () => number;
}

export interface SyncTriggerController {
	update: (next: SyncTriggerSettings) => void;
	/** The leave handler, exposed for tests. */
	leave: () => Promise<void>;
}

/**
 * Wires every event that should trigger a sync pass to one SyncQueue. Mobile
 * has no true background execution — iOS/Android suspend or kill the WebView
 * once backgrounded — so every one of these fires only while the app is
 * actually open/foregrounded. That's an accepted platform limit, not a bug
 * (see plan "Known Risks" #2): the interval timer and vault-event listeners
 * simply stop firing while backgrounded and resume (or restart fresh, on iOS)
 * the next time the app is foregrounded.
 */
export function registerSyncTriggers(
	plugin: Plugin,
	app: App,
	queue: SyncQueue,
	settings: SyncTriggerSettings = {
		automaticSyncEnabled: true,
		intervalMs: FOREGROUND_INTERVAL_MS_DEFAULT,
		fileChangeSyncEnabled: true,
	},
	hooks: SyncTriggerHooks = {}
): SyncTriggerController {
	const doc = hooks.doc ?? activeDocument;
	const win = hooks.win ?? window;
	const now = hooks.now ?? (() => Date.now());

	let intervalId: number | undefined;
	const updateInterval = () => {
		if (intervalId !== undefined) win.clearInterval(intervalId);
		intervalId = undefined;
		if (settings.automaticSyncEnabled) {
			intervalId = win.setInterval(() => queue.schedule(), settings.intervalMs);
			plugin.registerInterval(intervalId);
		}
	};

	// On app open / layout ready: full pass, including a manifest rescan to
	// catch any drift from a mobile app that was suspended (not just closed).
	// Bypasses the debounce (triggerNow, not schedule) — this isn't a rapid-fire
	// edit that needs coalescing, it's a natural "check now" moment where the
	// user is actively looking at the screen wanting fresh state.
	app.workspace.onLayoutReady(() => void queue.triggerNow());

	// On vault file changes, debounced inside SyncQueue so rapid edits coalesce.
	// The indicator hears every change, even with file-change sync off: the
	// change is unsynced until some pass uploads it.
	const onFileChange = (file: TAbstractFile, oldPath?: string) => {
		hooks.onLocalChange?.(file.path);
		if (oldPath !== undefined) hooks.onLocalChange?.(oldPath);
		if (settings.fileChangeSyncEnabled) queue.schedule();
	};
	plugin.registerEvent(app.vault.on("create", (file) => onFileChange(file)));
	plugin.registerEvent(app.vault.on("modify", (file) => onFileChange(file)));
	plugin.registerEvent(app.vault.on("delete", (file) => onFileChange(file)));
	plugin.registerEvent(app.vault.on("rename", (file, oldPath) => onFileChange(file, oldPath)));

	// Typing is an edit the vault hasn't seen yet: Obsidian saves the editor
	// about 2 s after typing stops. Shown as pending at once; the save's
	// modify event above starts the pass.
	plugin.registerEvent(app.workspace.on("editor-change", () => hooks.onLocalChange?.()));

	// Foreground-only interval timer; cleared automatically via registerInterval
	// on plugin unload (covers app close/reload, not backgrounding — JS execution
	// halts while backgrounded on mobile regardless, so no extra cleanup needed there).
	updateInterval();

	// Leaving the app (hidden / pagehide): save open editors and start a pass
	// at once, skipping the debounce. Best effort only: iOS may suspend the
	// web view within seconds, mid-pass. That is safe (every bucket write is
	// conditional and the manifest is saved after each file, so a cut-off pass
	// picks up again on the next open), but an edit that didn't upload before
	// the suspend still waits until the app is opened again.
	let lastLeaveAt = -Infinity;
	const leave = async () => {
		const at = now();
		if (at - lastLeaveAt < LEAVE_DEDUPE_MS) return;
		lastLeaveAt = at;
		try {
			await hooks.beforeLeave?.();
		} catch (error) {
			console.error("[twine] saving editors before leaving failed", error);
		}
		await queue.triggerNow();
	};

	// App resume from background: on desktop this fires while the process is
	// still alive; on iOS/Android the app can also just be fully suspended and
	// this is really a fresh onLayoutReady above (confirmed empirically — see
	// plan). Either way a fresh sync pass runs, and computeLocalStates() always
	// does a full manifest-vs-vault rescan rather than trusting cached event
	// deltas. Bypasses the debounce for the same reason as onLayoutReady above:
	// this is a "check now" moment, not a rapid-fire edit needing coalescing.
	const onVisibilityChange = () => {
		if (doc.visibilityState === "visible") void queue.triggerNow();
		else if (doc.visibilityState === "hidden") void leave();
	};
	const onPageHide = () => void leave();
	doc.addEventListener("visibilitychange", onVisibilityChange);
	win.addEventListener("pagehide", onPageHide);
	plugin.register(() => {
		doc.removeEventListener("visibilitychange", onVisibilityChange);
		win.removeEventListener("pagehide", onPageHide);
	});

	return {
		update: (next) => {
			settings = next;
			updateInterval();
		},
		leave,
	};
}
