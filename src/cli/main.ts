import { runCli } from "./twine-cli";

// Entry point of the bundled twine-cli.mjs. Kept apart from twine-cli.ts so
// tests can import runCli() without starting a run.

const major = Number(process.versions.node.split(".")[0]);
if (major < 20) {
	console.error(`twine-cli needs Node 20 or newer (this is ${process.versions.node}).`);
	process.exit(1);
}

const stopSignal = new Promise<void>((resolve) => {
	process.once("SIGINT", () => resolve());
	process.once("SIGTERM", () => resolve());
});

runCli(process.argv.slice(2), {
	out: (line) => console.log(line),
	err: (line) => console.error(line),
	stopSignal,
	readSecret: process.stdin.isTTY ? readHidden : readStdinLine,
}).then(
	// exitCode rather than process.exit(): exiting while fetch's sockets are
	// still closing can abort Node on Windows. Nothing is left to keep the
	// process alive once runCli() returns.
	(code) => {
		process.exitCode = code;
	},
	(e) => {
		console.error(`twine-cli: unexpected failure: ${e instanceof Error ? e.name : "error"}`);
		process.exitCode = 1;
	}
);

/** Prompt on stderr, read one line from the terminal without echoing it. */
function readHidden(prompt: string): Promise<string> {
	return new Promise((resolve) => {
		process.stderr.write(prompt);
		const stdin = process.stdin;
		stdin.setRawMode(true);
		stdin.resume();
		stdin.setEncoding("utf8");
		let line = "";
		const onData = (chunk: string) => {
			for (const ch of chunk) {
				if (ch === "\r" || ch === "\n") {
					stdin.off("data", onData);
					stdin.setRawMode(false);
					stdin.pause();
					process.stderr.write("\n");
					// Terminals wrap a paste in bracketed-paste markers; drop them.
					resolve(line.split("\u001b[200~").join("").split("\u001b[201~").join(""));
					return;
				}
				if (ch === "\u0003") {
					stdin.setRawMode(false);
					process.stderr.write("\n");
					process.exit(130);
				}
				if (ch === "\u007f" || ch === "\b") line = line.slice(0, -1);
				else line += ch;
			}
		};
		stdin.on("data", onData);
	});
}

let stdinLines: Promise<string[]> | undefined;

/** Successive lines of piped stdin: `printf '%s\n' "$CODE" "$PASSWORD" | twine-cli init …`. */
async function readStdinLine(): Promise<string> {
	stdinLines ??= (async () => {
		const chunks: Buffer[] = [];
		for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
		return Buffer.concat(chunks).toString("utf8").split(/\r?\n/);
	})();
	return (await stdinLines).shift() ?? "";
}
