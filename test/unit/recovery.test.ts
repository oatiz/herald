import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerDelivery, workerReports } from "../../src/parent.ts";
import { blocked, details, fixture, gate } from "../fixtures/manager.ts";

for (const via of ["notification", "wait", "result", "codemode"] as const) {
	test(`${via} acknowledges an unconfirmed exit once without hiding the later report`, async () => {
		const started = gate(),
			finish = gate();
		let launches = 0;
		const f = await fixture(async (launch) => {
			launches++;
			await writeFile(path.join(launch.runDir, "worker.pid"), String(process.pid));
			started.release();
			await finish.entered;
			return { ...details(launch), outcome: "partial", output: "real report" };
		});
		const ctx = { ...f.ctx, isIdle: () => false };
		const handlers = new Map<string, (event: unknown, context: ExtensionContext) => any>();
		let observer = f.open();
		const delivery = registerDelivery(
			{ on: (key: string, fn: any) => handlers.set(key, fn) } as unknown as ExtensionAPI,
			() => observer,
		);
		const turn = () => handlers.get("turn_end")!({ type: "turn_end", outcome: "completed", entries: [] }, ctx);
		const reopen = async () => {
			delivery.detach();
			await observer.shutdown();
			observer = f.open();
			await observer.selectBranch(ctx);
			delivery.attach(ctx);
		};
		try {
			await f.manager.dispatch([{ name: "live", task: "work" }], true, ctx);
			await started.entered;
			await observer.selectBranch(ctx);
			delivery.attach(ctx);
			const job = observer.lookup("live");
			assert.equal(job.entry.failureKind, "exit-unconfirmed");
			if (via === "notification") {
				const msg = (await turn()).entries[0];
				f.session.appendCustomMessageEntry(msg.customType, msg.content, true, msg.details);
			} else {
				const rep = workerReports([job.entry], { runDir: via === "result" ? job.dir : undefined });
				const report = {
					content: [{ type: "text" as const, text: rep.text }],
					details: {
						via: via === "result" ? ("result" as const) : ("wait" as const),
						heraldReads: rep.heraldReads,
						provisionalReads: rep.heraldReads,
					},
				};
				const toolName = via === "result" ? "herald_manage" : "herald_wait";
				const toolResult = handlers.get("tool_result")!;
				if (via === "codemode") toolResult({ ...report, toolName, parentToolCallId: "outer" }, ctx);
				const message = {
					role: "toolResult" as const,
					toolName: via === "codemode" ? via : toolName,
					toolCallId: "outer",
					content: report.content,
					timestamp: Date.now(),
					isError: false,
				};
				f.session.appendMessage({
					...message,
					details: via === "codemode" ? toolResult(message, ctx).details : report.details,
				});
			}
			await reopen();
			assert.equal(await turn(), undefined);
			finish.release();
			await f.manager.wait([f.manager.lookup(job.id)], "all");
			await reopen();
			assert.equal(observer.pending().length, 1);
			const final = (await turn()).entries[0];
			assert.match(final.content, /completed\/partial.*real report/s);
			f.session.appendCustomMessageEntry(final.customType, final.content, true, final.details);
			await reopen();
			assert.equal(await turn(), undefined);
			assert.equal(launches, 1);
		} finally {
			finish.release();
			delivery.detach();
			await observer.shutdown();
			await f.cleanup();
		}
	});
}

test("restoring a lost parent checkpoint requires BOTH a handback and a clean supervisor exit", async () => {
	let launches = 0;
	const f = await fixture(async (launch) => {
		launches++;
		return details(launch);
	});
	try {
		const { manager: m, ctx } = f;
		await m.dispatch([{ name: "job", task: "first" }], true, ctx);
		const j = m.lookup("job");
		await m.wait([j], "all");
		await m.shutdown();
		await writeFile(
			path.join(j.dir, "state.json"),
			JSON.stringify({
				...j.entry,
				status: "running",
				details: { ...j.entry.details, status: "running", output: undefined, outcome: undefined },
			}),
		);
		await writeFile(
			path.join(j.dir, "result.json"),
			JSON.stringify({
				version: 1,
				status: "completed",
				outcome: "partial",
				output: "recovered work",
				finishedAt: Date.now(),
			}),
		);
		for (const [code, status] of [
			["1", "failed"],
			["0", "completed"],
		] as const) {
			await writeFile(path.join(j.dir, "exit-code"), code);
			const restored = f.open();
			await restored.selectBranch(ctx);
			const run = restored.lookup("job").entry;
			assert.equal(run.status, status);
			assert.equal(run.details?.outcome, code === "0" ? "partial" : undefined);
			assert.equal(run.failureKind, code === "0" ? undefined : "runtime");
			assert.equal(run.details?.output, "recovered work");
			assert.equal(restored.pending().length, 1);
			await restored.shutdown();
		}
		assert.equal(launches, 1);
	} finally {
		await f.cleanup();
	}
});

