import { MarkdownView, Notice, Platform, Plugin } from "obsidian";
import { deriveKeys, DerivedKeys, importRecoveryKey, keyedContentHash } from "./src/crypto/crypto";
import { ObsidianVaultAdapter } from "./src/obsidian-vault-adapter";
import { obsidianFetcher } from "./src/store/obsidian-fetcher";
import { TwineSettingTab } from "./src/settings";
import { DEFAULT_SETTINGS, effectiveDebounceMs, TwineSettings } from "./src/settings-schema";
import { RemoteMetaCache } from "./src/store/remote-meta-cache";
import { listObjects, S3Config } from "./src/store/s3-client";
import { S3RemoteAdapter } from "./src/store/s3-remote-adapter";
import { getOrCreateSharedSalt, PassphraseMismatchError, verifyOrEstablishKeyCheck } from "./src/store/sync-meta";
import { SyncManifest } from "./src/sync/manifest";
import { SyncQueue } from "./src/sync/queue";
import { runSyncPass } from "./src/sync/sync-engine";
import { BaseContentCache, SerializedBaseCache } from "./src/sync/base-cache";
import { ConfigSyncScope } from "./src/sync/config-scope";
import { registerSyncTriggers, SyncTriggerController, SyncTriggerSettings } from "./src/triggers/triggers";
import { SyncDisplayState, SyncStateTracker } from "./src/triggers/sync-state";
import { normalizePath } from "./src/util/path";
import { SetupPayload } from "./src/setup-code/setup-code";

/** How long a sync of this device's edits runs before the keep-open notice shows. */
const KEEP_OPEN_DELAY_MS = 3_000;
/** Notes whose modification time one pass may fix on a phone. Each fix rewrites
 * or uploads a file, and Obsidian and other plugins re-index every rewrite. */
const MOBILE_MTIME_FIXES_PER_PASS = 20;

interface PluginData {
	settings: TwineSettings;
	manifest: unknown;
	remoteMetaCache: unknown;
	baseCache?: SerializedBaseCache;
	baseCacheTarget?: string;
}

export default class TwinePlugin extends Plugin {
	settings!: TwineSettings;
	private syncManifest!: SyncManifest;
	/** Persisted across passes (not re-created per pass, unlike S3RemoteAdapter
	 * itself) so its HEAD-avoidance cache actually pays off across the ~20s
	 * foreground interval — see BACKLOG.md #6. */
	private remoteMetaCache!: RemoteMetaCache;
	private queue?: SyncQueue;
	private triggerController?: SyncTriggerController;
	/** Whether this device has edits the bucket doesn't have yet; drives the
	 * mobile bar and keep-open notice (addStatusBarItem shows nothing there). */
	private syncState = new SyncStateTracker(() => this.renderSyncState());
	private keepOpenNotice?: Notice;
	/** Pending show of the keep-open notice: only a sync still running after
	 * KEEP_OPEN_DELAY_MS gets it, so normal typing (a pass every few seconds)
	 * shows just the bar. */
	private keepOpenTimer?: number;
	/** The one conflict notice on screen, and what it lists. */
	private conflictNotice?: Notice;
	private conflictCounts = new Map<string, number>();
	private renderedState?: SyncDisplayState;
	private baseCache?: BaseContentCache;
	private baseCacheTarget?: string;
	private persistedBaseCache?: SerializedBaseCache;
	private persistedBaseCacheTarget?: string;
	private statusBarItem?: HTMLElement;
	/** Cached to avoid re-running PBKDF2 (600k iterations, twice) on every
	 * sync pass. Invalidated whenever the input it was derived from changes —
	 * see getKeys(). Two sources (BACKLOG.md #9): the usual passphrase+salt
	 * derivation, or an imported recovery-key string used verbatim (no PBKDF2
	 * needed — a recovery key already IS raw key material). */
	private cachedKeys?:
		| { source: "passphrase"; passphrase: string; salt: string; target: string; keys: DerivedKeys }
		| { source: "recovery"; recoveryKey: string; target: string; keys: DerivedKeys };

