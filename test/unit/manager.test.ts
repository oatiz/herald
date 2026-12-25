import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	type ExtensionAPI,
	type ExtensionContext,
	parseSessionEntries,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { sourceRevision } from "../../src/checks.ts";
import { loadHeraldConfig, parseOrchestratorStatePair } from "../../src/config.ts";
import { captureReviewGitSnapshot, coreExecutor } from "../../src/core.ts";
import { classifyFailureKind } from "../../src/manager-types.ts";
import { registerDelivery, registerParent } from "../../src/parent.ts";
import { scopeBrief } from "../../src/scope.ts";
import { acquireLease, exited, extractForkEntries } from "../../src/storage.ts";
import { blocked, details, fixture, gate, writeSession } from "../fixtures/manager.ts";

test("background is detached; wait any/all, timeout, Esc and queued cancellation are independent", async () => {
	const long = blocked(),
		started: string[] = [];
	const f = await fixture(async (launch, signal, update) => {
		started.push(launch.task);
		return launch.task === "slow" ? long.run(launch, signal, update) : details(launch);
	}, 1);
	try {
		const { manager: m, ctx } = f;
		const original = new AbortController();
		const receipt = await m.dispatch(
			["slow", "skip", "last"].map((task) => ({ task, name: task })),
			true,
			ctx,
			original.signal,
		);
		original.abort();
		await long.started;
		assert.deepEqual(started, ["slow"]);
		const slow = m.lookup("slow"),
			skip = m.lookup("skip"),
			last = m.lookup("last");
		assert.equal(slow.entry.status, "running");
		assert.equal(receipt.tasks[0]!.status, "queued", "dispatch snapshots stay immutable");
		const esc = new AbortController();
		const waiting = m.wait([slow], "all", esc.signal);
		esc.abort();
		await assert.rejects(waiting, /interrupted/);
		assert.deepEqual(await m.wait([slow], "any", undefined, 0), []);
		const first = m.wait([slow, skip, last], "any");
		await m.stop(skip);
		assert.deepEqual(await first, [skip]);
		assert.equal(skip.entry.status, "stopped");
		assert.equal(slow.entry.status, "running");
		long.finish();
		assert.deepEqual(await m.wait([slow, last], "all"), [slow, last]);
		assert.deepEqual(started, ["slow", "last"]);
		assert.deepEqual(m.pending(), [slow, last]);
		m.consume({ via: "wait", heraldReads: [slow.id] });
		assert.deepEqual(m.pending(), [last]);
		await m.stop(slow);
		assert.equal(slow.entry.status, "completed");
	} finally {
		await f.cleanup();
	}
});

test("foreground waits for siblings, isolates failures and serializes profiles in one exclusive group", async () => {
	const long = blocked();
	const startOther = gate(),
		seen: string[] = [];
	const f = await fixture(
		async (launch, signal, update) => {
			seen.push(launch.task);
			if (launch.task === "first") return long.run(launch, signal, update);
			if (launch.task === "unrelated") {
				startOther.release();
				throw new Error("local failure");
			}
			return details(launch);
		},
		2,
		{ presenter: { description: "Present", exclusiveGroup: "desktop" } },
	);
	try {
		const response = f.manager.dispatch(
			[{ task: "first", profile: "operator" }, { task: "second", profile: "presenter" }, { task: "unrelated" }],
			false,
			f.ctx,
		);
		await Promise.all([long.started, startOther.entered]);
		assert.ok(!seen.includes("second"));
		long.finish();
		const batch = await response;
		assert.deepEqual(
			batch.tasks.map((t) => [t.task, t.status]),
			[
				["first", "completed"],
				["second", "completed"],
				["unrelated", "failed"],
			],
		);
		assert.equal(batch.tasks[2]!.error, "local failure");
		assert.deepEqual(f.manager.pending(), []);
	} finally {
		await f.cleanup();
	}
});

test("worker policy binds shared text once before the optional role, never the lead prompt", async () => {
	const prompts: (string | undefined)[] = [];
	const f = await fixture(
		async (...args) => {
			prompts.push(args[0].selection.systemPrompt);
			return writeSession(...args);
		},
		2,
		{ worker: { description: "Worker", systemPrompt: "Role\n" } },
	);
	try {
		const { manager, ctx, configPath, cwd } = f;
		await manager.dispatch([{ task: "role only", profile: "worker" }], false, ctx);
		assert.deepEqual(prompts, ["Role\n"]);
		const shared = path.join(cwd, "shared.md");
		const lead = path.join(cwd, "lead.md");
		await writeFile(shared, "Shared");
		await writeFile(lead, "Lead");
		await writeFile(
			configPath,
			JSON.stringify({ profiles: f.config.profiles, sharedPromptFile: shared, leadPromptFile: lead, mode: "lead" }),
		);
		Object.assign(f.config, await loadHeraldConfig(configPath));
		for (const request of [{}, { profile: "worker" }]) {
			await writeFile(shared, "Shared");
			const first = await manager.dispatch([{ task: "start", ...request }], false, ctx);
			const resume = first.tasks[0]!.agentId!;
			assert.ok(resume);
			await writeFile(lead, `New lead ${resume}`);
			const next = await manager.dispatch([{ task: "followup", resume }], false, ctx);
			assert.equal(next.tasks[0]!.status, "completed");
			const expected = request.profile ? "Shared\n\nRole\n" : "Shared";
			assert.deepEqual(prompts.slice(-2), [expected, expected]);
			await writeFile(shared, "Changed");
			const updated = await manager.dispatch([{ task: "drift", resume }], false, ctx);
			assert.equal(updated.tasks[0]!.status, "completed");
			assert.equal(prompts.at(-1), request.profile ? "Changed\n\nRole\n" : "Changed");
		}
	} finally {
		await f.cleanup();
	}
});

test("branch isolation, exclusive resume and failed model/cwd/tool policy changes", async () => {
	const long = blocked();
	const f = await fixture(async (launch, signal, update) => {
		const agent = launch.agent;
		if (!launch.sessionFile) {
			const file = path.join(launch.sessionDir, `fixture_${agent.id}.jsonl`);
			await writeFile(file, `${JSON.stringify({ type: "session", id: agent.id, cwd: agent.cwd })}\n`);
			return { ...details(launch), sessionFile: file };
		}
		return long.run(launch, signal, update);
	});
	try {
		const { ctx, manager: m, session } = f;
		await mkdir(path.join(f.cwd, "module"));
		const first = await m.dispatch([{ name: "api", profile: "worker", cwd: "module", task: "original" }], false, ctx);
		const anchor = session.getLeafId()!;
		const id = first.tasks[0]!.agentId!;
		assert.equal(m.lookup(id).entry.details?.cwd, path.join(f.cwd, "module"));
		for (const override of [{ cwd: "." }, { name: "other" }, { profile: "operator" }]) {
			const b = await m.dispatch([{ task: "change", resume: "api", ...override }], false, ctx);
			assert.match(b.tasks[0]!.error!, /Resume accepts only/);
		}
		const second = await m.dispatch([{ resume: id, task: "followup" }], true, ctx);
		await long.started;
		assert.equal(second.tasks[0]!.agentId, id);
		assert.notEqual(second.tasks[0]!.runId, first.tasks[0]!.runId);
		const duplicate = await m.dispatch(
			[
				{ resume: id, task: "concurrent" },
				{ name: "api", task: "duplicate" },
			],
			false,
			ctx,
		);
		assert.deepEqual(
			duplicate.tasks.map((t) => t.status),
			["failed", "failed"],
		);
		long.finish();
		await m.wait([m.lookup(id)], "all");
		const reopened = f.open();
		await reopened.selectBranch(ctx);
		assert.equal(reopened.lookup("api").entry.task, "followup");
		session.branch(anchor);
		await reopened.selectBranch(ctx);
		assert.equal(reopened.lookup("api").entry.task, "original");
		assert.deepEqual(reopened.pending(), []);
		const stale = await reopened.dispatch([{ resume: id, task: "wrong branch" }], false, ctx);
		assert.match(stale.tasks[0]!.error!, /outside this branch/);
		session.resetLeaf();
		await reopened.selectBranch(ctx);
		assert.throws(() => reopened.lookup(id), /this branch/);
		await reopened.shutdown();
	} finally {
		await f.cleanup();
	}
});

test("shutdown stops active and queued workers, does not resurrect them on reload", async () => {
	const long = blocked();
	const f = await fixture(long.run, 1);
	try {
		const { manager: m, ctx } = f;
		await m.dispatch([{ task: "one" }, { task: "two" }], true, ctx);
		await long.started;
		await m.shutdown();
		const restored = f.open();
		await restored.selectBranch(ctx);
		assert.deepEqual(
			restored.jobs().map((j) => [j.entry.status, j.entry.error]),
			[
				["stopped", "parent-session-ended"],
				["stopped", "parent-session-ended"],
			],
		);
		assert.deepEqual(restored.pending(), []);
		await restored.shutdown();
	} finally {
		await f.cleanup();
	}
});