for (const stale of [true, false]) {
	test(`queued resume keeps its submitting branch: ${stale ? "stale history stays rejected" : "valid history stays usable"}`, async () => {
		const hold = blocked();
		const started: string[] = [];
		const f = await fixture(async (launch, signal, update) => {
			if (launch.task === "hold") return hold.run(launch, signal, update);
			started.push(launch.task);
			const { id, cwd } = launch.agent;
			const file = launch.sessionFile ?? path.join(launch.sessionDir, `fixture_${id}.jsonl`);
			const history = launch.sessionFile
				? await readFile(file, "utf8")
				: `${JSON.stringify({ type: "session", id, cwd })}\n`;
			await writeFile(file, `${history}${JSON.stringify({ task: launch.task })}\n`);
			return { ...details(launch), sessionFile: file };
		}, 1);
		try {
			const { manager, ctx, session } = f;
			await manager.dispatch([{ name: "api", task: "base" }], false, ctx);
			const base = session.getLeafId()!;
			let advanced: string | undefined;
			if (stale) {
				await manager.dispatch([{ resume: "api", task: "branch A only" }], false, ctx);
				advanced = session.getLeafId()!;
				session.branch(base);
				await manager.selectBranch(ctx);
			}
			await manager.dispatch([{ task: "hold" }], true, ctx);
			await hold.started;
			await manager.dispatch([{ resume: "api", task: "branch B" }], true, ctx);
			const queued = manager.lookup("api");
			const submitted = session.getLeafId()!;
			if (advanced) session.branch(advanced);
			else session.resetLeaf();
			await manager.selectBranch(ctx);
			hold.finish();
			await manager.wait([queued], "all");
			session.branch(submitted);
			await manager.selectBranch(ctx);

			assert.equal(started.includes("branch B"), !stale);
			assert.equal(queued.entry.status, stale ? "failed" : "completed");
		} finally {
			hold.finish();
			await f.cleanup();
		}
	});
}

test("one missing state file does not hide a healthy sibling on reopen", async () => {
	const f = await fixture(async (launch) => details(launch));
	const restored = f.open();
	try {
		await f.manager.dispatch(
			[
				{ name: "one", task: "one" },
				{ name: "two", task: "two" },
			],
			false,
			f.ctx,
		);
		await f.manager.shutdown();
		const sibling = f.manager.lookup("two");
		await rm(path.join(f.manager.lookup("one").dir, "state.json"));

		const warnings: string[] = [];
		await restored.selectBranch({
			...f.ctx,
			ui: {
				...f.ctx.ui,
				notify(text) {
					warnings.push(text);
				},
			},
		});
		assert.equal(warnings.length, 1);
		assert.match(warnings[0]!, /Cannot reopen run/);
		assert.deepEqual(
			restored.jobs().map((j) => j.entry.status),
			["failed", "completed"],
		);
		assert.equal(restored.jobs()[0]!.entry.agentId, undefined);
		assert.equal(restored.lookup(sibling.id).entry.status, "completed");
	} finally {
		await restored.shutdown();
		await f.cleanup();
	}
});

