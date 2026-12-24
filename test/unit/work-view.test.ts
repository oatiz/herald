import { test } from "bun:test";
import assert from "node:assert/strict";
import type { BatchEntry, Review, RunDetails, WorkspaceReport } from "../../src/types.ts";
import type { CandidateEvidence } from "../../src/verification.ts";
import { integrationDecision, projectWork, revisionReviewEvidence } from "../../src/work.ts";
import type { Operation } from "../../src/writeback-store.ts";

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

test("only a later independent review counts in history, not as a live recommendation", () => {
	const result = group(writer(), pass, lookup);
	assert.equal(result.state, "review passed");
	assert.match(result.next, /\/herald work api/);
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

test("an isolated review never certifies Main with equal source bytes, nor another saved reference", () => {
	const base = `v:${"a".repeat(24)}`,
		revision = "f".repeat(64);
	const audit: BatchEntry = {
		...review("pass", revision),
		base,
		originCwd: "/repo",
		workspaceMode: "worktree",
		reviewProof: { ref: base, runId: "reviewer", revision, indexRevision: "c".repeat(64) },
	};
	audit.details!.handback!.review!.reviewedRevision = base;
	assert.equal(group(writer("author", revision), audit).state, "needs review");
	assert.equal(revisionReviewEvidence([audit], base).state, "pass");
	assert.notEqual(revisionReviewEvidence([writer("reviewer", revision), audit], base).state, "pass");
	assert.equal(revisionReviewEvidence([audit], `v:${"b".repeat(24)}`).state, "not run");
	for (const patch of [
		{ reviewProof: undefined },
		{ runId: "another" },
		{ details: { ...audit.details!, runId: "another" } },
		{ details: { ...audit.details!, reviewRevision: "wrong-source" } },
		{ details: { ...audit.details!, postEditCheck: { edited: true, verified: false } } },
		{
			details: {
				...audit.details!,
				handback: { summary: "read", outcome: "done", review: { verdict: "pass", missingEvidence: "No files" } },
			},
		},
		{ forkedFrom: "parent" },
		{ scope: { access: "read", paths: ["src"] } },
		{ handoff: true },
		{ checks: ["test"] },
	] satisfies Partial<BatchEntry>[]) {
		assert.notEqual(revisionReviewEvidence([{ ...audit, ...patch }], base).state, "pass");
	}
	const objection = structuredClone(audit);
	objection.runId = "objection";
	objection.reviewProof!.runId = "objection";
	objection.details!.runId = "objection";
	objection.details!.handback!.review!.verdict = "changes-requested";
	assert.equal(revisionReviewEvidence([objection, audit], base).state, "changes-requested");
	assert.equal(group(writer("author", revision), objection).state, "needs review");
});

test("two independent Git ready writers suggest saving and trying compose/check without changing single-task or competition semantics", () => {
	const gitTree = (path: string, overrides: Partial<WorkspaceReport> = {}): WorkspaceReport => ({
		state: "ready",
		kind: "single-repo",
		backend: "git",
		path,
		changedFiles: [],
		additions: 5,
		deletions: 1,
		...overrides,
	});
	const readyWriter = (
		id: string,
		overrides: Partial<BatchEntry> = {},
		treeOverrides: Partial<WorkspaceReport> = {},
	) => {
		const entry = writer(id);
		entry.originCwd = "/repo";
		entry.details!.worktree = gitTree(`/wt/${id}`, treeOverrides);
		return { ...entry, ...overrides };
	};
	const a = readyWriter("a");
	const b = readyWriter("b");
	const pair = group(a, b);
	assert.equal(pair.state, "worktree ready");
	assert.match(pair.next, /revision save/i);
	assert.match(pair.next, /revision compose/i);
	assert.match(pair.next, /revision check/i);
	assert.match(pair.next, /if they share a base/i);
	assert.doesNotMatch(pair.next, /apply or discard/i);

	const decision = integrationDecision([a, b], "api", {
		state: "unavailable",
		text: "Integration unavailable: Apply or discard outstanding worktrees first.",
	}).text;
	assert.doesNotMatch(decision, /apply or discard/i);
	assert.match(decision, /revision save/i);
	assert.match(decision, /Patch ready · prior partial writes unknown · \/repo/);

	// Single ready writer keeps apply/discard semantics.
	assert.match(group(a).next, /apply or discard/i);
	// Same competition keeps competition semantics.
	assert.match(
		group(readyWriter("c1", { candidateGroupId: "g1" }), readyWriter("c2", { candidateGroupId: "g1" })).next,
		/apply or discard/i,
	);
	// Partial alternatives (competition + independent, or single alternative + independent) do not suggest compose.
	assert.match(
		group(readyWriter("c1", { candidateGroupId: "g1" }), readyWriter("c2", { candidateGroupId: "g1" }), b).next,
		/apply or discard/i,
	);
	assert.match(group(readyWriter("c1", { candidateGroupId: "g1" }), b).next, /apply or discard/i);
	// Non-Git, multi-repo, or different originCwds do not suggest compose.
	assert.match(group(a, readyWriter("jj", {}, { backend: "jj" })).next, /apply or discard/i);
	assert.match(group(a, readyWriter("multi", {}, { kind: "multi-repo" })).next, /apply or discard/i);
	assert.match(group(a, readyWriter("other", { originCwd: "/other" })).next, /apply or discard/i);
});

test("failed isolated candidates guide repairing from the exact ref and positive evidence suggests diff or preview without claiming authorization", () => {
	const ref = `v:${"1".repeat(24)}`;
	const nextRef = `v:${"2".repeat(24)}`;
	const gitTree = (path: string): WorkspaceReport => ({
		state: "ready",
		kind: "single-repo",
		backend: "git",
		path,
		changedFiles: [],
		additions: 1,
		deletions: 0,
	});
	const a = writer("a");
	a.originCwd = "/repo";
	a.details!.worktree = gitTree("/wt/a");
	const b = writer("b");
	b.originCwd = "/repo";
	b.details!.worktree = gitTree("/wt/b");
	const failedCandidate: CandidateEvidence = {
		ref,
		state: "failed",
		writers: ["a", "b"],
		text: `Isolated candidate ${ref} · checks failed\nexit 1 · test`,
	};
	const failed = integrationDecision([a, b], "api", { state: "unavailable", text: "Integration unavailable" }, [
		failedCandidate,
	]).text;
	const failedFirst = failed.split("\n")[0];
	assert.match(failedFirst, new RegExp(`base ${ref}`));
	assert.doesNotMatch(failedFirst, /apply/i);

	const passedCandidate: CandidateEvidence = {
		ref,
		state: "passed",
		writers: ["a", "b"],
		text: `Isolated candidate ${ref} · checks passed\nexit 0 · test`,
	};
	const passed = integrationDecision([a, b], "api", { state: "unavailable", text: "Integration unavailable" }, [
		passedCandidate,
	]).text;
	const passedFirst = passed.split("\n")[0];
	assert.match(passedFirst, /Isolated checks passed/);
	assert.match(passedFirst, new RegExp(`revision diff ${ref}`));
	assert.match(passedFirst, new RegExp(`revision preview ${ref}`));
	assert.doesNotMatch(passedFirst, /authorized|approved/i);

	const derived: BatchEntry = { ...writer("fix"), base: ref, revision: nextRef, originCwd: "/repo" };
	const audit: BatchEntry = {
		...review("pass", "f".repeat(64)),
		base: nextRef,
		originCwd: "/repo",
		workspaceMode: "worktree",
		reviewProof: { ref: nextRef, runId: "reviewer", revision: "f".repeat(64), indexRevision: "c".repeat(64) },
	};
	audit.details!.handback!.review!.reviewedRevision = nextRef;
	const derivedPass: CandidateEvidence = {
		ref: nextRef,
		state: "passed",
		writers: ["a", "b"],
		text: `Isolated candidate ${nextRef} · checks passed\nexit 0 · test`,
	};
	const isolatedOk = integrationDecision(
		[a, b, derived, audit],
		"api",
		{ state: "unavailable", text: "Integration unavailable" },
		[derivedPass, failedCandidate],
		[{ ref: nextRef }],
	).text;
	const isolatedFirst = isolatedOk.split("\n")[0];
	assert.match(isolatedFirst, /checks passed.*independent review: pass/i);
	assert.match(isolatedFirst, new RegExp(`revision preview ${nextRef} --review`));
	assert.doesNotMatch(isolatedFirst, /authorized|approved/i);
});

test("delivered work places Main Integration ahead of historical candidates and avoids suggesting re-applying old patches", () => {
	const v1 = `v:${"1".repeat(24)}`;
	const v2 = `v:${"2".repeat(24)}`;
	const a = writer("a");
	a.originCwd = "/repo";
	a.details!.worktree = {
		state: "ready",
		kind: "single-repo",
		backend: "git",
		path: "/wt/a",
		changedFiles: [],
		additions: 1,
		deletions: 0,
	};
	const extra = writer("extra");
	extra.originCwd = "/repo";
	extra.details!.worktree = {
		state: "ready",
		kind: "single-repo",
		backend: "git",
		path: "/wt/extra",
		changedFiles: [],
		additions: 1,
		deletions: 0,
	};
	const derived: BatchEntry = { ...writer("fix"), base: v1, revision: v2, originCwd: "/repo" };
	const audit: BatchEntry = {
		...review("pass", "f".repeat(64)),
		base: v2,
		originCwd: "/repo",
		workspaceMode: "worktree",
		reviewProof: { ref: v2, runId: "reviewer", revision: "f".repeat(64), indexRevision: "c".repeat(64) },
	};
	audit.details!.handback!.review!.reviewedRevision = v2;
	const delivered: Operation = {
		phase: "applied",
		updated: 1,
		pid: 1,
		stopped: false,
		note: "",
		request: {
			kind: "revision",
			id: `p:${"a".repeat(24)}`,
			parent: "/session",
			origin: "/repo",
			workId: "api",
			runIds: ["00000000-0000-4000-8000-000000000001"],
			session: "0".repeat(64),
			presentation: "0".repeat(64),
			covered: ["a"],
			ref: v2,
			review: true,
			target: { identity: "id", head: "HEAD", branch: "main", source: "0".repeat(64), index: "0".repeat(64) },
			expected: "0".repeat(64),
			changes: [{ path: "x", before: "a", after: "b" }],
			diff: "0".repeat(64),
			evidence: "0".repeat(64),
		},
	};
	const candidates: CandidateEvidence[] = [
		{ ref: v2, state: "passed", writers: ["a"], text: `Isolated candidate ${v2} · checks passed` },
		{ ref: v1, state: "failed", writers: ["a"], text: `Isolated candidate ${v1} · checks failed` },
	];
	for (const phase of ["reserved", "armed", "uncertain", "preview"] as const) {
		const locked = integrationDecision(
			[a, extra, derived, audit],
			"api",
			{ state: "unavailable", text: "Integration unavailable" },
			candidates,
			[{ ref: v2 }],
			[{ ...delivered, phase }],
			{
				ready: [],
				saved: [],
				joint: true,
				previewProblem: "Target changed since preview",
				strategy: { name: "manual", prefer: { readyPair: "manual", failedCheck: "draft", passedCheck: "inspect" } },
			},
		);
		assert.equal(
			locked.guide.next.kind,
			phase === "reserved" ? "evidence" : phase === "preview" ? "cancel" : "reconcile",
		);
		assert.deepEqual(locked.shortcuts, {});
	}
	const output = integrationDecision(
		[a, extra, derived, audit],
		"api",
		{
			state: "passed",
			passed: true,
			errors: [],
			text: "Integration: passed · api\nCheckout: /repo\nRecorded full check · same source",
			record: {
				plan: { workId: "api", cwd: "/repo", writers: ["a"], commands: ["test"] },
				revision: "r1",
				codes: [0],
				finishedAt: 10,
			},
		},
		candidates,
		[{ ref: v2 }],
		[delivered],
	).text;
	const firstLine = output.split("\n")[0];
	assert.match(firstLine, /does not cover all current writers/);
	assert.doesNotMatch(firstLine, /revision preview/);
	assert.doesNotMatch(firstLine, /applying another patch|apply.*patch/i);
	assert.doesNotMatch(output, /Integrated work: review passed/);
	assert.ok(output.indexOf("Integration: passed · api") < output.indexOf(`Isolated candidate ${v2}`));
	assert.ok(output.indexOf("Integration: passed · api") < output.indexOf(`Revision ${v2} · independent review`));
	assert.ok(output.includes(`Isolated candidate ${v1} · checks failed`));
	assert.ok(output.includes("Patch ready · prior partial writes unknown · /repo"));
	assert.ok(output.includes("Revision input · original worktree ready · /repo"));
});
