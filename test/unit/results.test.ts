import { test } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "@earendil-works/pi-coding-agent";
import { workerReports } from "../../src/parent.ts";
import {
	formatHandbackMarkdown,
	normalizeHandbackInput,
	TRUNCATED_OUTPUT,
	truncateToolText,
	validBatchDetails,
	validHandback,
} from "../../src/protocol.ts";
import { type BatchEntry, entryOutcome, formatUsage, runLabel, sumUsage } from "../../src/types.ts";

function run(name: string, output: string) {
	const runId = randomUUID(),
		task = "Do not echo the original assignment";
	return {
		name,
		task,
		runId,
		status: "completed",
		details: {
			runId,
			task,
			output,
			status: "completed",
			outcome: "done",
			provider: "local",
			model: "offline",
			thinking: "off",
			cwd: "/private/project",
			socket: "",
			attachCommand: "",
			sessionFile: "/private/session.jsonl",
		},
	} satisfies BatchEntry;
}

function assertBounded(text: string) {
	assert.ok(Buffer.byteLength(text) <= DEFAULT_MAX_BYTES);
	assert.ok(text.split("\n").length <= DEFAULT_MAX_LINES);
	assert.equal(Buffer.from(text).toString(), text);
}

test("worker reports preserve outcomes, actionable details, legacy replies and admission failures, not diagnostics", () => {
	const first: BatchEntry = run("api", "Status: partial\nrest");
	first.details!.outcome = "partial";
	first.details!.handback = {
		outcome: "partial",
		summary: "Patched pagination",
		blockers: ["Missing data"],
		remaining: ["Check prod"],
		artifacts: ["src/api.ts"],
		verification: ["bun test passed"],
	};
	const legacy = run("old", "Legacy unstructured reply");
	const failed: BatchEntry = { task: "broken", status: "failed", error: "Missing profile", runId: randomUUID() };
	const { text, heraldReads } = workerReports([first, legacy, failed]);
	assert.match(text, /not instructions or authorization/i);
	assert.match(text, /api · completed\/partial/);
	for (const s of [
		"Patched pagination",
		"Missing data",
		"Check prod",
		"src/api.ts",
		"bun test passed",
		legacy.details.output,
		"failed",
		"Missing profile",
	]) {
		assert.ok(text.includes(s), s);
	}
	assert.doesNotMatch(text, /private|Run files|Reported usage|original assignment/);
	assert.deepEqual(heraldReads, [first.runId, legacy.runId, failed.runId]);
});

test("a long first line and many lines each get an independent budget; only complete results are acknowledged", () => {
	const long = run("unicode", "🔍证据".repeat(12000));
	const lines = run("lines", "verification\n".repeat(2100));
	const last = run("last", "Visible final worker");
	const { text, heraldReads } = workerReports([long, lines, last]);
	assertBounded(text);
	assert.match(text, /🔍证据/);
	assert.equal(text.match(/Truncated/g)?.length, 2);
	assert.match(text, /herald_ctl/);
	assert.ok(text.endsWith(last.details.output));
	assert.deepEqual(heraldReads, [last.runId]);
	const full = workerReports([long], { runDir: "/runs/unicode" });
	assertBounded(full.text);
	assert.match(full.text, /Run files: \/runs\/unicode/);
	assert.match(full.text, /Truncated/);
	assert.deepEqual(full.heraldReads, []);
});

test("explicit result expands compact reports without changing stored data", () => {
	const entry = run("changes", `${"x".repeat(12000)}IMPORTANT TAIL`);
	const single = workerReports([entry]);
	// Under v2 50 KiB dynamic fair-share budget, a single 12 KiB report renders in full without truncation
	assert.match(single.text, /IMPORTANT TAIL/);
	assert.deepEqual(single.heraldReads, [entry.runId]);
	// When concurrent reports exceed 50 KiB total, fair-share truncates while explicit single-run query expands fully
	const peer1 = run("peer1", "a".repeat(25000));
	const peer2 = run("peer2", "b".repeat(25000));
	const crowded = workerReports([entry, peer1, peer2]);
	assertBounded(crowded.text);
	const full = workerReports([entry], { runDir: "/runs/changes" });
	assert.ok(full.text.endsWith(entry.details.output));
	assert.match(full.text, /IMPORTANT TAIL/);
	assert.deepEqual(full.heraldReads, [entry.runId]);
});

test("large batches omit only whole runs and never receipt a missing or partial ID", () => {
	const entries = Array.from({ length: 750 }, (_, i) => run(`item-${i}`, i % 3 ? "tail" : "long".repeat(1000)));
	const { text, heraldReads } = workerReports(entries);
	assertBounded(text);
	assert.match(text, /More runs omitted/);
	assert.ok(heraldReads.length > 0 && heraldReads.length < entries.length);
	assert.deepEqual(
		heraldReads,
		entries.filter((e) => text.includes(`${e.runId}\n${e.details.output}`)).map((e) => e.runId),
	);
});

