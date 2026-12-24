import { App, Notice, Platform, PluginSettingTab, Setting } from "obsidian";
import type TwinePlugin from "../main";
import { deriveKeys, exportRecoveryKey, importRecoveryKey } from "./crypto/crypto";
import { defaultDebounceSeconds, NotificationLevel } from "./settings-schema";
import { PassphraseMismatchError } from "./store/sync-meta";
import { splitEndpointAndBucket } from "./util/endpoint";
import { createSetupCode, generateSetupPassword, payloadFromSettings } from "./setup-code/setup-code";
import { PasteSetupCodeModal, SetupCodeCreatedModal } from "./setup-code/setup-code-modals";

export class TwineSettingTab extends PluginSettingTab {
	constructor(
		app: App,
		private readonly plugin: TwinePlugin
	) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		const settings = this.plugin.settings;

		containerEl.createEl("p", {
			text: "🧵 Syncs this vault to your own S3-compatible bucket (Cloudflare R2, Backblaze B2). Nothing leaves this device unencrypted.",
		});

		new Setting(containerEl)
			.setName("Endpoint")
			.setDesc(
				"e.g. https://<accountid>.r2.cloudflarestorage.com — pasting the bucket URL " +
					"straight from the Cloudflare dashboard (with the bucket name in the path) works too, it'll auto-split."
			)
			.addText((text) => {
				text.setPlaceholder("https://<accountid>.r2.cloudflarestorage.com");
				text.setValue(settings.endpoint).onChange(async (value) => {
					const trimmed = value.trim();
					const split = splitEndpointAndBucket(trimmed);

					if (split) {
						settings.endpoint = split.endpoint;
						settings.bucket = split.bucket;
						await this.plugin.saveSettings();
						this.display(); // re-render so the Bucket field reflects the split value
						return;
					}

					settings.endpoint = trimmed;
					await this.plugin.saveSettings();
				});
			});