test("ParkGuard deduplicates boundary drafts, delivers synchronously in agent_settled, flushes on session_compact, and scopes Esc muting", async () => {
	const f = await fixture(async (launch) => details(launch));
	const handlers = new Map<string, (event: any, context: ExtensionContext) => any>();
	const sentMessages: Array<{ message: any; options: any }> = [];
	let isIdle = false;
	const pi = {
		on: (key: string, fn: any) => handlers.set(key, fn),
		sendMessage: (message: any, options: any) => sentMessages.push({ message, options }),
	} as unknown as ExtensionAPI;
	const ctx = { ...f.ctx, mode: "tui", isIdle: () => isIdle } as ExtensionContext;
	const delivery = registerDelivery(pi, () => f.manager);

	try {
		delivery.attach(ctx);
		await f.manager.dispatch([{ name: "j1", task: "first" }], true, ctx);
		const j1 = f.manager.lookup("j1");
		await f.manager.wait([j1], "all");

		// 1. Existing herald:completion draft in event.entries must not be duplicated in the same boundary pass
		const deduped = await handlers.get("agent_before_settle")!(
			{
				type: "agent_before_settle",
				outcome: "completed",
				entries: [
					{
						type: "custom_message",
						customType: "herald:completion",
						content: "already drafted",
						display: true,
						details: { via: "notification", heraldReads: [j1.id] },
					},
				],
				continue: true,
			},
			ctx,
		);
		assert.equal(deduped, undefined);
		assert.equal(j1.consumed, false);

		// 2. If a job settles after agent_before_settle (or draft was uncommitted), agent_settled synchronously sends via pi.sendMessage before parking
		handlers.get("agent_settled")!({ type: "agent_settled", aborted: false }, ctx);
		assert.equal(sentMessages.length, 1);
		assert.deepEqual(sentMessages[0]?.message.details.heraldReads, [j1.id]);
		assert.equal(sentMessages[0]?.options.triggerTurn, true);
		f.session.appendCustomMessageEntry(
			sentMessages[0]!.message.customType,
			sentMessages[0]!.message.content,
			true,
			sentMessages[0]!.message.details,
		);

		// 3. agent_settled(aborted: true) mutes pre-existing jobs, but newly dispatched post-abort jobs still wake
		await f.manager.dispatch([{ name: "pre-esc", task: "old" }], true, ctx);
		const preEsc = f.manager.lookup("pre-esc");
		await f.manager.wait([preEsc], "all");
		handlers.get("agent_settled")!({ type: "agent_settled", aborted: true }, ctx);
		assert.equal(sentMessages.length, 1);

		await f.manager.dispatch([{ name: "post-esc", task: "new" }], true, ctx);
		const postEsc = f.manager.lookup("post-esc");
		await f.manager.wait([postEsc], "all");

		// 4. session_compact flushes deliverable pending reports after compaction finishes and idle resumes
		isIdle = true;
		handlers.get("session_compact")!({ type: "session_compact" }, ctx);
		await new Promise((resolve) => setTimeout(resolve, 140));
		assert.equal(sentMessages.length, 2);
		assert.deepEqual(sentMessages[1]?.message.details.heraldReads, [postEsc.id]);
	} finally {
		delivery.detach();
		await f.cleanup();
	}
});

