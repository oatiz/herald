import { test } from "bun:test";
import assert from "node:assert/strict";
import type { BatchEntry, RunDetails, TaskActivityStep, TaskUsage } from "../../src/types.ts";
import { type WatchLimits, WorkWatch } from "../../src/watch.ts";

const minute = 60_000;
const start = 1_700_000_000_000;
const now = start + 10 * minute;

function run(name: string, patch: Partial<RunDetails> = {}): BatchEntry {
	const details: RunDetails = {
		task: "Check the API",
		status: "running",
		runId: `run-${name}`,
		startedAt: start,
		cwd: "/repo",
		socket: "/tmp/core.sock",
		attachCommand: "hc attach",
		provider: "fixture",
		model: "fast",
		thinking: "low",
		...patch,
	};
	return {
		name,
		agentId: `agent-${name}`,
		runId: details.runId,
		workId: "api",
		task: details.task,
		status: details.status,
		details,
	};
}

function usage(estimatedCostUsd: number | null): TaskUsage {
	return { input: 100, output: 25, cacheRead: 0, cacheWrite: 0, estimatedCostUsd, settled: false };
}

test("budgets sum resumed runs, shared work and the session without pricing unknown usage at zero", () => {
	const watch = new WorkWatch();
	const limits: WatchLimits = { agentUsd: 2, workUsd: 3, sessionUsd: 4 };
	const entries = [
		run("writer", { status: "completed", runId: "previous", usage: { ...usage(1), settled: true } }),
		run("writer", { usage: usage(1) }),
		run("reader", { usage: usage(1) }),
		run("reviewer", { usage: usage(null) }),
		{ ...run("other", { usage: usage(1) }), workId: undefined },
	];
	const alerts = watch.inspect(entries, now, limits);
	assert.equal(alerts.length, 3);
	assert.ok(alerts.some((s) => /agent writer.*\$2/i.test(s) && !s.includes("at least")));
	assert.ok(alerts.some((s) => /work api.*at least \$3/i.test(s)));
	assert.ok(alerts.some((s) => /session.*at least \$4/i.test(s)));
	assert.deepEqual(watch.update(entries, now, limits), alerts);
	assert.deepEqual(watch.update([...entries, run("extra", { usage: usage(0.5) })], now, limits), []);
	assert.deepEqual(watch.update([run("unpriced", { usage: usage(null) }), run("missing")], now, { sessionUsd: 0 }), []);
	assert.deepEqual(watch.update(entries, now, limits), alerts);
});

test("only reported costs that reach the limit trigger alerts, before display rounding", () => {
	const watch = new WorkWatch();
	const entries = [run("writer", { usage: usage(0.9999999999999) }), run("reader", { usage: usage(null) })];
	assert.deepEqual(watch.inspect(entries, now, { agentUsd: 1, workUsd: 1, sessionUsd: 1 }), []);
	assert.equal(watch.inspect(entries, now, { agentUsd: 0 }).length, 1);
	assert.equal(watch.inspect([run("free", { usage: usage(0) })], now, { sessionUsd: 0 }).length, 1);
});

test("idle time follows tool starts and completions, not run age or pane redraws", () => {
	const watch = new WorkWatch();
	const limits = { idleMinutes: 2 };
	const recentSteps: TaskActivityStep[] = [
		{ tool: "bash", target: "bun test", status: "ok", startedAt: start, durationMs: 9 * minute },
		{ tool: "read", target: "src/a.ts", status: "ok", startedAt: start + minute, durationMs: 100 },
	];
	assert.deepEqual(watch.update([run("worker", { recentSteps })], now, limits), []);
	const entries = [run("worker", { recentSteps, pane: "redrawn" })];
	const alerts = watch.update(entries, now + minute, limits);
	assert.equal(alerts.length, 1);
	assert.match(alerts[0], /worker.*no progress/i);
	assert.deepEqual(watch.update(entries, now + 2 * minute, limits), []);
	assert.equal(watch.inspect(entries, now + 2 * minute, limits).length, 1);
	recentSteps.push({ tool: "bash", target: "bun test", status: "running", startedAt: now + 2 * minute });
	assert.deepEqual(watch.update(entries, now + 2 * minute, limits), []);
	assert.equal(watch.update(entries, now + 4 * minute, limits).length, 1);
});

test("new turns or output reset the clock even without a tool timestamp", () => {
	const watch = new WorkWatch();
	const limits = { idleMinutes: 1 };
	const metrics = { compactions: 0, turns: 1, toolCalls: 0 };
	const entries = [run("writer", { metrics, usage: usage(null) })];
	assert.deepEqual(watch.update(entries, start, limits), []);
	metrics.turns++;
	assert.deepEqual(watch.update(entries, now, limits), []);
	entries[0].details!.usage!.output++;
	assert.deepEqual(watch.update(entries, now + minute, limits), []);
	assert.equal(watch.update(entries, now + 2 * minute, limits).length, 1);
});

function steps(tool: string, status: TaskActivityStep["status"], target?: string): TaskActivityStep[] {
	return [1, 2, 3].map((i) => ({ tool, target, status, startedAt: start + i * minute, durationMs: 50 }));
}

test("repeats need consecutive failures or reads on the same known target", () => {
	const watch = new WorkWatch();
	const limits = { repeat: 3 };
	const failed = steps("bash", "error", "bun test");
	const reads = steps("read", "ok", "src/a.ts");
	const entries = [
		run("writer", { recentSteps: failed }),
		run("reader", { recentSteps: reads }),
		run("success", { recentSteps: steps("bash", "ok", "bun test") }),
		run("unknown", { recentSteps: steps("bash", "error") }),
		run("different", { recentSteps: [reads[0], { ...reads[1], target: "src/b.ts" }, reads[2]] }),
		run("recovered", { recentSteps: [...failed, { ...failed[2], status: "ok" }] }),
	];
	const alerts = watch.update(entries, now, limits);
	assert.equal(alerts.length, 2);
	assert.ok(alerts.some((s) => /writer.*bash.*fail/i.test(s)));
	assert.ok(alerts.some((s) => /reader.*read/i.test(s)));
	failed.push({ ...failed[2], startedAt: now, status: "running", durationMs: undefined });
	assert.deepEqual(watch.update(entries, now, limits), []);
	failed[3].status = "error";
	assert.deepEqual(watch.update(entries, now, limits), []);
	assert.equal(watch.update([run("reader", { recentSteps: steps("read", "ok", "src/b.ts") })], now, limits).length, 1);
});

test("idle and repeat alerts skip waiting or finished runs and clear when disabled", () => {
	const watch = new WorkWatch();
	const limits = { idleMinutes: 1, repeat: 3 };
	const recentSteps = steps("read", "ok", "src/a.ts");
	const active = [run("reader", { recentSteps })];
	assert.equal(watch.update(active, now, limits).length, 2);
	assert.deepEqual(watch.update(active, now, {}), []);
	assert.equal(watch.update(active, now, limits).length, 2);
	const waiting = [run("reader", { recentSteps, prompt: { message: "Confirm?" } })];
	for (const status of ["blocked", "queued", "finalizing", "stopping", "completed", "failed", "stopped"] as const) {
		waiting.push(run(status, { recentSteps, status }));
	}
	assert.deepEqual(watch.inspect(waiting, now, limits), []);
	assert.deepEqual(watch.update(active, now, limits), []);
	assert.deepEqual(watch.update(waiting, now, limits), []);
	assert.deepEqual(watch.update(active, now + minute, { idleMinutes: 1 }), []);
	assert.equal(watch.update(active, now + 2 * minute, { idleMinutes: 1 }).length, 1);
});
