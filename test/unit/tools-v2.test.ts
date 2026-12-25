import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	type AgentToolResult,
	type ExtensionAPI,
	type ExtensionContext,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
	buildHeraldCompletions,
	formatHeraldCommandHelp,
	HERALD_COMMAND_SPECS,
	parseHeraldCommand,
} from "../../src/command-spec.ts";
import type { CoreLaunch, Executor } from "../../src/core.ts";
import { DeliveryJournal } from "../../src/deliver.ts";
import { isWithinDirectory } from "../../src/io.ts";
import { registerParent, workerReports } from "../../src/parent.ts";
import { captureSnapFromDirectory, exportSnap } from "../../src/snap-store.ts";
import { type BatchEntry, type RunDetails, SNAP_REF } from "../../src/types.ts";
import { readWorkspaceRecord } from "../../src/worktree.ts";

interface RegisteredToolLike {
	name: string;
	outputSchema?: object;
	prepareLoadout?: (loadout: { declared: { name: string }[] }) => { hiddenDeclarations?: string[] } | undefined;
	execute: (
		id: string,
		params: Record<string, unknown>,
		signal?: AbortSignal,
		onUpdate?: (res: unknown) => void,
		ctx?: ExtensionContext,
	) => Promise<AgentToolResult<unknown>>;
}

function makeDetails(launch: CoreLaunch, overrides: Partial<RunDetails> = {}): RunDetails {
	return {
		task: launch.task,
		runId: path.basename(launch.runDir),
		cwd: launch.agent.cwd,
		provider: launch.selection.provider,
		model: launch.selection.model,
		thinking: launch.selection.thinking,
		status: "completed",
		outcome: "done",
		output: launch.task,
		socket: "",
		attachCommand: "",
		...overrides,
	};
}

