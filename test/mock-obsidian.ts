import { vi } from "vitest";

export class Plugin {
	loadData = vi.fn();
	saveData = vi.fn();
	addSettingTab = vi.fn();
	addStatusBarItem = vi.fn(() => ({ setText: vi.fn() }));
	addRibbonIcon = vi.fn();
	addCommand = vi.fn();
	registerEvent = vi.fn();
	registerInterval = vi.fn();
	register = vi.fn();
}

export class Notice {
	/** Every notice shown, for tests asserting on notification behaviour. */
	static shown: string[] = [];
	/** Notices still on screen (not hidden). */
	static open: Notice[] = [];
	/** Like the real one: connected while on screen. Native interface notices
	 * keep containerEl in the page hidden while shown natively. */
	noticeEl = { isConnected: true };
	containerEl = { isConnected: true };
	constructor(public message?: string, public duration?: number) {
		Notice.shown.push(String(message));
		Notice.open.push(this);
	}
	setMessage(message: string): this {
		this.message = message;
		Notice.shown.push(message);
		return this;
	}
	hide(): void {
		this.noticeEl.isConnected = false;
		this.containerEl.isConnected = false;
		Notice.open = Notice.open.filter((n) => n !== this);
	}
}

export const Platform = {
	isMobile: false,
};

export class PluginSettingTab {
	constructor(public app: unknown, public plugin: unknown) {}
	display() {}
}

export class Setting {
	constructor(public containerEl: unknown) {}
	setName = vi.fn().mockReturnThis();
	setDesc = vi.fn().mockReturnThis();
	addText = vi.fn().mockReturnThis();
	addToggle = vi.fn().mockReturnThis();
	addButton = vi.fn().mockReturnThis();
}

export class Modal {
	contentEl = { empty: vi.fn(), createEl: vi.fn() };
	constructor(public app: unknown) {}
	open() {}
	close() {}
	setTitle = vi.fn().mockReturnThis();
}

export class App {}
export class Vault {}
export class TFile {}
export class TAbstractFile {}
export class MarkdownView {
	save = vi.fn(async () => {});
}

export const requestUrl = vi.fn();

export interface PluginManifest {
	id: string;
	name: string;
	version: string;
	minAppVersion: string;
	description: string;
	author: string;
	authorUrl?: string;
	isDesktopOnly?: boolean;
}

