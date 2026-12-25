import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type ExtensionAPI, type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { sourceRevision } from "../../src/checks.ts";
import { buildHeraldCompletions, formatHeraldCommandHelp } from "../../src/config-ui.ts";
import {
	CoreError,
	type CoreLaunch,
	type CoreTerminal,
	type DetachedCoordinatorLauncher,
	type DetachedCoordinatorLaunchInput,
	launchDetachedCoordinator,
	type RpcClient,
} from "../../src/core.ts";
import {
	DETACHED_REF,
	DETACHED_USAGE,
	DetachedJournal,
	formatDetachedRecord,
	parseDetachedArgs,
} from "../../src/detached.ts";
import { GrantJournal } from "../../src/grant.ts";
import { registerParent } from "../../src/parent.ts";
import type { Review } from "../../src/types.ts";
import { details } from "../fixtures/manager.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
const textOf = (res: { content: Array<{ type: string; text: string }> }) => res.content[0]?.text ?? "";
const snapOf = (text: string) => {
	const match = text.match(/s:[a-f0-9]{24}/);
	assert.ok(match, text);
	return match[0];
};
const detachedIdOf = (text: string) => {
	const match = text.match(/d:[a-f0-9]{24}/);
	assert.ok(match, text);
	return match[0];
};

interface PromptRecord {
	kind: "overlay" | "confirm";
	title: string;
	body: string;
}

async function createRepoEnv() {
	const dir = await realpath(await mkdtemp(path.join(tmpdir(), "herald-detached-")));
	const repo = path.join(dir, "repo");
	await mkdir(repo);
	git(repo, "init", "-q");
	git(repo, "config", "user.name", "Herald test");
	git(repo, "config", "user.email", "test@example.invalid");
	await writeFile(path.join(repo, "api"), "old");
	await writeFile(path.join(repo, "web"), "old");
	await writeFile(
		path.join(repo, "pair.mjs"),
		`import { readFileSync } from 'node:fs';
const a = readFileSync('api', 'utf8');
const b = readFileSync('web', 'utf8');
if (a !== 'old' && b !== 'old' && a !== b) {
  console.error('mismatch: api vs web');
  process.exitCode = 1;
}
`,
	);
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "initial");

	const configPath = path.join(dir, "config.json");
	await writeFile(
		configPath,
		JSON.stringify({
			mode: "auto",
			maxConcurrent: 2,
			worktree: { backend: "git" },
			profiles: {
				worker: { description: "Implementation", tools: { allow: [] } },
			},
		}),
	);

	return { dir, repo, configPath };
}

interface SessionHarnessOptions {
	dir: string;
	repo: string;
	configPath: string;
	mode?: "tui" | "print";
	sessionId?: string;
	env?: NodeJS.ProcessEnv;
	detachedLauncher?: DetachedCoordinatorLauncher;
	detachedClient?: RpcClient;
	onLaunch?: (launch: CoreLaunch) => void;
}

