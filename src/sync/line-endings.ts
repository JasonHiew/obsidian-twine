/**
 * Line-ending-only differences (CRLF on one device, LF on another, often from
 * git's autocrlf) are not edits. Without this check they become conflicts and
 * leave a conflicted-copy file behind that is identical to the original apart
 * from invisible carriage returns.
 */

const CR = 0x0d;
const LF = 0x0a;

/** Text only: valid UTF-8 with no NUL bytes. Binary files are never compared this way. */
function isText(bytes: Uint8Array): boolean {
	if (bytes.includes(0)) return false;
	try {
		new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		return true;
	} catch {
		return false;
	}
}

/** The bytes with every CR that precedes an LF removed. */
export function toLf(bytes: Uint8Array): Uint8Array {
	const out = new Uint8Array(bytes.byteLength);
	let n = 0;
	for (let i = 0; i < bytes.byteLength; i++) {
		if (bytes[i] === CR && bytes[i + 1] === LF) continue;
		out[n++] = bytes[i];
	}
	return out.slice(0, n);
}

function hasCrlf(bytes: Uint8Array): boolean {
	for (let i = 0; i < bytes.byteLength - 1; i++) {
		if (bytes[i] === CR && bytes[i + 1] === LF) return true;
	}
	return false;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.byteLength !== b.byteLength) return false;
	for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
	return true;
}

/**
 * For two versions of a text file that differ only in line endings, says which
 * side to keep: the one with plain LF endings (what git stores with `* -text`
 * and what every platform's Obsidian writes). Returns undefined when the
 * contents really differ, or either side is not text.
 */
export function lineEndingOnlyWinner(local: Uint8Array, remote: Uint8Array): "local" | "remote" | undefined {
	if (bytesEqual(local, remote)) return undefined; // not a line-ending difference; caller's normal path applies
	if (!isText(local) || !isText(remote)) return undefined;
	if (!bytesEqual(toLf(local), toLf(remote))) return undefined;
	if (!hasCrlf(local)) return "local";
	if (!hasCrlf(remote)) return "remote";
	// Both mixed: neither is plain LF. Keep the remote (the usual canonical side).
	return "remote";
}