	async onload(): Promise<void> {
		await this.loadSettingsAndManifest();
		this.addSettingTab(new TwineSettingTab(this.app, this));

		this.statusBarItem = this.addStatusBarItem();
		this.updateStatusBar("idle");

		this.addRibbonIcon("refresh-cw", "🧵 Twine: Sync now", () => void this.queue?.triggerNow());
		this.addCommand({
			id: "sync-now",
			name: "Sync now",
			icon: "refresh-cw",
			callback: () => void this.queue?.triggerNow(),
		});

		const workspaceEl = this.workspaceContainer();
		const win = workspaceEl?.win ?? (globalThis as unknown as { window: Window }).window;
		this.queue = new SyncQueue(effectiveDebounceMs(this.settings, Platform.isMobile), () => this.runPass(), win);
		this.triggerController = registerSyncTriggers(this, this.app, this.queue, this.getTriggerSettings(), {
			doc: workspaceEl?.doc,
			win: workspaceEl?.win,
			onLocalChange: (path) => {
				// Unconfigured, nothing will ever sync it: don't show it as pending.
				if (this.isConfigured()) this.syncState.noteLocalChange(path === undefined ? undefined : normalizePath(path));
			},
			beforeLeave: () => this.saveOpenEditors(),
		});
	}

	onunload(): void {
		this.queue?.dispose();
		this.hideKeepOpenNotice();
		this.setBodyState(undefined);
	}

	/** The main workspace element; guards old Obsidian/tests without containerEl. */
	private workspaceContainer(): HTMLElement | undefined {
		return (this.app as unknown as { workspace?: { containerEl?: HTMLElement } } | undefined)?.workspace?.containerEl;
	}

	private mainWin(): Window {
		return this.workspaceContainer()?.win ?? (globalThis as unknown as { window: Window }).window;
	}

	async saveSettings(): Promise<void> {
		await this.persist();
		this.queue?.setDebounceMs(effectiveDebounceMs(this.settings, Platform.isMobile));
		this.triggerController?.update(this.getTriggerSettings());
		this.renderSyncState(true);
	}

	private getTriggerSettings(): SyncTriggerSettings {
		return {
			automaticSyncEnabled: this.settings.automaticSyncEnabled,
			intervalMs: this.settings.syncIntervalSeconds * 1000,
			fileChangeSyncEnabled: this.settings.fileChangeSyncEnabled,
		};
	}

	/** Obsidian saves an editor about 2 s after typing stops. When the app is
	 * left sooner, save now so the pass started on leaving includes the edit. */
	private async saveOpenEditors(): Promise<void> {
		const saves = this.app.workspace
			.getLeavesOfType("markdown")
			.map((leaf) => leaf.view)
			.filter((view): view is MarkdownView => view instanceof MarkdownView)
			.map((view) => view.save());
		await Promise.allSettled(saves);
	}

	/** Asked when needed, not once per pass: a note can be opened mid-pass. */
	private isOpenInEditor(path: string): boolean {
		return this.app.workspace
			.getLeavesOfType("markdown")
			.some((leaf) => leaf.view instanceof MarkdownView && leaf.view.file !== null && normalizePath(leaf.view.file.path) === path);
	}

	private async loadSettingsAndManifest(): Promise<void> {
		const data = ((await this.loadData()) ?? {}) as Partial<PluginData>;
		this.settings = { ...DEFAULT_SETTINGS, ...data.settings };
		this.syncManifest = SyncManifest.fromJSON(data.manifest ?? []);
		this.remoteMetaCache = RemoteMetaCache.fromJSON(data.remoteMetaCache);
		this.persistedBaseCache = data.baseCache;
		this.persistedBaseCacheTarget = data.baseCacheTarget;
		const target = this.getCacheTarget();
		if (this.persistedBaseCacheTarget !== target) {
			this.persistedBaseCache = undefined;
			this.persistedBaseCacheTarget = undefined;
		}
	}

