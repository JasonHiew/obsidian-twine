/**
 * Debounces/coalesces rapid vault events (e.g. autosave firing on every
 * keystroke pause) into a single sync pass, so we don't hammer the network
 * with a request per file per edit.
 */
export class SyncQueue {
	// window.setTimeout always returns a number in a browser/Electron/Obsidian
	// renderer context (unlike Node's global setTimeout, which @types/node's
	// ambient declarations otherwise pull in here as NodeJS.Timeout).
	private timer: number | undefined;
	/** "debounced": an event landed mid-pass, run again after the debounce.
	 * "now": triggerNow() landed mid-pass (leaving the app, Sync now), run
	 * again as soon as the current pass ends, without waiting. */
	private pending: "none" | "debounced" | "now" = "none";
	private running = false;

	constructor(
		// Mutable so the debounce setting applies without a reload (from
		// engassa/obsidian-twine#2 by David Petkov).
		private debounceMs: number,
		private readonly runSyncPass: () => Promise<void>,
		// The main workspace window. Passed explicitly so native mobile
		// settings (their own document/window) can never capture the timers.
		private readonly win: Window = window
	) {}

	setDebounceMs(debounceMs: number): void {
		this.debounceMs = debounceMs;
	}

	get isRunning(): boolean {
		return this.running;
	}

	/** Call on any event that should eventually trigger a sync pass. */
	schedule(): void {
		if (this.timer !== undefined) this.win.clearTimeout(this.timer);
		this.timer = this.win.setTimeout(() => void this.trigger("debounced"), this.debounceMs);
	}

	/** Runs a sync pass immediately (e.g. manual "Sync now" command). When a
	 * pass is already running, the next one starts the moment it ends: the
	 * running pass may have listed the vault before the edit this call is for. */
	async triggerNow(): Promise<void> {
		if (this.timer !== undefined) {
			this.win.clearTimeout(this.timer);
			this.timer = undefined;
		}
		await this.trigger("now");
	}

	private async trigger(kind: "debounced" | "now"): Promise<void> {
		this.timer = undefined;

		if (this.running) {
			// A pass is already in flight; remember to run again right after,
			// so edits that land mid-pass aren't lost until the next debounce.
			if (kind === "now" || this.pending === "none") this.pending = kind;
			return;
		}

		this.running = true;
		try {
			await this.runSyncPass();
		} finally {
			this.running = false;
			const next = this.pending;
			this.pending = "none";
			if (next === "now") void this.trigger("now");
			else if (next === "debounced") this.schedule();
		}
	}

	dispose(): void {
		if (this.timer !== undefined) this.win.clearTimeout(this.timer);
		this.timer = undefined;
		this.pending = "none";
	}
}
