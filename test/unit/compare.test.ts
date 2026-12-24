import { test } from "bun:test";
import assert from "node:assert/strict";
import { compareCandidates } from "../../src/compare.ts";
import type { HeraldManager, Job } from "../../src/manager.ts";
import type { RunDetails } from "../../src/types.ts";

const group = "fbce56f9-8b42-4086-8b62-c01bb2f10cfc";
const otherGroup = "a86feabb-668b-41ce-aea4-fc8e4c618227";

function candidate(name: string, id = name): Job {
	const details: RunDetails = {
		task: "private task",
		status: "completed",
		runId: id,
		cwd: "/private/work",
		socket: "",
		attachCommand: "",
		provider: "private-provider",
		model: `model-${name}`,
		thinking: "off",
		startedAt: 1000,
		finishedAt: 63000,
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, estimatedCostUsd: 0.25, settled: true },
		handback: { outcome: "done", summary: `Approach by ${name}`, verification: ["private claim"] },
		worktree: {
			kind: "single-repo",
			backend: "git",
			state: "ready",
			path: "/private/work",
			additions: 2,
			deletions: 1,
			changedFiles: ["shared.ts", `${name}.ts`].map((path) => ({
				path,
				status: "modified",
				additions: 1,
				deletions: 0,
			})),
		},
	};
	return {
		id,
		dir: "/private",
		background: false,
		consumed: false,
		ready: true,
		entry: {
			task: details.task,
			name,
			status: "completed",
			runId: id,
			agentId: `agent-${name}`,
			workId: "private-work",
			candidateGroupId: group,
			workspaceMode: "worktree",
			details,
		},
	};
}

function branch(jobs: Job[], diff?: HeraldManager["diff"]): HeraldManager {
	return {
		jobs: () => jobs.slice(),
		isLatestRunForAgent: (job: Job) => jobs.findLast((item) => item.entry.agentId === job.entry.agentId) === job,
		diff,
	} as HeraldManager;
}

test("compares the latest visible runs in a candidate group, never other runs sharing its work ID", async () => {
	const first = candidate("red", "old-run");
	first.entry.details!.handback!.summary = "obsolete";
	const resumed = candidate("red", "fresh-run");
	const peer = candidate("blue");
	const foreign = candidate("foreign");
	foreign.entry.candidateGroupId = otherGroup;
	const ordinary = candidate("ordinary");
	delete ordinary.entry.candidateGroupId;
	const jobs = [first, peer, foreign, ordinary, resumed];
	const before = structuredClone(jobs);
	const manager = branch(jobs);
	const text = await compareCandidates(manager, first);
	assert.match(text, /fresh-run/);
	assert.match(text, /Approach by red/);
	assert.match(text, /Approach by blue/);
	assert.match(text, /unique[^\n]*red\.ts/i);
	assert.match(text, /unique[^\n]*blue\.ts/i);
	assert.match(text, /shared\.ts/);
	assert.match(text, /\$0\.25/);
	assert.match(text, /1m2s/);
	assert.match(text, /2 files.*\+2 -1/);
	assert.doesNotMatch(text, /obsolete|old-run|foreign|ordinary|winner|private claim/);
	assert.match(await compareCandidates(manager, ordinary), /no candidate group/i);
	assert.doesNotMatch(await compareCandidates(branch([foreign, ordinary]), first), /Approach/);
	assert.deepEqual(jobs, before);
});

test("blind diff keeps the same aliases at reveal without leaking provenance, patch headers or dispatch order", async () => {
	const red = candidate("red", "first-id");
	const blue = candidate("blue", "second-id");
	const foreign = candidate("foreign");
	foreign.entry.candidateGroupId = otherGroup;
	const requested: string[] = [];
	const diff = async (job: Job) => {
		requested.push(job.id);
		const path = `/private/${job.entry.name}.ts`;
		return `# Workspace (single-repo, git, ready)\n#   M ${path}\n@@ -1 +1 @@\n+private filename\n\ndiff --git a/${path} b/${path}\nindex abc123..def456\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,2 @@ private context\n-old\n+${job === red ? "return 42" : "return 23"}\n+Co-authored-by: private author\n`;
	};
	const manager = branch([red, foreign, blue], diff);
	const blind = { blind: true, diff: true };
	const hidden = await compareCandidates(manager, red, blind);
	assert.deepEqual(requested.sort(), [red.id, blue.id]);
	assert.equal(hidden, await compareCandidates(branch([blue, foreign, red], diff), blue, blind));
	assert.match(hidden, /Candidate A +\| Candidate B/);
	assert.match(hidden, /\+return (42|23) +\| \+return (23|42)/);
	assert.match(hidden, /source.*identify/i);
	assert.doesNotMatch(
		hidden,
		/\bred\b|\bblue\b|private|first-id|second-id|Approach by|\.ts|abc123|diff --git|Workspace/,
	);
	assert.ok(!hidden.includes(group));
	const reveal = await compareCandidates(manager, blue, { diff: true });
	const firstName = hidden.indexOf("return 42") < hidden.indexOf("return 23") ? "red" : "blue";
	assert.match(reveal, new RegExp(`Candidate A[^\\n]*${firstName}[^\\n]*private-provider/model-${firstName}`));
	assert.match(reveal, /Approach by red/);
	assert.match(reveal, /Approach by blue/);
	assert.match(reveal, /\+return (42|23) +\| \+return (23|42)/);
	assert.match(reveal, /Co-authored-by: private author/);
});