	private async persist(force = true): Promise<void> {
		const target = this.getCacheTarget();
		if (this.baseCacheTarget && this.baseCacheTarget !== target) {
			this.baseCache = undefined;
			this.baseCacheTarget = undefined;
			this.cachedKeys = undefined;
		}
		if (this.persistedBaseCacheTarget && this.persistedBaseCacheTarget !== target) {
			this.persistedBaseCache = undefined;
			this.persistedBaseCacheTarget = undefined;
		}
		const isDirty =
			this.syncManifest.isDirty || this.remoteMetaCache.isDirty || Boolean(this.baseCache?.isDirty);
		if (!force && !isDirty) return;
		const payload: PluginData = {
			settings: this.settings,
			manifest: this.syncManifest.toJSON(),
			remoteMetaCache: this.remoteMetaCache.toJSON(),
			baseCache: this.baseCache?.toJSON() ?? this.persistedBaseCache,
			baseCacheTarget: this.baseCache ? target : this.persistedBaseCacheTarget,
		};
		await this.saveData(payload);
		this.syncManifest.markClean();
		this.remoteMetaCache.markClean();
		this.baseCache?.markClean();
	}

	private isConfigured(): boolean {
		const s = this.settings;
		return Boolean(
			s.endpoint && s.bucket && s.accessKeyId && s.secretAccessKey && (s.passphrase || s.importedRecoveryKey)
		);
	}

	/** Whether this device already has bucket settings a setup code would replace. */
	hasBucketSettings(): boolean {
		const s = this.settings;
		return Boolean(s.endpoint || s.bucket || s.accessKeyId || s.secretAccessKey || s.passphrase || s.importedRecoveryKey);
	}

	/**
	 * Fills the settings from a setup code (src/setup-code). The device name
	 * stays. The salt is re-read from the bucket on the next pass. When the
	 * code points at a different bucket than the one this device synced with,
	 * the sync state is dropped too: a manifest from another bucket would read
	 * every file missing there as deleted. The first pass then compares
	 * contents instead, keeping any difference as a conflicted copy.
	 */
	async applySetupPayload(payload: SetupPayload): Promise<void> {
		const previousTarget = this.getCacheTarget();
		const hadTarget = Boolean(this.settings.endpoint && this.settings.bucket);
		Object.assign(this.settings, payload, {
			deviceName: this.settings.deviceName,
			saltBase64: "",
		});
		this.cachedKeys = undefined;
		if (hadTarget && this.getCacheTarget() !== previousTarget) {
			this.syncManifest = new SyncManifest();
			this.remoteMetaCache = new RemoteMetaCache();
		}
		await this.persist();
	}

	private getS3Config(): S3Config {
		return {
			endpoint: this.settings.endpoint,
			region: this.settings.region,
			bucket: this.settings.bucket,
			accessKeyId: this.settings.accessKeyId,
			secretAccessKey: this.settings.secretAccessKey,
			fetcher: obsidianFetcher,
		};
	}

	private getCacheTarget(): string {
		const s = this.settings;
		return `${s.endpoint}|${s.region}|${s.bucket}`;
	}

	/**
	 * Cheap connectivity check for the settings UI: lists the bucket with the
	 * currently-entered endpoint/bucket/keys, without needing a passphrase or
	 * a full sync pass. Throws with whatever error s3-client.ts produced
	 * (auth failure, bucket not found, network error) — settings.ts surfaces
	 * that message directly rather than needing its own error classification.
	 */
	async testConnection(): Promise<void> {
		await listObjects(this.getS3Config(), "");
	}

	/**
	 * The PBKDF2 salt must be identical across every device syncing to this
	 * bucket (same passphrase + different salt = different key = nothing
	 * decrypts across devices). Fetched from the bucket itself (unencrypted,
	 * see src/store/sync-meta.ts) rather than generated locally per-device,
	 * so a second device picks up the first device's salt automatically.
	 */
	async ensureSalt(): Promise<string> {
		if (this.settings.saltBase64) return this.settings.saltBase64;

		const salt = await getOrCreateSharedSalt(this.getS3Config());
		this.settings.saltBase64 = salt;
		await this.persist();
		return salt;
	}