test("pre-launch recovery requires no intent, worker or target evidence", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "herald-prelaunch-"));
	try {
		assert.equal(await exited(dir), true);
		for (const file of ["worker.pid", "target.json", "hc-launch.json"]) {
			await writeFile(path.join(dir, file), file === "worker.pid" ? String(process.pid) : "{}");
			assert.equal(await exited(dir), false, file);
			await rm(path.join(dir, file));
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("an unconfirmed worker retains the lease until an exit report, then resume can reclaim it", async () => {
	const base = await mkdtemp(path.join(tmpdir(), "herald-lease-"));
	try {
		const first = path.join(base, "00000000-0000-4000-8000-000000000001");
		const next = path.join(base, "00000000-0000-4000-8000-000000000002");
		await mkdir(first);
		const release = await acquireLease(base, first);
		await assert.rejects(acquireLease(base, next), /may still be running/);
		await release(true);
		await assert.rejects(acquireLease(base, next), /may still be running/);
		await writeFile(path.join(first, "worker.pid"), String(process.pid));
		await assert.rejects(acquireLease(base, next), /may still be running/);
		await writeFile(path.join(first, "exit-code"), "0");
		const unlock = await acquireLease(base, next);
		await unlock(false);
		await assert.rejects(readFile(path.join(base, ".running")), { code: "ENOENT" });
	} finally {
		await rm(base, { recursive: true, force: true });
	}
});

test("Esc cancels foreground only; a finalizing worker wins over stop", async () => {
	const slow = blocked();
	const finalizing = gate(),
		exit = gate();
	const f = await fixture(async (launch, signal, update) => {
		if (launch.task === "slow") return slow.run(launch, signal, update);
		update({ ...details(launch), status: "finalizing" });
		finalizing.release();
		await exit.entered;
		assert.equal(signal.aborted, false);
		return details(launch);
	});
	try {
		const { manager: m, ctx } = f;
		const esc = new AbortController();
		const foreground = m.dispatch([{ task: "slow" }], false, ctx, esc.signal);
		await slow.started;
		await m.dispatch([{ task: "finishing", name: "final" }], true, ctx);
		await finalizing.entered;
		esc.abort();
		const stop = m.stop(m.lookup("final"));
		exit.release();
		await stop;
		assert.equal((await foreground).tasks[0]!.status, "stopped");
		assert.equal(m.lookup("final").entry.status, "completed");
	} finally {
		exit.release();
		await f.cleanup();
	}
});

test("legacy done with blockers notifies once with the blocker", async () => {
	const f = await fixture(async (launch) => ({
		...details(launch),
		outcome: "done",
		handback: { outcome: "done", summary: "implemented", blockers: ["tests blocked"] },
	}));
	const handlers = new Map<string, (event: unknown, context: ExtensionContext) => any>();
	const delivery = registerDelivery(
		{ on: (key: string, fn: any) => handlers.set(key, fn) } as unknown as ExtensionAPI,
		() => f.manager,
	);
	const ctx = { ...f.ctx, mode: "tui", isIdle: () => false } as ExtensionContext;
	const turn = () => handlers.get("turn_end")!({ type: "turn_end", outcome: "completed", entries: [] }, ctx);
	try {
		await f.manager.dispatch([{ name: "api", task: "fix" }], true, ctx);
		const job = f.manager.lookup("api");
		await f.manager.wait([job], "all");
		delivery.attach(ctx);
		const msg = (await turn()).entries[0];
		assert.match(msg.content, /completed\/blocked.*tests blocked.*implemented/s);
		f.session.appendCustomMessageEntry(msg.customType, msg.content, true, msg.details);
		assert.equal(await turn(), undefined);
	} finally {
		delivery.detach();
		await f.cleanup();
	}
});

test("a rejected background request notifies with the reason, not failed/unknown", async () => {
	const f = await fixture(async (launch) => details(launch));
	const handlers = new Map<string, (event: unknown, context: ExtensionContext) => any>();
	const delivery = registerDelivery(
		{ on: (key: string, fn: any) => handlers.set(key, fn) } as unknown as ExtensionAPI,
		() => f.manager,
	);
	const ctx = { ...f.ctx, mode: "tui", isIdle: () => false } as ExtensionContext;
	try {
		await f.manager.dispatch(
			[{ name: "bad-model", task: "x", profile: "worker", model: "offline/missing" }],
			true,
			ctx,
		);
		delivery.attach(ctx);
		const event = await handlers.get("turn_end")!({ type: "turn_end", outcome: "completed", entries: [] }, ctx);
		const entry = event.entries[0];
		assert.match(entry.content, /bad-model · rejected[\s\S]+Unknown Herald model/);
		assert.doesNotMatch(entry.content, /failed\/unknown/);
	} finally {
		delivery.detach();
		await f.cleanup();
	}
});

test("receipts follow the active Pi branch; codemode filtering is not a handback", async () => {
	const f = await fixture(async (launch) => details(launch));
	const { manager: m, session, ctx } = f;
	const handlers = new Map<string, (event: unknown, context: ExtensionContext) => any>();
	const pi = {
		on: (name: string, handler: (event: unknown, context: ExtensionContext) => any) => handlers.set(name, handler),
	} as unknown as ExtensionAPI;
	const delivery = registerDelivery(pi, () => m);
	const context = { ...ctx, mode: "tui", isIdle: () => false } as ExtensionContext;
	const turn = () => handlers.get("turn_end")!({ type: "turn_end", outcome: "completed", entries: [] }, context);
	try {
		await m.dispatch([{ task: "local", name: "api" }], true, ctx);
		const j = m.lookup("api");
		await m.wait([j], "all");
		const anchor = session.getLeafId()!;
		delivery.attach(context);
		const toolResult = handlers.get("tool_result")!;
		const content = [{ type: "text", text: "complete report" }];
		const nested = {
			toolName: "herald_wait",
			parentToolCallId: "outer",
			content,
			details: { via: "wait", heraldReads: [j.id] },
		};
		toolResult(nested, context);
		assert.equal(
			toolResult({ toolName: "codemode", toolCallId: "outer", content: [{ type: "text", text: "count: 1" }] }, context),
			undefined,
		);
		toolResult(nested, context);
		const outer = toolResult({ toolName: "codemode", toolCallId: "outer", content }, context);
		assert.deepEqual(outer.details.heraldReceipts, [nested.details]);
		const proposal = await turn();
		assert.equal(proposal.continue, true);
		assert.equal(await turn(), undefined, "a pending boundary entry is not proposed twice");
		assert.equal(j.consumed, false);
		const msg = proposal.entries[0];
		session.appendCustomMessageEntry(msg.customType, msg.content, true, msg.details);
		assert.equal(await turn(), undefined);
		assert.equal(j.consumed, true);
		delivery.detach();
		session.branch(anchor);
		await m.selectBranch(ctx);
		delivery.attach(context);
		assert.equal(j.consumed, false);
		assert.deepEqual((await turn()).entries[0].details.heraldReads, [j.id]);
	} finally {
		delivery.detach();
		await f.cleanup();
	}
});

test("rejection reserves no alias; launch and runtime failures remain distinct on restart", async () => {
	let starts = 0;
	const f = await fixture(async (launch, _signal, publish) => {
		starts++;
		if (launch.task === "launch") throw new Error("offline terminal");
		if (launch.task === "runtime") {
			publish({ ...details(launch), status: "running" });
			throw new Error("interrupted worker");
		}
		return details(launch);
	});
	try {
		const batch = await f.manager.dispatch(
			[
				{ name: "api", task: "invalid", profile: "absent" },
				{ name: "cold", task: "launch" },
				{ name: "live", task: "runtime" },
				{ name: "api", task: "corrected" },
			],
			false,
			f.ctx,
		);
		assert.equal(starts, 3);
		assert.equal(batch.tasks[0]!.requestedName, "api");
		assert.equal(batch.tasks[0]!.agentId, undefined);
		const restored = f.open();
		await restored.selectBranch(f.ctx);
		for (const manager of [f.manager, restored]) {
			assert.deepEqual(
				manager.jobs().map((j) => j.entry.failureKind),
				["rejected", "launch", "runtime", undefined],
			);
			assert.equal(manager.lookup("api").entry.task, "corrected");
			assert.equal(manager.lookup("live").entry.details?.outcome, undefined);
		}
		await restored.shutdown();
	} finally {
		await f.cleanup();
	}
});

test("Lead wait returns early on a live terminal prompt without completing the run", async () => {
	const start = gate(),
		prompt = gate(),
		exit = gate();
	const f = await fixture(async (launch, _signal, update) => {
		if (launch.task !== "first") return details(launch);
		await start.entered;
		update({ ...details(launch), status: "blocked", prompt: { message: "Approve deployment?" } });
		prompt.release();
		await exit.entered;
		return details(launch);
	}, 1);
	try {
		const { manager: m, ctx } = f;
		await m.dispatch(
			[
				{ name: "api", task: "first" },
				{ name: "next", task: "second" },
			],
			true,
			ctx,
		);
		const job = m.lookup("api"),
			next = m.lookup("next");
		const waiting = m.wait([job, next], "all", undefined, 1, true);
		start.release();
		await prompt.entered;
		assert.deepEqual(await waiting, [job]);
		assert.deepEqual(await m.wait([job], "any", undefined, 0), []);
		assert.equal(job.ready, false);
		assert.equal(next.entry.status, "queued");
		exit.release();
		assert.deepEqual(await m.wait([job, next], "all"), [job, next]);
	} finally {
		start.release();
		exit.release();
		await f.cleanup();
	}
});

test("forked history keeps project context but does not copy parent delegation or strategy sections", () => {
	const session = SessionManager.inMemory();
	session.appendMessage({
		role: "system",
		content: "Keep instructions",
		timestamp: 1,
		sections: {
			herald_strategy: "private strategy",
			herald_policy: "Mode: lead",
			herald_lead: "private lead",
			herald_shared: "old agreements",
			project: "retained",
		},
	});
	session.appendCustomEntry("herald:strategy-v1", { selection: "diagnose", parentId: session.getSessionId() });
	session.appendMessage({
		role: "system",
		content: "",
		timestamp: 2,
		sections: { herald_strategy: "updated strategy" },
	});
	session.appendMessage({ role: "user", content: "Implement order pagination", timestamp: 3 });
	const branch = session.getBranch();
	const fork = extractForkEntries(branch);
	assert.doesNotMatch(
		JSON.stringify(fork),
		/herald_strategy|private lead|old agreements|Mode: lead|updated strategy|diagnose/,
	);
	assert.match(JSON.stringify(fork), /Keep instructions.*retained.*Implement order pagination/);
	assert.match(JSON.stringify(branch), /private strategy.*updated strategy/);
	assert.equal(fork[1].parentId, fork[0].id);
});

test("fork clones parent branch, trims incomplete mid-turn toolCall, protects history, and allows resume", async () => {
	const launches: Array<{ sessionFile?: string; forked?: boolean; cwd: string; agentId: string }> = [];
	const f = await fixture(async (launch) => {
		launches.push({
			sessionFile: launch.sessionFile,
			forked: launch.forked,
			cwd: launch.agent.cwd,
			agentId: launch.agent.id,
		});
		return details(launch);
	});
	try {
		const { manager: m, session, ctx, configPath } = f;
		const mkAssistant = (content: unknown[], stopReason: "stop" | "toolUse" = "stop", provider = "offline") => ({
			role: "assistant" as const,
			content: content as any,
			api: "openai-responses" as const,
			provider,
			model: "mock",
			usage: {
				input: 10,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 15,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason,
			timestamp: Date.now(),
		});

		session.appendSessionInfo("parent-title");
		session.appendMessage({ role: "user", content: "Investigate auth", timestamp: Date.now() });
		session.appendCustomEntry("herald:mode", { mode: "lead" });
		session.appendMessage(mkAssistant([{ type: "text", text: "Found auth.ts" }]));
		// Simulate an in-flight parent turn invoking herald (toolCall persisted before toolResult).
		session.appendMessage({ role: "user", content: "Fork a worker for tests", timestamp: Date.now() });
		session.appendMessage(
			mkAssistant([{ type: "toolCall", id: "call-herald-1", name: "herald", arguments: {} }], "toolUse"),
		);

		// Cross-provider fork must be blocked by default.
		const crossRejected = await m.dispatch(
			[{ name: "cross", fork: true, provider: "remote", model: "deep", thinking: "low", task: "Write tests" }],
			false,
			ctx,
		);
		assert.equal(crossRejected.tasks[0]?.status, "failed");
		assert.equal(crossRejected.tasks[0]?.failureKind, "rejected");
		assert.match(crossRejected.tasks[0]?.error ?? "", /allowCrossProviderResume/);

		// Same-provider fork succeeds and trims the dangling toolCall turn and herald:* custom entries.
		const forked = await m.dispatch([{ name: "forked-tests", fork: true, task: "Write unit tests" }], false, ctx);
		assert.equal(forked.tasks[0]?.status, "completed");
		assert.equal(forked.tasks[0]?.forkedFrom, "parent");
		assert.equal(launches.length, 1);
		assert.equal(launches[0]?.forked, true);
		assert.ok(launches[0]?.sessionFile);

		const raw = await readFile(launches[0]!.sessionFile!, "utf8");
		const parsed = parseSessionEntries(raw);
		const header = parsed[0] as { type: string; id: string; cwd: string };
		assert.equal(header.type, "session");
		assert.equal(header.id, launches[0]!.agentId);
		assert.equal(header.cwd, f.cwd);

		const clonedEntries = parsed.slice(1) as Array<Exclude<(typeof parsed)[number], { type: "session" }>>;
		assert.equal(clonedEntries.length, 3);
		assert.equal(
			clonedEntries.some((e) => e.type === "session_info"),
			false,
		);
		assert.equal(
			clonedEntries.some((e) => e.type === "custom"),
			false,
		);
		assert.equal(clonedEntries[0]?.parentId, null);
		assert.equal(clonedEntries[1]?.parentId, clonedEntries[0]?.id);
		assert.equal(clonedEntries[2]?.parentId, clonedEntries[1]?.id);
		assert.equal(
			clonedEntries.some(
				(e) =>
					e.type === "message" &&
					e.message.role === "assistant" &&
					Array.isArray(e.message.content) &&
					e.message.content.some((b) => b.type === "toolCall"),
			),
			false,
		);

		// Resuming the forked agent finds the cloned session file cleanly.
		const resumed = await m.dispatch([{ resume: "forked-tests", task: "Add edge cases" }], false, ctx);
		assert.equal(resumed.tasks[0]?.status, "completed");
		assert.equal(launches[1]?.sessionFile, launches[0]?.sessionFile);
		assert.equal(launches[1]?.forked, undefined);

		// Enabling allowCrossProviderResume permits cross-provider fork.
		await writeFile(
			configPath,
			JSON.stringify({ profiles: f.config.profiles, maxConcurrent: 2, allowCrossProviderResume: true }),
		);
		Object.assign(f.config, await loadHeraldConfig(configPath));
		const crossAllowed = await m.dispatch(
			[{ name: "cross-ok", fork: "parent", provider: "remote", model: "deep", thinking: "low", task: "Audit" }],
			false,
			ctx,
		);
		assert.equal(crossAllowed.tasks[0]?.status, "completed");

		// extractForkEntries keeps completed toolCall + toolResult pairs intact.
		const completeBranch = SessionManager.inMemory(f.cwd);
		completeBranch.appendMessage({ role: "user", content: "Check", timestamp: Date.now() });
		completeBranch.appendMessage(
			mkAssistant([{ type: "toolCall", id: "call-ok", name: "read", arguments: {} }], "toolUse"),
		);
		completeBranch.appendMessage({
			role: "toolResult",
			toolCallId: "call-ok",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: Date.now(),
		});
		assert.equal(extractForkEntries(completeBranch.getBranch()).length, 3);
	} finally {
		await f.cleanup();
	}
});

test("fork from settled agent supports parallel clones, rejects fork+resume, active fork, and self-review", async () => {
	const activeGate = blocked();
	const seenFiles: string[] = [];
	const f = await fixture(async (launch, signal, update) => {
		if (launch.task === "slow") return activeGate.run(launch, signal, update);
		if (launch.sessionFile) seenFiles.push(launch.sessionFile);
		if (!launch.sessionFile) {
			const { id, cwd } = launch.agent;
			const file = path.join(launch.sessionDir, `fixture_${id}.jsonl`);
			const entries = [
				{ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd },
				{
					type: "message",
					id: "u1",
					parentId: null,
					timestamp: new Date().toISOString(),
					message: { role: "user", content: "Initial brief", timestamp: Date.now() },
				},
			];
			await writeFile(file, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
		}
		return details(launch);
	});
	try {
		const { manager: m, ctx } = f;
		const seed = await m.dispatch([{ name: "writer-a", workId: "w1", task: "Implement feature" }], false, ctx);
		assert.equal(seed.tasks[0]?.status, "completed");

		// Parallel forks from the same settled agent succeed independently.
		const parallel = await m.dispatch(
			[
				{ name: "alt-1", fork: "writer-a", task: "Try option 1" },
				{ name: "alt-2", fork: "writer-a", task: "Try option 2" },
			],
			false,
			ctx,
		);
		assert.deepEqual(
			parallel.tasks.map((t) => [t.status, t.forkedFrom]),
			[
				["completed", "writer-a"],
				["completed", "writer-a"],
			],
		);
		assert.equal(seenFiles.length, 2);
		assert.notEqual(seenFiles[0], seenFiles[1]);

		// fork + resume rejected.
		const combo = await m.dispatch([{ resume: "writer-a", fork: true, task: "Both" }], false, ctx);
		assert.match(combo.tasks[0]?.error ?? "", /Cannot combine fork with resume/);

		// Self-review via forking the writer of the same workId is rejected.
		const selfReview = await m.dispatch(
			[{ fork: "writer-a", workId: "w1", purpose: "review", task: "Review own work" }],
			false,
			ctx,
		);
		assert.match(selfReview.tasks[0]?.error ?? "", /cannot review its own work/i);

		// Forking a running agent is rejected until it settles.
		await m.dispatch([{ name: "busy", task: "slow" }], true, ctx);
		await activeGate.started;
		const activeFork = await m.dispatch([{ fork: "busy", task: "Too early" }], false, ctx);
		assert.match(activeFork.tasks[0]?.error ?? "", /Wait for agent 'busy' to settle/);
		activeGate.finish();
		await m.wait([m.lookup("busy")], "all");
	} finally {
		await f.cleanup();
	}
});

test("/herald fork command dispatches a forked background worker and validates empty input", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "herald-cmd-fork-"));
	try {
		const configPath = path.join(dir, "config.json");
		await writeFile(configPath, JSON.stringify({ mode: "auto" }));
		const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
		let commandHandler!: (args: string, ctx: ExtensionContext) => Promise<void>;
		const notifications: Array<{ message: string; level?: string }> = [];
		const session = SessionManager.inMemory(dir);
		session.appendMessage({ role: "user", content: "Context message", timestamp: Date.now() });

		const pi = {
			on(name: string, fn: (event: any, ctx: any) => any) {
				handlers.set(name, [...(handlers.get(name) ?? []), fn]);
			},
			appendEntry: (customType: string, data: unknown) => session.appendCustomEntry(customType, data),
			getThinkingLevel: () => "off",
			getAllTools: () => [],
			registerTool() {},
			registerMessageRenderer() {},
			registerCommand(name: string, def: { handler: typeof commandHandler }) {
				if (name === "herald") commandHandler = def.handler;
			},
		} as unknown as ExtensionAPI;

		const model = { id: "mock", provider: "offline", reasoning: false };
		const ctx = {
			cwd: dir,
			mode: "print",
			sessionManager: session,
			model,
			modelRegistry: { find: () => model },
			isProjectTrusted: () => true,
			isIdle: () => false,
			ui: {
				notify(message: string, level?: string) {
					notifications.push({ message, level });
				},
			},
		} as unknown as ExtensionContext;

		const launched = gate();
		let sawForked = false;
		await registerParent(pi, configPath, dir, async (launch) => {
			sawForked = launch.forked === true && Boolean(launch.sessionFile);
			launched.release();
			return details(launch);
		});
		for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);

		await commandHandler("fork", ctx);
		assert.equal(notifications.at(-1)?.level, "warning");
		assert.match(notifications.at(-1)?.message ?? "", /Usage: \/herald fork/);

		await commandHandler("fork Add regression tests", ctx);
		await launched.entered;
		assert.equal(sawForked, true);
		assert.equal(notifications.at(-1)?.level, "info");
		assert.match(notifications.at(-1)?.message ?? "", /Forked background agent/);
		for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("/herald handoff, /herald best-of, and /herald cleanup commands work end-to-end", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "herald-cmd-b-"));
	try {
		const configPath = path.join(dir, "config.json");
		await writeFile(
			configPath,
			JSON.stringify({
				mode: "auto",
				modelPresets: {
					fast: { model: "offline/mock", thinking: "off" },
					deep: { model: "offline/mock", thinking: "off" },
				},
			}),
		);
		const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
		let commandHandler!: (args: string, ctx: ExtensionContext) => Promise<void>;
		const notifications: Array<{ message: string; level?: string }> = [];
		const session = SessionManager.inMemory(dir);
		session.appendMessage({ role: "user", content: "Parent context", timestamp: Date.now() });

		const pi = {
			on(name: string, fn: (event: any, ctx: any) => any) {
				handlers.set(name, [...(handlers.get(name) ?? []), fn]);
			},
			appendEntry: (customType: string, data: unknown) => session.appendCustomEntry(customType, data),
			getThinkingLevel: () => "off",
			getAllTools: () => [],
			registerTool() {},
			registerMessageRenderer() {},
			registerCommand(name: string, def: { handler: typeof commandHandler }) {
				if (name === "herald") commandHandler = def.handler;
			},
		} as unknown as ExtensionAPI;

		const model = { id: "mock", provider: "offline", reasoning: false };
		const ctx = {
			cwd: dir,
			mode: "print",
			sessionManager: session,
			model,
			modelRegistry: { find: () => model },
			isProjectTrusted: () => true,
			isIdle: () => false,
			ui: {
				notify(message: string, level?: string) {
					notifications.push({ message, level });
				},
			},
		} as unknown as ExtensionContext;

		const seenLaunches: Array<{ handoff?: boolean; forked?: boolean; split?: boolean; task: string }> = [];
		await registerParent(pi, configPath, dir, async (launch) => {
			seenLaunches.push({
				handoff: launch.handoff,
				forked: launch.forked,
				split: launch.split,
				task: launch.task,
			});
			return {
				...details(launch),
				terminalId: "t99",
				attachCommand: "hc attach t99",
				output: "Handed off to detached terminal t99.",
			};
		});
		for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);

		await commandHandler("handoff --no-split Investigate crash", ctx);
		assert.equal(seenLaunches.at(-1)?.handoff, true);
		assert.equal(seenLaunches.at(-1)?.forked, true);
		assert.equal(seenLaunches.at(-1)?.split, false);
		assert.match(notifications.at(-1)?.message ?? "", /detached terminal t99/);

		await commandHandler("best-of fast", ctx);
		assert.equal(notifications.at(-1)?.level, "warning");
		assert.match(notifications.at(-1)?.message ?? "", /Usage: \/herald best-of/);

		await commandHandler("cleanup --dry-run --keep 0", ctx);
		assert.equal(notifications.at(-1)?.level, "info");
		assert.match(notifications.at(-1)?.message ?? "", /Dry run:/);

		for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("manager.cleanup sweeps settled non-handoff runs beyond keep threshold", async () => {
	const f = await fixture(async (launch) => {
		await writeFile(
			path.join(launch.runDir, "target.json"),
			JSON.stringify({
				version: 2,
				backend: "hc",
				coreId: "unit",
				socket: "",
				parentSessionId: launch.agent.parentId,
				agentId: launch.agent.id,
				runId: path.basename(launch.runDir),
				terminalId: `t${Math.floor(Math.random() * 900) + 10}`,
				createdMs: 100,
				cwd: launch.agent.cwd,
			}),
		);
		await writeFile(path.join(launch.runDir, "exit-code"), "0\n");
		await writeFile(
			path.join(launch.runDir, "result.json"),
			JSON.stringify({ version: 1, status: "completed", outcome: "done", output: "ok", finishedAt: Date.now() }),
		);
		return details(launch);
	});
	try {
		for (let i = 1; i <= 5; i++) {
			await f.manager.dispatch([{ name: `w${i}`, task: `task ${i}` }], false, f.ctx);
		}
		const dry = await f.manager.cleanup({ keep: 2, dryRun: true });
		assert.match(dry, /3 finished run\(s\)/);

		const removedIds: string[] = [];
		const fakeClient = {
			socket: "",
			async call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
				if (method === "terminal.get") {
					const tid = String(params?.terminal);
					const match = f.manager.jobs().find((j) => j.entry.name !== undefined);
					void match;
					// Return matching terminal by reading target.json from matching job
					for (const j of f.manager.jobs()) {
						const target = JSON.parse(await readFile(path.join(j.dir, "target.json"), "utf8"));
						if (target.terminalId === tid) {
							return {
								address: tid,
								state: "finished",
								parent: null,
								labels: {
									"herald.session": target.parentSessionId,
									"herald.agent": target.agentId,
									"herald.run": target.runId,
								},
								created_ms: 100,
								cwd: target.cwd,
								keep: false,
								status: null,
								exit_code: 0,
								reason: "exited",
							} as T;
						}
					}
				}
				if (method === "terminal.rm") {
					removedIds.push(String(params?.terminal));
					return {} as T;
				}
				throw new Error(`unexpected ${method}`);
			},
		};
		const summary = await f.manager.cleanup({ keep: 2 }, fakeClient as any);
		assert.match(summary, /removed 3/);
		assert.equal(removedIds.length, 3);
	} finally {
		await f.cleanup();
	}
});

test("resolveJobInput resumes settled attention/deny runs and sends verified input to live blocked terminals", async () => {
	const tasksSeen: string[] = [];
	const hold = gate();
	const blockedReady = gate();
	const f = await fixture(async (launch, _signal, update) => {
		tasksSeen.push(launch.task);
		if (launch.task === "ask-question") {
			const base = await writeSession(launch, _signal, update);
			return {
				...base,
				handback: {
					outcome: "blocked" as const,
					summary: "Need backend choice",
					attention: {
						kind: "decision" as const,
						question: "Which cache backend?",
						options: ["Redis", "SQLite"],
						canContinue: false,
					},
				},
			};
		}
		if (launch.task === "live-blocked") {
			await writeFile(
				path.join(launch.runDir, "target.json"),
				JSON.stringify({
					version: 2,
					backend: "hc",
					coreId: "unit",
					socket: "",
					parentSessionId: launch.agent.parentId,
					agentId: launch.agent.id,
					runId: path.basename(launch.runDir),
					terminalId: "t42",
					createdMs: 123,
					cwd: launch.agent.cwd,
				}),
			);
			update({ ...details(launch), terminalId: "t42", status: "blocked", prompt: { message: "Allow rm?" } });
			blockedReady.release();
			await hold.entered;
			return writeSession(launch, _signal, update);
		}
		return writeSession(launch, _signal, update);
	});
	try {
		await f.manager.dispatch([{ name: "decider", task: "ask-question" }], false, f.ctx);
		const qJob = f.manager.lookup("decider");
		assert.equal(f.manager.canResumeJob(qJob), true);

		const replied = await f.manager.resolveJobInput(qJob, "SQLite", f.ctx);
		assert.ok(replied.resumedJob);
		await f.manager.wait([replied.resumedJob!], "all");
		assert.match(tasksSeen.at(-1) ?? "", /Decision for "Which cache backend\?": SQLite/);

		const latest = f.manager.lookup("decider");
		const denied = await f.manager.resolveJobInput(latest, "Use WAL mode too", f.ctx, { reject: true });
		assert.ok(denied.resumedJob);
		await f.manager.wait([denied.resumedJob!], "all");
		assert.match(tasksSeen.at(-1) ?? "", /Rejected \/ Changes requested: Use WAL mode too/);

		// Live blocked terminal reply & reject
		await f.manager.dispatch([{ name: "blocker", task: "live-blocked" }], true, f.ctx);
		await blockedReady.entered;
		const bJob = f.manager.lookup("blocker");
		const rpcCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
		const fakeClient = {
			socket: "",
			async call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
				rpcCalls.push({ method, params });
				if (method === "terminal.get") {
					return {
						address: "t42",
						state: "live",
						parent: null,
						labels: {
							"herald.session": bJob.entry.details ? f.session.getSessionId() : "",
							"herald.agent": bJob.entry.agentId,
							"herald.run": bJob.id,
						},
						created_ms: 123,
						cwd: bJob.entry.details!.cwd,
						keep: false,
						status: { state: "blocked", msg: "Allow rm?" },
						exit_code: null,
						reason: null,
					} as T;
				}
				return {} as T;
			},
		};
		await f.manager.resolveJobInput(bJob, "y", f.ctx, { client: fakeClient as any });
		assert.equal(rpcCalls.at(-1)?.method, "terminal.send");
		assert.equal(rpcCalls.at(-1)?.params?.text, "y");

		await f.manager.resolveJobInput(bJob, "Do not delete prod files", f.ctx, {
			reject: true,
			client: fakeClient as any,
		});
		assert.equal(rpcCalls.at(-1)?.method, "terminal.keys");
		assert.deepEqual(rpcCalls.at(-1)?.params?.keys, ["esc"]);

		hold.release();
		await f.manager.wait([bJob], "all");
	} finally {
		hold.release();
		await f.cleanup();
	}
});

