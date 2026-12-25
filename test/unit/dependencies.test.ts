import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, symlink } from "node:fs/promises";
import path from "node:path";
import type { TaskRequest } from "../../src/manager.ts";
import type { RunDetails } from "../../src/types.ts";
import { blocked, details, fixture, writeSession } from "../fixtures/manager.ts";

test("after waits for settlement without taking a slot or blocking the next admission", async () => {
	const busy = blocked();
	const launched: string[] = [];
	const f = await fixture(async (launch, signal, update) => {
		launched.push(launch.task);
		if (launch.task === "build") return busy.run(launch, signal, update);
		return details(launch);
	}, 2);
	try {
		await f.manager.dispatch(
			[
				{ name: "build", task: "build" },
				{ name: "check", task: "check", after: ["build"] },
			],
			true,
			f.ctx,
		);
		await busy.started;
		const check = f.manager.lookup("check");
		await f.manager.dispatch([{ task: "other" }], false, f.ctx);
		assert.deepEqual(launched, ["build", "other"]);
		assert.equal(check.entry.status, "queued");
		assert.match(f.manager.queueReason(check) ?? "", /build/);
		busy.finish();
		await f.manager.wait([check], "all");
		assert.equal(check.entry.status, "completed");
		assert.equal(f.manager.queueReason(check), undefined);
		assert.deepEqual(launched, ["build", "other", "check"]);
	} finally {
		busy.finish();
		await f.cleanup();
	}
});

test("an explicit dependency orders reviews of the same work and waits for all checked writers", async () => {
	const first = blocked();
	const second = blocked();
	const launched: string[] = [];
	const f = await fixture(async (launch, signal, update) => {
		launched.push(launch.task);
		const report = details(launch);
		if (launch.purpose === "review") {
			report.handback = { outcome: "done", summary: "OK", review: { verdict: "pass" } };
		} else {
			await (launch.task === "a" ? first : second).run(launch, signal, update);
			report.postEditCheck = {
				edited: true,
				verified: true,
				revision: "v",
				results: [{ command: "test", exitCode: 0, revision: "v" }],
			};
		}
		return report;
	});
	try {
		const { manager, ctx } = f;
		const workId = "api";
		await manager.dispatch(
			[
				{ task: "a", name: "a", workId, checks: ["test"] },
				{ task: "b", name: "b", workId, checks: ["test"] },
				{ task: "unsafe", purpose: "review", workId, after: ["a"] },
				{ task: "review", name: "review", purpose: "review", workId, after: ["a", "b"] },
			],
			true,
			ctx,
		);
		await Promise.all([first.started, second.started]);
		// Under v2, shared-Main review in the same group auto-queues behind overlapping active writers instead of rejecting
		const autoQueuedReview = manager.jobs()[2]!;
		assert.equal(autoQueuedReview.entry.status, "queued");
		const review = manager.lookup("review");
		first.finish();
		await manager.wait([manager.lookup("a")], "all");
		assert.match(manager.queueReason(review) ?? "", /dependency 'b'/);
		second.finish();
		await manager.wait([autoQueuedReview, review], "all");
		assert.equal(autoQueuedReview.entry.status, "completed");
		assert.equal(review.entry.status, "completed");
		assert.ok(launched.indexOf("a") < launched.indexOf("review"));
		assert.ok(launched.indexOf("b") < launched.indexOf("review"));
		assert.equal(launched.length, 4);
	} finally {
		first.finish();
		second.finish();
		await f.cleanup();
	}
});

