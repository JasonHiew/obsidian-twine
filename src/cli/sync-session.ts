import * as nodePath from "node:path";
import { DerivedKeys, deriveKeys, importRecoveryKey, keyedContentHash } from "../crypto/crypto";
import { RemoteMetaCache } from "../store/remote-meta-cache";
import { Fetcher, S3Config } from "../store/s3-client";
import { S3RemoteAdapter } from "../store/s3-remote-adapter";
import { getOrCreateSharedSalt, verifyOrEstablishKeyCheck } from "../store/sync-meta";
import { BaseContentCache } from "../sync/base-cache";
import { ConfigSyncScope } from "../sync/config-scope";
import { SyncManifest } from "../sync/manifest";
import { runSyncPass } from "../sync/sync-engine";
import { SyncAction } from "../sync/types";
import { CliConfig } from "./config";
import { FsVaultAdapter } from "./fs-vault-adapter";
import { CliState, readState, writeState } from "./state";

/** Twine's plugin id: its folder under the config folder never syncs. */
export const TWINE_PLUGIN_ID = "twine";

export interface PassSummary {
	counts: Record<SyncAction, number>;
	/** Every path the pass acted on (noops left out). */
	actions: { path: string; action: SyncAction }[];
	errors: { path: string; message: string }[];
}

export interface SyncSessionOptions {
	vaultDir: string;
	config: CliConfig;
	statePath: string;
	fetcher: Fetcher;
	log?: (message: string) => void;
}

/**
 * One device's sync against the bucket, the CLI's counterpart to main.ts:
 * same key derivation, key check, S3 adapter and sync engine, with the
 * vault on disk and the per-device state in a JSON file outside the vault.
 * Keys are derived once per session, so `--watch` pays PBKDF2 once.
 */
export class CliSyncSession {
	private state?: CliState;
	private keys?: DerivedKeys;
	private manifest?: SyncManifest;
	private remoteMetaCache?: RemoteMetaCache;
	private baseCache?: BaseContentCache;
	private readonly vault: FsVaultAdapter;
	private readonly s3: S3Config;
	private readonly target: string;

	constructor(private readonly options: SyncSessionOptions) {
		const { config } = options;
		this.s3 = {
			endpoint: config.endpoint,
			region: config.region,
			bucket: config.bucket,
			accessKeyId: config.accessKeyId,
			secretAccessKey: config.secretAccessKey,
			fetcher: options.fetcher,
		};
		this.target = `${config.endpoint}|${config.region}|${config.bucket}`;
		const scope = new ConfigSyncScope(config.configDir, config.syncConfigFolder, config.configExcludePatterns, TWINE_PLUGIN_ID);
		this.vault = new FsVaultAdapter(options.vaultDir, scope);
	}

	async runPass(): Promise<PassSummary> {
		await this.prepare();
		const result = await runSyncPass({
			vault: this.vault,
			shouldSync: (path) => this.vault.shouldSync(path),
			remote: new S3RemoteAdapter(this.s3, this.keys!, this.remoteMetaCache),
			manifest: this.manifest!,
			deviceName: this.options.config.deviceName || "twine-cli",
			hashFn: (bytes) => keyedContentHash(this.keys!.contentHashKey, bytes),
			persistManifest: () => this.persist(),
			baseCache: this.baseCache,
			log: this.options.log,
		});

		this.state!.lastSyncedAt = Date.now();
		await this.persist();

		const counts: Record<SyncAction, number> = {
			noop: 0,
			uploadLocal: 0,
			downloadRemote: 0,
			conflict: 0,
			deleteLocal: 0,
			deleteRemote: 0,
		};
		for (const entry of result.plan) counts[entry.action]++;
		return {
			counts,
			actions: result.plan.filter((e) => e.action !== "noop").map((e) => ({ path: e.path, action: e.action })),
			errors: result.errors.map((e) => ({ path: e.path, message: e.error instanceof Error ? e.error.message : String(e.error) })),
		};
	}

	private async prepare(): Promise<void> {
		if (!this.state) {
			const state = await readState(this.options.statePath, this.options.vaultDir);
			if (state.target && state.target !== this.target) {
				// A manifest from another bucket would read every file missing
				// there as deleted. Start a separate state file instead.
				throw new Error(
					`State file ${this.options.statePath} was built against another bucket or endpoint. Pass --state <new file> to sync this vault with a different bucket.`
				);
			}
			state.target = this.target;
			this.state = state;
			this.manifest = SyncManifest.fromJSON(state.manifest);
			this.remoteMetaCache = RemoteMetaCache.fromJSON(state.remoteMetaCache);
		}

		if (!this.keys) {
			const { config } = this.options;
			let keys: DerivedKeys;
			if (config.importedRecoveryKey) {
				keys = await importRecoveryKey(config.importedRecoveryKey);
			} else {
				const salt = config.saltBase64 || this.state.saltBase64 || (await getOrCreateSharedSalt(this.s3));
				this.state.saltBase64 = salt;
				keys = await deriveKeys(config.passphrase, salt);
			}
			await verifyOrEstablishKeyCheck(this.s3, keys);
			this.keys = keys;
			// Entries that don't decrypt with these keys are dropped as misses.
			this.baseCache = BaseContentCache.fromJSON(keys.contentKey, this.state.baseCache);
		}
	}

	private async persist(): Promise<void> {
		const state = this.state!;
		state.manifest = this.manifest!.toJSON();
		state.remoteMetaCache = this.remoteMetaCache!.toJSON();
		state.baseCache = this.baseCache?.toJSON() ?? state.baseCache;
		state.vault = nodePath.resolve(this.options.vaultDir);
		await writeState(this.options.statePath, state);
	}
}