test("orchestrator:state:changed routes unpinned execute/review tasks to executor/planner without overriding explicit selections", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "herald-orch-"));
	const configPath = path.join(dir, "config.json");
	await writeFile(
		configPath,
		JSON.stringify({
			modelPresets: {
				pinned: { model: "remote/deep", thinking: "low" },
			},
			profiles: {
				"pinned-coder": { description: "Pinned", model: "remote/deep", thinking: "high" },
			},
		}),
	);

	const launches: Array<{ task: string; provider: string; model: string; thinking: string }> = [];
	const session = SessionManager.inMemory(dir);
	session.appendMessage({
		role: "user",
		content: [{ type: "text", text: "Plan this refactor" }],
		timestamp: Date.now(),
	});

	const eventHandlers = new Map<string, Array<(payload: unknown) => void>>();
	const lifecycleHandlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => Promise<void>>>();
	const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>();

	const pi = {
		events: {
			on(channel: string, handler: (payload: unknown) => void) {
				const list = eventHandlers.get(channel) ?? [];
				list.push(handler);
				eventHandlers.set(channel, list);
				return () => {
					const current = eventHandlers.get(channel) ?? [];
					eventHandlers.set(
						channel,
						current.filter((h) => h !== handler),
					);
				};
			},
			emit(channel: string, payload: unknown) {
				for (const handler of eventHandlers.get(channel) ?? []) handler(payload);
			},
		},
		on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) {
			const list = lifecycleHandlers.get(name) ?? [];
			list.push(handler);
			lifecycleHandlers.set(name, list);
		},
		registerTool(def: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
			tools.set(def.name, def);
		},
		registerCommand() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		sendMessage() {},
		appendEntry: (name: string, data: unknown) => session.appendCustomEntry(name, data),
		getThinkingLevel: () => "medium",
		getAllTools: () => [],
	} as unknown as ExtensionAPI;

	const plannerModel = { provider: "offline", id: "deep", reasoning: true };
	const executorModel = { provider: "offline", id: "mock", reasoning: false };
	const remoteExecutor = { provider: "remote", id: "deep", reasoning: true };
	const ctx = {
		cwd: dir,
		mode: "print",
		sessionManager: session,
		model: plannerModel,
		modelRegistry: {
			find: (provider: string, id: string) => {
				if (provider === "offline" && id === "deep") return plannerModel;
				if (provider === "offline" && id === "mock") return executorModel;
				if (provider === "remote" && id === "deep") return remoteExecutor;
				return undefined;
			},
		},
		isProjectTrusted: () => true,
		isIdle: () => false,
		ui: { notify() {} },
	} as unknown as ExtensionContext;

	try {
		await registerParent(pi, configPath, dir, async (launch) => {
			launches.push({
				task: launch.task,
				provider: launch.selection.provider,
				model: launch.selection.model,
				thinking: launch.selection.thinking,
			});
			return details(launch);
		});

		// Emit before session_start to ensure pre-start events are synced into the manager.
		pi.events.emit("orchestrator:state:changed", {
			enabled: true,
			phase: "planning",
			pair: {
				planner: { provider: "offline", model: "deep", thinking: "high" },
				executor: { provider: "offline", model: "mock", thinking: "off" },
			},
		});
		assert.ok(parseOrchestratorStatePair({ enabled: false }) === undefined);

		for (const handler of lifecycleHandlers.get("session_start") ?? []) {
			await handler({}, ctx);
		}

		const heraldTool = tools.get("herald");
		assert.ok(heraldTool);
		for (const workspace of [undefined, "worktree"]) {
			const result = await heraldTool.execute(
				"planning",
				{ tasks: [{ task: "version review", purpose: "review", base: `v:${"a".repeat(24)}`, workspace }] },
				undefined,
				undefined,
				{ ...ctx, mode: "tui" },
			);
			assert.match(JSON.stringify(result), /planning/i);
		}
		await heraldTool.execute(
			"call-1",
			{
				tasks: [
					{ task: "unpinned-exec" },
					{ task: "unpinned-fork", fork: true },
					{ task: "unpinned-review", purpose: "review" },
					{ task: "profile-pinned", profile: "pinned-coder" },
					{ task: "preset-pinned", preset: "pinned" },
					{ task: "explicit-inherit", model: "inherit" },
				],
			},
			undefined,
			undefined,
			ctx,
		);

		const byTask = new Map(launches.map((l) => [l.task, l]));
		assert.deepEqual(byTask.get("unpinned-exec"), {
			task: "unpinned-exec",
			provider: "offline",
			model: "mock",
			thinking: "off",
		});
		assert.deepEqual(byTask.get("unpinned-fork"), {
			task: "unpinned-fork",
			provider: "offline",
			model: "mock",
			thinking: "off",
		});
		assert.deepEqual(byTask.get("unpinned-review"), {
			task: "unpinned-review",
			provider: "offline",
			model: "deep",
			thinking: "high",
		});
		assert.deepEqual(byTask.get("profile-pinned"), {
			task: "profile-pinned",
			provider: "remote",
			model: "deep",
			thinking: "high",
		});
		assert.deepEqual(byTask.get("preset-pinned"), {
			task: "preset-pinned",
			provider: "remote",
			model: "deep",
			thinking: "low",
		});
		assert.deepEqual(byTask.get("explicit-inherit"), {
			task: "explicit-inherit",
			provider: "offline",
			model: "deep",
			thinking: "medium",
		});

		// Cross-provider fork must safely retain ctx.model when allowCrossProviderResume is false.
		pi.events.emit("orchestrator:state:changed", {
			enabled: true,
			phase: "planning",
			pair: {
				planner: { provider: "offline", model: "deep", thinking: "high" },
				executor: { provider: "remote", model: "deep", thinking: "low" },
			},
		});
		await heraldTool.execute(
			"call-2",
			{ tasks: [{ task: "cross-provider-fork", fork: true }] },
			undefined,
			undefined,
			ctx,
		);
		assert.deepEqual(launches.at(-1), {
			task: "cross-provider-fork",
			provider: "offline",
			model: "deep",
			thinking: "medium",
		});

		// Disabling orchestrator clears the fallback back to ctx.model.
		pi.events.emit("orchestrator:state:changed", { enabled: false, phase: "planning" });
		await heraldTool.execute("call-3", { tasks: [{ task: "after-disable" }] }, undefined, undefined, ctx);
		assert.deepEqual(launches.at(-1), {
			task: "after-disable",
			provider: "offline",
			model: "deep",
			thinking: "medium",
		});

		for (const handler of lifecycleHandlers.get("session_shutdown") ?? []) {
			await handler({}, ctx);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a reply or denial follows the selected run even after a new agent takes its name", async () => {
	const f = await fixture(writeSession);
	try {
		const { manager, ctx } = f;
		for (const reject of [false, true]) {
			const name = reject ? "deny" : "answer";
			const first = await manager.dispatch([{ name, task: "first", workId: "alpha" }], false, ctx);
			const selected = manager.lookup(first.tasks[0]!.runId!);
			await manager.dispatch([{ name, task: "second", workId: "beta" }], false, ctx);
			const { resumedJob } = await manager.resolveJobInput(selected, "decision", ctx, { reject });
			assert.ok(resumedJob);
			await manager.wait([resumedJob], "all");
			assert.equal(resumedJob.entry.agentId, selected.entry.agentId);
			assert.equal(resumedJob.entry.workId, "alpha");
		}
	} finally {
		await f.cleanup();
	}
});

