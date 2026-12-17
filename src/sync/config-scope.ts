import { globToRegExp, parsePatternList } from "../util/glob";

/**
 * Decides which paths inside the vault's config folder (usually `.obsidian`)
 * take part in sync. Obsidian's file index never includes the config folder,
 * so these files are listed and written through the raw data adapter instead
 * (see obsidian-vault-adapter.ts); this class only answers "is this path in scope".
 *
 * Twine's own data.json is always out of scope, whatever the settings say: it
 * holds the bucket keys, the passphrase and this device's sync manifest, which
 * must never be shared with another device.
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
		if (relative === `plugins/${this.ownPluginId}/data.json`) return false;
		return !this.excludes.some((re) => re.test(relative));
	}
}

export const DEFAULT_CONFIG_EXCLUDES = [
	"# One pattern per line, relative to the config folder. * and ** work; a trailing / means a folder.",
	"# Twine's own settings (keys, passphrase, sync state) are never synced, whatever is listed here.",
	"workspace.json",
	"workspace-mobile.json",
	"plugins/text-extractor/cache/",
	"**/.DS_Store",
].join("\n");
