/**
 * Minimal glob matching for exclusion patterns, so no dependency is needed.
 *
 * - `*` matches any run of characters except `/`
 * - `**` matches any run of characters, `/` included
 * - `?` matches one character except `/`
 * - a pattern ending in `/` matches that folder and everything under it
 *
 * Matching is case-sensitive and anchored to the whole path.
 */
export function globToRegExp(pattern: string): RegExp {
	let source = pattern.endsWith("/") ? `${pattern}**` : pattern;
	source = source.replace(/^\/+/, "");

	let out = "";
	for (let i = 0; i < source.length; i++) {
		const ch = source[i];
		if (ch === "*") {
			if (source[i + 1] === "*") {
				i++;
				// "**/" also matches zero folders, so "**/x" matches "x".
				if (source[i + 1] === "/") {
					i++;
					out += "(?:.*/)?";
				} else {
					out += ".*";
				}
			} else {
				out += "[^/]*";
			}
		} else if (ch === "?") {
			out += "[^/]";
		} else {
			out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
		}
	}
	return new RegExp(`^${out}$`);
}

/** Splits a settings text area into patterns: one per line, blank lines and `#` comments ignored. */
export function parsePatternList(text: string): string[] {
	return text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith("#"));
}
