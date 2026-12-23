import { test } from "bun:test";
import assert from "node:assert/strict";
import type { BatchEntry, Review, RunDetails, WorkspaceReport } from "../../src/types.ts";
import { projectWork } from "../../src/work.ts";

function run(id: string, details: Partial<RunDetails> = {}): BatchEntry {
	return {
		workId: "api",
		task: "private task",
		status: "completed",
		name: id,
		runId: id,
		agentId: id,
		details: {
			task: "private task",
			status: "completed",
			runId: id,
			cwd: "/repo",
			socket: "",
			attachCommand: "",
			provider: "",
			model: "",
			thinking: "",
			outcome: "done",
			...details,
		},
	};
}

function writer(id = "writer", revision = "r1", exitCode = 0): BatchEntry {
	const entry = run(id, {
		postEditCheck: { edited: true, verified: true, revision, results: [{ command: "test", exitCode, revision }] },
	});
	return { ...entry, checks: ["test"] };
}

function review(verdict: Review["verdict"] = "pass", reviewRevision?: string): BatchEntry {
	return {
		...run("reviewer", {
			reviewRevision,
			handback: { outcome: "done", summary: "review", review: { verdict, reviewedRevision: "r1" } },
		}),
		purpose: "review",
		scope: { access: "read" },
	};
}

const lookup: BatchEntry = { ...run("lookup"), scope: { access: "read" } };
const pass = review("pass", "r1");
const group = (...entries: BatchEntry[]) => projectWork(entries)[0];

test("orders groups by last admission and keeps untagged runs separate without exposing prompts", () => {
	const a = writer();
	const b = { ...run("b"), workId: undefined, name: undefined };
	const c = { ...b, runId: "c" };
	const groups = projectWork(Object.freeze([a, b, { ...lookup, workId: "b" }, c, pass]));
	assert.deepEqual(
		groups.map((g) => g.runs.map((r) => r.runId)),
		[["writer", "reviewer"], ["c"], ["lookup"], ["b"]],
	);
	assert.equal(groups[0].label, "api");
	assert.equal(new Set(groups.map((g) => g.key)).size, 4);
	assert.ok(groups.every((g) => !g.label.includes("private")));
	assert.deepEqual(projectWork([]), []);
});

test("rejected attempts stand alone and cannot supply review evidence", () => {
	const rejected: BatchEntry = { ...pass, failureKind: "rejected" };
	const groups = projectWork([writer(), rejected]);
	assert.deepEqual(
		groups.map((g) => g.state),
		["rejected", "needs review"],
	);
	assert.equal(groups[0].focus, rejected);
});

test("a later lookup cannot clear prompts, blockers, failures or incomplete work", () => {
	const blocked = run("blocked", { handback: { outcome: "done", summary: "", blockers: ["no access"] } });
	assert.equal(group(blocked, lookup).focus, blocked);
	assert.equal(group(blocked, lookup).state, "blocked");
	assert.equal(group(blocked, { ...lookup, status: "running" }).focus, blocked);
	const question = run("help", {
		handback: {
			outcome: "partial",
			summary: "",
			attention: { kind: "permission", question: "May I proceed?", canContinue: false },
		},
	});
	assert.equal(group(question, lookup).state, "blocked");
	assert.equal(group({ ...blocked, status: "blocked" }, lookup).state, "blocked");
	assert.equal(group({ ...writer(), status: "failed" }, lookup).state, "failed");
	assert.equal(group({ ...writer(), status: "stopped" }, lookup).state, "incomplete");
	assert.equal(group(run("partial", { outcome: "partial" }), lookup).state, "incomplete");
	assert.equal(group(lookup).state, "read-only");
	const pending = { ...blocked, scope: lookup.scope };
	assert.equal(group(pending, lookup).state, "blocked");
	assert.equal(group(pending, lookup, { ...lookup, agentId: pending.agentId }).state, "read-only");
});

test("only a later independent review of the checked snapshot points to human review", () => {
	const result = group(writer(), pass, lookup);
	assert.equal(result.state, "review passed");
	assert.match(result.next, /human review/i);
	assert.equal(result.focus, pass);
	assert.equal(group(writer(), pass, writer("fix")).state, "needs review");
	assert.equal(group(writer(), { ...pass, agentId: "writer" }).state, "needs review");
	assert.equal(group(writer(), { ...pass, scope: { access: "write" } }).state, "needs review");
	assert.equal(group(writer(), { ...pass, forkedFrom: "writer" }).state, "needs review");
	const clone = { ...lookup, agentId: pass.agentId, forkedFrom: "writer" };
	assert.equal(group(writer(), clone, pass).state, "needs review");
	assert.equal(group(writer(), review()).state, "needs review");
	assert.equal(group(writer(), review("pass", "other")).state, "needs review");
	assert.notEqual(group(writer(), review("changes-requested", "r1"), pass).state, "review passed");
	assert.notEqual(group(writer(), { ...pass, forkedFrom: "parent" }).state, "review passed");
	assert.equal(group(writer(), review("inconclusive", "r1")).state, "review inconclusive");
	assert.equal(group(writer(), review("changes-requested", "r1"), lookup).state, "changes requested");
	assert.equal(group(run("no checks"), review("changes-requested"), lookup).state, "changes requested");
	assert.equal(group(writer(), { ...pass, details: { ...pass.details!, stopReason: "length" } }).state, "incomplete");
});