		new Setting(containerEl)
			.setName("Region")
			.setDesc('"auto" for R2')
			.addText((text) =>
				text.setValue(settings.region).onChange(async (value) => {
					settings.region = value.trim();
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl).setName("Bucket").addText((text) => {
			text.setPlaceholder("my-vault-bucket");
			text.setValue(settings.bucket).onChange(async (value) => {
				settings.bucket = value.trim();
				await this.plugin.saveSettings();
			});
		});

		new Setting(containerEl).setName("Access key ID").addText((text) => {
			text.setPlaceholder("R2 API token access key ID");
			text.setValue(settings.accessKeyId).onChange(async (value) => {
				settings.accessKeyId = value.trim();
				await this.plugin.saveSettings();
			});
		});

		new Setting(containerEl).setName("Secret access key").addText((text) => {
			text.inputEl.type = "password";
			text.setPlaceholder("R2 API token secret access key");
			text.setValue(settings.secretAccessKey).onChange(async (value) => {
				settings.secretAccessKey = value.trim();
				await this.plugin.saveSettings();
			});
		});

		new Setting(containerEl)
			.setName("Test connection")
			.setDesc("Checks the endpoint/bucket/keys above actually reach the bucket, before you rely on them.")
			.addButton((button) =>
				button.setButtonText("Test connection").onClick(async () => {
					button.setDisabled(true).setButtonText("Testing…");
					try {
						await this.plugin.testConnection();
						new Notice("✅ Connected — bucket reachable.");
					} catch (error) {
						new Notice(`❌ Connection failed: ${String(error instanceof Error ? error.message : error)}`);
					} finally {
						button.setDisabled(false).setButtonText("Test connection");
					}
				})
			);

		new Setting(containerEl)
			.setName("Device name")
			.setDesc("Used to label conflict-copy files, e.g. \"laptop\" or \"phone\".")
			.addText((text) =>
				text.setValue(settings.deviceName).onChange(async (value) => {
					settings.deviceName = value.trim();
					await this.plugin.saveSettings();
				})
			);

		// Automatic sync settings: from engassa/obsidian-twine#2 by David Petkov,
		// with the debounce left empty for a per-platform default.
		new Setting(containerEl).setName("Automatic sync").setHeading();

		new Setting(containerEl)
			.setName("Sync on a schedule")
			.setDesc("Periodically check for changes while Obsidian is open.")
			.addToggle((toggle) =>
				toggle.setValue(settings.automaticSyncEnabled).onChange(async (value) => {
					settings.automaticSyncEnabled = value;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName("Sync interval (seconds)")
			.setDesc("How often the scheduled check runs while the app is open.")
			.addText((text) =>
				text.setValue(String(settings.syncIntervalSeconds)).onChange(async (value) => {
					const n = Number(value);
					if (Number.isFinite(n) && n > 0) {
						settings.syncIntervalSeconds = n;
						await this.plugin.saveSettings();
					}
				})
			);

		new Setting(containerEl)
			.setName("Sync on file changes")
			.setDesc("Start a sync after vault files are created, modified, deleted, or renamed.")
			.addToggle((toggle) =>
				toggle.setValue(settings.fileChangeSyncEnabled).onChange(async (value) => {
					settings.fileChangeSyncEnabled = value;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName("File-change delay (seconds)")
			.setDesc(
				`Wait this long after the last file change before syncing. Leave empty for the default: ` +
					`${defaultDebounceSeconds(true)} s on mobile, ${defaultDebounceSeconds(false)} s on desktop.`
			)
			.addText((text) =>
				text
					.setPlaceholder(String(defaultDebounceSeconds(Platform.isMobile)))
					.setValue(settings.fileChangeDebounceSeconds === null ? "" : String(settings.fileChangeDebounceSeconds))
					.onChange(async (value) => {
						if (value.trim() === "") {
							settings.fileChangeDebounceSeconds = null;
							await this.plugin.saveSettings();
							return;
						}
						const n = Number(value);
						if (Number.isFinite(n) && n >= 0.1) {
							settings.fileChangeDebounceSeconds = n;
							await this.plugin.saveSettings();
						}
					})
			);

		new Setting(containerEl)
			.setName("Keep-open notice on mobile")
			.setDesc(
				"When uploading an edit made on this phone or tablet takes more than 3 s, or it failed to upload, show a notice asking to keep " +
					"Obsidian open. The bar at the top of the screen shows the same state either way: orange for an edit " +
					"not synced yet, blue while it uploads, red when the last sync failed. Twine also tries to sync when you " +
					"leave the app, but iOS and Android may pause it before that finishes."
			)
			.addToggle((toggle) =>
				toggle.setValue(settings.mobileSyncNotice).onChange(async (value) => {
					settings.mobileSyncNotice = value;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName("Notifications")
			.setDesc(
				"Which sync notices to show. Errors only hides the \"synced N files\" notices on mobile. " +
					"A conflicted copy is announced at All and Errors only. None hides every sync notice; the status bar on desktop " +
					"and the bar on mobile still show the sync state. " +
					"The same error is shown once until a sync succeeds again."
			)
			.addDropdown((dropdown) =>
				dropdown
					.addOption("all", "All")
					.addOption("errors", "Errors only")
					.addOption("none", "None")
					.setValue(settings.notificationLevel)
					.onChange(async (value) => {
						settings.notificationLevel = value as NotificationLevel;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl).setName("Config folder").setHeading();
		containerEl.createEl("p", {
			text:
				`Also sync ${this.app.vault.configDir}: plugins, their settings, themes, snippets and hotkeys. ` +
				"Every device syncing this bucket needs this version of Twine before any device turns this on. " +
				"Turn it on first on the device whose setup you want to keep: when another device joins, its " +
				"differing config files are kept as conflicted copies and the bucket's version wins. " +
				"Restart Obsidian after config changes arrive from another device. Each device keeps its own " +
				"list of enabled plugins (community-plugins.json is excluded by default), so a plugin added on " +
				"another device arrives switched off.",
		});

		new Setting(containerEl)
			.setName("Sync config folder")
			.addToggle((toggle) =>
				toggle.setValue(settings.syncConfigFolder).onChange(async (value) => {
					settings.syncConfigFolder = value;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName("Excluded config files")
			.setDesc(
				"One pattern per line, relative to the config folder. * matches within a folder, ** across " +
					"folders, a trailing / means a whole folder, # starts a comment. Twine's own plugin folder, which " +
					"holds the bucket keys and passphrase, is never synced."
			)
			.addTextArea((area) => {
				area.inputEl.rows = 7;
				area.setValue(settings.configExcludePatterns).onChange(async (value) => {
					settings.configExcludePatterns = value;
					await this.plugin.saveSettings();
				});
			});

		new Setting(containerEl).setName("Encryption passphrase").setHeading();
		containerEl.createEl("p", {
			text: "Losing this passphrase (and not having exported a recovery key) means your synced data is permanently unrecoverable. There is no server-side recovery — that's the point of end-to-end encryption.",
			cls: "mod-warning",
		});

		new Setting(containerEl).setName("Passphrase").addText((text) => {
			text.inputEl.type = "password";
			text.setValue(settings.passphrase).onChange(async (value) => {
				settings.passphrase = value;
				await this.plugin.saveSettings();
			});
		});

		new Setting(containerEl)
			.setName("Export recovery key")
			.setDesc("Back this up somewhere safe outside the vault (password manager, printed copy).")
			.addButton((button) =>
				button.setButtonText("Export").onClick(async () => {
					await this.exportRecoveryKey();
				})
			);

		new Setting(containerEl).setName("Move settings to another device").setHeading();
		containerEl.createEl("p", {
			text:
				"A setup code carries the endpoint, bucket, keys, passphrase (or imported recovery key) and config-sync " +
				"choices, encrypted with a password Twine makes up. Paste it on the new device instead of retyping " +
				"everything. The device name, sync state and caches never go in it.",
		});
		new Setting(containerEl)
			.setName("Copy setup code")
			.setDesc("Copies an encrypted code to the clipboard and shows its password once.")
			.addButton((button) =>
				button.setButtonText("Copy setup code").onClick(async () => {
					button.setDisabled(true).setButtonText("Encrypting…");
					try {
						await this.copySetupCode();
					} finally {
						button.setDisabled(false).setButtonText("Copy setup code");
					}
				})
			);
		new Setting(containerEl)
			.setName("Paste setup code")
			.setDesc("Fills these settings from another device's setup code. Asks before replacing settings already here.")
			.addButton((button) =>
				button.setButtonText("Paste setup code").onClick(() => {
					new PasteSetupCodeModal(this.app, this.plugin.hasBucketSettings(), async (payload) => {
						await this.plugin.applySetupPayload(payload);
						this.display();
					}).open();
				})
			);

		new Setting(containerEl).setName("Recovery").setHeading();

		if (settings.importedRecoveryKey) {
			containerEl.createEl("p", {
				text: "A recovery key is imported and currently in use for sync instead of the passphrase above.",
			});
			new Setting(containerEl)
				.setName("Clear imported recovery key")
				.setDesc("Reverts to using the passphrase above for sync.")
				.addButton((button) =>
					button.setButtonText("Clear").onClick(async () => {
						settings.importedRecoveryKey = "";
						await this.plugin.saveSettings();
						this.display();
					})
				);
		} else {
			containerEl.createEl("p", {
				text: "Forgot the passphrase but have a previously exported recovery key? Paste it here to sync " +
					"without it. This stores the key material on this device — same trust tier as the passphrase " +
					"and R2 keys already stored here.",
			});
			let recoveryKeyInput = "";
			new Setting(containerEl)
				.setName("Import recovery key")
				.addText((text) => {
					text.setPlaceholder("<base64>.<base64>.<base64>");
					text.onChange((value) => {
						recoveryKeyInput = value.trim();
					});
				})
				.addButton((button) =>
					button.setButtonText("Import").onClick(async () => {
						await this.importRecoveryKey(recoveryKeyInput);
					})
				);
		}

		if (settings.lastSyncedAt) {
			containerEl.createEl("p", {
				text: `Last synced: ${new Date(settings.lastSyncedAt).toLocaleString()}`,
			});
		}
	}

	private async copySetupCode(): Promise<void> {
		const settings = this.plugin.settings;
		if (!settings.endpoint || !settings.bucket || !settings.accessKeyId || !settings.secretAccessKey) {
			new Notice("Enter the endpoint, bucket and keys first.");
			return;
		}
		if (!settings.passphrase && !settings.importedRecoveryKey) {
			new Notice("Enter the passphrase first.");
			return;
		}
		const password = generateSetupPassword();
		const code = await createSetupCode(payloadFromSettings(settings), password);
		await (this.containerEl.win ?? window).navigator.clipboard.writeText(code);
		new SetupCodeCreatedModal(this.app, code, password).open();
	}

	private async exportRecoveryKey(): Promise<void> {
		const settings = this.plugin.settings;
		if (!settings.passphrase) {
			new Notice("Enter a passphrase first.");
			return;
		}
		if (!settings.endpoint || !settings.bucket || !settings.accessKeyId || !settings.secretAccessKey) {
			new Notice("Enter the R2/S3 endpoint, bucket, and keys first — the salt is shared via the bucket.");
			return;
		}

		// Fetched from the bucket (or created there if this is the first device),
		// never generated locally — every device must share the same salt.
		const salt = await this.plugin.ensureSalt();
		const keys = await deriveKeys(settings.passphrase, salt);

		try {
			await this.plugin.verifyKeys(keys);
		} catch (error) {
			if (error instanceof PassphraseMismatchError) {
				new Notice("❌ This passphrase doesn't match this bucket — exporting it would produce a useless recovery key.");
				return;
			}
			throw error;
		}

		const recoveryKey = await exportRecoveryKey(keys);

		await (this.containerEl.win ?? window).navigator.clipboard.writeText(recoveryKey);
		new Notice("Recovery key copied to clipboard. Store it somewhere safe outside this vault.");
	}

	private async importRecoveryKey(recoveryKeyInput: string): Promise<void> {
		const settings = this.plugin.settings;
		if (!recoveryKeyInput) {
			new Notice("Paste a recovery key first.");
			return;
		}
		if (!settings.endpoint || !settings.bucket || !settings.accessKeyId || !settings.secretAccessKey) {
			new Notice("Enter the R2/S3 endpoint, bucket, and keys first.");
			return;
		}

		let keys;
		try {
			keys = await importRecoveryKey(recoveryKeyInput);
		} catch (error) {
			new Notice(`❌ ${error instanceof Error ? error.message : String(error)}`);
			return;
		}

		try {
			await this.plugin.verifyKeys(keys);
		} catch (error) {
			if (error instanceof PassphraseMismatchError) {
				new Notice("❌ This recovery key doesn't match this bucket.");
				return;
			}
			throw error;
		}

		settings.importedRecoveryKey = recoveryKeyInput;
		await this.plugin.saveSettings();
		new Notice("✅ Recovery key imported — sync will use it instead of the passphrase.");
		this.display();
	}
}