	/** Throws {@link PassphraseMismatchError} if `keys` doesn't match this
	 * bucket's key-check verifier. Exposed for the settings UI (recovery key
	 * export/import) to avoid acting on key material — passphrase-derived or
	 * imported — that's silently wrong for this bucket. */
	async verifyKeys(keys: DerivedKeys): Promise<void> {
		await verifyOrEstablishKeyCheck(this.getS3Config(), keys);
	}

	/**
	 * An imported recovery key (BACKLOG.md #9) takes priority over the
	 * passphrase when both happen to be set — it's raw key material, not a
	 * secret to re-derive from, so there's no salt/PBKDF2 step for it. Either
	 * way, verifyOrEstablishKeyCheck() runs once per fresh derivation (not on
	 * cache hits) so a wrong passphrase OR a malformed/mismatched recovery key
	 * fails fast with a clear error instead of a cryptic one deep in list().
	 */
	private async getKeys(): Promise<DerivedKeys> {
		const target = this.getCacheTarget();
		if (this.settings.importedRecoveryKey) {
			const recoveryKey = this.settings.importedRecoveryKey;
			if (this.cachedKeys?.source === "recovery" && this.cachedKeys.recoveryKey === recoveryKey && this.cachedKeys.target === target) {
				if (!this.baseCache) {
					this.baseCache = BaseContentCache.fromJSON(this.cachedKeys.keys.contentKey, this.persistedBaseCache);
					this.baseCacheTarget = target;
				}
				return this.cachedKeys.keys;
			}

			const keys = await importRecoveryKey(recoveryKey);
			await verifyOrEstablishKeyCheck(this.getS3Config(), keys);
			this.cachedKeys = { source: "recovery", recoveryKey, target, keys };
			// A newly selected key source must never reuse entries encrypted for a
			// previous source. On first load, persisted entries are attempted so a
			// restart with the same key can recover them; authentication failures
			// are treated as misses by BaseContentCache.
			this.baseCache = BaseContentCache.fromJSON(keys.contentKey, this.persistedBaseCacheTarget === target ? this.persistedBaseCache : undefined);
			this.baseCacheTarget = target;
			this.persistedBaseCache = undefined;
			this.persistedBaseCacheTarget = undefined;
			return keys;
		}

		const salt = await this.ensureSalt();
		const passphrase = this.settings.passphrase;

		if (
			this.cachedKeys?.source === "passphrase" &&
			this.cachedKeys.passphrase === passphrase &&
			this.cachedKeys.salt === salt &&
			this.cachedKeys.target === target
		) {
			if (!this.baseCache) {
				this.baseCache = BaseContentCache.fromJSON(this.cachedKeys.keys.contentKey, this.persistedBaseCache);
				this.baseCacheTarget = target;
			}
			return this.cachedKeys.keys;
		}

		const keys = await deriveKeys(passphrase, salt);
		await verifyOrEstablishKeyCheck(this.getS3Config(), keys);
		this.cachedKeys = { source: "passphrase", passphrase, salt, target, keys };
		this.baseCache = BaseContentCache.fromJSON(keys.contentKey, this.persistedBaseCacheTarget === target ? this.persistedBaseCache : undefined);
		this.baseCacheTarget = target;
		this.persistedBaseCache = undefined;
		this.persistedBaseCacheTarget = undefined;
		return keys;
	}

