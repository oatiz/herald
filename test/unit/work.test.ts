import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { buildHeraldPolicyPrompt, workerReports } from "../../src/parent.ts";
import { validBatchDetails } from "../../src/protocol.ts";
import { type BatchEntry, resolveWork } from "../../src/types.ts";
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
		assert.match(all, /review passed.*\/herald work storage-v2/i);
		const fix = await dispatch({ task: "change code again", resume: "writer" });
		const updated = workSummary([loose, initial, review, fix], workId);
		assert.doesNotMatch(updated, /review passed|human review/i);
		assert.ok(updated.includes(review.runId!));
		assert.ok(!updated.includes(loose.runId!));
	} finally {
		await f.cleanup();
	}
});

test("work summary distinguishes observed worker bash checks from self-reported verification", () => {
	const entry = {
		workId,
		task: "implement",
		status: "completed" as const,
		name: "coder",
		runId: randomUUID(),
		agentId: randomUUID(),
		checks: ["node qa/service.mjs"],
		details: {
			task: "implement",
			status: "completed" as const,
			runId: "r1",
			cwd: "/repo",
			socket: "",
			attachCommand: "",
			provider: "p",
			model: "m",
			thinking: "low",
			outcome: "done" as const,
			postEditCheck: {
				edited: true,
				verified: true,
				revision: "rev1",
				results: [{ command: "node qa/service.mjs", exitCode: 0, revision: "rev1" }],
			},
			handback: {
				outcome: "done" as const,
				summary: "done",
				verification: ["node qa/service.mjs -> OK"],
			},
		},
	};
	const report = workSummary([entry], workId);
	assert.match(report, /worker bash: passed · node qa\/service\.mjs \(exit 0\)/);
	assert.match(report, /self-reported: node qa\/service\.mjs -> OK/);
	assert.doesNotMatch(report, / · check: | · reported checks: /);
});

test("workGoal metadata is validated on restore and rejects missing workId, bad types, length and control/bidi chars", () => {
	const valid = (fields: object) => validBatchDetails({ tasks: [{ task: "a", status: "completed", ...fields }] });
	const maxAscii = "a".repeat(160);
	const maxEmoji = "🚀".repeat(160);
	assert.ok(valid({ workId }));
	assert.ok(valid({ workId, workGoal: "Migrate storage to v2" }));
	assert.ok(valid({ workId, workGoal: maxAscii }));
	assert.ok(valid({ workId, workGoal: maxEmoji }));
	assert.ok(!valid({ workGoal: "Orphan goal without workId" }));
	for (const value of [
		null,
		123,
		{},
		"",
		"   ",
		" padded ",
		"a".repeat(161),
		"🚀".repeat(161),
		"line1\nline2",
		"line1\rline2",
		"line1\u2028line2",
		"line1\u2029line2",
		"tab\there",
		"esc\x1b[31mred",
		"nul\x00byte",
		"bidi\u202espoof",
		"bidi\u2066isolate\u2069",
		"bidi\u061cmark",
		"bidi\u200elrm",
	]) {
		assert.ok(!valid({ workId, workGoal: value }), `expected invalid workGoal: ${JSON.stringify(value)}`);
	}
});