async function createParentHarness(
	execute: Executor,
	options: {
		mode?: "solo" | "auto" | "lead";
		gitInit?: boolean;
		confirm?: () => Promise<boolean>;
		exec?: (cmd: string, args: string[]) => Promise<{ code: number; killed: boolean; stdout: string; stderr: string }>;
	} = {},
) {
	const dir = await realpath(await mkdtemp(path.join(tmpdir(), "herald-tools-v2-")));
	const repoDir = path.join(dir, "repo");
	const runsDir = path.join(dir, "runs");
	const configPath = path.join(dir, "config.json");

	await writeFile(configPath, JSON.stringify({ mode: options.mode ?? "auto", maxConcurrent: 4 }));
	if (options.gitInit) {
		execFileSync("mkdir", ["-p", repoDir]);
		execFileSync("git", ["init", "-q"], { cwd: repoDir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
		execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
		await writeFile(path.join(repoDir, "a.txt"), "base-a\n");
		await writeFile(path.join(repoDir, "b.txt"), "base-b\n");
		execFileSync("git", ["add", "."], { cwd: repoDir });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
	} else {
		execFileSync("mkdir", ["-p", repoDir]);
	}

	const session = SessionManager.inMemory(repoDir);
	const tools = new Map<string, RegisteredToolLike>();
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
	const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
	const sentMessages: Array<{ customType?: string; content?: string; details?: unknown }> = [];
	const notifications: Array<{ message: string; level?: string }> = [];

	const pi = {
		events: { on: () => () => {} },
		on(event: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
		registerTool(tool: RegisteredToolLike) {
			tools.set(tool.name, tool);
		},
		registerCommand(name: string, cmd: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
			commands.set(name, cmd);
		},
		registerMessageRenderer() {},
		registerShortcut() {},
		appendEntry(customType: string, data: unknown) {
			session.appendCustomEntry(customType, data);
		},
		sendMessage(msg: { customType?: string; content?: string; details?: unknown }) {
			sentMessages.push(msg);
		},
		getThinkingLevel: () => "off",
		getAllTools: () => [],
		exec: async (cmd: string, args: string[]) =>
			options.exec ? options.exec(cmd, args) : { code: 0, killed: false, stdout: "ok", stderr: "" },
	} as unknown as ExtensionAPI;

	const model = { id: "mock", provider: "offline", reasoning: false };
	const ctx = {
		cwd: repoDir,
		mode: "tui",
		hasUI: true,
		sessionManager: session,
		model,
		modelRegistry: {
			getAvailable: () => [
				model,
				{ id: "claude-opus-5-5", provider: "antigravity", reasoning: true },
				{ id: "gpt-6.3-astra", provider: "openai-codex", reasoning: true },
				{ id: "gemini-4-neon", provider: "google", reasoning: true },
			],
			hasConfiguredAuth: () => true,
			find: (provider: string, id: string) => ({ provider, id, reasoning: id !== "mock" }),
		},
		isProjectTrusted: () => true,
		isIdle: () => true,
		ui: {
			notify(message: string, level?: string) {
				notifications.push({ message, level });
			},
			confirm: async () => (options.confirm ? options.confirm() : true),
			custom: async () => (options.confirm ? options.confirm() : true),
			setWidget() {},
			setStatus() {},
		},
	} as unknown as ExtensionContext;

	await registerParent(pi, configPath, runsDir, async (launch, signal, update) => {
		if (!launch.sessionFile) {
			const { id, cwd } = launch.agent;
			const file = path.join(launch.sessionDir, `fixture_${id}.jsonl`);
			await writeFile(file, `${JSON.stringify({ type: "session", id, cwd })}\n`);
		}
		return execute(launch, signal, update);
	});

	const emit = async (event: string, payload: unknown = {}) => {
		let lastResult: unknown;
		for (const fn of handlers.get(event) ?? []) {
			const res = await fn(payload, ctx);
			if (res !== undefined) lastResult = res;
		}
		return lastResult;
	};

	await emit("session_start");

	return {
		dir,
		repoDir,
		runsDir,
		session,
		pi,
		ctx,
		tools,
		commands,
		sentMessages,
		notifications,
		emit,
		async cleanup() {
			await emit("session_shutdown");
			await rm(dir, { recursive: true, force: true });
		},
	};
}

// ---------------------------------------------------------------------------
// 1. Registered microkernel tools & outputSchema / structuredContent
// ---------------------------------------------------------------------------

test("registers exactly herald, herald_ctl, and herald_space with TypeBox outputSchema and structuredContent", async () => {
	const h = await createParentHarness(async (launch) =>
		makeDetails(launch, {
			handback: { outcome: "done", summary: `finished ${launch.task}` },
		}),
	);
	try {
		assert.deepEqual([...h.tools.keys()].sort(), ["herald", "herald_ctl", "herald_space"]);
		for (const name of ["herald", "herald_ctl", "herald_space"]) {
			const tool = h.tools.get(name);
			assert.ok(tool, `expected tool ${name}`);
			assert.ok(tool.outputSchema && typeof tool.outputSchema === "object", `${name} must declare outputSchema`);
		}

		// Execute herald foreground and verify structuredContent
		const heraldTool = h.tools.get("herald")!;
		const res = await heraldTool.execute(
			"call-1",
			{ tasks: [{ name: "scout-1", authority: "read", task: "inspect repo" }] },
			undefined,
			undefined,
			h.ctx,
		);
		const sc = res.structuredContent as {
			ok: boolean;
			background: boolean;
			runs: Array<{ name: string; status: string; reportPath?: string }>;
		};
		assert.equal(sc.ok, true);
		assert.equal(sc.background, false);
		assert.equal(sc.runs.length, 1);
		assert.equal(sc.runs[0]?.name, "scout-1");
		assert.equal(sc.runs[0]?.status, "completed");
		assert.ok(sc.runs[0]?.reportPath?.endsWith("report.md"));

		// Admission error returns structuredContent { ok: false, error, runs: [] }
		const bad = await heraldTool.execute("call-2", { tasks: [] }, undefined, undefined, h.ctx);
		const badSc = bad.structuredContent as { ok: boolean; error?: string; runs: unknown[] };
		assert.equal(badSc.ok, false);
		assert.ok(typeof badSc.error === "string" && badSc.error.length > 0);
		assert.deepEqual(badSc.runs, []);
		assert.equal(bad.isError, true);
	} finally {
		await h.cleanup();
	}
});

// ---------------------------------------------------------------------------
// 2. Solo mode visibility (herald directly visible; herald_ctl/herald_space hidden until first run)
// ---------------------------------------------------------------------------

test("solo mode keeps herald directly visible while hiding herald_ctl and herald_space until first run", async () => {
	const h = await createParentHarness(
		async (launch) => makeDetails(launch, { handback: { outcome: "done", summary: "ok" } }),
		{ mode: "solo" },
	);
	try {
		const heraldTool = h.tools.get("herald")!;
		assert.ok(heraldTool.prepareLoadout);

		// Before any run: only secondary tools hidden, even when codemode is declared
		assert.deepEqual(heraldTool.prepareLoadout({ declared: [] })?.hiddenDeclarations, ["herald_ctl", "herald_space"]);
		assert.deepEqual(heraldTool.prepareLoadout({ declared: [{ name: "codemode" }] })?.hiddenDeclarations, [
			"herald_ctl",
			"herald_space",
		]);

		// After first run: nothing hidden
		await heraldTool.execute(
			"call-solo",
			{ tasks: [{ name: "one", authority: "read", task: "hello" }] },
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal(heraldTool.prepareLoadout({ declared: [{ name: "codemode" }] }), undefined);
	} finally {
		await h.cleanup();
	}
});

// ---------------------------------------------------------------------------
// 3. 50 KiB dynamic fair-share workerReports (3 x 12 KiB = 36 KiB with ZERO truncation)
// ---------------------------------------------------------------------------

test("workerReports delivers 3 concurrent 12 KiB reports (36 KiB total) with ZERO truncation and pinned headers", () => {
	const makeEntry = (idx: number, sizeBytes: number): BatchEntry => {
		const chunk = `worker-${idx}-detail-line-`.padEnd(60, "x");
		const repeats = Math.floor(sizeBytes / (chunk.length + 1));
		const body = Array.from({ length: repeats }, (_, i) => `${i + 1}:${chunk}`).join("\n");
		return {
			runId: `run-${idx}`,
			agentId: `agent-${idx}`,
			name: `worker-${idx}`,
			task: `task ${idx}`,
			status: "completed",
			snapId: `s:${String(idx).padStart(24, "a")}` as `s:${string}`,
			details: {
				status: "completed",
				task: `task ${idx}`,
				cwd: "/tmp/repo",
				runId: `run-${idx}`,
				socket: "",
				attachCommand: "",
				provider: "offline",
				model: "mock",
				thinking: "off",
				reportPath: `/tmp/runs/run-${idx}/report.md`,
				artifactRecords: [
					{
						name: `out-${idx}.txt`,
						path: `/tmp/repo/out-${idx}.txt`,
						bytes: 128,
						lines: 4,
						sha256: "abc",
					},
				],
				handback: {
					outcome: "done",
					summary: body,
				},
			},
		};
	};

	const entries = [makeEntry(1, 12 * 1024), makeEntry(2, 12 * 1024), makeEntry(3, 12 * 1024)];
	const { text, heraldReads } = workerReports(entries);

	assert.deepEqual(heraldReads, ["run-1", "run-2", "run-3"]);
	assert.doesNotMatch(text, /\[Truncated/);
	assert.doesNotMatch(text, /\[More runs omitted/);
	assert.match(text, /Snap: s:aaaaaaaaaaaaaaaaaaaaaaa1/);
	assert.match(text, /Report: \/tmp\/runs\/run-2\/report\.md/);
	assert.match(text, /Artifacts: out-3\.txt \(128B, 4L\)/);
	assert.ok(Buffer.byteLength(text) > 35 * 1024 && Buffer.byteLength(text) <= 51_200);

	// Overflow test: 3 x 30 KiB truncates cleanly with reportPath pointer and excludes truncated from heraldReads
	const huge = [makeEntry(1, 30 * 1024), makeEntry(2, 30 * 1024), makeEntry(3, 30 * 1024)];
	const overflow = workerReports(huge);
	assert.equal(overflow.heraldReads.length, 0);
	assert.match(overflow.text, /\[Truncated\. Read full report at \/tmp\/runs\/run-1\/report\.md/);
	assert.ok(Buffer.byteLength(overflow.text) <= 51_200);
});

// ---------------------------------------------------------------------------
// 4. delivery.ts reserveInTurn suppresses duplicate <pi-steering> on active-turn wait/query
// ---------------------------------------------------------------------------

test("herald_ctl wait/result reserves runIds in-turn to suppress duplicate notifications before turn commits", async () => {
	const h = await createParentHarness(async (launch) =>
		makeDetails(launch, { handback: { outcome: "done", summary: "completed cleanly" } }),
	);
	try {
		const heraldTool = h.tools.get("herald")!;
		const ctlTool = h.tools.get("herald_ctl")!;

		// Dispatch background job
		const bg = await heraldTool.execute(
			"bg-1",
			{ tasks: [{ name: "bg-worker", authority: "read", task: "fast work" }], background: true },
			undefined,
			undefined,
			h.ctx,
		);
		const bgSc = bg.structuredContent as { ok: boolean; runs: Array<{ runId: string }> };
		assert.equal(bgSc.ok, true);
		const runId = bgSc.runs[0]?.runId;
		assert.ok(runId);

		// Wait via herald_ctl — reserves runId in-turn
		const waited = await ctlTool.execute(
			"wait-1",
			{ action: "wait", target: "bg-worker", until: "all" },
			undefined,
			undefined,
			h.ctx,
		);
		const waitSc = waited.structuredContent as { ok: boolean; runs: Array<{ runId: string }> };
		assert.equal(waitSc.ok, true);
		assert.equal(waitSc.runs[0]?.runId, runId);

		// Simulate turn_end BEFORE toolResult has been committed into session branch:
		// reserveInTurn MUST prevent a duplicate herald:completion notification!
		const turnEndResult = await h.emit("turn_end", { outcome: "completed", entries: [], toolResults: [] });
		assert.equal(turnEndResult, undefined, "must not emit duplicate completion notification during reserved turn");
		assert.equal(h.sentMessages.length, 0);
	} finally {
		await h.cleanup();
	}
});

// ---------------------------------------------------------------------------
// 5. herald_ctl: early wakeup on blocked, reply/deny, compare (blind & panel), contract
// ---------------------------------------------------------------------------

test("herald_ctl wakes immediately on status=blocked, supports reply/deny, panel compare, and branch contract", async () => {
	let releaseBlocked!: () => void;
	const blockedGate = new Promise<void>((resolve) => {
		releaseBlocked = resolve;
	});
	let blockedStarted!: () => void;
	const blockedReady = new Promise<void>((resolve) => {
		blockedStarted = resolve;
	});

	const h = await createParentHarness(async (launch, _signal, update) => {
		if (launch.agent.name === "interactive-worker") {
			update(
				makeDetails(launch, {
					status: "blocked",
					prompt: { kind: "confirm", message: "Proceed with migration?" },
					attachCommand: "hc attach t-123",
				}),
			);
			blockedStarted();
			await blockedGate;
			return makeDetails(launch, { handback: { outcome: "done", summary: "migrated" } });
		}
		if (launch.agent.name === "needs-answer") {
			if (launch.task.includes("Decision for")) {
				return makeDetails(launch, { handback: { outcome: "done", summary: "resolved after reply" } });
			}
			return makeDetails(launch, {
				handback: {
					outcome: "blocked",
					summary: "Need decision",
					attention: { kind: "decision", question: "Use SQLite or JSON?", canContinue: false },
				},
			});
		}
		if (launch.agent.name?.startsWith("panel")) {
			const isA = launch.agent.name.endsWith("-1") || launch.task.includes("seat-a");
			return makeDetails(launch, {
				diversityDegraded: !isA,
				handback: {
					outcome: "done",
					summary: isA ? "Found race in queue" : "Looks solid",
					blockers: isA ? ["Queue lock ordering"] : undefined,
					review: {
						verdict: isA ? "changes-requested" : "pass",
						findings: isA ? [{ blocking: true, description: "Missing lock on commit" }] : [],
					},
				},
			});
		}
		return makeDetails(launch, { handback: { outcome: "done", summary: "ok" } });
	});

	try {
		const heraldTool = h.tools.get("herald")!;
		const ctlTool = h.tools.get("herald_ctl")!;

		// A. Contract mount / show / clear
		const contractPath = path.join(h.dir, "worker.md");
		await writeFile(contractPath, "Always verify invariants.\n");
		const mounted = await ctlTool.execute(
			"ctl-c1",
			{ action: "contract", contractFile: contractPath },
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal((mounted.structuredContent as { ok: boolean }).ok, true);
		const shown = await ctlTool.execute("ctl-c2", { action: "contract" }, undefined, undefined, h.ctx);
		assert.match((shown.content[0] as { text: string }).text, /worker\.md/);
		const cleared = await ctlTool.execute(
			"ctl-c3",
			{ action: "contract", contractFile: null },
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal((cleared.structuredContent as { contract: unknown }).contract, null);

		// B. Early wakeup on status === "blocked" even with until: "all"
		await heraldTool.execute(
			"blk-1",
			{
				tasks: [
					{ name: "interactive-worker", authority: "read", task: "ask user" },
					{ name: "fast-sibling", authority: "read", task: "done" },
				],
				background: true,
			},
			undefined,
			undefined,
			h.ctx,
		);
		await blockedReady;
		const woke = await ctlTool.execute(
			"wait-blk",
			{ action: "wait", target: ["interactive-worker", "fast-sibling"], until: "all" },
			undefined,
			undefined,
			h.ctx,
		);
		const wokeSc = woke.structuredContent as { ok: boolean; blocked?: boolean; runs: Array<{ name: string }> };
		assert.equal(wokeSc.ok, true);
		assert.equal(wokeSc.blocked, true);
		assert.equal(wokeSc.runs[0]?.name, "interactive-worker");
		releaseBlocked();
		await ctlTool.execute(
			"wait-done",
			{ action: "wait", target: ["interactive-worker", "fast-sibling"], until: "all" },
			undefined,
			undefined,
			h.ctx,
		);

		// C. Reply resumes settled attention prompt
		await heraldTool.execute(
			"attn-1",
			{ tasks: [{ name: "needs-answer", authority: "read", task: "check storage" }] },
			undefined,
			undefined,
			h.ctx,
		);
		const replied = await ctlTool.execute(
			"reply-1",
			{ action: "reply", target: "needs-answer", message: "Use SQLite" },
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal((replied.structuredContent as { ok: boolean }).ok, true);
		const resumedWait = await ctlTool.execute(
			"wait-resumed",
			{ action: "wait", target: "needs-answer" },
			undefined,
			undefined,
			h.ctx,
		);
		assert.match((resumedWait.content[0] as { text: string }).text, /resolved after reply/);

		// D. Compare panel read/verify reviews (normal + blind)
		await heraldTool.execute(
			"panel-1",
			{
				tasks: [
					{ name: "panel-1", group: "audit", authority: "read", review: true, task: "review seat-a" },
					{ name: "panel-2", group: "audit", authority: "read", review: true, task: "review seat-b" },
				],
			},
			undefined,
			undefined,
			h.ctx,
		);
		const compared = await ctlTool.execute(
			"cmp-1",
			{ action: "query", view: "compare", target: "panel-1" },
			undefined,
			undefined,
			h.ctx,
		);
		const cmpText = (compared.structuredContent as { comparison: string }).comparison;
		assert.match(cmpText, /Panel comparison/);
		assert.match(cmpText, /Verdict: changes-requested/);
		assert.match(cmpText, /Missing lock on commit/);
		assert.match(cmpText, /Diversity: degraded/);

		const blindCmp = await ctlTool.execute(
			"cmp-2",
			{ action: "query", view: "compare", target: "panel-1", blind: true },
			undefined,
			undefined,
			h.ctx,
		);
		const blindText = (blindCmp.structuredContent as { comparison: string }).comparison;
		assert.match(blindText, /Blind comparison/);
		assert.doesNotMatch(blindText, /panel-1|panel-2/);
	} finally {
		await h.cleanup();
	}
});

// ---------------------------------------------------------------------------
// 6. herald_space: combine + stage + deliver + status + reconcile
// ---------------------------------------------------------------------------

test("herald_space supports combine, stage, deliver, status, and reconcile with structuredContent", async () => {
	const h = await createParentHarness(
		async (launch) => {
			if (launch.agent.name === "edit-a") {
				await writeFile(path.join(launch.agent.cwd, "a.txt"), "updated-a\n");
			} else if (launch.agent.name === "edit-b") {
				await writeFile(path.join(launch.agent.cwd, "b.txt"), "updated-b\n");
			}
			return makeDetails(launch, { handback: { outcome: "done", summary: `edited ${launch.agent.name}` } });
		},
		{ gitInit: true },
	);
	try {
		const heraldTool = h.tools.get("herald")!;
		const spaceTool = h.tools.get("herald_space")!;

		// Dispatch two isolated worktree writers in one partition group
		const dispatched = await heraldTool.execute(
			"sp-1",
			{
				tasks: [
					{ name: "edit-a", group: "feat-x", authority: "write", space: "worktree", task: "edit a" },
					{ name: "edit-b", group: "feat-x", authority: "write", space: "worktree", task: "edit b" },
				],
			},
			undefined,
			undefined,
			h.ctx,
		);
		const dSc = dispatched.structuredContent as {
			ok: boolean;
			runs: Array<{ name: string; snapId?: string }>;
		};
		assert.equal(dSc.ok, true);
		const snapA = dSc.runs.find((r) => r.name === "edit-a")?.snapId;
		const snapB = dSc.runs.find((r) => r.name === "edit-b")?.snapId;
		assert.ok(snapA && SNAP_REF.test(snapA), `expected snapA, got ${snapA}`);
		assert.ok(snapB && SNAP_REF.test(snapB), `expected snapB, got ${snapB}`);

		// Combine both snaps into a single combined SnapId
		const combined = await spaceTool.execute(
			"sp-2",
			{ action: "combine", target: [snapA, snapB], group: "feat-x" },
			undefined,
			undefined,
			h.ctx,
		);
		const cSc = combined.structuredContent as { ok: boolean; snapId?: string };
		assert.equal(cSc.ok, true);
		assert.ok(cSc.snapId && SNAP_REF.test(cSc.snapId));

		// Stage combined snap for feat-x
		const staged = await spaceTool.execute(
			"sp-3",
			{ action: "stage", target: cSc.snapId, group: "feat-x" },
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal((staged.structuredContent as { ok: boolean; snapId?: string }).snapId, cSc.snapId);

		// Deliver combined snap to Main
		const delivered = await spaceTool.execute(
			"sp-4",
			{ action: "deliver", target: cSc.snapId, mode: "merge" },
			undefined,
			undefined,
			h.ctx,
		);
		const delSc = delivered.structuredContent as { ok: boolean; delivered?: boolean; opId?: string };
		assert.equal(delSc.ok, true);
		assert.equal(delSc.delivered, true);
		assert.equal(await readFile(path.join(h.repoDir, "a.txt"), "utf8"), "updated-a\n");
		assert.equal(await readFile(path.join(h.repoDir, "b.txt"), "utf8"), "updated-b\n");

		// Simulate an uncertain delivery op in deliveries-v2.sqlite and reconcile via herald_space
		const sessionDir = path.join(h.runsDir, h.session.getSessionId());
		const extraSnap = await captureSnapFromDirectory({
			sessionDir,
			parentSessionId: h.session.getSessionId(),
			originRoot: h.repoDir,
			runId: "manual-run",
			agentId: "manual-agent",
		});
		const journal = new DeliveryJournal(path.join(h.runsDir, ".writebacks"));
		const opId = "op:0123456789abcdef01234567" as const;
		journal.arm({
			opId,
			snapId: extraSnap.snapId,
			sessionId: h.session.getSessionId(),
			originRoot: h.repoDir,
			mode: "merge",
			partialSelection: false,
			changedPaths: [],
			memberStamps: {},
			planDigest: "digest-1",
			beforeDigests: {},
			expectedDigests: {},
		});
		journal.transition(opId, ["armed"], "uncertain", "simulated crash");
		journal.close();

		const statusRes = await spaceTool.execute("sp-5", { action: "status" }, undefined, undefined, h.ctx);
		const statusSc = statusRes.structuredContent as {
			ok: boolean;
			status: { uncertainOps: Array<{ opId: string }> };
		};
		assert.equal(statusSc.ok, true);
		assert.equal(statusSc.status.uncertainOps[0]?.opId, opId);

		const reconRes = await spaceTool.execute(
			"sp-6",
			{ action: "reconcile", target: opId, acceptCurrent: true },
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal((reconRes.structuredContent as { ok: boolean; opId?: string }).ok, true);
		assert.equal((reconRes.structuredContent as { opId?: string }).opId, opId);
	} finally {
		await h.cleanup();
	}
});

// ---------------------------------------------------------------------------
// 7. 8 + 1 /herald command parsing & completions
// ---------------------------------------------------------------------------

test("8+1 /herald command specs, alias routing, and completions", () => {
	assert.equal(HERALD_COMMAND_SPECS.length, 9);
	assert.deepEqual(
		HERALD_COMMAND_SPECS.map((s) => s.name),
		["run", "race", "stage", "deliver", "handoff", "agents", "config", "admin", "help"],
	);

	// Aliases resolve canonically
	assert.equal(parseHeraldCommand("best-of a,b do it", "agents").canonical, "race");
	assert.equal(parseHeraldCommand("compete a,b do it", "agents").canonical, "race");
	assert.equal(parseHeraldCommand("apply worker-1", "agents").canonical, "deliver");
	assert.equal(parseHeraldCommand("details worker-1", "agents").canonical, "agents");
	assert.equal(parseHeraldCommand("--help", "agents").canonical, "help");
	// Secondary compatibility commands remain routable
	assert.equal(parseHeraldCommand("grant w1 checks=2", "agents").canonical, "grant");
	assert.equal(parseHeraldCommand("detach list", "agents").canonical, "detach");
	assert.equal(parseHeraldCommand("recover", "agents").canonical, "recover");

	const help = formatHeraldCommandHelp();
	for (const cmd of ["run", "race", "stage", "deliver", "handoff", "agents", "config", "admin", "help"]) {
		assert.ok(help.includes(`/herald ${cmd}`), `help missing /herald ${cmd}`);
	}

	const ctx = {
		mode: "auto" as const,
		config: { profiles: {}, modelPresets: { deep: { model: "offline/mock", thinking: "high" as const } } },
		jobs: [],
		models: [{ provider: "offline", id: "mock", name: "Mock" }],
		agentNames: ["scout", "coder", "reviewer"],
	};
	const rootItems = buildHeraldCompletions("", ctx);
	assert.deepEqual(
		rootItems?.map((i) => i.label),
		["run", "race", "stage", "deliver", "handoff", "agents", "config", "admin", "help"],
	);
	const runAgents = buildHeraldCompletions("run @sc", ctx);
	assert.deepEqual(
		runAgents?.map((i) => i.label),
		["@scout"],
	);
	const adminItems = buildHeraldCompletions("admin ", ctx);
	assert.ok(adminItems?.some((i) => i.label === "grant"));
	assert.ok(adminItems?.some((i) => i.label === "detach"));
	assert.ok(adminItems?.some((i) => i.label === "recover"));
});

test("audit regressions: private export, wait default, requireReview single-snap binding, failed combine/stage block, and workspace.json on from/gitRef", async () => {
	let checkCode = 1;
	let releaseRunning: (() => void) | undefined;
	const runningGate = new Promise<void>((resolve) => {
		releaseRunning = resolve;
	});
	const observedReviewCwds: Record<string, string> = {};

	const h = await createParentHarness(
		async (launch) => {
			if (launch.agent.name === "slow-writer") {
				await runningGate;
				await writeFile(path.join(launch.agent.cwd, "a.txt"), "slow-edit\n");
				return makeDetails(launch, { output: "slow done" });
			}
			if (launch.agent.name === "w-a") {
				await writeFile(path.join(launch.agent.cwd, "a.txt"), "from-w-a\n");
				return makeDetails(launch, { output: "edited a" });
			}
			if (launch.agent.name === "w-b") {
				await writeFile(path.join(launch.agent.cwd, "b.txt"), "from-w-b\n");
				return makeDetails(launch, { output: "edited b" });
			}
			if (launch.agent.name === "from-gitref" || launch.agent.name === "from-snap") {
				await writeFile(path.join(launch.agent.cwd, "a.txt"), `${launch.agent.name}-edit\n`);
				return makeDetails(launch, { output: "edited from ref" });
			}
			if (launch.purpose === "review") {
				observedReviewCwds[launch.agent.name] = launch.agent.cwd;
				const forgedTarget = launch.task.match(/s:[0-9a-f]{24}/)?.[0];
				return makeDetails(launch, {
					output: "review passed",
					handback: {
						outcome: "done",
						summary: "review passed",
						review: {
							verdict: "pass",
							...(forgedTarget ? { reviewedRevision: forgedTarget } : {}),
						},
					},
				});
			}
			return makeDetails(launch, { output: "ok" });
		},
		{
			gitInit: true,
			exec: async () => ({
				code: checkCode,
				killed: false,
				stdout: checkCode === 0 ? "ok" : "",
				stderr: checkCode === 0 ? "" : "check failed",
			}),
		},
	);

	const exportedDirs: string[] = [];
	try {
		const heraldTool = h.tools.get("herald")!;
		const ctlTool = h.tools.get("herald_ctl")!;
		const spaceTool = h.tools.get("herald_space")!;
		const heraldCmd = h.commands.get("herald")!;

		// herald_ctl wait with no jobs fails cleanly
		const noJobsWait = await ctlTool.execute("w-empty", { action: "wait" }, undefined, undefined, h.ctx);
		assert.equal(noJobsWait.isError, true);

		// 1) Two isolated writers with checks + from/gitRef workspace.json check
		const wr = await heraldTool.execute(
			"wr-1",
			{
				tasks: [
					{
						name: "w-a",
						group: "g-audit",
						authority: "write",
						space: "worktree",
						task: "edit a",
						checks: ["run-check"],
					},
					{
						name: "w-b",
						group: "g-audit",
						authority: "write",
						space: "worktree",
						task: "edit b",
						checks: ["run-check"],
					},
				],
			},
			undefined,
			undefined,
			h.ctx,
		);
		const wRuns = (wr.structuredContent as { runs: Array<{ name: string; snapId?: string }> }).runs;
		const snapA = wRuns.find((r) => r.name === "w-a")!.snapId!;
		const snapB = wRuns.find((r) => r.name === "w-b")!.snapId!;
		assert.match(snapA, SNAP_REF);
		assert.match(snapB, SNAP_REF);

		// 2) herald_space export always allocates a fresh private mkdtemp dir outside originRoot
		const expRes = await spaceTool.execute("exp-1", { action: "export", target: snapA }, undefined, undefined, h.ctx);
		const expSc = expRes.structuredContent as { ok: boolean; destDir?: string; snapId?: string };
		assert.equal(expSc.ok, true);
		assert.ok(expSc.destDir);
		exportedDirs.push(expSc.destDir);
		assert.equal(isWithinDirectory(h.repoDir, expSc.destDir), false, "export must live outside Main");
		assert.equal(await readFile(path.join(expSc.destDir, "a.txt"), "utf8"), "from-w-a\n");

		// Direct exportSnap refuses Main path and non-empty directory
		const sessionDir = path.join(h.runsDir, h.session.getSessionId());
		await assert.rejects(
			() => exportSnap(sessionDir, snapA as `s:${string}`, path.join(h.repoDir, "sub")),
			/Main repository/,
		);
		await assert.rejects(() => exportSnap(sessionDir, snapA as `s:${string}`, expSc.destDir!), /non-empty directory/);

		// 3) combine with failing runChecks returns checksPassed: false; stage & /herald stage block it!
		checkCode = 1;
		const combFail = await spaceTool.execute(
			"comb-fail",
			{ action: "combine", target: [snapA, snapB], group: "g-audit", runChecks: true },
			undefined,
			undefined,
			h.ctx,
		);
		const cfSc = combFail.structuredContent as { ok: boolean; checksPassed?: boolean; snapId?: string };
		assert.equal(cfSc.ok, false);
		assert.equal(cfSc.checksPassed, false);
		assert.ok(cfSc.snapId && SNAP_REF.test(cfSc.snapId));

		const badStage = await spaceTool.execute(
			"stage-fail",
			{ action: "stage", target: cfSc.snapId, group: "g-audit" },
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal(badStage.isError, true);
		assert.match(String((badStage.structuredContent as { error?: string }).error), /isolated checks failed/i);

		const notifBefore = h.notifications.length;
		await heraldCmd.handler("stage g-audit", h.ctx);
		const stageNotif = h.notifications.slice(notifBefore).at(-1);
		assert.match(stageNotif?.message ?? "", /Cannot stage.*isolated checks failed/i);

		// 4) requireReview rejects unbound shared-Main review and multi-snap cross-judge, accepts single-snap review: { target }
		await heraldTool.execute(
			"rev-unbound",
			{
				tasks: [
					{
						name: "shared-forger",
						authority: "read",
						review: true,
						task: `Review ${snapA} on shared Main`,
					},
					{
						name: "cross-judge",
						authority: "read",
						review: true,
						space: { snaps: [snapA, snapB] },
						task: `Compare ${snapA} and ${snapB}`,
					},
				],
			},
			undefined,
			undefined,
			h.ctx,
		);
		const blockedDeliver = await spaceTool.execute(
			"del-blocked",
			{ action: "deliver", target: snapA, requireReview: true },
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal(blockedDeliver.isError, true);
		assert.match(String((blockedDeliver.structuredContent as { error?: string }).error), /independent passing review/i);

		// Single-snap review via review: { target: snapA } mounts snapA (NOT Main!) and passes requireReview
		const boundRev = await heraldTool.execute(
			"rev-bound",
			{
				tasks: [
					{
						name: "bound-reviewer",
						review: { target: snapA },
						task: "Review snapA cleanly",
					},
				],
			},
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal(boundRev.isError, false);
		assert.notEqual(observedReviewCwds["bound-reviewer"], h.repoDir, "review: { target } must mount snap, not Main");
		assert.equal(await readFile(path.join(observedReviewCwds["bound-reviewer"]!, "a.txt"), "utf8"), "from-w-a\n");

		const okDeliver = await spaceTool.execute(
			"del-ok",
			{ action: "deliver", target: snapA, requireReview: true },
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal((okDeliver.structuredContent as { ok: boolean }).ok, true);

		// 5) gitRef & from persist valid AgentWorkspaceRecord (workspace.json)
		const refRun = await heraldTool.execute(
			"ref-run",
			{
				tasks: [
					{ name: "from-gitref", authority: "write", space: { gitRef: "HEAD" }, task: "edit from HEAD" },
					{ name: "from-snap", authority: "write", space: { from: snapB }, task: "edit from snapB" },
				],
			},
			undefined,
			undefined,
			h.ctx,
		);
		const refRuns = (refRun.structuredContent as { ok: boolean; runs: Array<{ name: string; agentId: string }> }).runs;
		assert.equal((refRun.structuredContent as { ok: boolean }).ok, true);
		for (const r of refRuns) {
			const wsRec = await readWorkspaceRecord(path.join(sessionDir, "agents", r.agentId));
			assert.ok(wsRec, `expected persisted workspace.json for ${r.name}`);
			assert.equal(wsRec.agentId, r.agentId);
			assert.ok(wsRec.members.length >= 1);
		}

		// 6) Running job refuses discard; omitted-target herald_ctl wait waits for active unfinished job
		const bgSlow = await heraldTool.execute(
			"bg-slow",
			{
				background: true,
				tasks: [{ name: "slow-writer", authority: "write", space: "worktree", task: "slow edit" }],
			},
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal(bgSlow.isError, false);
		const discardRunning = await spaceTool.execute(
			"disc-run",
			{ action: "discard", target: "slow-writer" },
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal(discardRunning.isError, true);
		assert.match(String((discardRunning.structuredContent as { error?: string }).error), /still running/i);

		const waitPromise = ctlTool.execute("w-default", { action: "wait" }, undefined, undefined, h.ctx);
		releaseRunning?.();
		const waited = await waitPromise;
		assert.equal(waited.isError ?? false, false);
		const waitedRuns = (waited.structuredContent as { runs: Array<{ name: string; status: string }> }).runs;
		assert.equal(
			waitedRuns.some((r) => r.name === "slow-writer" && r.status === "completed"),
			true,
		);
	} finally {
		releaseRunning?.();
		for (const d of exportedDirs) await rm(d, { recursive: true, force: true }).catch(() => {});
		await h.cleanup();
	}
}, 30_000);