	/**
	 * Shows the sync state where a phone user can see it: a class on body
	 * that styles.css turns into a coloured bar at the top of the screen
	 * (mobile only), and, while this device's edits are uploading or failed
	 * to upload, a notice asking to keep Obsidian open. iOS pauses the app
	 * soon after it is left, so an edit still pending then waits until the
	 * app is opened again, and may come back as a conflicted copy if another
	 * device changed the same lines meanwhile.
	 */
	private renderSyncState(force = false): void {
		const state = this.syncState.state;
		if (!force && state === this.renderedState) return;
		this.renderedState = state;
		this.setBodyState(state);

		const wantNotice = Platform.isMobile && this.settings?.mobileSyncNotice && (state === "syncing" || (state === "error" && this.syncState.hasUnsyncedChanges));
		if (!wantNotice) {
			this.hideKeepOpenNotice();
			return;
		}
		if (state === "error") {
			this.showKeepOpenNotice("🧵 Twine: your edits haven't synced yet. Keep Obsidian open while it retries.");
			return;
		}
		const message = "🧵 Twine: still syncing your edits, keep Obsidian open.";
		if (this.keepOpenNotice) this.keepOpenNotice.setMessage(message);
		else if (this.keepOpenTimer === undefined) {
			this.keepOpenTimer = this.mainWin().setTimeout(() => {
				this.keepOpenTimer = undefined;
				if (this.syncState.state === "syncing") this.showKeepOpenNotice(message);
			}, KEEP_OPEN_DELAY_MS);
		}
	}

	private showKeepOpenNotice(message: string): void {
		if (this.keepOpenNotice) this.keepOpenNotice.setMessage(message);
		else this.keepOpenNotice = new Notice(message, 0);
	}

	private hideKeepOpenNotice(): void {
		if (this.keepOpenTimer !== undefined) this.mainWin().clearTimeout(this.keepOpenTimer);
		this.keepOpenTimer = undefined;
		this.keepOpenNotice?.hide();
		this.keepOpenNotice = undefined;
	}

	private setBodyState(state: SyncDisplayState | undefined): void {
		// Native mobile settings render in their own document; always touch the
		// main workspace document's body, never a global or active document.
		const doc = this.workspaceContainer()?.doc ?? (globalThis as { document?: Document }).document;
		const body = doc?.body;
		if (!body) return;
		for (const s of ["pending", "syncing", "error"] as const) body.toggleClass(`twine-sync-${s}`, s === state);
	}

	private updateStatusBar(state: "idle" | "syncing" | "error", detail?: string): void {
		if (!this.statusBarItem) return;
		const label = { idle: "Sync: idle", syncing: "Sync: syncing…", error: "Sync: error" }[state];
		this.statusBarItem.setText(detail ? `${label} (${detail})` : label);
	}

