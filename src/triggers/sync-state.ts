/**
 * What the user should see about sync on this device: whether an edit made
 * here has not reached the bucket yet, whether a pass is running, and whether
 * the last pass failed. Kept apart from main.ts so it can be tested without
 * Obsidian.
 *
 * Local changes are counted, not flagged: a pass only clears the changes that
 * happened before it started, so an edit typed while a pass runs stays
 * pending until the next pass.
 */
export type SyncDisplayState = "idle" | "pending" | "syncing" | "error";

export class SyncStateTracker {
	private changeSeq = 0;
	private syncedSeq = 0;
	private passStartSeq: number | undefined;
	private failed = false;
	/** Paths the running pass itself writes (downloads, conflict copies,
	 * deletions): their vault events are not edits made on this device. */
	private ownWrites = new Set<string>();

	constructor(private readonly onChange: () => void = () => {}) {}

	/** An edit on this device: a vault event or typing in an editor. */
	noteLocalChange(path?: string): void {
		if (path !== undefined && this.passStartSeq !== undefined && this.ownWrites.has(path)) return;
		this.changeSeq++;
		this.onChange();
	}

	/** Call before the running pass writes a path, so its own vault events
	 * don't read as a new edit. */
	noteOwnWrite(path: string): void {
		if (this.passStartSeq !== undefined) this.ownWrites.add(path);
	}

	passStarted(): void {
		this.passStartSeq = this.changeSeq;
		this.ownWrites.clear();
		this.onChange();
	}

	/** `clean` is false when some files failed: their changes are still local. */
	passFinished(clean: boolean): void {
		if (this.passStartSeq === undefined) return;
		if (clean) {
			this.syncedSeq = Math.max(this.syncedSeq, this.passStartSeq);
			this.failed = false;
		} else {
			this.failed = true;
		}
		this.passStartSeq = undefined;
		this.ownWrites.clear();
		this.onChange();
	}

	get hasUnsyncedChanges(): boolean {
		return this.changeSeq > this.syncedSeq;
	}

	get isRunning(): boolean {
		return this.passStartSeq !== undefined;
	}

	/** A pass with nothing of this device's to upload (the 20 s poll) shows
	 * as idle, so the indicator doesn't flash on every poll. */
	get state(): SyncDisplayState {
		if (this.isRunning && this.hasUnsyncedChanges) return "syncing";
		if (this.failed) return "error";
		if (this.hasUnsyncedChanges) return "pending";
		return "idle";
	}
}