async function openSessionHarness(options: SessionHarnessOptions) {
	const { dir, repo, configPath } = options;
	const mode = options.mode ?? "tui";
	const session = SessionManager.create(repo, path.join(dir, "sessions"));
	if (options.sessionId) {
		const originalGetId = session.getSessionId.bind(session);
		void originalGetId;
		(session as unknown as { getSessionId: () => string }).getSessionId = () => options.sessionId!;
	}
	session.appendMessage({ role: "user", content: "Detached test session", timestamp: Date.now() });

	const lifecycleHandlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => Promise<void> | void>>();
	const tools = new Map<string, any>();
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
	const notifications: Array<{ text: string; level: string }> = [];
	const prompts: PromptRecord[] = [];
	let approveOverlay = true;
	let approveConfirm = true;

	const pi = {
		on(name: string, fn: (event: unknown, ctx: ExtensionContext) => Promise<void> | void) {
			const list = lifecycleHandlers.get(name) ?? [];
			list.push(fn);
			lifecycleHandlers.set(name, list);
		},
		events: { on: () => () => {} },
		registerTool(tool: any) {
			tools.set(tool.name, tool);
		},
		registerCommand(name: string, command: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
			commands.set(name, command);
		},
		registerShortcut() {},
		registerMessageRenderer() {},
		sendMessage() {},
		appendEntry: (name: string, data: unknown) => session.appendCustomEntry(name, data),
		getThinkingLevel: () => "off" as const,
		getAllTools: () => [],
		async exec(bin: string, args: string[], execOptions?: { cwd?: string }) {
			assert.equal(bin, "bash");
			const cwd = execOptions?.cwd;
			assert.ok(cwd && cwd !== repo);
			const r = spawnSync(bin, args, { cwd, encoding: "utf8" });
			return { code: r.status ?? 1, killed: !!r.signal, stdout: r.stdout, stderr: r.stderr, truncated: false };
		},
	} as unknown as ExtensionAPI;

	const overlayTui = { terminal: { rows: 30, columns: 100 }, requestRender() {} };
	const overlayTheme = { bold: (s: string) => s, fg: (_c: string, s: string) => s };
	const model = { provider: "offline", id: "mock", reasoning: false };

	const ctx = {
		cwd: repo,
		mode,
		hasUI: mode === "tui",
		sessionManager: session,
		model,
		modelRegistry: { find: () => model, getAvailable: () => [model] },
		isProjectTrusted: () => true,
		isIdle: () => false,
		ui: {
			notify(text: string, level = "info") {
				notifications.push({ text, level });
			},
			setStatus() {},
			setWidget() {},
			onTerminalInput: () => () => {},
			confirm: async (title: string, body: string) => {
				prompts.push({ kind: "confirm", title, body });
				return approveConfirm;
			},
			custom: async (
				factory: (
					tui: unknown,
					theme: unknown,
					kb: unknown,
					done: (value: boolean) => void,
				) => { render: (w: number) => string[]; handleInput: (data: string) => void },
				customOptions?: { blocked?: { message?: string } },
			) => {
				let resolved = false;
				let outcome = false;
				const comp = factory(overlayTui, overlayTheme, {}, (value) => {
					resolved = true;
					outcome = value;
				});
				const rendered = comp.render(100).join("\n");
				prompts.push({
					kind: "overlay",
					title: customOptions?.blocked?.message ?? "",
					body: rendered,
				});
				if (approveOverlay) {
					comp.handleInput("\x1b[C");
					comp.render(100);
					comp.handleInput("\r");
				} else {
					comp.handleInput("\x1b");
				}
				assert.equal(resolved, true);
				return outcome;
			},
		},
	} as unknown as ExtensionContext;

	await registerParent(
		pi,
		configPath,
		dir,
		async (launch) => {
			options.onLaunch?.(launch);
			if (launch.purpose === "review") {
				const reviewRevision = await sourceRevision(launch.agent.cwd);
				const review: Review = { verdict: "pass", reviewedRevision: launch.reviewTarget };
				return {
					...details(launch),
					...(reviewRevision ? { reviewRevision } : {}),
					handback: { summary: "Independent review passed.", outcome: "done", review },
				};
			}
			if (launch.task.startsWith("repair:")) {
				const value = launch.task.slice("repair:".length);
				await writeFile(path.join(launch.agent.cwd, "web"), value);
				return details(launch);
			}
			const [file, value] = launch.task.split(":");
			await writeFile(path.join(launch.agent.cwd, file), value);
			return details(launch);
		},
		{
			env: options.env ?? {},
			detachedLauncher: options.detachedLauncher,
			detachedClient: options.detachedClient,
		},
	);

	for (const handler of lifecycleHandlers.get("session_start") ?? []) await handler({}, ctx);

	const runCommand = async (args: string) => {
		const before = notifications.length;
		const cmd = commands.get("herald");
		assert.ok(cmd);
		await cmd.handler(args, ctx);
		return notifications.slice(before).at(-1);
	};

	const emitEvent = async (name: string, event: unknown) => {
		for (const handler of lifecycleHandlers.get(name) ?? []) await handler(event, ctx);
	};

	return {
		session,
		ctx,
		herald: tools.get("herald")!,
		ctl: tools.get("herald_ctl")!,
		space: tools.get("herald_space")!,
		prompts,
		notifications,
		runCommand,
		emitEvent,
		setApproveOverlay(next: boolean) {
			approveOverlay = next;
		},
		setApproveConfirm(next: boolean) {
			approveConfirm = next;
		},
		async shutdown() {
			await emitEvent("session_shutdown", {});
		},
	};
}