test("a claimed pass cannot replace observed check results", () => {
	assert.equal(group(writer("bad", "r1", 1), pass).state, "checks failed");
	assert.equal(group(run("legacy", { postEditCheck: { edited: true, verified: true } }), pass).state, "unverified");
	const changed = writer();
	changed.details!.postEditCheck!.revision = "r2";
	assert.equal(group(changed, review("pass", "r2")).state, "unverified");
});

test("waits for concurrent writers and checks the combined snapshot before using a review", () => {
	const first = writer("first", "old");
	const last = writer("last");
	assert.equal(group({ ...first, status: "running" }, last).state, "active");
	const running: BatchEntry = { ...last, status: "running" };
	const active = group(running, { ...lookup, status: "running" });
	assert.equal(active.focus, running);
	assert.equal(active.state, "active");
	first.details!.finishedAt = 10;
	last.details!.startedAt = 5;
	assert.equal(group(first, last, pass).state, "unverified");
	last.details!.startedAt = 11;
	assert.equal(group(first, last, pass).state, "review passed");
	last.details!.finishedAt = 20;
	assert.equal(group(last, { ...pass, details: { ...pass.details!, startedAt: 18 } }).state, "needs review");
});

test("a detached session and unapplied candidates are not completed work", () => {
	assert.equal(group({ ...writer(), handoff: true }, pass).state, "handed off");
	const worktree: WorkspaceReport = {
		state: "ready",
		kind: "single-repo",
		backend: "git",
		path: "/candidate",
		changedFiles: [],
		additions: 1,
		deletions: 0,
	};
	const candidate = writer("candidate");
	candidate.details!.worktree = worktree;
	assert.equal(group(candidate, pass).state, "worktree ready");
	worktree.state = "discarded";
	assert.equal(group(candidate, pass).state, "incomplete");
	assert.equal(group(writer(), candidate, pass).state, "review passed");
	assert.equal(group(writer(), review("changes-requested"), candidate).state, "changes requested");
	const applied = writer("implementation", "r0");
	applied.details!.cwd = "/temporary/implementation";
	applied.details!.worktree = { ...worktree, state: "applied" };
	applied.originCwd = "/repo";
	assert.equal(group(applied, writer("fix"), pass).state, "review passed");
	const ready = {
		...candidate,
		details: { ...candidate.details!, worktree: { ...worktree, state: "ready" as const } },
	};
	assert.equal(group(ready, { ...ready, runId: "newer" }).focus.runId, "newer");
});

test("keeps failed disjoint writers and uncertain exits visible until the relevant work is repaired", () => {
	const client = { ...writer("client"), scope: { access: "write" as const, paths: ["web"] } };
	const server = { ...writer("server"), scope: { access: "write" as const, paths: ["api"] } };
	const broken = { ...client, status: "failed" as const };
	assert.equal(group(broken, server, pass).focus, broken);
	assert.equal(group(broken, server, { ...client, runId: "again" }, pass).state, "review passed");
	const uncertain = { ...writer("lost"), status: "failed" as const, failureKind: "exit-unconfirmed" as const };
	assert.equal(group(uncertain, server, pass).state, "exit unconfirmed");
	const modifiedReview = { ...pass, details: { ...pass.details!, postEditCheck: { edited: true, verified: false } } };
	assert.notEqual(group(server, modifiedReview).state, "review passed");
});

test("a passing subset does not cover multiple declared checks", () => {
	const incomplete = { ...writer(), checks: ["test", "lint"] };
	assert.equal(group(incomplete, pass).state, "unverified");
	const wrongCommand = { ...writer(), checks: ["lint"] };
	assert.equal(group(wrongCommand, pass).state, "unverified");
	const noDeclaration = { ...writer(), checks: undefined };
	assert.equal(group(noDeclaration, pass).state, "unverified");
});

test("a standalone review does not establish implementation and a later unrelated success cannot mask a failed lookup", () => {
	assert.notEqual(group(pass).state, "review passed");
	const failed = { ...lookup, status: "failed" as const, agentId: "other", runId: "other" };
	assert.equal(group(failed, lookup).state, "failed");
	assert.equal(group(failed, lookup, { ...lookup, agentId: "other", runId: "repair" }).state, "read-only");
});