test("workGoal trims on admission, survives resume and restore, and rejects conflicts or missing workId", async () => {
	const f = await fixture(writeSession);
	try {
		const { manager: m, ctx } = f;
		const orphan = (await m.dispatch([{ task: "loose", name: "loose", workGoal: "Needs workId" }], false, ctx))
			.tasks[0]!;
		assert.equal(orphan.failureKind, "rejected");
		assert.match(orphan.error ?? "", /workId/);

		const untagged = (await m.dispatch([{ task: "legacy loose", name: "legacy" }], false, ctx)).tasks[0]!;
		assert.equal(untagged.status, "completed");
		const untaggedResume = (
			await m.dispatch([{ task: "add goal", resume: "legacy", workGoal: "No workId on prior" }], false, ctx)
		).tasks[0]!;
		assert.equal(untaggedResume.failureKind, "rejected");
		assert.match(untaggedResume.error ?? "", /workId/);

		for (const badGoal of [123 as unknown as string, "   ", "a\nb", "a\u202eb", "a".repeat(161)]) {
			const rejected = (await m.dispatch([{ task: "bad", workId, workGoal: badGoal }], false, ctx)).tasks[0]!;
			assert.equal(rejected.failureKind, "rejected");
		}

		const first = (
			await m.dispatch([{ task: "build", name: "api", workId, workGoal: "  Migrate storage to v2  " }], false, ctx)
		).tasks[0]!;
		assert.equal(first.status, "completed");
		assert.equal(first.workGoal, "Migrate storage to v2");

		const secondWriter = (await m.dispatch([{ task: "ui", name: "ui", workId }], false, ctx)).tasks[0]!;
		assert.equal(secondWriter.status, "completed");
		assert.equal(secondWriter.workGoal, "Migrate storage to v2");

		const sameGoal = (
			await m.dispatch(
				[{ task: "review", name: "check", purpose: "review", workId, workGoal: "Migrate storage to v2" }],
				false,
				ctx,
			)
		).tasks[0]!;
		assert.equal(sameGoal.status, "completed");
		assert.equal(sameGoal.workGoal, "Migrate storage to v2");

		const conflictWriter = (
			await m.dispatch([{ task: "rename", name: "other", workId, workGoal: "Silent rename" }], false, ctx)
		).tasks[0]!;
		assert.equal(conflictWriter.failureKind, "rejected");
		assert.match(conflictWriter.error ?? "", /already has workGoal/);

		const conflictResume = (await m.dispatch([{ task: "fix", resume: "api", workGoal: "Silent rename" }], false, ctx))
			.tasks[0]!;
		assert.equal(conflictResume.failureKind, "rejected");
		assert.match(conflictResume.error ?? "", /already has workGoal/);

		const resumed = (await m.dispatch([{ task: "fix", resume: "api" }], false, ctx)).tasks[0]!;
		assert.equal(resumed.status, "completed");
		assert.equal(resumed.workGoal, "Migrate storage to v2");

		const reopened = f.open();
		try {
			await reopened.selectBranch(ctx);
			assert.equal(reopened.lookup("api").entry.workGoal, "Migrate storage to v2");
			const afterRestore = (await reopened.dispatch([{ task: "next", name: "docs", workId }], false, ctx)).tasks[0]!;
			assert.equal(afterRestore.status, "completed");
			assert.equal(afterRestore.workGoal, "Migrate storage to v2");
			const restoredConflict = (
				await reopened.dispatch([{ task: "bad", workId, workGoal: "Changed after restore" }], false, ctx)
			).tasks[0]!;
			assert.equal(restoredConflict.failureKind, "rejected");
		} finally {
			await reopened.shutdown();
		}
	} finally {
		await f.cleanup();
	}
});

test("legacy goal-less workId accepts a first-time workGoal later and propagates it to subsequent runs", async () => {
	const f = await fixture(writeSession);
	try {
		const { manager: m, ctx } = f;
		const legacy = (await m.dispatch([{ task: "initial", name: "old-writer", workId }], false, ctx)).tasks[0]!;
		assert.equal(legacy.status, "completed");
		assert.equal(legacy.workGoal, undefined);

		const named = (
			await m.dispatch(
				[{ task: "follow-up", name: "new-writer", workId, workGoal: "Stabilize storage v2" }],
				false,
				ctx,
			)
		).tasks[0]!;
		assert.equal(named.status, "completed");
		assert.equal(named.workGoal, "Stabilize storage v2");

		const resumedLegacy = (await m.dispatch([{ task: "patch", resume: "old-writer" }], false, ctx)).tasks[0]!;
		assert.equal(resumedLegacy.status, "completed");
		assert.equal(resumedLegacy.workGoal, "Stabilize storage v2");

		const baseInherited = resolveWork({ workId }, legacy, [legacy, named]);
		assert.deepEqual(baseInherited, { workId, workGoal: "Stabilize storage v2" });
		assert.throws(() => resolveWork({ workGoal: "Other" }, legacy, [legacy, named]), /already has workGoal/);
		const untaggedPrior: BatchEntry = { task: "x", status: "completed" };
		assert.throws(() => resolveWork({ workGoal: "No id" }, untaggedPrior), /workId/);
	} finally {
		await f.cleanup();
	}
});

