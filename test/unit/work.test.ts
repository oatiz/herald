import { test } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { workerReports } from "../../src/parent.ts";
import { validBatchDetails } from "../../src/protocol.ts";
import { workSummary } from "../../src/work.ts";
import { fixture, writeSession } from "../fixtures/manager.ts";

const workId = "storage-v2";

test("work metadata is optional on old snapshots and validated on restore", () => {
	const valid = (fields: object) => validBatchDetails({ tasks: [{ task: "a", status: "completed", ...fields }] });
	const id = randomUUID();
	assert.ok(valid({}));
	assert.ok(valid({ workId }));
	for (const value of [null, "", "a/b", "a b", "a".repeat(65), id]) assert.ok(!valid({ workId: value }));
});

test("workId groups runs across batches and resumes while forbidding changing workId on resume", async () => {
	const f = await fixture(writeSession);
	try {
		const { manager: m, ctx } = f;
		const first = await m.dispatch([{ task: "build", name: "api", workId }], false, ctx);
		assert.equal(first.tasks[0]?.status, "completed");
		const [rejected] = (await m.dispatch([{ task: "switch", resume: "api", workId: "other" }], false, ctx)).tasks;
		assert.equal(rejected!.failureKind, "rejected");
		const invalid = await m.dispatch([{ task: "x", workId: "bad alias" }], false, ctx);
		assert.equal(invalid.tasks[0]!.failureKind, "rejected");
		const review = (await m.dispatch([{ task: "review", name: "check", purpose: "review", workId }], false, ctx))
			.tasks[0]!;
		assert.equal(review.status, "completed");
		assert.deepEqual(review.scope, { access: "read" });
		assert.ok(workerReports([review]).text.includes(workId));
		const resumed = (await m.dispatch([{ task: "fix", resume: "api" }], false, ctx)).tasks[0]!;
		assert.equal(resumed.status, "completed");
		assert.equal(resumed.workId, workId);
		const reopened = f.open();
		await reopened.selectBranch(ctx);
		assert.equal(reopened.lookup("api").entry.workId, workId);
		await reopened.shutdown();
	} finally {
		await f.cleanup();
	}
});

test("declared checks survive resume and restore but never turn a read task into a shell task", async () => {
	const checks = ["bun test"];
	const f = await fixture(writeSession);
	try {
		await f.manager.dispatch([{ name: "writer", task: "build", checks }], false, f.ctx);
		const restored = f.open();
		try {
			await restored.selectBranch(f.ctx);
			const resumed = await restored.dispatch([{ resume: "writer", task: "fix" }], false, f.ctx);
			assert.deepEqual(resumed.tasks[0]?.checks, checks);
			const lookup = await restored.dispatch(
				[{ resume: "writer", task: "inspect", scope: { access: "read" } }],
				false,
				f.ctx,
			);
			assert.equal(lookup.tasks[0]?.status, "completed");
			assert.equal(lookup.tasks[0]?.checks, undefined);
			const rejected = await restored.dispatch([{ task: "review", purpose: "review", checks }], false, f.ctx);
			assert.equal(rejected.tasks[0]?.failureKind, "rejected");
		} finally {
			await restored.shutdown();
		}
	} finally {
		await f.cleanup();
	}
});

test("settled non-resumable agent names can be reused cleanly on subsequent fresh dispatches", async () => {
	const f = await fixture(writeSession, 2, {
		reviewer: { description: "Reviewer", allowResume: false },
	});
	try {
		const { manager: m, ctx } = f;
		const r1 = (
			await m.dispatch([{ task: "review v1", name: "reviewer", profile: "reviewer", purpose: "review" }], false, ctx)
		).tasks[0]!;
		assert.equal(r1.status, "completed");
		const r2 = (
			await m.dispatch([{ task: "review v2", name: "reviewer", profile: "reviewer", purpose: "review" }], false, ctx)
		).tasks[0]!;
		assert.equal(r2.status, "completed");
		assert.notEqual(r1.runId, r2.runId);
		assert.equal(m.lookup("reviewer").id, r2.runId);
	} finally {
		await f.cleanup();
	}
});

test("work summary shows recorded attempts, evidence and usage without leaking task prompts", async () => {
	const f = await fixture(writeSession);
	try {
		const { manager: m, ctx } = f;
		const first = (
			await m.dispatch([{ task: "private assignment", name: "api", profile: "worker", workId }], false, ctx)
		).tasks[0]!;
		const second = (await m.dispatch([{ task: "followup", resume: "api" }], false, ctx)).tasks[0]!;
		first.details!.usage = { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, settled: true, estimatedCostUsd: 0.01 };
		second.details!.handback = {
			summary: "private summary",
			outcome: "done",
			review: {
				verdict: "changes-requested",
				reviewedRevision: "diff-23",
				findings: [{ blocking: true, description: "missing docs" }],
			},
			blockers: ["missing docs"],
			verification: ["bun test\npassed"],
		};
		const stopped = { ...second, status: "stopped" as const, runId: randomUUID() };
		const history = [
			first,
			second,
			stopped,
			{ ...second, workId: "other", runId: randomUUID() },
			{ ...second, failureKind: "rejected" as const, runId: randomUUID() },
		];
		const report = workSummary(history, workId);
		for (const part of [
			workId,
			first.runId!,
			second.runId!,
			"worker",
			"resumed",
			"completed/blocked",
			"changes-requested",
			"diff-23",
			"missing docs",
			"bun test passed",
			"stopped",
			"(1/3)",
		])
			assert.ok(report.includes(part), part);
		assert.equal(report.match(/diff-23/g)?.length, 1);
		assert.doesNotMatch(report, /private|other|followup/);
		assert.match(workSummary(history), /other/);
		assert.match(workSummary(history, "none"), /No Herald/);
		assert.throws(() => workSummary(history, "a b"), /workId/);
		const many = Array.from({ length: 500 }, () => ({ ...second, runId: randomUUID() }));
		const bounded = workSummary(many);
		assert.ok(Buffer.byteLength(bounded) <= 24 * 1024);
		assert.match(bounded, /\(0\/500\)/);
	} finally {
		await f.cleanup();
	}
});

test("work summary keeps untagged runs separate and no longer recommends a review of an old revision", async () => {
	const f = await fixture(writeSession);
	try {
		const { manager, ctx } = f;
		const dispatch = async (task: Parameters<typeof manager.dispatch>[0][number]) =>
			(await manager.dispatch([task], false, ctx)).tasks[0]!;
		const loose = await dispatch({ task: "private topic", name: "lookup", scope: { access: "read" } });
		const initial = await dispatch({ task: "implement", name: "writer", workId, checks: ["bun test"] });
		const review = await dispatch({ task: "review", purpose: "review", workId });
		const evidence = {
			edited: true,
			verified: true,
			revision: "A",
			results: [{ command: "bun test", exitCode: 0, revision: "A" }],
		};
		initial.details!.postEditCheck = evidence;
		review.details!.handback = { outcome: "done", summary: "checked", review: { verdict: "pass" } };
		review.details!.reviewRevision = "A";
		const all = workSummary([loose, initial, review]);
		assert.ok(all.includes(loose.runId!));
		assert.doesNotMatch(all, /private topic/);
		assert.match(all, /human review/i);
		const fix = await dispatch({ task: "change code again", resume: "writer" });
		const updated = workSummary([loose, initial, review, fix], workId);
		assert.doesNotMatch(updated, /human review/i);
		assert.ok(updated.includes(review.runId!));
		assert.ok(!updated.includes(loose.runId!));
	} finally {
		await f.cleanup();
	}
});
