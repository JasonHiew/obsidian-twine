import { DEFAULT_CONFIG_EXCLUDES } from "./sync/config-scope";

export interface TwineSettings {
	endpoint: string; // e.g. "https://<accountid>.r2.cloudflarestorage.com"
	region: string; // "auto" for R2
	bucket: string;
	accessKeyId: string;
	secretAccessKey: string;
	/** Base64 PBKDF2 salt. Generated once on first setup, never regenerated. */
	saltBase64: string;
	/**
	 * Cached locally so sync can run unattended (foreground timer, app-open)
	 * without prompting every launch. Accepted risk for a personal-use tool
	 * (see plan risk #3): plaintext in data.json, same tier as the R2 keys
	 * already stored here. Never leaves the device or gets uploaded anywhere.
	 */
	passphrase: string;
	/**
	 * Raw recovery-key string (see crypto.ts exportRecoveryKey/importRecoveryKey),
	 * imported via Settings when the passphrase is unknown but a previously
	 * exported recovery key is on hand (BACKLOG.md #9). When set, this takes
	 * priority over `passphrase` for deriving sync keys — see main.ts getKeys().
	 * Same trust tier as `passphrase`/the R2 keys already stored here: plaintext
	 * in data.json, never leaves the device or gets uploaded anywhere.
	 */
	importedRecoveryKey: string;
	deviceName: string;
	/** Run periodic sync checks while Obsidian is open (engassa/obsidian-twine#2). */
	automaticSyncEnabled: boolean;
	syncIntervalSeconds: number;
	/** Run a debounced sync after vault file events (engassa/obsidian-twine#2). */
	fileChangeSyncEnabled: boolean;
	/** Quiet period after the last file event before syncing. null means the
	 * platform default: shorter on mobile, where the app can be left at any
	 * moment (see defaultDebounceSeconds). */
	fileChangeDebounceSeconds: number | null;
	/** On mobile, show a notice while this device's edits are uploading or
	 * failed to upload, asking to keep Obsidian open. The coloured bar at the
	 * top of the screen shows either way. */
	mobileSyncNotice: boolean;
	lastSyncedAt: number | null;
	/** Also sync the vault's config folder (usually .obsidian): plugins, their
	 * settings, themes, snippets, hotkeys. Off by default: every device syncing
	 * this bucket needs a Twine version that understands config files before
	 * any device turns it on. */
	syncConfigFolder: boolean;
	/** Exclusion patterns relative to the config folder, one per line. */
	configExcludePatterns: string;
	/** Which sync-pass notices to show. "all" is upstream behaviour (errors,
	 * plus "synced N files" on mobile); "errors" drops the success notices;
	 * "none" shows nothing (the desktop status bar still reports state).
	 * In every mode a repeated identical error is shown once until a pass succeeds. */
	notificationLevel: NotificationLevel;
}

export type NotificationLevel = "all" | "errors" | "none";

export const DEFAULT_SETTINGS: TwineSettings = {
	endpoint: "",
	region: "auto",
	bucket: "",
	accessKeyId: "",
	secretAccessKey: "",
	saltBase64: "",
	passphrase: "",
	importedRecoveryKey: "",
	deviceName: "",
	automaticSyncEnabled: true,
	syncIntervalSeconds: 20,
	fileChangeSyncEnabled: true,
	fileChangeDebounceSeconds: null,
	mobileSyncNotice: true,
	lastSyncedAt: null,
	syncConfigFolder: false,
	configExcludePatterns: DEFAULT_CONFIG_EXCLUDES,
	notificationLevel: "all",
};

/** File-change debounce when the setting is empty. Desktop keeps the old
 * 1.2 s; mobile waits less, since an edit still waiting when the app is left
 * stays on the phone until it is opened again. */
export function defaultDebounceSeconds(isMobile: boolean): number {
	return isMobile ? 0.5 : 1.2;
}

export function effectiveDebounceMs(settings: Pick<TwineSettings, "fileChangeDebounceSeconds">, isMobile: boolean): number {
	const seconds = settings.fileChangeDebounceSeconds ?? defaultDebounceSeconds(isMobile);
	return Math.round(seconds * 1000);
}
