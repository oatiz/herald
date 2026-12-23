import { test } from "bun:test";
import assert from "node:assert/strict";
import { CoalescedWriter, isWithinDirectory, WakeSignal } from "../../src/io.ts";
import { overlaps } from "../../src/scope.ts";
import { UsageAccumulator } from "../../src/types.ts";

test("WakeSignal remembers pre-fired wakes and respects abort and timeout", async () => {
	const signal = new WakeSignal();
	signal.wake();
	const startedAt = Date.now();
	await signal.wait(500);
	assert.ok(Date.now() - startedAt < 100);

	const controller = new AbortController();
	setTimeout(() => controller.abort(), 15);
	const abortStart = Date.now();
	await signal.wait(500, controller.signal);
	assert.ok(Date.now() - abortStart < 150);

	setTimeout(() => signal.wake(), 15);
	const wakeStart = Date.now();
	await signal.wait(500);
	assert.ok(Date.now() - wakeStart < 150);
});

test("CoalescedWriter collapses bursty updates into latest write and flushes cleanly", async () => {
	let current = 0;
	const written: number[] = [];
	let releaseFirstWrite: (() => void) | undefined;

	const writer = new CoalescedWriter(async () => {
		const snapshot = current;
		if (written.length === 0) {
			await new Promise<void>((resolve) => {
				releaseFirstWrite = resolve;
			});
		}
		written.push(snapshot);
	});

	// Flushing when idle does not trigger a write.
	await writer.flush();
	assert.deepEqual(written, []);

	current = 1;
	const first = writer.schedule();
	current = 2;
	const second = writer.schedule();
	current = 3;
	const third = writer.schedule();

	releaseFirstWrite?.();
	await Promise.all([first, second, third]);
	assert.deepEqual(written, [1, 3]);
});

test("UsageAccumulator merges task and raw usage without mutating snapshots", () => {
	const acc = new UsageAccumulator();
	assert.equal(acc.snapshot(), undefined);

	acc.addRawUsage({ input: 100, output: 50, cacheRead: 20, cacheWrite: 10, cost: { total: 0 } });
	assert.deepEqual(acc.snapshot(false), {
		input: 100,
		output: 50,
		cacheRead: 20,
		cacheWrite: 10,
		estimatedCostUsd: null,
		settled: false,
	});

	acc.addTaskUsage({
		input: 25,
		output: 15,
		cacheRead: 5,
		cacheWrite: 0,
		estimatedCostUsd: 0.02,
		settled: false,
	});
	assert.equal(acc.reportedCount, 2);
	assert.deepEqual(acc.snapshot(), {
		input: 125,
		output: 65,
		cacheRead: 25,
		cacheWrite: 10,
		estimatedCostUsd: 0.02,
		settled: false,
	});
});

test("isWithinDirectory and overlaps handle root, sibling prefixes, and relative paths", () => {
	assert.equal(isWithinDirectory("/repo", "/repo"), true);
	assert.equal(isWithinDirectory("/repo", "/repo/src/a.ts"), true);
	assert.equal(isWithinDirectory("/repo", "/repo-other/a.ts"), false);
	assert.equal(isWithinDirectory("/", "/repo"), true);

	assert.equal(overlaps("/repo/src", "/repo/src/a.ts"), true);
	assert.equal(overlaps("/repo/src/a.ts", "/repo/src"), true);
	assert.equal(overlaps("/repo/src", "/repo/src2"), false);
});