test("fork cannot clone an agent's later history from a hidden branch", async () => {
	const f = await fixture(writeSession);
	try {
		const { manager, ctx, session } = f;
		await manager.dispatch([{ name: "writer", task: "original" }], false, ctx);
		const anchor = session.getLeafId()!;
		await manager.dispatch([{ resume: "writer", task: "other branch" }], false, ctx);
		session.branch(anchor);
		await manager.selectBranch(ctx);
		const fork = await manager.dispatch([{ task: "clone original", fork: "writer" }], false, ctx);
		assert.equal(fork.tasks[0]?.failureKind, "rejected");
		assert.match(fork.tasks[0]?.error ?? "", /branch|latest/i);
	} finally {
		await f.cleanup();
	}
});

test("fork provenance survives a lookup, restart and review resume", async () => {
	const f = await fixture(writeSession);
	const reopened = f.open();
	try {
		const workId = "api";
		await f.manager.dispatch([{ name: "writer", workId, task: "implement" }], false, f.ctx);
		await f.manager.dispatch(
			[{ name: "reader", workId, task: "inspect", scope: { access: "read" }, fork: "writer" }],
			false,
			f.ctx,
		);
		await reopened.selectBranch(f.ctx);
		const result = await reopened.dispatch([{ task: "review", purpose: "review", resume: "reader" }], false, f.ctx);
		assert.equal(result.tasks[0]?.status, "completed");
		assert.equal(result.tasks[0]?.forkedFrom, "writer");
	} finally {
		await reopened.shutdown();
		await f.cleanup();
	}
});

