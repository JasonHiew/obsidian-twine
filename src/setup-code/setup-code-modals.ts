import { App, Modal, Notice, Setting } from "obsidian";
import { SetupPayload, readSetupCode, SetupCodeError } from "./setup-code";

/**
 * Shows a freshly made setup code's password once. The code itself is
 * already on the clipboard; the password gets its own button, so the two
 * travel separately.
 */
export class SetupCodeCreatedModal extends Modal {
	constructor(app: App, private readonly code: string, private readonly password: string) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		this.setTitle("Setup code copied");
		contentEl.createEl("p", {
			text:
				"The setup code is on the clipboard. It holds your bucket keys and passphrase, encrypted with the password below. " +
				"On the new device: Settings → Twine → Paste setup code (or twine-cli init on a server).",
		});
		contentEl.createEl("p", {
			text:
				"Send the password by a different channel than the code, or keep it in a password manager. " +
				"Delete the code from wherever you pasted it once the new device is set up. This password is shown only now.",
			cls: "mod-warning",
		});
		contentEl.createEl("pre").createEl("code", { text: this.password });

		new Setting(contentEl)
			.addButton((b) =>
				b.setButtonText("Copy password").onClick(async () => {
					await (this.contentEl.win ?? window).navigator.clipboard.writeText(this.password);
					new Notice("Password copied. Copy the code again before pasting it elsewhere.");
				})
			)
			.addButton((b) =>
				b.setButtonText("Copy code again").onClick(async () => {
					await (this.contentEl.win ?? window).navigator.clipboard.writeText(this.code);
					new Notice("Setup code copied.");
				})
			)
			.addButton((b) => b.setCta().setButtonText("Done").onClick(() => this.close()));
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/**
 * Takes a setup code and its password, decrypts, and hands the settings to
 * `apply`. Asks before replacing settings this device already has. A wrong
 * password changes nothing.
 */
export class PasteSetupCodeModal extends Modal {
	private code = "";
	private password = "";

	constructor(
		app: App,
		private readonly hasExistingSettings: boolean,
		private readonly apply: (payload: SetupPayload) => Promise<void>
	) {
		super(app);
	}

	onOpen(): void {
		this.renderInput();
	}

	onClose(): void {
		this.code = "";
		this.password = "";
		this.contentEl.empty();
	}

	private renderInput(error?: string): void {
		const { contentEl } = this;
		contentEl.empty();
		this.setTitle("Paste setup code");
		contentEl.createEl("p", {
			text: "Paste the setup code from another device and type its password. This device keeps its own device name.",
		});

		new Setting(contentEl).setName("Setup code").addTextArea((area) => {
			area.inputEl.rows = 4;
			area.setPlaceholder("twine-setup-v1:…");
			area.setValue(this.code).onChange((v) => (this.code = v));
		});
		new Setting(contentEl).setName("Password").addText((text) => {
			text.inputEl.type = "password";
			text.inputEl.autocomplete = "off";
			text.setPlaceholder("word-word-word-word-word");
			text.setValue(this.password).onChange((v) => (this.password = v));
		});
		if (error) contentEl.createEl("p", { text: error, cls: "mod-warning" });

		new Setting(contentEl)
			.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((b) =>
				b
					.setCta()
					.setButtonText("Decrypt")
					.onClick(async () => {
						b.setDisabled(true).setButtonText("Decrypting…");
						let payload: SetupPayload;
						try {
							payload = await readSetupCode(this.code, this.password);
						} catch (e) {
							this.renderInput(e instanceof SetupCodeError ? e.message : "Couldn't read that setup code.");
							return;
						}
						if (this.hasExistingSettings) this.renderConfirm(payload);
						else await this.finish(payload);
					})
			);
	}

	private renderConfirm(payload: SetupPayload): void {
		const { contentEl } = this;
		contentEl.empty();
		this.setTitle("Replace this device's settings?");
		contentEl.createEl("p", {
			text:
				`This replaces the endpoint, bucket, keys, passphrase and config-sync choices on this device with the code's (bucket "${payload.bucket}"). ` +
				"The device name stays.",
		});
		new Setting(contentEl)
			.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((b) =>
				b
					.setWarning()
					.setButtonText("Replace")
					.onClick(async () => {
						await this.finish(payload);
					})
			);
	}

	private async finish(payload: SetupPayload): Promise<void> {
		await this.apply(payload);
		new Notice("✅ Twine settings filled in from the setup code. Delete the code from wherever you pasted it.");
		this.close();
	}
}