test("reports declared check coverage and only reviews linked by a recorded revision", async () => {
	const red = candidate("red");
	const blue = candidate("blue");
	for (const job of [red, blue]) {
		job.entry.checks = ["private-test", "lint"];
		job.entry.details!.postEditCheck = {
			edited: true,
			verified: true,
			revision: job.id,
			results: [
				{ command: "private-test", exitCode: 0, revision: job.id },
				{ command: "lint", exitCode: 0, revision: "old" },
			],
		};
	}
	blue.entry.details!.postEditCheck!.results![1]!.exitCode = 1;
	const reviewer = candidate("reviewer");
	delete reviewer.entry.candidateGroupId;
	reviewer.entry.purpose = "review";
	reviewer.entry.scope = { access: "read" };
	reviewer.entry.details!.reviewRevision = red.id;
	reviewer.entry.details!.handback!.review = {
		verdict: "changes-requested",
		reviewedRevision: blue.id,
		findings: [{ blocking: true, description: "private issue" }],
	};
	const manager = branch([red, blue, reviewer]);
	const text = await compareCandidates(manager, blue);
	assert.match(text, /1\/2.*unverified/);
	assert.match(text, /1\/2.*failed/);
	assert.match(text, /private-test/);
	assert.match(text, /lint.*exit 1/);
	assert.match(text, /blocking reviews: 1.*1 blocking finding/i);
	assert.match(text, /blocking reviews: unknown/i);
	const hidden = await compareCandidates(manager, red, { blind: true });
	assert.doesNotMatch(hidden, /private|reviewer|lint/);
	assert.match(hidden, /blocking reviews: 1/i);
	reviewer.entry.base = `v:${"b".repeat(24)}`;
	assert.doesNotMatch(await compareCandidates(manager, red), /blocking reviews: 1/i);
	delete reviewer.entry.base;
	delete reviewer.entry.details!.reviewRevision;
	assert.doesNotMatch(await compareCandidates(manager, red), /blocking reviews: 1/i);
});

test("missing evidence stays unknown and large or unavailable patches do not hide the other candidate", async () => {
	const red = candidate("red");
	const blue = candidate("blue");
	delete red.entry.details!.usage;
	delete red.entry.details!.finishedAt;
	delete red.entry.details!.handback;
	const manager = branch([red, blue], async (job) => {
		if (job === red) throw new Error("private error");
		return `@@ -1 +1,5000 @@\n-old\n${"+new line\n".repeat(5000)}`;
	});
	const text = await compareCandidates(manager, red);
	for (const field of ["Cost", "Duration", "Checks", "Approach"])
		assert.match(text, new RegExp(`${field}: unknown`, "i"));
	const hidden = await compareCandidates(manager, red, { blind: true, diff: true });
	assert.match(hidden, /unavailable/i);
	assert.match(hidden, /\+new line/);
	assert.match(hidden, /truncated/i);
	assert.doesNotMatch(hidden, /private error/);
	assert.ok(Buffer.byteLength(hidden) < 32000);
});

test("retains both sides of a change without final newlines and skips pending worktrees", async () => {
	const first = candidate("red");
	const pending = candidate("blue");
	pending.ready = false;
	pending.entry.status = "running";
	pending.entry.details!.worktree!.state = "active";
	const requested: string[] = [];
	const manager = branch([first, pending], async (job) => {
		requested.push(job.id);
		return "@@ -1 +1 @@\n-old value\n\\ No newline at end of file\n+new value\n\\ No newline at end of file\n";
	});
	const text = await compareCandidates(manager, first, { blind: true, diff: true });
	assert.deepEqual(requested, [first.id]);
	assert.match(text, /-old value/);
	assert.match(text, /\+new value/);
	assert.match(text, /Unique files: unknown/);
});

test("distinguishes a declared but missing check from an observed zero exit on the recorded revision", async () => {
	const first = candidate("red");
	const second = candidate("blue");
	first.entry.checks = second.entry.checks = ["bun test"];
	first.entry.details!.postEditCheck = {
		edited: true,
		verified: true,
		revision: "seen",
		results: [{ command: "bun test", exitCode: 0, revision: "seen" }],
	};
	const manager = branch([first, second]);
	const text = await compareCandidates(manager, first);
	assert.match(text, /Checks: 1\/1.*passed.*bun test.*exit 0/);
	assert.match(text, /Checks: unknown.*1 declared/);
});