test("branch change during admission does not publish the batch onto the new leaf", async () => {
	const f = await fixture(writeSession);
	try {
		const { manager, ctx, session } = f;
		const anchor = session.appendCustomEntry("anchor", {});
		session.appendCustomEntry("branch-a", {});
		let switched: Promise<void> | undefined;
		const request = manager.dispatch([{ task: "branch A" }], true, {
			...ctx,
			isProjectTrusted() {
				session.branch(anchor);
				session.appendCustomEntry("branch-b", {});
				switched = manager.selectBranch(ctx);
				return true;
			},
		});
		await assert.rejects(request, /branch changed/i);
		await switched;
		assert.deepEqual(manager.jobs(), []);
		await manager.selectBranch(ctx);
		assert.deepEqual(manager.jobs(), []);
	} finally {
		await f.cleanup();
	}
});

test("a fork stopped before acquiring a slot cannot resume as an existing session", async () => {
	const hold = blocked();
	const f = await fixture(hold.run, 1);
	try {
		const { manager, ctx } = f;
		await manager.dispatch([{ task: "hold" }, { name: "copy", task: "wait", fork: true }], true, ctx);
		await hold.started;
		await manager.stop(manager.lookup("copy"));
		hold.finish();
		const retry = await manager.dispatch([{ resume: "copy", task: "continue" }], false, ctx);
		assert.equal(retry.tasks[0]?.failureKind, "rejected");
		assert.match(retry.tasks[0]?.error ?? "", /never started|missing.*head/i);
	} finally {
		hold.finish();
		await f.cleanup();
	}
});