test("workGoal inherits across admitted tasks in the same batch, ignores rejected entries and stays branch-scoped", async () => {
	const f = await fixture(writeSession);
	try {
		const { manager: m, ctx, session } = f;
		const rootLeaf = session.getLeafId();

		const batch1 = await m.dispatch(
			[
				{
					name: "rejected-first",
					workId,
					workGoal: "Rejected goal",
					scope: { access: "read" },
					checks: ["bun test"],
					task: "invalid read check",
				},
				{ name: "api", workId, workGoal: "Ship pagination fixes", task: "update api" },
				{ name: "ui", workId, task: "update ui" },
				{ name: "conflict", workId, workGoal: "Different goal", task: "conflict" },
			],
			false,
			ctx,
		);
		assert.equal(batch1.tasks[0]?.failureKind, "rejected");
		assert.equal(batch1.tasks[1]?.status, "completed");
		assert.equal(batch1.tasks[1]?.workGoal, "Ship pagination fixes");
		assert.equal(batch1.tasks[2]?.status, "completed");
		assert.equal(batch1.tasks[2]?.workGoal, "Ship pagination fixes");
		assert.equal(batch1.tasks[3]?.failureKind, "rejected");
		assert.match(batch1.tasks[3]?.error ?? "", /already has workGoal/);

		if (rootLeaf) session.branch(rootLeaf);
		else session.resetLeaf();
		await m.selectBranch(ctx);

		const sibling = (
			await m.dispatch([{ name: "sibling", workId, workGoal: "Other branch goal", task: "sibling work" }], false, ctx)
		).tasks[0]!;
		assert.equal(sibling.status, "completed");
		assert.equal(sibling.workGoal, "Other branch goal");
		const other = await f.manager.work(workId);
		assert.match(other, /Other branch goal/);
		assert.doesNotMatch(other, /Rejected goal|Ship pagination fixes/);
	} finally {
		await f.cleanup();
	}
});

test("workGoal is never copied into worker instructions or extracted from task or reports", async () => {
	const seen: Array<{ task: string; systemPrompt?: string }> = [];
	const f = await fixture(async (launch, signal, update) => {
		seen.push({ task: launch.task, systemPrompt: launch.selection.systemPrompt });
		const result = await writeSession(launch, signal, update);
		return { ...result, handback: { outcome: "done", summary: "Model suggested goal" } };
	});
	try {
		const { manager: m, ctx } = f;
		const explicit = (
			await m.dispatch(
				[{ name: "writer", workId, workGoal: "Public display goal", task: "Private assignment details" }],
				false,
				ctx,
			)
		).tasks[0]!;
		assert.equal(explicit.workGoal, "Public display goal");
		for (const view of [await f.manager.work(), await f.manager.work(workId), await f.manager.report(workId)]) {
			assert.match(view, /Public display goal/);
			assert.doesNotMatch(view, /Private assignment details/);
		}
		assert.equal(seen[0]?.task.includes("Public display goal"), false);
		assert.equal(seen[0]?.systemPrompt?.includes("Public display goal") ?? false, false);

		const unlabelled = (
			await m.dispatch([{ name: "plain", workId: "other-work", task: "Never extract this as goal" }], false, ctx)
		).tasks[0]!;
		assert.equal(unlabelled.workGoal, undefined);
		assert.match(buildHeraldPolicyPrompt("lead"), /workGoal/);
		assert.doesNotMatch(buildHeraldPolicyPrompt("auto"), /workGoal/);
		assert.doesNotMatch(buildHeraldPolicyPrompt("solo"), /workGoal/);
	} finally {
		await f.cleanup();
	}
});

test("candidates competition propagates and inherits workGoal across expanded worktree runs", async () => {
	const f = await fixture(writeSession, 4);
	try {
		execFileSync("git", ["init", "-q"], { cwd: f.cwd });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: f.cwd });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: f.cwd });
		await writeFile(path.join(f.cwd, "app.txt"), "v1\n");
		execFileSync("git", ["add", "app.txt"], { cwd: f.cwd });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: f.cwd });

		const { manager: m, ctx } = f;
		const autoComp = await m.dispatch(
			[
				{
					name: "race",
					task: "solve",
					workGoal: "Compare storage approaches",
					candidates: ["offline/mock", "offline/mock"],
				},
			],
			false,
			ctx,
		);
		assert.equal(autoComp.tasks.length, 2);
		assert.equal(autoComp.tasks[0]?.workId, autoComp.tasks[1]?.workId);
		assert.equal(autoComp.tasks[0]?.workGoal, "Compare storage approaches");
		assert.equal(autoComp.tasks[1]?.workGoal, "Compare storage approaches");

		const inheritedComp = await m.dispatch(
			[
				{
					name: "race2",
					task: "solve again",
					workId: autoComp.tasks[0]!.workId,
					candidates: ["offline/mock", "offline/mock"],
				},
			],
			false,
			ctx,
		);
		assert.equal(inheritedComp.tasks[0]?.workGoal, "Compare storage approaches");
		assert.equal(inheritedComp.tasks[1]?.workGoal, "Compare storage approaches");
	} finally {
		await f.cleanup();
	}
});