test("parseDetachedArgs and DetachedJournal enforce validation, token auth, single running per workId, and 0o700/0o600 perms", async () => {
	assert.deepEqual(parseDetachedArgs(""), { action: "list" });
	assert.deepEqual(parseDetachedArgs("   "), { action: "list" });
	assert.deepEqual(parseDetachedArgs("list"), { action: "list" });
	assert.deepEqual(parseDetachedArgs("status orders"), { action: "status", selector: "orders" });
	assert.deepEqual(parseDetachedArgs("status d:0123456789abcdef01234567"), {
		action: "status",
		selector: "d:0123456789abcdef01234567",
	});
	assert.deepEqual(parseDetachedArgs("stop orders"), { action: "stop", selector: "orders" });
	assert.deepEqual(parseDetachedArgs("adopt d:0123456789abcdef01234567"), {
		action: "adopt",
		selector: "d:0123456789abcdef01234567",
	});
	assert.deepEqual(parseDetachedArgs("orders Implement API and run tests"), {
		action: "start",
		workId: "orders",
		task: "Implement API and run tests",
	});

	for (const bad of [
		"list extra",
		"status",
		"status a b",
		"stop",
		"adopt",
		"orders",
		"orders   ",
		"status --bad",
		"d:0123456789abcdef01234567 do work",
	]) {
		assert.throws(() => parseDetachedArgs(bad), new RegExp(DETACHED_USAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	}

	const root = await realpath(await mkdtemp(path.join(tmpdir(), "herald-detached-journal-")));
	try {
		const journal = new DetachedJournal(path.join(root, "parent-1"));
		const runnerId = randomUUID();
		const { record, token } = journal.create({
			workId: "orders",
			origin: "/repo",
			sourceParentId: "parent-1",
			runnerParentId: runnerId,
			grantId: "g:0123456789abcdef01234567",
			coreId: "core-1",
			socket: "/tmp/hc.sock",
			terminalId: "t1",
			createdMs: 1234,
			provider: "offline",
			model: "mock",
			thinking: "off",
			task: "Complete orders feature",
		});

		assert.match(record.id, DETACHED_REF);
		assert.equal(record.status, "running");
		assert.deepEqual(record.adoptedBy, []);
		assert.match(formatDetachedRecord(record), /Detached d:[a-f0-9]{24} · work orders · running · terminal t1/);

		const detachedDir = path.join(root, ".detached");
		const dbPath = path.join(detachedDir, "ledger.sqlite");
		assert.equal((await lstat(detachedDir)).mode & 0o777, 0o700);
		assert.equal((await lstat(dbPath)).mode & 0o777, 0o600);

		assert.equal(journal.authenticate(record.id, token, runnerId, "/repo")?.id, record.id);
		assert.equal(journal.authenticate(record.id, "wrong-token", runnerId, "/repo"), undefined);
		assert.equal(journal.authenticate(record.id, token, randomUUID(), "/repo"), undefined);
		assert.equal(journal.authenticate(record.id, token, runnerId, "/other"), undefined);

		assert.throws(
			() =>
				journal.create({
					workId: "orders",
					origin: "/repo",
					sourceParentId: "parent-1",
					runnerParentId: randomUUID(),
					grantId: "g:0123456789abcdef01234567",
					coreId: "core-1",
					socket: "/tmp/hc.sock",
					terminalId: "t2",
					createdMs: 1235,
					provider: "offline",
					model: "mock",
					thinking: "off",
					task: "Second concurrent attempt",
				}),
			/already running/,
		);

		const finished = journal.finish(record.id, "completed", "v:aaaaaaaaaaaaaaaaaaaaaaaa", "All checks passed.");
		assert.equal(finished?.status, "completed");
		assert.equal(finished?.latestRevision, "v:aaaaaaaaaaaaaaaaaaaaaaaa");
		assert.equal(journal.authenticate(record.id, token, runnerId, "/repo"), undefined);

		const stillCompleted = journal.finish(record.id, "failed", undefined, "Should not overwrite");
		assert.equal(stillCompleted?.status, "completed");

		const adoptedOnce = journal.markAdopted(record.id, "session-b");
		assert.deepEqual(adoptedOnce.adoptedBy, ["session-b"]);
		const adoptedTwice = journal.markAdopted(record.id, "session-b");
		assert.deepEqual(adoptedTwice.adoptedBy, ["session-b"]);

		assert.equal(journal.find("/repo", record.id)?.id, record.id);
		assert.equal(journal.find("/repo", "orders")?.id, record.id);
		assert.equal(journal.list("/repo").length, 1);
		assert.equal(journal.list("/other").length, 0);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("/herald detach requires active grant + confirmation, transfers remaining quota, revokes source grant, and sets outlive_parent + no_parent", async () => {
	const env = await createRepoEnv();
	const runCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
	const mockClient = {
		socket: "/tmp/mock-hc.sock",
		identity: async () => "core-test-1",
		async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
			runCalls.push({ method, params });
			if (method === "terminal.run") {
				return {
					address: "t42",
					state: "live",
					parent: null,
					labels: (params.labels ?? {}) as Record<string, string>,
					created_ms: 9999,
					cwd: String(params.cwd ?? ""),
					keep: false,
					status: null,
					exit_code: null,
					reason: null,
				} as T;
			}
			throw new CoreError("not_found", "not found");
		},
	};

	const h = await openSessionHarness({
		...env,
		detachedClient: mockClient,
	});
	try {
		const noGrant = await h.runCommand("detach orders Finish feature");
		assert.equal(noGrant?.level, "error");
		assert.match(noGrant?.text ?? "", /Issue a bounded grant first/);

		h.setApproveOverlay(true);
		await h.runCommand('grant orders --check "node pair.mjs" checks=3 repairs=2 reviews=1 usd=8');
		h.prompts.length = 0;

		h.setApproveOverlay(false);
		const declined = await h.runCommand("detach orders Finish feature");
		assert.equal(declined?.text, "Cancelled. No detached work started.");
		assert.equal(h.prompts.length, 1);
		assert.equal(h.prompts[0]?.title, "Start detached background work?");
		assert.match(h.prompts[0]?.body ?? "", /Continues in herdr-core after Pi closes under the active grant/);
		assert.equal(runCalls.length, 0);

		const grantStillActive = await h.runCommand("grant status orders");
		assert.match(grantStillActive?.text ?? "", /active/);

		h.setApproveOverlay(true);
		const started = await h.runCommand("detach orders Finish feature");
		assert.match(started?.text ?? "", /^Started detached work d:[a-f0-9]{24} for orders in terminal t42\.$/);

		const terminalRun = runCalls.find((c) => c.method === "terminal.run");
		assert.ok(terminalRun, "expected terminal.run RPC");
		assert.equal(terminalRun.params.outlive_parent, true);
		assert.equal(terminalRun.params.no_parent, true);
		const envPassed = terminalRun.params.env as Record<string, string>;
		assert.match(envPassed.PI_HERALD_DETACHED_ID ?? "", DETACHED_REF);
		assert.ok((envPassed.PI_HERALD_DETACHED_TOKEN ?? "").length >= 32);
		const labelsPassed = terminalRun.params.labels as Record<string, string>;
		assert.equal(labelsPassed["herald.detached"], envPassed.PI_HERALD_DETACHED_ID);
		assert.equal(labelsPassed["herald.work"], "orders");

		const sourceGrantStatus = await h.runCommand("grant status orders");
		assert.match(sourceGrantStatus?.text ?? "", /revoked/);
		const detachedJournal = new DetachedJournal(path.join(env.dir, "probe"));
		const record = detachedJournal.find(env.repo, "orders");
		assert.ok(record);
		const grants = new GrantJournal(path.join(env.dir, "probe"));
		const runnerGrant = grants.active(record.runnerParentId, env.repo, "orders");
		assert.ok(runnerGrant);
		assert.equal(runnerGrant.id, record.grantId);
		assert.equal(runnerGrant.maxChecks, 3);
		assert.equal(runnerGrant.maxRepairs, 2);
		assert.equal(runnerGrant.maxReviews, 1);
		assert.equal(runnerGrant.maxUsd, 8);
		assert.deepEqual(runnerGrant.commands, ["node pair.mjs"]);

		assert.match(formatHeraldCommandHelp(), /\/herald admin <.*detach.*>/);
		const completionCtx = {
			mode: "lead" as const,
			config: { profiles: {} },
			jobs: [
				{
					id: "r1",
					ready: true,
					resumable: true,
					entry: { task: "t", status: "completed" as const, workId: "orders" },
				},
			],
			models: [],
		};
		assert.equal(buildHeraldCompletions("admin det", completionCtx)?.[0]?.value, "admin detach ");
		assert.deepEqual(
			buildHeraldCompletions("admin detach ", completionCtx)?.map((item) => item.label),
			["start", "list", "status", "stop", "adopt"],
		);
	} finally {
		await h.shutdown();
		await rm(env.dir, { recursive: true, force: true });
	}
});

test("full cross-session lifecycle: Session A detaches and closes -> Runner R executes, composes, repairs, checks, reviews -> Session B adopts, previews, and lands in Main", async () => {
	const env = await createRepoEnv();
	let capturedLaunch: DetachedCoordinatorLaunchInput | undefined;
	const childLaunches: CoreLaunch[] = [];

	const sessionA = await openSessionHarness({
		...env,
		detachedLauncher: async (input) => {
			capturedLaunch = input;
			return {
				coreId: "core-1",
				socket: "/tmp/hc.sock",
				terminalId: "t100",
				createdMs: 5000,
			};
		},
	});
	let detachedId: string;
	try {
		sessionA.setApproveOverlay(true);
		await sessionA.runCommand('grant orders --check "node pair.mjs" checks=3 repairs=1 reviews=1 usd=10');
		const started = await sessionA.runCommand("detach orders Coordinate api + web and verify");
		assert.ok(started);
		detachedId = detachedIdOf(started.text);
		assert.ok(capturedLaunch);
		assert.equal(capturedLaunch.detachedId, detachedId);
	} finally {
		await sessionA.shutdown();
	}

	const sessionR = await openSessionHarness({
		...env,
		mode: "print",
		sessionId: capturedLaunch!.runnerParentId,
		env: {
			PI_HERALD_DETACHED_ID: capturedLaunch!.detachedId,
			PI_HERALD_DETACHED_TOKEN: capturedLaunch!.token,
		},
		onLaunch: (launch) => childLaunches.push(launch),
	});
	let runnerFinalRef: string;
	try {
		const sections: Record<string, string> = {};
		await sessionR.emitEvent("before_agent_start", {
			systemPromptOptions: { sections, selectedTools: [] },
		});
		assert.match(sections.herald_policy ?? "", /^Mode: lead\./);
		assert.match(sections.herald_detached ?? "", new RegExp(detachedId!));
		assert.match(sections.herald_detached ?? "", /Never call deliver to modify Main/);

		const dispatched = await sessionR.herald.execute(
			"dispatch-writers",
			{
				tasks: [
					{ name: "api", group: "orders", space: "worktree", task: "api:nextCursor", checks: ["node pair.mjs"] },
					{ name: "web", group: "orders", space: "worktree", task: "web:cursor", checks: ["node pair.mjs"] },
				],
			},
			undefined,
			undefined,
			sessionR.ctx,
		);
		assert.equal(childLaunches.length, 2);
		assert.equal(
			childLaunches.every((l) => l.outliveParent === true),
			true,
		);

		const writerRuns = (dispatched.structuredContent as { runs: Array<{ name: string; snapId?: string }> }).runs;
		const apiRef = writerRuns.find((r) => r.name === "api")!.snapId!;
		const webRef = writerRuns.find((r) => r.name === "web")!.snapId!;
		const combinedRes = await sessionR.space.execute(
			"combine",
			{ action: "combine", target: [apiRef, webRef], group: "orders" },
			undefined,
			undefined,
			sessionR.ctx,
		);
		const combined = (combinedRes.structuredContent as { snapId?: string }).snapId!;
		assert.match(combined, /^s:[a-f0-9]{24}$/);

		const failCheck = textOf(
			await sessionR.space.execute("chk-1", { action: "check", target: combined }, undefined, undefined, sessionR.ctx),
		);
		assert.match(failCheck, /failed/i);

		const repairRes = await sessionR.herald.execute(
			"repair-1",
			{
				tasks: [
					{
						name: "fix-web",
						from: combined,
						task: "repair:nextCursor",
						scope: { access: "write", paths: ["web"] },
					},
				],
			},
			undefined,
			undefined,
			sessionR.ctx,
		);
		runnerFinalRef = snapOf(textOf(repairRes));

		const passCheck = textOf(
			await sessionR.space.execute(
				"chk-2",
				{ action: "check", target: runnerFinalRef },
				undefined,
				undefined,
				sessionR.ctx,
			),
		);
		assert.match(passCheck, /passed/i);

		const reviewRes = await sessionR.herald.execute(
			"rev-1",
			{
				tasks: [
					{
						name: "audit",
						authority: "read",
						review: true,
						from: runnerFinalRef,
						task: "Review repaired orders integration.",
					},
				],
			},
			undefined,
			undefined,
			sessionR.ctx,
		);
		assert.match(textOf(reviewRes), /pass/i);
		assert.equal(sessionR.prompts.length, 0, "detached runner must never open interactive confirmation prompts");

		const stageOk = await sessionR.space.execute(
			"stage-ok",
			{ action: "stage", target: runnerFinalRef, group: "orders" },
			undefined,
			undefined,
			sessionR.ctx,
		);
		assert.equal((stageOk.structuredContent as { ok: boolean }).ok, true);

		const blockedDeliver = await sessionR.space.execute(
			"deliver-blocked",
			{ action: "deliver", target: runnerFinalRef },
			undefined,
			undefined,
			sessionR.ctx,
		);
		assert.equal((blockedDeliver.structuredContent as { ok: boolean }).ok, false);
		assert.match(textOf(blockedDeliver), /Detached background runs cannot deliver to Main/);

		await sessionR.emitEvent("agent_settled", { aborted: false });
		const journal = new DetachedJournal(path.join(env.dir, "probe"));
		const settledRecord = journal.find(env.repo, detachedId!);
		assert.equal(settledRecord?.status, "completed");
		assert.equal(settledRecord?.latestRevision, runnerFinalRef);

		assert.equal(await readFile(path.join(env.repo, "api"), "utf8"), "old");
		assert.equal(await readFile(path.join(env.repo, "web"), "utf8"), "old");
	} finally {
		await sessionR.shutdown();
	}

	const sessionB = await openSessionHarness({
		...env,
	});
	try {
		const recovered = await sessionB.runCommand("recover");
		assert.match(recovered?.text ?? "", new RegExp(detachedId!));

		const listed = await sessionB.runCommand("detach list");
		assert.match(listed?.text ?? "", new RegExp(`${detachedId!}.*work orders.*completed`));

		const adopted = await sessionB.runCommand("detach adopt orders");
		assert.ok(adopted);
		assert.match(adopted.text, new RegExp(`Adopted ${detachedId!}`));
		const adoptedRef = snapOf(adopted.text);

		const adoptedAgain = await sessionB.runCommand("detach adopt orders");
		assert.match(adoptedAgain?.text ?? "", new RegExp(`Already adopted ${detachedId!} into this session`));

		sessionB.setApproveOverlay(true);
		const deliveredOut = await sessionB.runCommand(`deliver ${adoptedRef}`);
		assert.match(deliveredOut?.text ?? "", /Delivered s:[a-f0-9]{24}/i);
		assert.match(sessionB.prompts.at(-1)?.title ?? "", /Deliver s:[a-f0-9]{24} to Main\?/);

		assert.equal(await readFile(path.join(env.repo, "api"), "utf8"), "nextCursor");
		assert.equal(await readFile(path.join(env.repo, "web"), "utf8"), "nextCursor");
	} finally {
		await sessionB.shutdown();
		await rm(env.dir, { recursive: true, force: true });
	}
}, 40000);

test("detached mode fails cleanly on grant exhaustion without hanging, and /herald detach stop kills coordinator + child terminals and revokes grant", async () => {
	const env = await createRepoEnv();
	let capturedLaunch: DetachedCoordinatorLaunchInput | undefined;
	const killedTerminals: string[] = [];
	let coordTerminalState: "live" | "finished" = "live";

	const mockClient: RpcClient = {
		socket: "/tmp/mock-stop.sock",
		async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
			if (method === "terminal.get") {
				return {
					address: String(params.terminal),
					state: coordTerminalState,
					parent: null,
					labels: {
						"herald.detached": capturedLaunch?.detachedId ?? "",
						"herald.work": "orders",
						"herald.session": capturedLaunch?.runnerParentId ?? "",
					},
					created_ms: 7000,
					cwd: env.repo,
					keep: false,
					status: null,
					exit_code: coordTerminalState === "finished" ? 0 : null,
					reason: coordTerminalState === "finished" ? "exited" : null,
				} as T;
			}
			if (method === "terminal.list") {
				return {
					terminals: [
						{
							address: "t200",
							state: coordTerminalState,
							parent: null,
							labels: { "herald.session": capturedLaunch?.runnerParentId ?? "" },
							created_ms: 7000,
							cwd: env.repo,
							keep: false,
							status: null,
							exit_code: null,
							reason: null,
						},
						{
							address: "t201",
							state: "live",
							parent: null,
							labels: { "herald.session": capturedLaunch?.runnerParentId ?? "" },
							created_ms: 7001,
							cwd: env.repo,
							keep: false,
							status: null,
							exit_code: null,
							reason: null,
						},
					] satisfies CoreTerminal[],
				} as T;
			}
			if (method === "terminal.kill") {
				killedTerminals.push(String(params.terminal));
				if (params.terminal === "t200") coordTerminalState = "finished";
				return {
					address: String(params.terminal),
					state: "finished",
					parent: null,
					labels: {},
					created_ms: 7000,
					cwd: env.repo,
					keep: false,
					status: null,
					exit_code: -1,
					reason: "killed",
				} as T;
			}
			throw new CoreError("not_found", "unknown");
		},
	};

	const sessionA = await openSessionHarness({
		...env,
		detachedClient: mockClient,
		detachedLauncher: async (input) => {
			capturedLaunch = input;
			return {
				coreId: "core-stop",
				socket: "/tmp/mock-stop.sock",
				terminalId: "t200",
				createdMs: 7000,
			};
		},
	});

	let sessionR: Awaited<ReturnType<typeof openSessionHarness>> | undefined;
	try {
		sessionA.setApproveOverlay(true);
		await sessionA.runCommand('grant orders --check "node pair.mjs" checks=1 repairs=0 reviews=0');
		const started = await sessionA.runCommand("detach orders Tight quota run");
		assert.ok(started);
		const detachedId = detachedIdOf(started.text);

		const adoptWhileRunning = await sessionA.runCommand(`detach adopt ${detachedId}`);
		assert.equal(adoptWhileRunning?.level, "error");
		assert.match(adoptWhileRunning?.text ?? "", /still running/);

		sessionR = await openSessionHarness({
			...env,
			mode: "print",
			sessionId: capturedLaunch!.runnerParentId,
			env: {
				PI_HERALD_DETACHED_ID: capturedLaunch!.detachedId,
				PI_HERALD_DETACHED_TOKEN: capturedLaunch!.token,
			},
		});

		const w1 = await sessionR.herald.execute(
			"w1",
			{
				tasks: [{ name: "api", group: "orders", space: "worktree", task: "api:nextCursor", checks: ["node pair.mjs"] }],
			},
			undefined,
			undefined,
			sessionR.ctx,
		);
		const apiRef = (w1.structuredContent as { runs: Array<{ snapId?: string }> }).runs[0]!.snapId!;

		const firstCheck = textOf(
			await sessionR.space.execute("c1", { action: "check", target: apiRef }, undefined, undefined, sessionR.ctx),
		);
		assert.match(firstCheck, /passed/i);

		const secondCheck = await sessionR.space.execute(
			"c2",
			{ action: "check", target: apiRef },
			undefined,
			undefined,
			sessionR.ctx,
		);
		assert.equal((secondCheck.structuredContent as { ok: boolean }).ok, false);
		assert.match(textOf(secondCheck), /Detached grant allowance exhausted/);

		const exhaustedReview = await sessionR.herald.execute(
			"rev-exhausted",
			{ tasks: [{ name: "audit", authority: "read", review: true, from: apiRef, task: "Try review" }] },
			undefined,
			undefined,
			sessionR.ctx,
		);
		assert.match(textOf(exhaustedReview), /Detached grant allowance exhausted/);
		assert.equal(sessionR.prompts.length, 0);

		const stopped = await sessionA.runCommand("detach stop orders");
		assert.equal(stopped?.text, `Stopped detached work ${detachedId} for orders.`);
		assert.deepEqual(killedTerminals, ["t200", "t201"]);

		const grants = new GrantJournal(path.join(env.dir, "probe"));
		assert.equal(grants.active(capturedLaunch!.runnerParentId, env.repo, "orders"), undefined);

		const journal = new DetachedJournal(path.join(env.dir, "probe"));
		assert.equal(journal.find(env.repo, detachedId)?.status, "stopped");
	} finally {
		await sessionR?.shutdown();
		await sessionA.shutdown();
		await rm(env.dir, { recursive: true, force: true });
	}
}, 30000);

test("launchDetachedCoordinator writes 0o600 task file and invokes terminal.run with outlive_parent, no_parent, and detached labels", async () => {
	const dir = await realpath(await mkdtemp(path.join(tmpdir(), "herald-detached-launch-")));
	try {
		const runnerDir = path.join(dir, "runner-1");
		const runnerParentId = randomUUID();
		let capturedParams: Record<string, unknown> | undefined;
		const client = {
			socket: "/tmp/hc-launch.sock",
			identity: async () => "core-xyz",
			async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
				assert.equal(method, "terminal.run");
				capturedParams = params;
				return {
					address: "t9",
					state: "live",
					parent: null,
					labels: (params.labels ?? {}) as Record<string, string>,
					created_ms: 4242,
					cwd: String(params.cwd),
					keep: false,
					status: null,
					exit_code: null,
					reason: null,
				} as T;
			},
		};
		const result = await launchDetachedCoordinator({
			detachedId: "d:0123456789abcdef01234567",
			token: "secret-launch-token-value",
			runnerParentId,
			runnerDir,
			workId: "orders",
			origin: dir,
			task: "Run full orders pipeline",
			selection: { provider: "offline", model: "mock", thinking: "low" },
			extensionPath: "/ext/index.ts",
			configPath: "/cfg/config.json",
			client,
			host: { invocation: ["pi"], agentDir: "/agent" },
		});
		assert.deepEqual(result, {
			coreId: "core-xyz",
			socket: "/tmp/hc-launch.sock",
			terminalId: "t9",
			createdMs: 4242,
		});
		assert.ok(capturedParams);
		assert.equal(capturedParams.no_parent, true);
		assert.equal(capturedParams.outlive_parent, true);
		assert.deepEqual(capturedParams.labels, {
			"herald.detached": "d:0123456789abcdef01234567",
			"herald.work": "orders",
			"herald.session": runnerParentId,
		});
		const taskFile = path.join(runnerDir, "detached-task.md");
		assert.equal((await lstat(taskFile)).mode & 0o777, 0o600);
		assert.match(await readFile(taskFile, "utf8"), /Run full orders pipeline/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("detached coordinator auto-saves a single ready worktree on settlement, and status reconciles finished terminals", async () => {
	const env = await createRepoEnv();
	let capturedLaunch: DetachedCoordinatorLaunchInput | undefined;
	let terminalState: "live" | "finished" = "live";

	const mockClient: RpcClient = {
		socket: "/tmp/mock-recon.sock",
		async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
			if (method === "terminal.get") {
				return {
					address: String(params.terminal),
					state: terminalState,
					parent: null,
					labels: {
						"herald.detached": capturedLaunch?.detachedId ?? "",
						"herald.work": "solo-wt",
						"herald.session": capturedLaunch?.runnerParentId ?? "",
					},
					created_ms: 8100,
					cwd: env.repo,
					keep: false,
					status: null,
					exit_code: terminalState === "finished" ? 0 : null,
					reason: terminalState === "finished" ? "exited" : null,
				} as T;
			}
			throw new CoreError("not_found", "unknown");
		},
	};

	const sessionA = await openSessionHarness({
		...env,
		detachedClient: mockClient,
		detachedLauncher: async (input) => {
			capturedLaunch = input;
			return {
				coreId: "core-recon",
				socket: "/tmp/mock-recon.sock",
				terminalId: "t300",
				createdMs: 8100,
			};
		},
	});
	let detachedId: string;
	try {
		sessionA.setApproveOverlay(true);
		await sessionA.runCommand('grant solo-wt --check "node pair.mjs" checks=1 repairs=0 reviews=0');
		const started = await sessionA.runCommand("detach solo-wt Single worktree change");
		assert.ok(started);
		detachedId = detachedIdOf(started.text);
	} finally {
		await sessionA.shutdown();
	}

	const sessionR = await openSessionHarness({
		...env,
		mode: "print",
		sessionId: capturedLaunch!.runnerParentId,
		env: {
			PI_HERALD_DETACHED_ID: capturedLaunch!.detachedId,
			PI_HERALD_DETACHED_TOKEN: capturedLaunch!.token,
		},
	});
	try {
		await sessionR.herald.execute(
			"single-wt",
			{
				tasks: [{ name: "api", workId: "solo-wt", workspace: "worktree", task: "api:autoSaved" }],
			},
			undefined,
			undefined,
			sessionR.ctx,
		);
		await sessionR.emitEvent("agent_settled", { aborted: false });
	} finally {
		await sessionR.shutdown();
	}

	const journal = new DetachedJournal(path.join(env.dir, "probe"));
	const settled = journal.find(env.repo, detachedId!);
	assert.equal(settled?.status, "completed");
	assert.match(settled?.latestRevision ?? "", /^s:[a-f0-9]{24}$/);

	const { record: crashed } = journal.create({
		workId: "solo-wt",
		origin: env.repo,
		sourceParentId: "parent-old",
		runnerParentId: capturedLaunch!.runnerParentId,
		grantId: "g:111111111111111111111111",
		coreId: "core-recon",
		socket: "/tmp/mock-recon.sock",
		terminalId: "t300",
		createdMs: 8100,
		provider: "offline",
		model: "mock",
		thinking: "off",
		task: "Reconcile finished terminal",
	});
	capturedLaunch = { ...capturedLaunch!, detachedId: crashed.id };
	terminalState = "finished";

	const sessionB = await openSessionHarness({
		...env,
		detachedClient: mockClient,
	});
	try {
		const statusOut = await sessionB.runCommand(`detach status ${crashed.id}`);
		assert.match(statusOut?.text ?? "", /completed/);
		assert.match(statusOut?.text ?? "", new RegExp(settled!.latestRevision!));
	} finally {
		await sessionB.shutdown();
		await rm(env.dir, { recursive: true, force: true });
	}
}, 30000);

test("/herald detach stop on a mismatched socket revokes grant, keeps status running, and warns user", async () => {
	const env = await createRepoEnv();
	let capturedLaunch: DetachedCoordinatorLaunchInput | undefined;
	const mismatchedCalls: Array<{ method: string; params: Record<string, unknown> }> = [];

	const sessionA = await openSessionHarness({
		...env,
		detachedLauncher: async (input) => {
			capturedLaunch = input;
			return {
				coreId: "core-origin",
				socket: "/tmp/original-hc.sock",
				terminalId: "t500",
				createdMs: 9100,
			};
		},
	});
	let detachedId: string;
	try {
		sessionA.setApproveOverlay(true);
		await sessionA.runCommand('grant orders --check "node pair.mjs" checks=2 repairs=1 reviews=1');
		const started = await sessionA.runCommand("detach orders Run on original socket");
		assert.ok(started);
		detachedId = detachedIdOf(started.text);
		assert.ok(capturedLaunch);
	} finally {
		await sessionA.shutdown();
	}

	const mismatchedClient: RpcClient = {
		socket: "/tmp/different-hc.sock",
		async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
			mismatchedCalls.push({ method, params });
			throw new CoreError("not_found", "wrong socket");
		},
	};

	const sessionB = await openSessionHarness({
		...env,
		detachedClient: mismatchedClient,
	});
	try {
		const stopped = await sessionB.runCommand("detach stop orders");
		assert.match(
			stopped?.text ?? "",
			new RegExp(`Revoked grant for ${detachedId!}, but could not confirm coordinator terminal exit \\(t500\\)\\.`),
		);
		assert.deepEqual(mismatchedCalls, []);

		const grants = new GrantJournal(path.join(env.dir, "probe"));
		assert.equal(grants.active(capturedLaunch!.runnerParentId, env.repo, "orders"), undefined);

		const journal = new DetachedJournal(path.join(env.dir, "probe"));
		assert.equal(journal.find(env.repo, detachedId!)?.status, "running");

		const adoptBlocked = await sessionB.runCommand(`detach adopt ${detachedId!}`);
		assert.equal(adoptBlocked?.level, "error");
		assert.match(adoptBlocked?.text ?? "", /still running/);
	} finally {
		await sessionB.shutdown();
		await rm(env.dir, { recursive: true, force: true });
	}
}, 30000);

test("detached runner forces group === detachedMode.workId and forbids authority: write with space: shared", async () => {
	const env = await createRepoEnv();
	let capturedLaunch: DetachedCoordinatorLaunchInput | undefined;
	const sessionA = await openSessionHarness({
		...env,
		detachedLauncher: async (input) => {
			capturedLaunch = input;
			return { coreId: "core-1", socket: "/tmp/hc.sock", terminalId: "t600", createdMs: 6000 };
		},
	});
	try {
		sessionA.setApproveOverlay(true);
		await sessionA.runCommand('grant orders --check "node pair.mjs" checks=2 repairs=1 reviews=1 usd=10');
		await sessionA.runCommand("detach orders Enforce detached write protection");
		assert.ok(capturedLaunch);
	} finally {
		await sessionA.shutdown();
	}

	const sessionR = await openSessionHarness({
		...env,
		mode: "print",
		sessionId: capturedLaunch!.runnerParentId,
		env: {
			PI_HERALD_DETACHED_ID: capturedLaunch!.detachedId,
			PI_HERALD_DETACHED_TOKEN: capturedLaunch!.token,
		},
	});
	try {
		// 1) Shared-Main write (explicit or default) MUST be rejected
		const sharedWrite = await sessionR.herald.execute(
			"det-shared-1",
			{ tasks: [{ name: "bad-main", authority: "write", space: "shared", task: "api:hijack" }] },
			undefined,
			undefined,
			sessionR.ctx,
		);
		assert.equal(sharedWrite.isError, true);
		assert.match(textOf(sharedWrite), /Detached mode forbids authority: "write" with space: "shared"/);

		const defaultWrite = await sessionR.herald.execute(
			"det-shared-2",
			{ tasks: [{ name: "bad-default", task: "api:hijack" }] },
			undefined,
			undefined,
			sessionR.ctx,
		);
		assert.equal(defaultWrite.isError, true);
		assert.match(textOf(defaultWrite), /Detached mode forbids authority: "write" with space: "shared"/);

		// 2) Mismatched group MUST be rejected
		const wrongGroup = await sessionR.herald.execute(
			"det-wrong-group",
			{ tasks: [{ name: "wrong-g", group: "other", authority: "write", space: "worktree", task: "api:hijack" }] },
			undefined,
			undefined,
			sessionR.ctx,
		);
		assert.equal(wrongGroup.isError, true);
		assert.match(textOf(wrongGroup), /Detached mode requires group "orders"/);

		// 3) Ungrouped isolated worktree writer is forced into group "orders" and never mutates Main
		const isolatedOk = await sessionR.herald.execute(
			"det-iso-ok",
			{ tasks: [{ name: "forced-group", authority: "write", space: "worktree", task: "api:nextCursor" }] },
			undefined,
			undefined,
			sessionR.ctx,
		);
		assert.equal(isolatedOk.isError, false, textOf(isolatedOk));
		const sc = isolatedOk.structuredContent as {
			ok: boolean;
			group?: string;
			runs: Array<{ snapId?: string }>;
		};
		assert.equal(sc.ok, true);
		assert.equal(sc.group, "orders");
		assert.match(sc.runs[0]?.snapId ?? "", /^s:[a-f0-9]{24}$/);
		assert.equal(await readFile(path.join(env.repo, "api"), "utf8"), "old");
	} finally {
		await sessionR.shutdown();
		await rm(env.dir, { recursive: true, force: true });
	}
}, 30000);