test("recovers a verified child result after a missed first running checkpoint and preserves exit/handoff gating", async () => {
	let launches = 0;
	const f = await fixture(async (launch) => {
		launches++;
		return details(launch);
	});
	try {
		await f.manager.dispatch([{ name: "job", task: "first" }], true, f.ctx);
		const job = f.manager.lookup("job");
		await f.manager.wait([job], "all");
		await f.manager.shutdown();

		const parentId = f.session.getSessionId();
		const agentId = job.entry.agentId!;
		const socket = path.join(f.cwd, "fake-hc.sock");
		const queued = {
			...job.entry,
			status: "queued" as const,
			details: undefined,
			error: undefined,
			failureKind: undefined,
		};
		const intent = {
			version: 2 as const,
			backend: "hc" as const,
			coreId: "core-1",
			socket,
			parentSessionId: parentId,
			agentId,
			runId: job.id,
			parentTerminalId: "t9",
			cwd: f.cwd,
		};
		const target = { ...intent, terminalId: "t1", createdMs: 1_700_000_000_000 };
		const result = {
			version: 1 as const,
			status: "completed" as const,
			outcome: "done" as const,
			handback: { outcome: "done" as const, summary: "recovered summary" },
			output: "recovered work",
			finishedAt: 1_700_000_005_000,
		};
		const reset = () =>
			Promise.all([
				writeFile(path.join(job.dir, "state.json"), JSON.stringify(queued)),
				writeFile(path.join(job.dir, "hc-launch.json"), JSON.stringify(intent)),
				writeFile(path.join(job.dir, "target.json"), JSON.stringify(target)),
				writeFile(path.join(job.dir, "result.json"), JSON.stringify(result)),
				writeFile(path.join(job.dir, "exit-code"), "0"),
			]);
		const reopen = async () => {
			const restored = f.open();
			await restored.selectBranch(f.ctx);
			const pending = restored.pending().length;
			const run = restored.lookup("job").entry;
			await restored.shutdown();
			return { run, pending };
		};

		await reset();
		const recovered = await reopen();
		assert.equal(recovered.run.status, "completed");
		assert.equal(recovered.run.failureKind, undefined);
		assert.equal(recovered.run.details?.runId, job.id);
		assert.equal(recovered.run.details?.cwd, f.cwd);
		assert.equal(recovered.run.details?.terminalId, "t1");
		assert.equal(recovered.run.details?.coreId, "core-1");
		assert.equal(recovered.run.details?.attachCommand, `env HC_SOCKET='${socket}' hc attach t1`);
		assert.equal(recovered.run.details?.startedAt, 1_700_000_000_000);
		assert.equal(recovered.run.details?.outcome, "done");
		assert.equal(recovered.run.details?.handback?.summary, "recovered summary");
		assert.equal(recovered.run.details?.output, "recovered work");
		assert.equal(recovered.pending, 1);

		await writeFile(path.join(job.dir, "exit-code"), "1");
		const nonZero = (await reopen()).run;
		assert.equal(nonZero.status, "failed");
		assert.equal(nonZero.failureKind, "runtime");
		assert.equal(nonZero.details?.outcome, undefined);
		assert.equal(nonZero.details?.handback, undefined);

		await reset();
		await rm(path.join(job.dir, "exit-code"));
		const unconfirmed = (await reopen()).run;
		assert.equal(unconfirmed.status, "failed");
		assert.equal(unconfirmed.failureKind, "exit-unconfirmed");
		assert.equal(unconfirmed.details, undefined);

		await reset();
		await rm(path.join(job.dir, "result.json"));
		const missingReport = (await reopen()).run;
		assert.equal(missingReport.status, "failed");
		assert.equal(missingReport.failureKind, "recovery");
		assert.equal(missingReport.details, undefined);

		await reset();
		await writeFile(path.join(job.dir, "state.json"), JSON.stringify({ ...queued, handoff: true }));
		await writeFile(path.join(job.dir, "exit-code"), "-1");
		assert.equal((await reopen()).run.failureKind, "exit-unconfirmed");
		await writeFile(path.join(job.dir, "exit-code"), "0");
		const handoffZero = (await reopen()).run;
		assert.equal(handoffZero.status, "failed");
		assert.equal(handoffZero.failureKind, "recovery");
		assert.equal(handoffZero.details, undefined);

		const agentPath = path.join(f.cwd, parentId, "agents", agentId, "agent.json");
		const savedAgent = JSON.parse(await readFile(agentPath, "utf8"));
		const negativeControls: Array<[string, () => Promise<void>]> = [
			["missing hc-launch.json", () => rm(path.join(job.dir, "hc-launch.json"))],
			["missing target.json", () => rm(path.join(job.dir, "target.json"))],
			["missing agent.json", () => rm(agentPath)],
			[
				"mismatched launch coreId",
				() => writeFile(path.join(job.dir, "hc-launch.json"), JSON.stringify({ ...intent, coreId: "core-other" })),
			],
			[
				"mismatched target agentId",
				async () => {
					const otherAgentId = "00000000-0000-4000-8000-000000000001";
					await writeFile(path.join(job.dir, "hc-launch.json"), JSON.stringify({ ...intent, agentId: otherAgentId }));
					await writeFile(path.join(job.dir, "target.json"), JSON.stringify({ ...target, agentId: otherAgentId }));
				},
			],
			["mismatched agent cwd", () => writeFile(agentPath, JSON.stringify({ ...savedAgent, cwd: "/tmp/other" }))],
			["mismatched agent name", () => writeFile(agentPath, JSON.stringify({ ...savedAgent, name: "other" }))],
		];
		for (const [label, breakProof] of negativeControls) {
			await reset();
			await writeFile(agentPath, JSON.stringify(savedAgent));
			await breakProof();
			const failed = (await reopen()).run;
			assert.equal(failed.status, "failed", label);
			assert.equal(failed.failureKind, "recovery", label);
			assert.equal(failed.details, undefined, label);
		}
		assert.equal(launches, 1);
	} finally {
		await f.cleanup();
	}
});