	private async runPass(): Promise<void> {
		if (!this.isConfigured()) return;

		this.updateStatusBar("syncing");
		this.syncState.passStarted();
		let clean = false;
		try {
			const keys = await this.getKeys();
			const s3Config = this.getS3Config();

			const configScope = new ConfigSyncScope(
				this.app.vault.configDir,
				this.settings.syncConfigFolder,
				this.settings.configExcludePatterns,
				this.manifest.id
			);
			const vault = new ObsidianVaultAdapter(this.app, configScope, (path) => {
				// Creating a note can create its folders too: those events are ours.
				const parts = path.split("/");
				for (let i = 1; i <= parts.length; i++) this.syncState.noteOwnWrite(parts.slice(0, i).join("/"));
			});

			const result = await runSyncPass({
				vault,
				isOpen: (path) => this.isOpenInEditor(path),
				maxMtimeFixesPerPass: Platform.isMobile ? MOBILE_MTIME_FIXES_PER_PASS : undefined,
				shouldSync: (path) => vault.shouldSync(path),
				remote: new S3RemoteAdapter(s3Config, keys, this.remoteMetaCache),
				manifest: this.syncManifest,
				deviceName: this.settings.deviceName || "unknown-device",
				hashFn: (bytes) => keyedContentHash(keys.contentHashKey, bytes),
				persistManifest: () => this.persist(),
				baseCache: this.baseCache,
				log: (msg) => console.log(`[twine] ${msg}`),
			});

			this.settings.lastSyncedAt = Date.now();
			// Idle passes change nothing in the persisted stores, so skip the
			// ~1.5 MB data.json write unless something actually changed.
			await this.persist(false);

			for (const conflict of result.conflictCopies) this.notifyConflict(conflict.path, conflict.copyPath);
			clean = result.errors.length === 0;

			if (result.errors.length > 0) {
				this.updateStatusBar("error", `${result.errors.length} file(s) failed`);
				this.notifyError("files-failed", `Twine: ${result.errors.length} file(s) failed to sync — see console.`);
			} else {
				this.lastErrorKey = undefined;
				this.updateStatusBar("idle", new Date().toLocaleTimeString());

				// addStatusBarItem() isn't supported on Obsidian mobile at all (desktop-only
				// API), so the status bar above is silently invisible there. Mobile users'
				// only feedback is this Notice — shown only when a pass actually changed
				// something, not on every idle poll, so it doesn't spam every ~20s.
				const actedCount = result.plan.filter((entry) => entry.action !== "noop").length;
				if (Platform.isMobile && actedCount > 0) {
					this.notifySuccess(`🧵 Twine: synced ${actedCount} file${actedCount === 1 ? "" : "s"}.`);
				}
			}
		} catch (error) {
			this.updateStatusBar("error");
			if (error instanceof PassphraseMismatchError) {
				console.error("[twine] passphrase mismatch for this bucket");
				this.notifyError("passphrase", "🧵 Twine: passphrase doesn't match this bucket — check Settings → Twine.");
			} else {
				console.error("[twine] sync pass failed", error);
				this.notifyError(`failed:${String(error)}`, `Twine failed: ${String(error)}`);
			}
		} finally {
			this.syncState.passFinished(clean);
		}
	}

	/** Key of the last error notice shown, so the same failure repeating every
	 * pass (offline, bad keys) shows one notice instead of one per interval.
	 * Cleared by the next successful pass. */
	private lastErrorKey?: string;

	private notifyError(key: string, message: string): void {
		if (this.settings.notificationLevel === "none") return;
		if (key === this.lastErrorKey) return;
		this.lastErrorKey = key;
		new Notice(message);
	}

	/** A conflicted copy means an edit made here is no longer in the note
	 * itself, so it is shown at the errors-only level too, until tapped. */
	private notifyConflict(path: string, copyPath: string): void {
		if (this.settings.notificationLevel === "none") return;
		const name = (p: string) => p.slice(p.lastIndexOf("/") + 1);
		// One notice at a time: further copies update it rather than stacking a
		// new notice per copy over the editor. Tapping it closes it; the next
		// copy then starts a fresh one.
		// Native notices keep their containerEl in the page hidden while shown;
		// fall back to noticeEl for older Obsidian and test doubles.
		const stillShown =
			this.conflictNotice?.containerEl?.isConnected === true ||
			this.conflictNotice?.noticeEl?.isConnected === true;
		if (!stillShown) this.conflictCounts.clear();
		this.conflictCounts.set(path, (this.conflictCounts.get(path) ?? 0) + 1);

		let message: string;
		if (this.conflictCounts.size === 1 && this.conflictCounts.get(path) === 1) {
			message = `🧵 Twine: "${name(path)}" changed on another device too. This device's version is kept as "${name(copyPath)}".`;
		} else {
			const list = [...this.conflictCounts].map(([p, n]) => (n === 1 ? `"${name(p)}"` : `"${name(p)}" (${n})`)).join(", ");
			const total = [...this.conflictCounts.values()].reduce((a, b) => a + b, 0);
			message = `🧵 Twine: ${total} conflicted copies of ${list}. This device's versions are kept beside each note.`;
		}
		if (stillShown) this.conflictNotice!.setMessage(message);
		else this.conflictNotice = new Notice(message, 0);
	}

	private notifySuccess(message: string): void {
		if (this.settings.notificationLevel === "all") new Notice(message);
	}
}