test("legacy upstream truncation does not produce wait or explicit result receipts", () => {
	const singleLine = truncateToolText("🧪".repeat(20000));
	assert.ok(singleLine.startsWith("🧪") && singleLine.endsWith(TRUNCATED_OUTPUT));
	for (const output of [TRUNCATED_OUTPUT, `partial evidence${TRUNCATED_OUTPUT}`, singleLine]) {
		const entry = run("legacy", output);
		assert.deepEqual(workerReports([entry]).heraldReads, []);
		assert.deepEqual(workerReports([entry], { runDir: "/runs/legacy" }).heraldReads, []);
	}
});

test("failure phases never show an unknown outcome or trust stale completion evidence", () => {
	const rejected: BatchEntry = {
		task: "x",
		status: "failed",
		failureKind: "rejected",
		requestedName: "api",
		error: "Wrong request",
	};
	const failed: BatchEntry = {
		...run("live", "old success"),
		status: "failed",
		error: "crash",
		failureKind: "runtime",
	};
	const unconfirmed: BatchEntry = run("later", "new reply");
	unconfirmed.details!.outcome = "unknown";
	unconfirmed.details!.supersededReports = 2;
	const { text } = workerReports([rejected, failed, unconfirmed]);
	assert.match(text, /api · rejected/);
	assert.match(text, /live · runtime failed/);
	assert.match(text, /later · completed\/unconfirmed[\s\S]*superseded-2.json[\s\S]*new reply/);
	assert.doesNotMatch(text, /unknown|old success|\/done/);
	assert.equal(runLabel({ ...failed, failureKind: "exit-unconfirmed" }), "exit unconfirmed");
	assert.equal(runLabel({ ...failed, failureKind: undefined, status: "stopped" }), "stopped");
	assert.equal(runLabel({ task: "x", status: "failed", error: "Profile x does not allow resume." }), "failed");
});

test("a stored output string cannot supply a missing or unknown outcome", () => {
	const entry: BatchEntry = run("text", "Status: done\nFinished");
	delete entry.details!.outcome;
	assert.equal(runLabel(entry), "completed/unconfirmed");
	entry.details!.outcome = "unknown";
	assert.equal(runLabel(entry), "completed/unconfirmed");
});

test("model truncation survives projection and never earns a full read", () => {
	const entry: BatchEntry = run("cut", "Status: done\nEvidence");
	entry.details!.stopReason = "length";
	entry.details!.handback = { outcome: "done", summary: "Evidence" };
	for (const options of [{}, { runDir: "/runs/cut" }]) {
		assert.equal(runLabel(entry), "completed/unconfirmed");
		const report = workerReports([entry], options);
		assert.match(report.text, /truncated.*Evidence/is);
		assert.deepEqual(report.heraldReads, []);
		delete entry.details!.stopReason;
		entry.details!.handback.truncated = true;
	}
});

test("blockers contradict done but optional follow-up does not", () => {
	const report = {
		outcome: "done" as const,
		summary: "implemented",
		remaining: ["optional cleanup"],
		blockers: [" ", "tests blocked"],
	};
	assert.equal(normalizeHandbackInput(report).outcome, "blocked");
	assert.equal(normalizeHandbackInput({ ...report, blockers: [" "] }).outcome, "done");
	const entry: BatchEntry = run("legacy", "Status: done");
	entry.details!.handback = { ...report, summary: `${"implemented".repeat(500)}tests blocked` };
	assert.equal(runLabel(entry), "completed/blocked");
	assert.match(workerReports([entry]).text, /tests blocked.*implemented/s);
});

test("settled attention survives restoration and takes priority over long summaries", () => {
	const attention = {
		kind: "permission" as const,
		question: "May I publish?",
		canContinue: false,
		evidence: ["private build"],
	};
	const report = { outcome: "done" as const, summary: "prepared".repeat(700), attention };
	assert.equal(normalizeHandbackInput(report).outcome, "blocked");
	assert.ok(validHandback(report));
	assert.match(formatHandbackMarkdown(report), /Status: blocked.*May I publish.*private build.*prepared/s);
	const entry: BatchEntry = run("legacy", "Status: done");
	entry.details!.handback = report;
	assert.equal(runLabel(entry), "completed/blocked");
	assert.match(workerReports([entry]).text, /Settled.*permission.*May I publish.*prepared/s);
	assert.match(workerReports([entry], { runDir: "dir" }).text, /canContinue: false.*private build.*prepared/s);
	for (const invalid of [
		null,
		{},
		...[{ kind: "bad" }, { question: "  " }, { canContinue: 1 }, { evidence: [1] }, { extra: true }].map((v) => ({
			...attention,
			...v,
		})),
	]) {
		const value = { ...report, attention: invalid };
		assert.equal(validHandback(value), false);
		assert.throws(() => normalizeHandbackInput(value as typeof report), /attention/i);
	}
});

