import { beforeEach, describe, expect, it, vi } from "vitest";
import { App, Plugin } from "obsidian";
import { SyncQueue } from "../src/sync/queue";
import { registerSyncTriggers, SyncTriggerHooks } from "../src/triggers/triggers";

type Listener = (...args: unknown[]) => void;

class FakeTarget {
	listeners = new Map<string, Listener[]>();
	visibilityState: "visible" | "hidden" = "visible";
	addEventListener(name: string, fn: Listener) {
		this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]);
	}
	removeEventListener(name: string, fn: Listener) {
		this.listeners.set(name, (this.listeners.get(name) ?? []).filter((l) => l !== fn));
	}
	fire(name: string) {
		for (const l of this.listeners.get(name) ?? []) l();
	}
	setInterval = vi.fn(() => 1);
	clearInterval = vi.fn();
}

function setup(hooks: Partial<SyncTriggerHooks> = {}, fileChangeSyncEnabled = true) {
	const vaultHandlers = new Map<string, Listener>();
	const workspaceHandlers = new Map<string, Listener>();
	const app = {
		workspace: {
			onLayoutReady: vi.fn(),
			on: vi.fn((name: string, fn: Listener) => workspaceHandlers.set(name, fn)),
		},
		vault: { on: vi.fn((name: string, fn: Listener) => vaultHandlers.set(name, fn)) },
	} as unknown as App;
	const plugin = new (Plugin as unknown as new () => Plugin)() as Plugin & { register: ReturnType<typeof vi.fn> };
	const queue = { triggerNow: vi.fn(async () => {}), schedule: vi.fn() } as unknown as SyncQueue & {
		triggerNow: ReturnType<typeof vi.fn>;
		schedule: ReturnType<typeof vi.fn>;
	};
	const doc = new FakeTarget();
	const win = new FakeTarget();
	let clock = 10_000;
	const order: string[] = [];
	queue.triggerNow.mockImplementation(async () => {
		order.push("sync");
	});
	const controller = registerSyncTriggers(
		plugin,
		app,
		queue,
		{ automaticSyncEnabled: true, intervalMs: 20_000, fileChangeSyncEnabled },
		{
			doc: doc as unknown as Document,
			win: win as unknown as Window,
			now: () => clock,
			beforeLeave: async () => {
				order.push("save");
			},
			...hooks,
		}
	);
	return { queue, doc, win, vaultHandlers, workspaceHandlers, plugin, controller, order, tick: (ms: number) => (clock += ms) };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("sync triggers", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
	});

	it("saves open editors, then syncs at once, when the app is hidden", async () => {
		const t = setup();
		t.doc.visibilityState = "hidden";
		t.doc.fire("visibilitychange");
		await flush();
		expect(t.order).toEqual(["save", "sync"]);
	});

	it("syncs on pagehide too, but once when hidden and pagehide come together", async () => {
		const t = setup();
		t.doc.visibilityState = "hidden";
		t.doc.fire("visibilitychange");
		t.win.fire("pagehide");
		await flush();
		expect(t.queue.triggerNow).toHaveBeenCalledTimes(1);
		t.tick(5_000);
		t.win.fire("pagehide");
		await flush();
		expect(t.queue.triggerNow).toHaveBeenCalledTimes(2);
	});

	it("still syncs on leaving when saving the editors fails", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const t = setup({ beforeLeave: async () => Promise.reject(new Error("save failed")) });
		await t.controller.leave();
		expect(t.queue.triggerNow).toHaveBeenCalledTimes(1);
		expect(error).toHaveBeenCalled();
	});

	it("syncs at once when the app comes back", () => {
		const t = setup();
		t.doc.fire("visibilitychange");
		expect(t.order).toEqual(["sync"]);
	});

	it("reports file changes and typing as local changes", () => {
		const onLocalChange = vi.fn();
		const t = setup({ onLocalChange });
		t.vaultHandlers.get("modify")!({ path: "note.md" });
		t.vaultHandlers.get("rename")!({ path: "new.md" }, "old.md");
		t.workspaceHandlers.get("editor-change")!();
		expect(onLocalChange.mock.calls).toEqual([["note.md"], ["new.md"], ["old.md"], []]);
		expect(t.queue.schedule).toHaveBeenCalledTimes(2);
	});

	it("doesn't schedule on file changes when that's turned off, but still reports them", () => {
		const onLocalChange = vi.fn();
		const t = setup({ onLocalChange }, false);
		t.vaultHandlers.get("modify")!({ path: "note.md" });
		expect(t.queue.schedule).not.toHaveBeenCalled();
		expect(onLocalChange).toHaveBeenCalledWith("note.md");
	});

	it("removes its listeners on unload", () => {
		const t = setup();
		for (const [fn] of t.plugin.register.mock.calls as [() => void][]) fn();
		expect(t.doc.listeners.get("visibilitychange")).toEqual([]);
		expect(t.win.listeners.get("pagehide")).toEqual([]);
	});
});
