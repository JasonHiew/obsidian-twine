import { globToRegExp, parsePatternList } from "../util/glob";

/**
 * Decides which paths inside the vault's config folder (usually `.obsidian`)
 * take part in sync. Obsidian's file index never includes the config folder,
 * so these files are listed and written through the raw data adapter instead
 * (see obsidian-vault-adapter.ts); this class only answers "is this path in scope".
 *
 * Twine's own plugin folder is always out of scope, whatever the settings say:
 * its data.json holds the bucket keys, the passphrase and this device's sync
 * manifest, which must never be shared with another device, and keeping the
 * whole folder out also covers any file a later version stores there. Each
 * device installs and updates Twine itself (BRAT or the plugin browser).
 */
export class ConfigSyncScope {
	private readonly excludes: RegExp[];
	private readonly prefix: string;

	constructor(
		readonly configDir: string,
		readonly enabled: boolean,
		excludePatterns: string,
		private readonly ownPluginId: string
	) {
		this.prefix = `${configDir}/`;
		this.excludes = parsePatternList(excludePatterns).map(globToRegExp);
	}

	/** True for the config folder itself and anything inside it. */
	isConfigPath(path: string): boolean {
		return path === this.configDir || path.startsWith(this.prefix);
	}

	/** Whether a config-folder path is synced. Callers check isConfigPath first. */
	includesConfigPath(path: string): boolean {
		if (!this.enabled || !path.startsWith(this.prefix)) return false;
		const relative = path.slice(this.prefix.length);
		if (relative === `plugins/${this.ownPluginId}` || relative.startsWith(`plugins/${this.ownPluginId}/`)) return false;
		return !this.excludes.some((re) => re.test(relative));
	}
}

export const DEFAULT_CONFIG_EXCLUDES = [
	"# One pattern per line, relative to the config folder. * and ** work; a trailing / means a folder.",
	"# Twine's own plugin folder (keys, passphrase, sync state) is never synced, whatever is listed here.",
	"workspace.json",
	"workspace-mobile.json",
	"# Each device keeps its own list of enabled plugins: Obsidian drops any plugin whose files it can't",
	"# load when it saves this list, so syncing it lets one device switch plugins off on the others.",
	"community-plugins.json",
	"plugins/text-extractor/cache/",
	"**/.DS_Store",
].join("\n");
