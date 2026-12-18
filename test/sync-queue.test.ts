import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SyncQueue } from "../src/sync/queue";

describe("SyncQueue", () => {
	beforeEach(() => {
		(globalThis as unknown as Record<string, unknown>).window = globalThis;
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	function deferredPasses() {
		const releases: (() => void)[] = [];
		const run = vi.fn(() => new Promise<void>((resolve) => releases.push(resolve)));
		return { run, release: () => releases.shift()?.() };
	}

	it("coalesces scheduled events into one pass after the debounce", async () => {
		const run = vi.fn(async () => {});
		const queue = new SyncQueue(500, run);
		queue.schedule();
		queue.schedule();
		await vi.advanceTimersByTimeAsync(499);
		expect(run).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(run).toHaveBeenCalledTimes(1);
	});

	it("uses a changed debounce for the next event", async () => {
		const run = vi.fn(async () => {});
		const queue = new SyncQueue(1_200, run);
		queue.setDebounceMs(300);
		queue.schedule();
		await vi.advanceTimersByTimeAsync(300);
		expect(run).toHaveBeenCalledTimes(1);
	});

	it("triggerNow cancels the debounce and runs at once", async () => {
		const run = vi.fn(async () => {});
		const queue = new SyncQueue(1_200, run);
		queue.schedule();
		await queue.triggerNow();
		expect(run).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(run).toHaveBeenCalledTimes(1);
	});

	it("runs a triggerNow that lands mid-pass right after it, without the debounce", async () => {
		const { run, release } = deferredPasses();
		const queue = new SyncQueue(1_200, run);
		void queue.triggerNow();
		expect(queue.isRunning).toBe(true);
		void queue.triggerNow(); // leaving the app while the poll is running
		release();
		await vi.advanceTimersByTimeAsync(0);
		expect(run).toHaveBeenCalledTimes(2);
		release();
		await vi.advanceTimersByTimeAsync(0);
		expect(queue.isRunning).toBe(false);
	});

	it("runs an event that lands mid-pass after the debounce", async () => {
		const { run, release } = deferredPasses();
		const queue = new SyncQueue(1_000, run);
		void queue.triggerNow();
		queue.schedule();
		await vi.advanceTimersByTimeAsync(1_000); // the event's timer fires mid-pass
		release();
		await vi.advanceTimersByTimeAsync(0);
		expect(run).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(run).toHaveBeenCalledTimes(2);
		release();
	});
});