test("herald_manage supports save without popup, 3-way compose, overlay-gated check, parameter checks, and planning guards", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "herald-manage-rev-"));
	const repo = path.join(dir, "repo");
	const configPath = path.join(dir, "config.json");
	await mkdir(repo, { recursive: true });
	await writeFile(configPath, JSON.stringify({ mode: "lead", worktree: { backend: "git" } }));
	const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
	git("init", "-q");
	git("config", "user.name", "Herald Test");
	git("config", "user.email", "test@example.invalid");
	await writeFile(path.join(repo, "a"), "old");
	await writeFile(path.join(repo, "b"), "old");
	await writeFile(path.join(repo, "c"), "old");
	await writeFile(
		path.join(repo, "check.mjs"),
		"import { readFileSync } from 'node:fs'; if (readFileSync('a','utf8') !== '1' || readFileSync('b','utf8') !== '2' || readFileSync('c','utf8') !== '3') process.exit(1);\n",
	);
	git("add", "-A");
	git("commit", "-qm", "init");

	const session = SessionManager.inMemory(repo);
	const eventHandlers = new Map<string, Array<(payload: unknown) => void>>();
	const lifecycleHandlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => Promise<void>>>();
	const tools = new Map<
		string,
		{
			execute: (
				id: string,
				params: Record<string, unknown>,
				signal: AbortSignal | undefined,
				onUpdate: unknown,
				ctx: ExtensionContext,
			) => Promise<{ content: Array<{ type: string; text: string }> }>;
		}
	>();
	const execCalls: string[] = [];

	const pi = {
		events: {
			on(channel: string, handler: (payload: unknown) => void) {
				eventHandlers.set(channel, [...(eventHandlers.get(channel) ?? []), handler]);
				return () => {};
			},
			emit(channel: string, payload: unknown) {
				for (const handler of eventHandlers.get(channel) ?? []) handler(payload);
			},
		},
		on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) {
			lifecycleHandlers.set(name, [...(lifecycleHandlers.get(name) ?? []), handler]);
		},
		registerTool(def: { name: string; execute: (...args: any[]) => Promise<any> }) {
			tools.set(def.name, def);
		},
		registerCommand() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		sendMessage() {},
		appendEntry: (name: string, data: unknown) => session.appendCustomEntry(name, data),
		getThinkingLevel: () => "off",
		getAllTools: () => [],
		async exec(bin: string, args: string[], options?: { cwd?: string }) {
			assert.equal(bin, "bash");
			assert.ok(options?.cwd && options.cwd !== repo);
			execCalls.push(options.cwd);
			const r = spawnSync(bin, args, { cwd: options.cwd, encoding: "utf8" });
			return { code: r.status ?? 1, killed: !!r.signal, stdout: r.stdout, stderr: r.stderr, truncated: false };
		},
	} as unknown as ExtensionAPI;

	let confirmCalls = 0;
	let overlayCalls = 0;
	let approveOverlay = false;
	const overlayTui = { terminal: { rows: 24, columns: 90 }, requestRender() {} };
	const overlayTheme = { bold: (s: string) => s, fg: (_c: string, s: string) => s };
	const model = { provider: "offline", id: "mock", reasoning: false };
	const ctx = {
		cwd: repo,
		mode: "tui",
		hasUI: true,
		sessionManager: session,
		model,
		modelRegistry: { find: () => model, getAvailable: () => [model] },
		isProjectTrusted: () => true,
		isIdle: () => false,
		ui: {
			notify() {},
			setStatus() {},
			setWidget() {},
			onTerminalInput: () => () => {},
			confirm: async () => {
				confirmCalls++;
				return true;
			},
			custom: async (
				factory: (
					tui: unknown,
					theme: unknown,
					kb: unknown,
					done: (value: boolean) => void,
				) => { render: (w: number) => string[]; handleInput: (data: string) => void },
			) => {
				overlayCalls++;
				let resolved = false;
				let outcome = false;
				const comp = factory(overlayTui, overlayTheme, {}, (value) => {
					resolved = true;
					outcome = value;
				});
				const rendered = comp.render(90).join("\n");
				assert.match(rendered, /Check isolated candidate\?/);
				assert.match(rendered, /node check\.mjs/);
				if (approveOverlay) {
					comp.handleInput("\x1b[C");
					comp.render(90);
					comp.handleInput("\r");
				} else {
					comp.handleInput("\x1b");
				}
				assert.equal(resolved, true);
				return outcome;
			},
		},
	} as unknown as ExtensionContext;

	const textOf = (res: { content: Array<{ type: string; text: string }> }) => res.content[0]?.text ?? "";
	const refOf = (text: string) => {
		const m = text.match(/v:[a-f0-9]{24}/);
		assert.ok(m, text);
		return m[0];
	};

	try {
		await registerParent(pi, configPath, dir, async (launch) => {
			const [file, value] = launch.task.split(":");
			await writeFile(path.join(launch.agent.cwd, file), value);
			return details(launch);
		});
		for (const handler of lifecycleHandlers.get("session_start") ?? []) await handler({}, ctx);

		const herald = tools.get("herald")!;
		const manage = tools.get("herald_manage")!;
		assert.ok(herald && manage);

		await herald.execute(
			"dispatch-3",
			{
				tasks: [
					{ name: "slice-a", workId: "bundle", workspace: "worktree", task: "a:1", checks: ["node check.mjs"] },
					{ name: "slice-b", workId: "bundle", workspace: "worktree", task: "b:2", checks: ["node check.mjs"] },
					{ name: "slice-c", workId: "bundle", workspace: "worktree", task: "c:3", checks: ["node check.mjs"] },
				],
			},
			undefined,
			undefined,
			ctx,
		);

		const refA = refOf(
			textOf(await manage.execute("s1", { action: "save", agent: "slice-a" }, undefined, undefined, ctx)),
		);
		const refB = refOf(
			textOf(await manage.execute("s2", { action: "save", agent: "slice-b" }, undefined, undefined, ctx)),
		);
		const refC = refOf(
			textOf(await manage.execute("s3", { action: "save", agent: "slice-c" }, undefined, undefined, ctx)),
		);
		assert.equal(confirmCalls, 0);
		assert.equal(overlayCalls, 0);

		const combined = refOf(
			textOf(
				await manage.execute("cmp", { action: "compose", revisions: [refA, refB, refC] }, undefined, undefined, ctx),
			),
		);
		assert.equal(confirmCalls, 0);
		assert.equal(overlayCalls, 0);

		approveOverlay = false;
		const declined = textOf(
			await manage.execute("chk-no", { action: "check", revision: combined }, undefined, undefined, ctx),
		);
		assert.match(declined, /cancelled/i);
		assert.equal(overlayCalls, 1);
		assert.equal(execCalls.length, 0);

		approveOverlay = true;
		const passed = textOf(
			await manage.execute("chk-ok", { action: "check", revision: combined }, undefined, undefined, ctx),
		);
		assert.match(passed, /checks passed/i);
		assert.equal(overlayCalls, 2);
		assert.equal(execCalls.length, 1);

		await assert.rejects(
			manage.execute("bad1", { action: "save" }, undefined, undefined, ctx),
			/save with agent only/i,
		);
		await assert.rejects(
			manage.execute("bad2", { action: "save", agent: "slice-a", revision: refA }, undefined, undefined, ctx),
			/save with agent only/i,
		);
		await assert.rejects(
			manage.execute("bad3", { action: "compose", agent: "slice-a" }, undefined, undefined, ctx),
			/compose with revisions only/i,
		);
		await assert.rejects(
			manage.execute("bad4", { action: "diff", revisions: [refA, refB] }, undefined, undefined, ctx),
			/compose with revisions only/i,
		);
		await assert.rejects(
			manage.execute("bad5", { action: "check" }, undefined, undefined, ctx),
			/one revision or preview/i,
		);
		await assert.rejects(
			manage.execute("bad6", { action: "check", revision: combined, agent: "slice-a" }, undefined, undefined, ctx),
			/one revision or preview/i,
		);
		await assert.rejects(
			manage.execute("bad7", { action: "save", agent: "slice-a" }, undefined, undefined, { ...ctx, mode: "print" }),
			/trusted project TUI/i,
		);

		pi.events.emit("orchestrator:state:changed", { enabled: true, phase: "planning" });
		await assert.rejects(
			manage.execute("p1", { action: "save", agent: "slice-a" }, undefined, undefined, ctx),
			/planning/i,
		);
		await assert.rejects(
			manage.execute("p2", { action: "compose", revisions: [refA, refB] }, undefined, undefined, ctx),
			/planning/i,
		);
		await assert.rejects(
			manage.execute("p3", { action: "check", revision: combined }, undefined, undefined, ctx),
			/planning/i,
		);
		assert.match(
			textOf(await manage.execute("p4", { action: "diff", revision: combined }, undefined, undefined, ctx)),
			/\+1/,
		);
		assert.match(
			textOf(await manage.execute("p5", { action: "verify", revision: combined }, undefined, undefined, ctx)),
			/checks passed/i,
		);

		for (const handler of lifecycleHandlers.get("session_shutdown") ?? []) await handler({}, ctx);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}, 30000);

test("scopeBrief appends review git snapshot hint only for non-base reviews", () => {
	assert.equal(scopeBrief(), "");
	assert.equal(
		scopeBrief({ access: "read" }),
		'\n## Workspace boundaries for this run\n\nRead only. Do not modify files. Stay within: ["."].\n',
	);
	const diffPath = "/tmp/run-1/changes.diff";
	assert.equal(
		scopeBrief(undefined, false, undefined, diffPath),
		`\nGit snapshot captured before review (read-only tasks disable bash): read ${diffPath} for status, recent commits, and diff.\n`,
	);
	assert.equal(
		scopeBrief({ access: "read", paths: ["src"] }, false, undefined, diffPath),
		'\n## Workspace boundaries for this run\n\nRead only. Do not modify files. Stay within: ["src"].\n\nGit snapshot captured before review (read-only tasks disable bash): read /tmp/run-1/changes.diff for status, recent commits, and diff.\n',
	);
	assert.doesNotMatch(scopeBrief({ access: "read" }, false, `v:${"a".repeat(24)}`, diffPath), /Git snapshot captured/);
});