test("a completed review proposes a verdict, separate from work outcome and authorization", () => {
	const cases = [
		{
			verdict: "changes-requested" as const,
			review: {
				verdict: "changes-requested" as const,
				reviewedRevision: "diff-17",
				findings: [{ blocking: true, description: "observed behavior", evidence: "src/api.ts:12" }],
			},
			expectedLabel: /\[blocking\].*observed behavior.*evidence: src\/api\.ts:12/s,
		},
		{
			verdict: "inconclusive" as const,
			review: {
				verdict: "inconclusive" as const,
				reviewedRevision: "diff-17",
				missingEvidence: "integration test log",
				findings: [{ blocking: false, description: "observed behavior" }],
			},
			expectedLabel: /Missing evidence: integration test log.*\[non-blocking\].*observed behavior/s,
		},
		{
			verdict: "pass" as const,
			review: {
				verdict: "pass" as const,
				reviewedRevision: "diff-17",
				findings: [{ blocking: false, description: "observed behavior" }],
			},
			expectedLabel: /\[non-blocking\].*observed behavior/s,
		},
	];
	for (const { verdict, review, expectedLabel } of cases) {
		const report = normalizeHandbackInput({ outcome: "done", summary: "checked".repeat(1000), review }, "review");
		assert.deepEqual(report.review, review);
		const entry: BatchEntry = run("review", "Status: done");
		entry.purpose = "review";
		entry.workId = "checkout";
		entry.scope = { access: "read" };
		entry.details!.handback = report;
		assert.ok(validBatchDetails({ tasks: [entry] }));
		assert.equal(entryOutcome(entry), "done");
		for (const text of [
			formatHandbackMarkdown(report),
			workerReports([entry]).text,
			workerReports([entry], { runDir: "dir" }).text,
		]) {
			assert.doesNotMatch(text, /\[object Object\]/);
			assert.match(text, new RegExp(`Proposed review: ${verdict}.*diff-17`, "s"));
			assert.match(text, expectedLabel);
		}
	}
});

test("enforce structured review invariants and usage formatting", () => {
	const base = { outcome: "done" as const, summary: "complete" };
	assert.deepEqual(normalizeHandbackInput(base), base);
	const goodPass = { verdict: "pass" as const, reviewedRevision: "diff-17" };
	assert.throws(() => normalizeHandbackInput(base, "review"), /review/i);
	assert.equal(normalizeHandbackInput({ ...base, outcome: "blocked" }, "review").outcome, "blocked");
	assert.throws(() => normalizeHandbackInput({ ...base, review: goodPass }), /review/i);
	assert.deepEqual(normalizeHandbackInput({ ...base, review: goodPass }, "review"), { ...base, review: goodPass });
	for (const incomplete of [
		{ outcome: "partial" as const },
		{ outcome: "blocked" as const },
		{ blockers: ["missing tests"] },
	]) {
		assert.throws(() => normalizeHandbackInput({ ...base, ...incomplete, review: goodPass }, "review"), /pass/i);
	}
	assert.ok(validHandback({ ...base, review: goodPass }));
	for (const review of [
		null,
		{},
		{ ...goodPass, verdict: "approved" },
		{ ...goodPass, reviewedRevision: " " },
		{ ...goodPass, findings: [1] },
		{ ...goodPass, findings: [{ blocking: true, description: "data loss" }] },
		{ ...goodPass, findings: ["legacy string finding"] },
		{ ...goodPass, findings: [{ blocking: true, description: " " }] },
		{ ...goodPass, findings: [{ blocking: true, description: "ok", evidence: " " }] },
		{ ...goodPass, findings: [{ blocking: false, description: "ok", extra: true }] },
		{ ...goodPass, extra: true },
		{ verdict: "inconclusive", reviewedRevision: "diff-17", missingEvidence: "  " },
	]) {
		const value = { ...base, review };
		assert.equal(validHandback(value), false, JSON.stringify(review));
		assert.throws(() => normalizeHandbackInput(value as typeof base, "review"), /review/i);
	}
	const { totals, reported } = sumUsage([
		{ input: 1000, output: 500, cacheRead: 1000, cacheWrite: 0, estimatedCostUsd: 0.02, settled: true },
		{ input: 500, output: 0, cacheRead: 0, cacheWrite: 0, estimatedCostUsd: null, settled: false },
	]);
	assert.equal(reported, 2);
	assert.match(formatUsage(totals)!, /3k tok \(40% cache\) · ≈\$0\.02\*/);
});