test("unsuccessful or incomplete results stop the chain before downstream workers launch", async () => {
	const reports: Record<string, Partial<RunDetails>> = {
		failed: { status: "failed" },
		partial: { outcome: "partial" },
		truncated: { stopReason: "length" },
		blocked: { handback: { outcome: "done", summary: "almost", blockers: ["needs input"] } },
		attention: {
			handback: {
				outcome: "done",
				summary: "ask",
				attention: { kind: "decision", question: "Proceed?", canContinue: true },
			},
		},
		rejectedReview: { handback: { outcome: "done", summary: "fix", review: { verdict: "changes-requested" } } },
		patch: {
			worktree: {
				kind: "single-repo",
				backend: "git",
				state: "ready",
				path: "patch",
				changedFiles: [],
				additions: 1,
				deletions: 0,
			},
		},
		missingCheck: {},
		wrongCheck: {
			postEditCheck: {
				edited: true,
				verified: true,
				revision: "v",
				results: [{ command: "other", exitCode: 0, revision: "v" }],
			},
		},
		failedCheck: {
			postEditCheck: {
				edited: true,
				verified: false,
				revision: "v",
				results: [{ command: "test", exitCode: 1, revision: "v" }],
			},
		},
	};
	const launched: string[] = [];
	const f = await fixture(async (launch) => {
		launched.push(launch.task);
		return { ...details(launch), ...reports[launch.task] };
	});
	try {
		const tasks = Object.keys(reports).flatMap((name): TaskRequest[] => [
			{ task: name, name, checks: name.endsWith("Check") ? ["test"] : undefined },
			{ task: `use-${name}`, name: `use-${name}`, after: [name] },
		]);
		tasks.push({ task: "last", after: ["use-partial"] });
		const result = await f.manager.dispatch(tasks, false, f.ctx);
		for (const [i, request] of tasks.entries()) {
			if (!request.after) continue;
			const entry = result.tasks[i]!;
			assert.equal(entry.status, "failed");
			assert.equal(entry.details, undefined);
			assert.match(entry.error ?? "", new RegExp(`Not started: dependency '${request.after[0]}'`));
		}
		assert.deepEqual(launched.sort(), Object.keys(reports).sort());
	} finally {
		await f.cleanup();
	}
});

test("unsafe dependency names and modes are rejected without falling back to an older success", async () => {
	const launched: string[] = [];
	const f = await fixture(async (launch) => {
		launched.push(launch.task);
		return details(launch);
	});
	try {
		const { manager, ctx } = f;
		await manager.dispatch(
			["old", "later", "unique"].map((name) => ({ name, task: name })),
			false,
			ctx,
		);
		const bad: TaskRequest[] = [
			{ task: "self", name: "self", after: ["self"] },
			{ task: "forward", after: ["later"] },
			{ task: "one", name: "one", after: ["two"] },
			{ task: "two", name: "two", after: ["one"] },
			{ task: "unknown", after: ["unknown"] },
			{ task: "empty", after: [] },
			{ task: "duplicate", after: ["unique", "unique"] },
			{ task: "invalid", after: [" "] },
			{ task: "bad request", name: "old", profile: "missing" },
			{ task: "stale", after: ["old"] },
			{ task: "bad candidates", name: "later", candidates: [] },
			{ task: "handoff", handoff: true, after: ["unique"] },
		];
		const result = await manager.dispatch(bad, false, ctx);
		for (const entry of result.tasks) assert.equal(entry.failureKind, "rejected", entry.task);
		assert.deepEqual(launched.sort(), ["later", "old", "unique"]);
		const more = await manager.dispatch(
			[
				{ task: "collision", name: "collision" },
				{ task: "ambiguous", after: ["collision"] },
				{ task: "second", name: "collision" },
				{ task: "old alias", after: ["old"] },
				{ task: "detached", name: "detached", handoff: true },
				{ task: "depends on detached", after: ["detached"] },
			],
			false,
			ctx,
		);
		assert.match(more.tasks[1]?.error ?? "", /ambiguous/i);
		assert.match(more.tasks[3]?.error ?? "", /ambiguous/i);
		assert.match(more.tasks[5]?.error ?? "", /handoff/);
	} finally {
		await f.cleanup();
	}
});

test("a visible prior dependency stays bound when another run takes the name", async () => {
	const busy = blocked();
	const f = await fixture(async (launch, signal, update) => {
		if (launch.task === "wait") return busy.run(launch, signal, update);
		return { ...details(launch), outcome: launch.task === "replacement" ? "blocked" : "done" };
	});
	try {
		const { manager, ctx } = f;
		await manager.dispatch([{ task: "first", name: "base" }], false, ctx);
		await manager.dispatch([{ task: "wait", name: "wait" }], true, ctx);
		await busy.started;
		await manager.dispatch([{ task: "use", name: "use", after: ["wait", "base"] }], true, ctx);
		await manager.dispatch([{ task: "replacement", name: "base" }], false, ctx);
		busy.finish();
		const use = manager.lookup("use");
		await manager.wait([use], "all");
		assert.equal(use.entry.status, "completed");
		const next = await manager.dispatch([{ task: "next", after: ["base"] }], false, ctx);
		assert.match(next.tasks[0]?.error ?? "", /ambiguous/i);
	} finally {
		busy.finish();
		await f.cleanup();
	}
});