test("captureReviewGitSnapshot and coreExecutor snapshot working tree, branch diff, HEAD fallback, unborn repo, truncation, and non-git cwd", async () => {
	const base = await realpath(await mkdtemp(path.join(tmpdir(), "herald-review-snap-")));
	try {
		const nonGit = path.join(base, "plain");
		const runPlain = path.join(base, "run-plain");
		await mkdir(nonGit, { recursive: true });
		await mkdir(runPlain, { recursive: true });
		assert.equal(await captureReviewGitSnapshot(nonGit, runPlain), undefined);
		await assert.rejects(stat(path.join(runPlain, "changes.diff")), { code: "ENOENT" });

		const unborn = path.join(base, "unborn");
		const runUnborn = path.join(base, "run-unborn");
		await mkdir(unborn, { recursive: true });
		await mkdir(runUnborn, { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd: unborn });
		await writeFile(path.join(unborn, "staged.txt"), "staged-line\n");
		execFileSync("git", ["add", "staged.txt"], { cwd: unborn });
		await writeFile(path.join(unborn, "staged.txt"), "staged-line\nunstaged-line\n");
		const unbornPath = await captureReviewGitSnapshot(unborn, runUnborn);
		assert.equal(unbornPath, path.join(runUnborn, "changes.diff"));
		const unbornText = await readFile(unbornPath!, "utf8");
		assert.match(unbornText, /staged-line/);
		assert.match(unbornText, /unstaged-line/);

		const repo = path.join(base, "repo");
		await mkdir(path.join(repo, "pkg-a"), { recursive: true });
		await mkdir(path.join(repo, "pkg-b"), { recursive: true });
		const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
		git("init", "-q", "-b", "main");
		git("config", "user.name", "Herald Test");
		git("config", "user.email", "test@example.invalid");
		await writeFile(path.join(repo, "pkg-a", "a.txt"), "v1\n");
		await writeFile(path.join(repo, "pkg-b", "b.txt"), "v1\n");
		git("add", "-A");
		git("commit", "-qm", "initial commit");

		const runHead = path.join(base, "run-head");
		await mkdir(runHead, { recursive: true });
		const headSnap = await captureReviewGitSnapshot(repo, runHead);
		assert.equal(headSnap, path.join(runHead, "changes.diff"));
		assert.equal((await stat(headSnap!)).mode & 0o777, 0o600);
		const headText = await readFile(headSnap!, "utf8");
		assert.match(headText, /initial commit/);
		assert.match(headText, /\+v1/);

		git("checkout", "-qb", "feat/work");
		await writeFile(path.join(repo, "pkg-a", "a.txt"), "v2-branch\n");
		git("add", "pkg-a/a.txt");
		git("commit", "-qm", "branch change");
		const runBranch = path.join(base, "run-branch");
		await mkdir(runBranch, { recursive: true });
		const branchSnap = await captureReviewGitSnapshot(repo, runBranch, ["pkg-a"]);
		const branchText = await readFile(branchSnap!, "utf8");
		assert.match(branchText, /feat\/work/);
		assert.match(branchText, /branch change/);
		assert.match(branchText, /\+v2-branch/);
		assert.doesNotMatch(branchText, /pkg-b\/b\.txt/);

		await writeFile(path.join(repo, "pkg-a", "a.txt"), "v3-dirty\n");
		await writeFile(path.join(repo, "pkg-b", "b.txt"), "v3-other\n");
		await writeFile(path.join(repo, "pkg-a", "new.txt"), "untracked\n");

		const runExec = path.join(base, "parent-1", "runs", "00000000-0000-4000-8000-000000000011");
		await mkdir(runExec, { recursive: true });
		const fakeClient = {
			socket: "",
			parent: undefined,
			identity: async () => "core-1",
			call: async (method: string) => {
				if (method === "terminal.run") throw new Error("stop-after-task-write");
				throw new Error(`unexpected ${method}`);
			},
		};
		const exec = coreExecutor("/ext.ts", "/cfg.json", fakeClient as any, {
			invocation: ["pi"],
			agentDir: base,
		});
		await assert.rejects(
			exec(
				{
					agent: {
						id: "00000000-0000-4000-8000-000000000001",
						parentId: "parent-1",
						name: "reviewer",
						cwd: repo,
						trusted: true,
					},
					runDir: runExec,
					sessionDir: path.join(base, "session"),
					task: "Review pkg-a",
					purpose: "review",
					scope: { access: "read", paths: ["pkg-a"] },
					selection: {
						provider: "offline",
						model: "mock",
						thinking: "off",
						sources: { provider: "parent", model: "parent", thinking: "parent" },
					},
				},
				new AbortController().signal,
				() => {},
			),
			/stop-after-task-write/,
		);
		const taskMd = await readFile(path.join(runExec, "task.md"), "utf8");
		const snapPath = path.join(runExec, "changes.diff");
		assert.match(taskMd, new RegExp(snapPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
		const dirtyText = await readFile(snapPath, "utf8");
		assert.match(dirtyText, /\+v3-dirty/);
		assert.match(dirtyText, /pkg-a\/new\.txt/);
		assert.doesNotMatch(dirtyText, /v3-other/);

		const runBaseReview = path.join(base, "parent-1", "runs", "00000000-0000-4000-8000-000000000012");
		await mkdir(runBaseReview, { recursive: true });
		await assert.rejects(
			exec(
				{
					agent: {
						id: "00000000-0000-4000-8000-000000000002",
						parentId: "parent-1",
						name: "rev-base",
						cwd: repo,
						trusted: true,
					},
					runDir: runBaseReview,
					sessionDir: path.join(base, "session-2"),
					task: "Review saved revision",
					purpose: "review",
					reviewTarget: `v:${"a".repeat(24)}`,
					scope: { access: "read" },
					selection: {
						provider: "offline",
						model: "mock",
						thinking: "off",
						sources: { provider: "parent", model: "parent", thinking: "parent" },
					},
				},
				new AbortController().signal,
				() => {},
			),
			/stop-after-task-write/,
		);
		await assert.rejects(stat(path.join(runBaseReview, "changes.diff")), { code: "ENOENT" });

		const runLarge = path.join(base, "run-large");
		await mkdir(runLarge, { recursive: true });
		await writeFile(path.join(repo, "pkg-a", "a.txt"), `${"x".repeat(200)}\n`.repeat(7000));
		const largeSnap = await captureReviewGitSnapshot(repo, runLarge, ["pkg-a"]);
		const largeBuf = await readFile(largeSnap!);
		assert.ok(largeBuf.byteLength <= 1024 * 1024);
		assert.match(largeBuf.toString("utf8"), /\[Diff snapshot truncated at 1 MiB; use read on individual files\.\]/);
	} finally {
		await rm(base, { recursive: true, force: true });
	}
});

test("ChildFailureKind quota propagates through classifyFailureKind and HeraldManager", async () => {
	assert.equal(classifyFailureKind("failed", false, true, "quota"), "quota");
	assert.equal(classifyFailureKind("failed", false, true), "runtime");
	assert.equal(classifyFailureKind("failed", false, false, "quota"), "launch");
	assert.equal(classifyFailureKind("failed", true, true, "quota"), "exit-unconfirmed");
	assert.equal(classifyFailureKind("stopped", false, true, "quota"), undefined);

	const f = await fixture(async (launch, _signal, publish) => {
		if (launch.task === "quota-throw") {
			publish({ ...details(launch), status: "failed", failureKind: "quota" });
			throw new Error("quota exceeded");
		}
		if (launch.task === "quota-return") {
			return { ...details(launch), status: "failed", failureKind: "quota" };
		}
		publish({ ...details(launch), status: "running" });
		throw new Error("generic runtime error");
	});
	try {
		const batch = await f.manager.dispatch(
			[
				{ name: "q1", task: "quota-throw" },
				{ name: "q2", task: "quota-return" },
				{ name: "r1", task: "runtime-throw" },
			],
			false,
			f.ctx,
		);
		assert.deepEqual(
			batch.tasks.map((t) => [t.name, t.status, t.failureKind]),
			[
				["q1", "failed", "quota"],
				["q2", "failed", "quota"],
				["r1", "failed", "runtime"],
			],
		);
		const reopened = f.open();
		await reopened.selectBranch(f.ctx);
		assert.equal(reopened.lookup("q1").entry.failureKind, "quota");
		assert.equal(reopened.lookup("q2").entry.failureKind, "quota");
		assert.equal(reopened.lookup("r1").entry.failureKind, "runtime");
		await reopened.shutdown();
	} finally {
		await f.cleanup();
	}
});

test("herald_manage supports workId filtering on list and status while rejecting conflicting selectors", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "herald-manage-workid-"));
	try {
		const configPath = path.join(dir, "config.json");
		await writeFile(configPath, JSON.stringify({ mode: "auto" }));
		const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
		const tools = new Map<string, { execute: (...args: any[]) => Promise<any> }>();
		const session = SessionManager.inMemory(dir);
		const pi = {
			on(name: string, fn: (event: any, ctx: any) => any) {
				handlers.set(name, [...(handlers.get(name) ?? []), fn]);
			},
			appendEntry: (customType: string, data: unknown) => session.appendCustomEntry(customType, data),
			getThinkingLevel: () => "off",
			getAllTools: () => [],
			registerTool(def: { name: string; execute: (...args: any[]) => Promise<any> }) {
				tools.set(def.name, def);
			},
			registerMessageRenderer() {},
			registerCommand() {},
		} as unknown as ExtensionAPI;
		const model = { id: "mock", provider: "offline", reasoning: false };
		const ctx = {
			cwd: dir,
			mode: "print",
			sessionManager: session,
			model,
			modelRegistry: { find: () => model },
			isProjectTrusted: () => true,
			isIdle: () => false,
			ui: { notify() {} },
		} as unknown as ExtensionContext;

		await registerParent(pi, configPath, dir, async (launch) => details(launch));
		for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);

		const herald = tools.get("herald")!;
		const manage = tools.get("herald_manage")!;
		const textOf = (res: { content: Array<{ type: string; text: string }> }) => res.content[0]?.text ?? "";

		await herald.execute(
			"d1",
			{
				tasks: [
					{ name: "alpha-w", workId: "alpha", task: "build alpha" },
					{ name: "beta-w", workId: "beta", task: "build beta" },
					{ name: "loose-w", task: "loose task" },
				],
			},
			undefined,
			undefined,
			ctx,
		);

		const allList = textOf(await manage.execute("l1", { action: "list" }, undefined, undefined, ctx));
		assert.match(allList, /alpha-w/);
		assert.match(allList, /beta-w/);
		assert.match(allList, /loose-w/);

		const alphaList = textOf(
			await manage.execute("l2", { action: "list", workId: "alpha" }, undefined, undefined, ctx),
		);
		assert.match(alphaList, /alpha-w/);
		assert.doesNotMatch(alphaList, /beta-w|loose-w/);

		const emptyList = textOf(
			await manage.execute("l3", { action: "list", workId: "missing" }, undefined, undefined, ctx),
		);
		assert.equal(emptyList, "No Herald runs for work missing on this branch.");

		const alphaStatus = textOf(
			await manage.execute("s1", { action: "status", workId: "alpha" }, undefined, undefined, ctx),
		);
		const alphaWork = textOf(
			await manage.execute("w1", { action: "work", workId: "alpha" }, undefined, undefined, ctx),
		);
		assert.equal(alphaStatus, alphaWork);
		assert.match(alphaStatus, /Work alpha/);
		assert.doesNotMatch(alphaStatus, /Work beta/);

		const agentStatus = textOf(
			await manage.execute("s2", { action: "status", agent: "alpha-w" }, undefined, undefined, ctx),
		);
		assert.match(agentStatus, /alpha-w/);
		assert.match(agentStatus, /Run files:/);

		await assert.rejects(
			manage.execute("e1", { action: "status", workId: "alpha", agent: "alpha-w" }, undefined, undefined, ctx),
			/Specify either workId or agent, not both\./,
		);
		await assert.rejects(
			manage.execute("e2", { action: "list", workId: "alpha", agent: "alpha-w" }, undefined, undefined, ctx),
			/Specify either workId or agent, not both\./,
		);
		await assert.rejects(
			manage.execute("e3", { action: "work", agent: "alpha-w" }, undefined, undefined, ctx),
			/Use workId instead of agent for work, verify or report\./,
		);
		await assert.rejects(
			manage.execute("e4", { action: "stop", workId: "alpha" }, undefined, undefined, ctx),
			/workId requires work, verify, report, list or status\./,
		);

		for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("captureReviewGitSnapshot scopes default cwd to subdir, treats pathspecs literally, reports Git failures honestly, and coreExecutor binds PI_HERALD_REVIEW_SNAPSHOT_REVISION", async () => {
	const base = await realpath(await mkdtemp(path.join(tmpdir(), "herald-review-hardening-")));
	try {
		const repo = path.join(base, "repo");
		const pkgA = path.join(repo, "pkg-a");
		const pkgB = path.join(repo, "pkg-b");
		await mkdir(pkgA, { recursive: true });
		await mkdir(pkgB, { recursive: true });
		const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
		git("init", "-q", "-b", "main");
		git("config", "user.name", "Herald Test");
		git("config", "user.email", "test@example.invalid");
		await writeFile(path.join(pkgA, "a.txt"), "base-a\n");
		await writeFile(path.join(pkgB, "b.txt"), "base-b\n");
		git("add", "-A");
		git("commit", "-qm", "base commit");

		git("checkout", "-qb", "feat/subdir");
		await writeFile(path.join(pkgB, "b.txt"), "branch-b-only\n");
		git("add", "pkg-b/b.txt");
		git("commit", "-qm", "pkg-b branch commit");
		await writeFile(path.join(pkgA, "a.txt"), "branch-a-only\n");
		git("add", "pkg-a/a.txt");
		git("commit", "-qm", "pkg-a branch commit");

		const runSubBranch = path.join(base, "run-sub-branch");
		await mkdir(runSubBranch, { recursive: true });
		const subBranchPath = await captureReviewGitSnapshot(pkgA, runSubBranch);
		const subBranchText = await readFile(subBranchPath!, "utf8");
		assert.match(subBranchText, /pkg-a branch commit/);
		assert.doesNotMatch(subBranchText, /pkg-b branch commit/);
		assert.match(subBranchText, /\+branch-a-only/);
		assert.doesNotMatch(subBranchText, /branch-b-only/);

		await writeFile(path.join(pkgA, "a.txt"), "dirty-a\n");
		await writeFile(path.join(pkgB, "b.txt"), "dirty-b\n");
		await writeFile(path.join(pkgB, "untracked-b.txt"), "secret-b\n");
		const runSubDirty = path.join(base, "run-sub-dirty");
		await mkdir(runSubDirty, { recursive: true });
		const subDirtyPath = await captureReviewGitSnapshot(pkgA, runSubDirty);
		const subDirtyText = await readFile(subDirtyPath!, "utf8");
		assert.match(subDirtyText, /\+dirty-a/);
		assert.doesNotMatch(subDirtyText, /dirty-b/);
		assert.doesNotMatch(subDirtyText, /untracked-b/);

		await writeFile(path.join(repo, "[id].ts"), "literal-bracket\n");
		await writeFile(path.join(repo, "i.ts"), "glob-trap-i\n");
		await writeFile(path.join(repo, "d.ts"), "glob-trap-d\n");
		git("add", "[id].ts", "i.ts", "d.ts");
		git("commit", "-qm", "add bracket files");
		await writeFile(path.join(repo, "[id].ts"), "literal-bracket-v2\n");
		await writeFile(path.join(repo, "i.ts"), "glob-trap-i-v2\n");
		await writeFile(path.join(repo, "d.ts"), "glob-trap-d-v2\n");
		const runLiteral = path.join(base, "run-literal");
		await mkdir(runLiteral, { recursive: true });
		const literalPath = await captureReviewGitSnapshot(repo, runLiteral, ["[id].ts"]);
		const literalText = await readFile(literalPath!, "utf8");
		assert.match(literalText, /\+literal-bracket-v2/);
		assert.doesNotMatch(literalText, /glob-trap-i-v2/);
		assert.doesNotMatch(literalText, /glob-trap-d-v2/);

		const expectedRev = await sourceRevision(repo);
		assert.ok(expectedRev);
		const runEnv = path.join(base, "parent-1", "runs", "00000000-0000-4000-8000-000000000021");
		await mkdir(runEnv, { recursive: true });
		const capturedEnvs: Array<Record<string, string> | undefined> = [];
		const captureClient = {
			socket: "",
			parent: undefined,
			identity: async () => "core-1",
			call: async (method: string, params?: Record<string, unknown>) => {
				if (method === "terminal.run") {
					capturedEnvs.push(params?.env as Record<string, string> | undefined);
					throw new Error("stop-after-env");
				}
				throw new Error(`unexpected ${method}`);
			},
		};
		const exec = coreExecutor("/ext.ts", "/cfg.json", captureClient as unknown as Parameters<typeof coreExecutor>[2], {
			invocation: ["pi"],
			agentDir: base,
		});
		await assert.rejects(
			exec(
				{
					agent: {
						id: "00000000-0000-4000-8000-000000000003",
						parentId: "parent-1",
						name: "reviewer-env",
						cwd: repo,
						trusted: true,
					},
					runDir: runEnv,
					sessionDir: path.join(base, "session-env"),
					task: "Review repo",
					purpose: "review",
					scope: { access: "read" },
					selection: {
						provider: "offline",
						model: "mock",
						thinking: "off",
						sources: { provider: "parent", model: "parent", thinking: "parent" },
					},
				},
				new AbortController().signal,
				() => {},
			),
			/stop-after-env/,
		);
		assert.equal(capturedEnvs[0]?.PI_HERALD_REVIEW_SNAPSHOT_REVISION, expectedRev);

		const runBaseEnv = path.join(base, "parent-1", "runs", "00000000-0000-4000-8000-000000000022");
		await mkdir(runBaseEnv, { recursive: true });
		await assert.rejects(
			exec(
				{
					agent: {
						id: "00000000-0000-4000-8000-000000000004",
						parentId: "parent-1",
						name: "reviewer-base-env",
						cwd: repo,
						trusted: true,
					},
					runDir: runBaseEnv,
					sessionDir: path.join(base, "session-base-env"),
					task: "Review saved revision",
					purpose: "review",
					reviewTarget: `v:${"a".repeat(24)}`,
					scope: { access: "read" },
					selection: {
						provider: "offline",
						model: "mock",
						thinking: "off",
						sources: { provider: "parent", model: "parent", thinking: "parent" },
					},
				},
				new AbortController().signal,
				() => {},
			),
			/stop-after-env/,
		);
		assert.equal(capturedEnvs[1]?.PI_HERALD_REVIEW_SNAPSHOT_REVISION, undefined);

		assert.equal(capturedEnvs[0]?.PI_HERALD_REVIEW_SNAPSHOT_HEAD, git("rev-parse", "--verify", "HEAD").trim());
		assert.equal(capturedEnvs[1]?.PI_HERALD_REVIEW_SNAPSHOT_HEAD, undefined);

		await symlink("pkg-a", path.join(repo, "alias-a"));
		const runSym = path.join(base, "run-sym");
		await mkdir(runSym, { recursive: true });
		const symDiffPath = await captureReviewGitSnapshot(repo, runSym, ["alias-a"]);
		const symDiffText = await readFile(symDiffPath!, "utf8");
		assert.match(symDiffText, /\+dirty-a/);
		assert.match(symDiffText, /pkg-a branch commit/);
		assert.doesNotMatch(symDiffText, /pkg-b/);
		await rm(path.join(repo, "alias-a"), { force: true });

		const indexBackup = await readFile(path.join(repo, ".git", "index"));
		await writeFile(path.join(repo, ".git", "index"), "not-a-valid-git-index");
		const runBroken = path.join(base, "run-broken");
		await mkdir(runBroken, { recursive: true });
		const brokenPath = await captureReviewGitSnapshot(repo, runBroken);
		const brokenText = await readFile(brokenPath!, "utf8");
		assert.match(brokenText, /\(unavailable: git status failed\)/);
		assert.doesNotMatch(brokenText, /## Status\n\(clean\)/);
		assert.match(brokenText, /## Diff \(working tree\)\n\(unavailable: git diff failed\)/);
		assert.doesNotMatch(brokenText, /branch-a-only/);
		assert.doesNotMatch(brokenText, /diff --git/);
		assert.doesNotMatch(brokenText, /## Diff \(HEAD\)|## Diff \([0-9a-f]+\.\.HEAD\)/);

		await writeFile(path.join(repo, ".git", "index"), indexBackup);
		const headOid = git("rev-parse", "HEAD").trim();
		const headObjPath = path.join(repo, ".git", "objects", headOid.slice(0, 2), headOid.slice(2));
		await rm(headObjPath, { force: true });
		const runBrokenLog = path.join(base, "run-broken-log");
		await mkdir(runBrokenLog, { recursive: true });
		const brokenLogPath = await captureReviewGitSnapshot(repo, runBrokenLog);
		const brokenLogText = await readFile(brokenLogPath!, "utf8");
		assert.match(brokenLogText, /\(unavailable: git log failed\)/);
		assert.match(brokenLogText, /\(unavailable: git diff failed\)/);
	} finally {
		await rm(base, { recursive: true, force: true });
	}
});

test("admission merges profile preflightChecks into entry.checks and launch.checks on writable tasks only", async () => {
	const launchedChecks = new Map<string, string[] | undefined>();
	const f = await fixture(
		async (launch) => {
			launchedChecks.set(launch.agent.name, launch.checks);
			return details(launch);
		},
		2,
		{
			checked: {
				description: "Checked writer",
				preflightChecks: ["bun run lint", "bun run check"],
			},
		},
	);
	try {
		const batch = await f.manager.dispatch(
			[
				{ name: "writer", profile: "checked", task: "Edit file", checks: ["bun run check", "bun test"] },
				{ name: "reader", profile: "checked", scope: { access: "read" }, task: "Inspect file" },
				{ name: "reviewer", profile: "checked", purpose: "review", task: "Review file" },
			],
			false,
			f.ctx,
		);
		const writer = batch.tasks.find((t) => t.name === "writer")!;
		const reader = batch.tasks.find((t) => t.name === "reader")!;
		const reviewer = batch.tasks.find((t) => t.name === "reviewer")!;
		assert.deepEqual(writer.checks, ["bun run lint", "bun run check", "bun test"]);
		assert.equal(reader.checks, undefined);
		assert.equal(reviewer.checks, undefined);
		assert.deepEqual(launchedChecks.get("writer"), ["bun run lint", "bun run check", "bun test"]);
		assert.equal(launchedChecks.get("reader"), undefined);
		assert.equal(launchedChecks.get("reviewer"), undefined);
	} finally {
		await f.cleanup();
	}
});
