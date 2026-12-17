import { describe, expect, it } from "vitest";
import { ConfigSyncScope, DEFAULT_CONFIG_EXCLUDES } from "../src/sync/config-scope";
import { globToRegExp, parsePatternList } from "../src/util/glob";

describe("globToRegExp", () => {
	const matches = (pattern: string, path: string) => globToRegExp(pattern).test(path);

	it("matches * within one folder only", () => {
		expect(matches("workspace*.json", "workspace-mobile.json")).toBe(true);
		expect(matches("plugins/*/data.json", "plugins/dataview/data.json")).toBe(true);
		expect(matches("plugins/*/data.json", "plugins/a/b/data.json")).toBe(false);
	});

	it("matches ** across folders, including none", () => {
		expect(matches("**/.DS_Store", ".DS_Store")).toBe(true);
		expect(matches("**/.DS_Store", "themes/x/.DS_Store")).toBe(true);
		expect(matches("plugins/**", "plugins/a/b/c.js")).toBe(true);
	});

	it("treats a trailing slash as a whole folder", () => {
		expect(matches("plugins/text-extractor/cache/", "plugins/text-extractor/cache/abc.json")).toBe(true);
		expect(matches("plugins/text-extractor/cache/", "plugins/text-extractor/main.js")).toBe(false);
	});

	it("escapes regex characters and anchors the whole path", () => {
		expect(matches("app.json", "appXjson")).toBe(false);
		expect(matches("app.json", "x/app.json")).toBe(false);
		expect(matches("a?c", "abc")).toBe(true);
	});

	it("skips blank lines and comments in a pattern list", () => {
		expect(parsePatternList("# note\n\n  a.json \r\nb/\n")).toEqual(["a.json", "b/"]);
	});
});

describe("ConfigSyncScope", () => {
	const scope = (enabled = true, patterns = DEFAULT_CONFIG_EXCLUDES) => new ConfigSyncScope(".obsidian", enabled, patterns, "twine");

	it("includes nothing while turned off", () => {
		expect(scope(false).includesConfigPath(".obsidian/app.json")).toBe(false);
	});

	it("includes plugin code and settings, excludes the defaults", () => {
		const s = scope();
		expect(s.includesConfigPath(".obsidian/app.json")).toBe(true);
		expect(s.includesConfigPath(".obsidian/plugins/dataview/main.js")).toBe(true);
		expect(s.includesConfigPath(".obsidian/plugins/dataview/data.json")).toBe(true);
		expect(s.includesConfigPath(".obsidian/workspace.json")).toBe(false);
		expect(s.includesConfigPath(".obsidian/workspace-mobile.json")).toBe(false);
		expect(s.includesConfigPath(".obsidian/community-plugins.json")).toBe(false);
		expect(s.includesConfigPath(".obsidian/core-plugins.json")).toBe(true);
		expect(s.includesConfigPath(".obsidian/plugins/text-extractor/cache/x.json")).toBe(false);
	});

	it("never includes anything in its own plugin folder, even with no patterns", () => {
		const s = scope(true, "");
		expect(s.includesConfigPath(".obsidian/plugins/twine/data.json")).toBe(false);
		expect(s.includesConfigPath(".obsidian/plugins/twine/main.js")).toBe(false);
		expect(s.includesConfigPath(".obsidian/plugins/twine/backup/data.json")).toBe(false);
		expect(s.includesConfigPath(".obsidian/plugins/twine-other/main.js")).toBe(true);
	});

	it("only answers for paths inside the config folder", () => {
		const s = scope();
		expect(s.isConfigPath(".obsidian/app.json")).toBe(true);
		expect(s.isConfigPath(".obsidianx/app.json")).toBe(false);
		expect(s.includesConfigPath("Notes/a.md")).toBe(false);
	});
});