test("a same-batch resume binds its name to the new result, not the earlier success", async () => {
	const launched: string[] = [];
	const f = await fixture(async (launch, signal, update) => {
		launched.push(launch.task);
		const report = await writeSession(launch, signal, update);
		if (launch.task === "continue") report.outcome = "partial";
		return report;
	});
	try {
		const { manager, ctx } = f;
		await manager.dispatch([{ name: "base", task: "start" }], false, ctx);
		const previous = manager.lookup("base");
		const batch = await manager.dispatch(
			[
				{ task: "prepare", name: "prepare" },
				{ task: "continue", resume: previous.id, after: ["prepare"] },
				{ task: "use", after: ["base"] },
			],
			false,
			ctx,
		);
		assert.deepEqual(launched, ["start", "prepare", "continue"]);
		assert.match(batch.tasks[2]?.error ?? "", /base.*partial/);
	} finally {
		await f.cleanup();
	}
});

test("stopping a waiting task fails its dependents immediately and shutdown cancels other waits", async () => {
	const busy = blocked();
	const launched: string[] = [];
	const f = await fixture(async (launch, signal, update) => {
		launched.push(launch.task);
		return busy.run(launch, signal, update);
	});
	try {
		const { manager, ctx } = f;
		await manager.dispatch(
			[
				{ task: "first", name: "first" },
				{ task: "cancel", name: "cancel", after: ["first"] },
				{ task: "last", name: "last", after: ["first", "cancel"] },
				{ task: "shutdown", name: "shutdown", after: ["first"] },
			],
			true,
			ctx,
		);
		await busy.started;
		await manager.stop(manager.lookup("cancel"));
		const last = manager.lookup("last");
		await manager.wait([last], "all");
		assert.match(last.entry.error ?? "", /cancel.*stopped/);
		await manager.shutdown();
		assert.deepEqual(
			manager.jobs().map((job) => job.entry.status),
			["stopped", "stopped", "failed", "stopped"],
		);
		assert.deepEqual(launched, ["first"]);
	} finally {
		busy.finish();
		await f.cleanup();
	}
});

test("waiting outside the queue still rechecks the workspace before launch", async () => {
	const f = await fixture(async (launch) => {
		if (launch.task === "prepare") {
			await mkdir(path.join(launch.agent.cwd, "target"));
			await symlink("target", path.join(launch.agent.cwd, "src"));
		}
		return details(launch);
	});
	try {
		const result = await f.manager.dispatch(
			[
				{ task: "prepare", name: "prepare" },
				{ task: "use", scope: { access: "read", paths: ["src"] }, after: ["prepare"] },
			],
			false,
			f.ctx,
		);
		assert.match(result.tasks[1]?.error ?? "", /scope changed/);
	} finally {
		await f.cleanup();
	}
});

test("queue reasons follow capacity, group, path and FIFO without revealing a hidden worker", async () => {
	const busy = blocked();
	const f = await fixture(busy.run, 1);
	try {
		const { manager, session, ctx } = f;
		const anchor = session.appendCustomEntry("anchor", {});
		const read = { access: "read" as const, paths: ["src"] };
		await manager.dispatch([{ task: "secret", name: "secret", scope: read, profile: "operator" }], true, ctx);
		await busy.started;
		const secret = manager.lookup("secret");
		session.branch(anchor);
		await manager.selectBranch(ctx);
		const result = await manager.dispatch(
			[
				{ task: "group", name: "group", profile: "operator" },
				{ task: "writer", name: "writer", scope: { access: "write", paths: ["src/file"] } },
				{ task: "reader", name: "reader", scope: read },
				{ task: "dependency", after: ["secret"] },
			],
			true,
			ctx,
		);
		assert.equal(result.tasks[3]?.failureKind, "rejected");
		const reason = (name: string) => manager.queueReason(manager.lookup(name)) ?? "";
		assert.match(reason("group"), /capacity/);
		manager.reloadConfig({ ...f.config, maxConcurrent: 3 });
		assert.match(reason("group"), /exclusive group/);
		assert.match(reason("writer"), /workspace path/);
		assert.match(reason("reader"), /FIFO/);
		for (const name of ["group", "writer", "reader"]) {
			assert.doesNotMatch(reason(name), new RegExp(`secret|${secret.id}`));
		}
		await manager.stop(manager.lookup("writer"));
		assert.equal(reason("reader"), "");
	} finally {
		busy.finish();
		await f.cleanup();
	}
});
