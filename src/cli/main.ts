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
