import { promises as fs } from "node:fs";
import * as nodePath from "node:path";
import { PassphraseMismatchError } from "../store/sync-meta";
import { CliConfig, ConfigError, loadCliConfig, redactSecrets } from "./config";
import { acquireLock, Lock, LockHeldError } from "./lock";
import { createNodeFetcher } from "./node-fetcher";
import { defaultStatePath, isInside } from "./state";
import { CliSyncSession, PassSummary } from "./sync-session";
import { Fetcher } from "../store/s3-client";
import { runInit } from "./init";

declare const TWINE_VERSION: string;

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_LOCKED = 2;

const USAGE = `Usage: twine-cli sync --vault <dir> --config <file> [options]
       twine-cli init --vault <dir> --config <file> [--device-name <name>] [--force]

sync: syncs a vault folder with the Twine bucket that the Obsidian apps use.
init: writes the config file from a setup code (Settings → Twine → Copy setup
      code). The code and its password are read from a prompt, or as two lines
      on stdin; never pass them as arguments.

Options:
  --vault <dir>       Vault folder (created if missing).
  --config <file>     JSON config with the plugin's field names (chmod 600).
  --state <file>      Sync state file (default: ~/.local/state/twine/<vault hash>.json).
  --once              One sync pass, then exit (default).
  --watch <seconds>   Keep running, one pass every <seconds>.
  --verbose           Log every file action.
  --device-name <n>   init: this device's name in conflicted copies (default: host name).
  --force             init: replace an existing config file.
  --version, --help

Exit codes: 0 synced, 1 error, 2 another run holds the lock.`;

export interface CliArgs {
	command: "sync" | "init" | "help" | "version";
	vault?: string;
	config?: string;
	state?: string;
	watchSeconds?: number;
	verbose: boolean;
	deviceName?: string;
	force?: boolean;
}

export class UsageError extends Error {}

export function parseArgs(argv: string[]): CliArgs {
	const args: CliArgs = { command: "help", verbose: false };
	const rest = [...argv];
	const first = rest[0];
	if (first === "--help" || first === "-h" || first === undefined) return args;
	if (first === "--version" || first === "-v") return { ...args, command: "version" };
	if (first !== "sync" && first !== "init") throw new UsageError(`Unknown command: ${first}`);
	args.command = first;
	rest.shift();

	const value = (flag: string): string => {
		const v = rest.shift();
		if (v === undefined || v.startsWith("--")) throw new UsageError(`${flag} needs a value.`);
		return v;
	};
	while (rest.length > 0) {
		const flag = rest.shift()!;
		switch (flag) {
			case "--vault":
				args.vault = value(flag);
				break;
			case "--config":
				args.config = value(flag);
				break;
			case "--state":
				args.state = value(flag);
				break;
			case "--once":
				args.watchSeconds = undefined;
				break;
			case "--watch": {
				const seconds = Number(value(flag));
				if (!Number.isFinite(seconds) || seconds < 5) throw new UsageError("--watch needs a number of seconds, at least 5.");
				args.watchSeconds = seconds;
				break;
			}
			case "--verbose":
				args.verbose = true;
				break;
			case "--device-name":
				args.deviceName = value(flag);
				break;
			case "--force":
				args.force = true;
				break;
			case "--help":
			case "-h":
				return { ...args, command: "help" };
			default:
				throw new UsageError(`Unknown option: ${flag}`);
		}
	}
	if (!args.vault) throw new UsageError("--vault is required.");
	if (!args.config) throw new UsageError("--config is required.");
	return args;
}

export interface CliIo {
	out: (line: string) => void;
	err: (line: string) => void;
	fetcher?: Fetcher;
	/** Resolves when the process is asked to stop (SIGINT/SIGTERM). */
	stopSignal?: Promise<void>;
	/** Reads one line without echoing it (init's code and password). */
	readSecret?: (prompt: string) => Promise<string>;
}

const stamp = () => new Date().toISOString();

export function formatSummary(summary: PassSummary): string {
	const c = summary.counts;
	const parts = [
		c.uploadLocal && `${c.uploadLocal} uploaded`,
		c.downloadRemote && `${c.downloadRemote} downloaded`,
		c.deleteLocal && `${c.deleteLocal} deleted here`,
		c.deleteRemote && `${c.deleteRemote} deleted remotely`,
		c.conflict && `${c.conflict} conflict${c.conflict === 1 ? "" : "s"}`,
		summary.errors.length && `${summary.errors.length} failed`,
	].filter(Boolean);
	return parts.length > 0 ? `synced: ${parts.join(", ")}` : "synced: no changes";
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
	let args: CliArgs;
	try {
		args = parseArgs(argv);
	} catch (e) {
		io.err(`twine-cli: ${(e as Error).message}\n\n${USAGE}`);
		return EXIT_ERROR;
	}
	if (args.command === "help") {
		io.out(USAGE);
		return EXIT_OK;
	}
	if (args.command === "version") {
		io.out(typeof TWINE_VERSION === "string" ? TWINE_VERSION : "dev");
		return EXIT_OK;
	}
	if (args.command === "init") return runInit(args, io);

	let config: CliConfig | undefined;
	let lock: Lock | undefined;
	const report = (e: unknown) => {
		let message: string;
		if (e instanceof PassphraseMismatchError) message = "passphrase doesn't match this bucket (check the config's passphrase).";
		else if (e instanceof Error) message = e.message;
		else message = String(e);
		io.err(`${stamp()} error: ${redactSecrets(message, config)}`);
	};

	try {
		config = await loadCliConfig(args.config!);
		const vaultDir = nodePath.resolve(args.vault!);
		const explicitState = args.state || config.statePath;
		const statePath = explicitState ? nodePath.resolve(explicitState) : defaultStatePath(vaultDir);
		if (isInside(vaultDir, statePath)) throw new ConfigError("The state file must be outside the vault, or it would sync.");
		await fs.mkdir(vaultDir, { recursive: true });

		try {
			lock = await acquireLock(`${statePath}.lock`);
		} catch (e) {
			if (e instanceof LockHeldError) {
				io.err(`${stamp()} ${e.message} Exiting.`);
				return EXIT_LOCKED;
			}
			throw e;
		}

		const session = new CliSyncSession({
			vaultDir,
			config,
			statePath,
			fetcher: io.fetcher ?? createNodeFetcher(),
			log: args.verbose ? (m) => io.out(`${stamp()} ${redactSecrets(m, config)}`) : undefined,
		});

		const pass = async (): Promise<boolean> => {
			try {
				const summary = await session.runPass();
				if (args.verbose) for (const a of summary.actions) io.out(`${stamp()} ${a.action} ${a.path}`);
				io.out(`${stamp()} ${formatSummary(summary)}`);
				for (const failure of summary.errors) io.err(`${stamp()} failed: ${failure.path}: ${redactSecrets(failure.message, config)}`);
				return summary.errors.length === 0;
			} catch (e) {
				report(e);
				return false;
			}
		};

		if (args.watchSeconds === undefined) return (await pass()) ? EXIT_OK : EXIT_ERROR;

		let stopped = false;
		let wake: (() => void) | undefined;
		void io.stopSignal?.then(() => {
			stopped = true;
			wake?.();
		});
		while (!stopped) {
			await pass();
			if (stopped) break;
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, args.watchSeconds! * 1000);
				wake = () => {
					clearTimeout(timer);
					resolve();
				};
			});
		}
		return EXIT_OK;
	} catch (e) {
		report(e);
		return EXIT_ERROR;
	} finally {
		await lock?.release();
	}
}
