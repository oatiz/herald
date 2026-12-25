import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type ExtensionAPI, type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { sourceRevision } from "../../src/checks.ts";
import { buildHeraldCompletions, formatHeraldCommandHelp } from "../../src/config-ui.ts";
import { formatGrant, GRANT_REF, GRANT_USAGE, GrantJournal, parseGrantArgs } from "../../src/grant.ts";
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

interface PromptRecord {
	kind: "overlay" | "confirm";
	title: string;
	body: string;
}

async function createGrantHarness(options: { costPerRunUsd?: number } = {}) {
	const dir = await realpath(await mkdtemp(path.join(tmpdir(), "herald-grant-")));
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
			mode: "lead",
			maxConcurrent: 2,
			worktree: { backend: "git" },
			profiles: {
				worker: { description: "Implementation", tools: { allow: [] } },
			},
		}),
	);

	const session = SessionManager.create(repo, path.join(dir, "sessions"));
	session.appendMessage({ role: "user", content: "Grant harness", timestamp: Date.now() });

	const lifecycleHandlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => Promise<void> | void>>();
	const eventHandlers = new Map<string, Array<(payload: unknown) => void>>();
	const tools = new Map<string, any>();
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
	const execCalls: Array<{ cmd: string; cwd: string }> = [];
	const notifications: Array<{ text: string; level: string }> = [];

	const pi = {
		on(name: string, fn: (event: unknown, ctx: ExtensionContext) => Promise<void> | void) {
			const list = lifecycleHandlers.get(name) ?? [];
			list.push(fn);
			lifecycleHandlers.set(name, list);
		},
		events: {
			on(name: string, fn: (payload: unknown) => void) {
				const list = eventHandlers.get(name) ?? [];
				list.push(fn);
				eventHandlers.set(name, list);
				return () => {
					eventHandlers.set(
						name,
						(eventHandlers.get(name) ?? []).filter((candidate) => candidate !== fn),
					);
				};
			},
		},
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
		getThinkingLevel: () => "off",
		getAllTools: () => [],
		async exec(bin: string, args: string[], execOptions?: { cwd?: string }) {
			assert.equal(bin, "bash");
			const cwd = execOptions?.cwd;
			assert.ok(cwd && cwd !== repo);
			execCalls.push({ cmd: args[1] ?? "", cwd });
			const r = spawnSync(bin, args, { cwd, encoding: "utf8" });
			return { code: r.status ?? 1, killed: !!r.signal, stdout: r.stdout, stderr: r.stderr, truncated: false };
		},
	} as unknown as ExtensionAPI;

	const prompts: PromptRecord[] = [];
	let approveOverlay = true;
	let approveConfirm = true;
	const overlayTui = { terminal: { rows: 30, columns: 100 }, requestRender() {} };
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

	let costPerRunUsd = options.costPerRunUsd;

	await registerParent(pi, configPath, dir, async (launch) => {
		const usage =
			costPerRunUsd !== undefined
				? {
						input: 100,
						output: 50,
						cacheRead: 0,
						cacheWrite: 0,
						estimatedCostUsd: costPerRunUsd,
						settled: true,
					}
				: undefined;
		if (launch.purpose === "review") {
			const reviewRevision = await sourceRevision(launch.agent.cwd);
			const review: Review = { verdict: "pass" };
			return {
				...details(launch),
				...(usage ? { usage } : {}),
				...(reviewRevision ? { reviewRevision } : {}),
				handback: { summary: "Independent review passed.", outcome: "done", review },
			};
		}
		if (launch.task.startsWith("repair:")) {
			const value = launch.task.slice("repair:".length);
			await writeFile(path.join(launch.agent.cwd, "web"), value);
			return { ...details(launch), ...(usage ? { usage } : {}) };
		}
		const [file, value] = launch.task.split(":");
		await writeFile(path.join(launch.agent.cwd, file), value);
		return { ...details(launch), ...(usage ? { usage } : {}) };
	});

	for (const handler of lifecycleHandlers.get("session_start") ?? []) await handler({}, ctx);

	const runCommand = async (args: string) => {
		const before = notifications.length;
		const cmd = commands.get("herald");
		assert.ok(cmd);
		await cmd.handler(args, ctx);
		return notifications.slice(before).at(-1);
	};

	const switchBranch = async (leafId: string) => {
		session.branch(leafId);
		for (const handler of lifecycleHandlers.get("session_tree") ?? []) await handler({}, ctx);
	};

	const setPlanning = (planning: boolean) => {
		const payload = { enabled: true, phase: planning ? "planning" : "executing" };
		for (const fn of eventHandlers.get("orchestrator:state:changed") ?? []) fn(payload);
	};

	return {
		dir,
		repo,
		session,
		ctx,
		herald: tools.get("herald")!,
		ctl: tools.get("herald_ctl")!,
		space: tools.get("herald_space")!,
		prompts,
		execCalls,
		notifications,
		runCommand,
		switchBranch,
		setPlanning,
		setApproveOverlay(next: boolean) {
			approveOverlay = next;
		},
		setApproveConfirm(next: boolean) {
			approveConfirm = next;
		},
		setCostPerRunUsd(next: number | undefined) {
			costPerRunUsd = next;
		},
		async cleanup() {
			for (const handler of lifecycleHandlers.get("session_shutdown") ?? []) await handler({}, ctx);
			await rm(dir, { recursive: true, force: true });
		},
	};
}

test("parseGrantArgs parses list, status, revoke, quoted commands, numeric limits and rejects invalid input", () => {
	assert.deepEqual(parseGrantArgs(""), { action: "list" });
	assert.deepEqual(parseGrantArgs("   "), { action: "list" });
	assert.deepEqual(parseGrantArgs("list"), { action: "list" });
	assert.deepEqual(parseGrantArgs("status"), { action: "list" });
	assert.deepEqual(parseGrantArgs("status orders"), { action: "list", workId: "orders" });
	assert.deepEqual(parseGrantArgs("revoke orders"), { action: "revoke", workId: "orders" });
	assert.deepEqual(
		parseGrantArgs(`orders --check "node pair.mjs" --check 'bun test' checks=4 repairs=2 reviews=1 usd=3.5`),
		{
			action: "issue",
			workId: "orders",
			commands: ["node pair.mjs", "bun test"],
			checks: 4,
			repairs: 2,
			reviews: 1,
			usd: 3.5,
		},
	);
	assert.deepEqual(parseGrantArgs("orders checks=0 repairs=1"), {
		action: "issue",
		workId: "orders",
		commands: [],
		checks: 0,
		repairs: 1,
	});

	for (const bad of [
		"list extra",
		"status a b",
		"revoke",
		"revoke a b",
		"--bad",
		"orders unknown=1",
		"orders --check unquoted",
		"orders --check",
	]) {
		assert.throws(() => parseGrantArgs(bad), new RegExp(GRANT_USAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	}

	assert.throws(() => parseGrantArgs("orders checks=33"), /0 and 32/);
	assert.throws(() => parseGrantArgs("orders repairs=17"), /0 and 16/);
	assert.throws(() => parseGrantArgs("orders reviews=17"), /0 and 16/);
	assert.throws(() => parseGrantArgs("orders usd=0"), /positive number/);
	assert.throws(() => parseGrantArgs("orders checks=1 checks=2"), /Duplicate/);
	assert.throws(() => parseGrantArgs('orders --check "bun test" --check "bun test"'), /distinct/);
});

test("GrantJournal enforces private file permissions, superseding and atomic SQLite consumption", async () => {
	const root = await realpath(await mkdtemp(path.join(tmpdir(), "herald-grant-journal-")));
	try {
		const sessionDir = path.join(root, "parent-1");
		const journal = new GrantJournal(sessionDir);

		const first = journal.issue({
			parentId: "parent-1",
			origin: "/repo",
			workId: "orders",
			commands: ["node pair.mjs"],
			maxChecks: 2,
			maxRepairs: 1,
			maxReviews: 1,
			maxUsd: 5,
		});
		assert.match(first.id, GRANT_REF);
		assert.equal(first.status, "active");
		assert.equal(
			formatGrant(first),
			`Grant ${first.id} · work orders · active · checks 0/2 · repairs 0/1 · reviews 0/1 · usd limit $5 · commands: 1`,
		);

		const grantsDir = path.join(root, ".grants");
		const dbPath = path.join(grantsDir, "ledger.sqlite");
		assert.equal((await lstat(grantsDir)).mode & 0o777, 0o700);
		assert.equal((await lstat(dbPath)).mode & 0o777, 0o600);

		const second = journal.issue({
			parentId: "parent-1",
			origin: "/repo",
			workId: "orders",
			commands: ["node pair.mjs"],
			maxChecks: 1,
			maxRepairs: 1,
			maxReviews: 1,
		});
		assert.notEqual(second.id, first.id);
		assert.equal(journal.active("parent-1", "/repo", "orders")?.id, second.id);
		const listed = journal.list("parent-1", "/repo");
		assert.equal(listed.length, 2);
		assert.equal(listed.find((g) => g.id === first.id)?.status, "superseded");
		assert.equal(listed.find((g) => g.id === second.id)?.status, "active");
		assert.equal(journal.consumeCheck(first.id, ["node pair.mjs"], 0), false);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("issuing a grant requires confirmWriteback approval and declining issues nothing", async () => {
	const h = await createGrantHarness();
	try {
		h.setApproveOverlay(false);
		const declined = await h.runCommand('grant orders --check "node pair.mjs" checks=2 repairs=1 reviews=1 usd=10');
		assert.equal(declined?.text, "Cancelled. No grant issued.");
		assert.equal(h.prompts.length, 1);
		assert.equal(h.prompts[0]?.kind, "overlay");
		assert.equal(h.prompts[0]?.title, "Authorize bounded autonomous grant?");
		assert.match(h.prompts[0]?.body ?? "", /Auto-approves matching isolated checks, base repairs and reviews/);
		assert.match(h.prompts[0]?.body ?? "", /Main write-back still asks/);
		assert.match(h.prompts[0]?.body ?? "", /\$ node pair\.mjs/);

		const empty = await h.runCommand("grant list");
		assert.equal(empty?.text, "No grants on this branch.");

		h.setApproveOverlay(true);
		const issued = await h.runCommand('grant orders --check "node pair.mjs" checks=2 repairs=1 reviews=1 usd=10');
		assert.match(
			issued?.text ?? "",
			/^Grant g:[a-f0-9]{24} · work orders · active · checks 0\/2 · repairs 0\/1 · reviews 0\/1 · usd limit \$10 · commands: 1$/,
		);
		const listed = await h.runCommand("grant status orders");
		assert.equal(listed?.text, issued?.text);
	} finally {
		await h.cleanup();
	}
});

test("active grant auto-approves check, snap repair, snap review and stage with zero prompts while deliver still prompts", async () => {
	const h = await createGrantHarness();
	try {
		const initial = await h.herald.execute(
			"dispatch-initial",
			{
				tasks: [
					{ name: "api", group: "orders", space: "worktree", task: "api:nextCursor", checks: ["node pair.mjs"] },
					{ name: "web", group: "orders", space: "worktree", task: "web:cursor", checks: ["node pair.mjs"] },
				],
			},
			undefined,
			undefined,
			h.ctx,
		);
		const initRuns = (initial.structuredContent as { runs: Array<{ name: string; snapId?: string }> }).runs;
		const apiRef = initRuns.find((r) => r.name === "api")!.snapId!;
		const webRef = initRuns.find((r) => r.name === "web")!.snapId!;
		const combinedRes = await h.space.execute(
			"combine",
			{ action: "combine", target: [apiRef, webRef], group: "orders" },
			undefined,
			undefined,
			h.ctx,
		);
		const combined = (combinedRes.structuredContent as { snapId?: string }).snapId!;
		assert.match(combined, /^s:[a-f0-9]{24}$/);

		h.setApproveOverlay(true);
		const issued = await h.runCommand("grant orders checks=2 repairs=1 reviews=1 usd=5");
		assert.match(
			issued?.text ?? "",
			/active · checks 0\/2 · repairs 0\/1 · reviews 0\/1 · usd limit \$5 · commands: 1/,
		);

		h.prompts.length = 0;

		const failedCheck = textOf(
			await h.space.execute("chk-1", { action: "check", target: combined }, undefined, undefined, h.ctx),
		);
		assert.match(failedCheck, /failed/i);
		assert.equal(h.prompts.length, 0);

		const repairRes = await h.herald.execute(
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
			h.ctx,
		);
		const repairedRef = snapOf(textOf(repairRes));
		assert.equal(h.prompts.length, 0);

		const passedCheck = textOf(
			await h.space.execute("chk-2", { action: "check", target: repairedRef }, undefined, undefined, h.ctx),
		);
		assert.match(passedCheck, /passed/i);
		assert.equal(h.prompts.length, 0);

		const reviewRes = await h.herald.execute(
			"review-1",
			{
				tasks: [
					{
						name: "audit",
						authority: "read",
						review: true,
						from: repairedRef,
						task: "Review repaired orders integration.",
					},
				],
			},
			undefined,
			undefined,
			h.ctx,
		);
		assert.match(textOf(reviewRes), /pass/i);
		assert.equal(h.prompts.length, 0);

		const grantStatus = await h.runCommand("grant status orders");
		assert.match(
			grantStatus?.text ?? "",
			/Grant g:[a-f0-9]{24} · work orders · active · checks 2\/2 · repairs 1\/1 · reviews 1\/1/,
		);

		const stageRes = await h.space.execute(
			"stage-1",
			{ action: "stage", target: repairedRef, group: "orders" },
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal((stageRes.structuredContent as { ok: boolean }).ok, true);
		assert.equal(h.prompts.length, 0, "staging should be non-blocking under active grant");

		h.setApproveOverlay(false);
		const declinedDeliver = await h.space.execute(
			"deliver-no",
			{ action: "deliver", target: repairedRef, requireReview: true },
			undefined,
			undefined,
			h.ctx,
		);
		assert.match(textOf(declinedDeliver), /Declined|cancelled/i);
		assert.equal(h.prompts.length, 1);
		assert.equal(h.prompts[0]?.kind, "overlay");
		assert.match(h.prompts[0]?.title ?? "", /Deliver s:[a-f0-9]{24} to Main\?/);
		assert.equal(await readFile(path.join(h.repo, "api"), "utf8"), "old");

		h.setApproveOverlay(true);
		const delivered = await h.space.execute(
			"deliver-ok",
			{ action: "deliver", target: repairedRef, requireReview: true },
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal((delivered.structuredContent as { ok: boolean }).ok, true);
		assert.equal(h.prompts.length, 2);
		assert.match(h.prompts[1]?.title ?? "", /Deliver s:[a-f0-9]{24} to Main\?/);
		assert.equal(await readFile(path.join(h.repo, "api"), "utf8"), "nextCursor");
		assert.equal(await readFile(path.join(h.repo, "web"), "utf8"), "nextCursor");
	} finally {
		await h.cleanup();
	}
}, 30000);

test("quota exhaustion, unapproved commands, USD ceiling and revoke fall back to interactive confirmation", async () => {
	const h = await createGrantHarness();
	try {
		const initial = await h.herald.execute(
			"dispatch-initial",
			{
				tasks: [
					{ name: "api", group: "orders", space: "worktree", task: "api:nextCursor", checks: ["node pair.mjs"] },
					{ name: "web", group: "orders", space: "worktree", task: "web:nextCursor", checks: ["node pair.mjs"] },
				],
			},
			undefined,
			undefined,
			h.ctx,
		);
		const initRuns = (initial.structuredContent as { runs: Array<{ name: string; snapId?: string }> }).runs;
		const apiRef = initRuns.find((r) => r.name === "api")!.snapId!;
		const webRef = initRuns.find((r) => r.name === "web")!.snapId!;
		const combinedRes = await h.space.execute(
			"cmp",
			{ action: "combine", target: [apiRef, webRef], group: "orders" },
			undefined,
			undefined,
			h.ctx,
		);
		const combined = (combinedRes.structuredContent as { snapId?: string }).snapId!;

		h.setApproveOverlay(true);
		await h.runCommand('grant orders --check "node pair.mjs" checks=1 repairs=1 reviews=1');
		h.prompts.length = 0;

		await h.space.execute("chk-1", { action: "check", target: combined }, undefined, undefined, h.ctx);
		assert.equal(h.prompts.length, 0);

		h.setApproveOverlay(false);
		const secondCheck = textOf(
			await h.space.execute("chk-2", { action: "check", target: combined }, undefined, undefined, h.ctx),
		);
		assert.match(secondCheck, /Cancelled|declined/i);
		assert.equal(h.prompts.length, 1);
		assert.match(h.prompts[0]?.title ?? "", /Run isolated checks on s:[a-f0-9]{24}\?/);

		h.setApproveConfirm(false);
		const unapprovedRepair = await h.herald.execute(
			"rep-extra",
			{
				tasks: [
					{
						name: "fix-extra",
						from: combined,
						task: "repair:nextCursor",
						checks: ["echo unapproved"],
					},
				],
			},
			undefined,
			undefined,
			h.ctx,
		);
		assert.match(textOf(unapprovedRepair), /Cancelled/i);
		assert.equal(h.prompts.length, 2);
		assert.equal(h.prompts[1]?.kind, "confirm");
		assert.equal(h.prompts[1]?.title, "Start a worker from this snapshot?");

		const repair1 = await h.herald.execute(
			"rep-1",
			{
				tasks: [{ name: "fix-1", from: combined, task: "repair:nextCursor" }],
			},
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal(h.prompts.length, 2);
		assert.match(textOf(repair1), /s:[a-f0-9]{24}/);

		const repair2 = await h.herald.execute(
			"rep-2",
			{
				tasks: [{ name: "fix-2", from: combined, task: "repair:nextCursor" }],
			},
			undefined,
			undefined,
			h.ctx,
		);
		assert.match(textOf(repair2), /Cancelled/i);
		assert.equal(h.prompts.length, 3);
		assert.equal(h.prompts[2]?.title, "Start a worker from this snapshot?");

		await h.herald.execute(
			"rev-1",
			{
				tasks: [{ name: "rev-1", authority: "read", review: true, from: combined, task: "Review 1" }],
			},
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal(h.prompts.length, 3);

		const rev2 = await h.herald.execute(
			"rev-2",
			{
				tasks: [{ name: "rev-2", authority: "read", review: true, from: combined, task: "Review 2" }],
			},
			undefined,
			undefined,
			h.ctx,
		);
		assert.match(textOf(rev2), /Cancelled/i);
		assert.equal(h.prompts.length, 4);
		assert.equal(h.prompts[3]?.title, "Review this snapshot read-only?");

		h.setCostPerRunUsd(2.0);
		await h.herald.execute(
			"cost-run",
			{
				tasks: [{ name: "costly", group: "orders", space: "worktree", task: "web:nextCursor" }],
			},
			undefined,
			undefined,
			h.ctx,
		);
		h.setApproveOverlay(true);
		await h.runCommand('grant orders --check "node pair.mjs" checks=3 repairs=2 reviews=2 usd=1.5');
		h.prompts.length = 0;

		h.setApproveOverlay(false);
		const usdBlockedCheck = textOf(
			await h.space.execute("chk-usd", { action: "check", target: combined }, undefined, undefined, h.ctx),
		);
		assert.match(usdBlockedCheck, /Cancelled|declined/i);
		assert.equal(h.prompts.length, 1);
		assert.match(h.prompts[0]?.title ?? "", /Run isolated checks on s:[a-f0-9]{24}\?/);

		h.setApproveOverlay(true);
		await h.runCommand('grant orders --check "node pair.mjs" checks=3 repairs=2 reviews=2 usd=50');
		const revoked = await h.runCommand("grant revoke orders");
		assert.match(revoked?.text ?? "", /^Revoked grant g:[a-f0-9]{24} for work orders\.$/);
		const revokeAgain = await h.runCommand("grant revoke orders");
		assert.equal(revokeAgain?.text, "No active grant for work orders.");

		h.prompts.length = 0;
		h.setApproveOverlay(false);
		const postRevokeCheck = textOf(
			await h.space.execute("chk-revoked", { action: "check", target: combined }, undefined, undefined, h.ctx),
		);
		assert.match(postRevokeCheck, /Cancelled|declined/i);
		assert.equal(h.prompts.length, 1);
		assert.match(h.prompts[0]?.title ?? "", /Run isolated checks on s:[a-f0-9]{24}\?/);
	} finally {
		await h.cleanup();
	}
}, 30000);

test("branch rewind cannot revive spent grant permits stored in SQLite", async () => {
	const h = await createGrantHarness();
	try {
		const initial = await h.herald.execute(
			"dispatch-initial",
			{
				tasks: [
					{ name: "api", group: "orders", space: "worktree", task: "api:nextCursor", checks: ["node pair.mjs"] },
					{ name: "web", group: "orders", space: "worktree", task: "web:nextCursor", checks: ["node pair.mjs"] },
				],
			},
			undefined,
			undefined,
			h.ctx,
		);
		const initRuns = (initial.structuredContent as { runs: Array<{ name: string; snapId?: string }> }).runs;
		const apiRef = initRuns.find((r) => r.name === "api")!.snapId!;
		const webRef = initRuns.find((r) => r.name === "web")!.snapId!;
		const combinedRes = await h.space.execute(
			"cmp",
			{ action: "combine", target: [apiRef, webRef], group: "orders" },
			undefined,
			undefined,
			h.ctx,
		);
		const combined = (combinedRes.structuredContent as { snapId?: string }).snapId!;

		h.setApproveOverlay(true);
		await h.runCommand('grant orders --check "node pair.mjs" checks=1 repairs=0 reviews=0');
		const leafAfterGrant = h.session.getLeafId()!;
		h.prompts.length = 0;

		const first = textOf(
			await h.space.execute("chk-1", { action: "check", target: combined }, undefined, undefined, h.ctx),
		);
		assert.match(first, /passed/i);
		assert.equal(h.prompts.length, 0);

		await h.switchBranch(leafAfterGrant);

		const statusAfterRewind = await h.runCommand("grant status orders");
		assert.match(statusAfterRewind?.text ?? "", /checks 1\/1/);

		h.setApproveOverlay(false);
		const retried = textOf(
			await h.space.execute("chk-after-rewind", { action: "check", target: combined }, undefined, undefined, h.ctx),
		);
		assert.match(retried, /Cancelled|declined/i);
		assert.equal(h.prompts.length, 1);
		assert.match(h.prompts[0]?.title ?? "", /Run isolated checks on s:[a-f0-9]{24}\?/);
	} finally {
		await h.cleanup();
	}
}, 30000);

test("model tools cannot issue grants, planning mode blocks issuing grants, and completions include grant", async () => {
	const h = await createGrantHarness();
	try {
		const ctlActions: string[] = h.ctl.parameters.properties.action.enum ?? [];
		const spaceActions: string[] = h.space.parameters.properties.action.enum ?? [];
		assert.equal(ctlActions.includes("grant"), false);
		assert.equal(spaceActions.includes("grant"), false);

		h.setPlanning(true);
		h.setApproveOverlay(true);
		h.prompts.length = 0;
		const blocked = await h.runCommand('grant orders --check "node pair.mjs" checks=1');
		assert.equal(blocked?.level, "error");
		assert.match(blocked?.text ?? "", /Finish planning before issuing an autonomous grant\./);
		assert.equal(h.prompts.length, 0);

		h.setPlanning(false);
		assert.match(formatHeraldCommandHelp(), /\/herald admin <.*grant.*>/);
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
		const adminCompletions = buildHeraldCompletions("admin gr", completionCtx);
		assert.equal(adminCompletions?.[0]?.value, "admin grant ");
		assert.deepEqual(
			buildHeraldCompletions("admin grant ", completionCtx)?.map((item) => item.label),
			["orders", "list", "revoke"],
		);
	} finally {
		await h.cleanup();
	}
});

test("group staging keeps staged SnapIds isolated per group without clobbering another group", async () => {
	const h = await createGrantHarness();
	try {
		const initial = await h.herald.execute(
			"dispatch-two-works",
			{
				tasks: [
					{ name: "other-a", group: "billing", space: "worktree", task: "api:billing", checks: ["node pair.mjs"] },
					{ name: "ord-a", group: "orders", space: "worktree", task: "api:orders", checks: ["node pair.mjs"] },
				],
			},
			undefined,
			undefined,
			h.ctx,
		);
		const runs = (initial.structuredContent as { runs: Array<{ name: string; snapId?: string }> }).runs;
		const billingRef = runs.find((r) => r.name === "other-a")!.snapId!;
		const ordersRef = runs.find((r) => r.name === "ord-a")!.snapId!;

		h.setApproveOverlay(true);
		await h.space.execute("chk-b", { action: "check", target: billingRef }, undefined, undefined, h.ctx);
		await h.space.execute(
			"stg-b",
			{ action: "stage", target: billingRef, group: "billing" },
			undefined,
			undefined,
			h.ctx,
		);

		await h.runCommand('grant orders --check "node pair.mjs" checks=2 repairs=0 reviews=0');
		h.prompts.length = 0;

		await h.space.execute("chk-o", { action: "check", target: ordersRef }, undefined, undefined, h.ctx);
		assert.equal(h.prompts.length, 0);

		const stagedOrders = await h.space.execute(
			"stg-o",
			{ action: "stage", target: ordersRef, group: "orders" },
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal((stagedOrders.structuredContent as { ok: boolean }).ok, true);
		const status = await h.space.execute("stat", { action: "status" }, undefined, undefined, h.ctx);
		const staged = (status.structuredContent as { status: { stagedGroups: Record<string, { snapId: string }> } }).status
			.stagedGroups;
		assert.equal(staged.billing?.snapId, billingRef);
		assert.equal(staged.orders?.snapId, ordersRef);
	} finally {
		await h.cleanup();
	}
}, 30000);

test("GrantJournal.transfer atomically revokes source, supersedes prior runner grant, and transfers remaining allowances", async () => {
	const root = await realpath(await mkdtemp(path.join(tmpdir(), "herald-grant-transfer-")));
	try {
		const journal = new GrantJournal(path.join(root, "parent-1"));
		const source = journal.issue({
			parentId: "parent-1",
			origin: "/repo",
			workId: "orders",
			commands: ["node pair.mjs", "bun test"],
			maxChecks: 3,
			maxRepairs: 2,
			maxReviews: 1,
			maxUsd: 10,
		});
		assert.equal(journal.consumeCheck(source.id, ["node pair.mjs"], 0), true);
		assert.equal(journal.consumeRepair(source.id, [], 0), true);

		const priorRunner = journal.issue({
			parentId: "runner-1",
			origin: "/repo",
			workId: "orders",
			commands: ["node pair.mjs"],
			maxChecks: 1,
			maxRepairs: 0,
			maxReviews: 0,
		});

		const transferred = journal.transfer(source.id, "runner-1");
		assert.notEqual(transferred.id, source.id);
		assert.equal(transferred.parentId, "runner-1");
		assert.equal(transferred.origin, "/repo");
		assert.equal(transferred.workId, "orders");
		assert.equal(transferred.status, "active");
		assert.equal(transferred.maxChecks, 2);
		assert.equal(transferred.maxRepairs, 1);
		assert.equal(transferred.maxReviews, 1);
		assert.equal(transferred.usedChecks, 0);
		assert.equal(transferred.usedRepairs, 0);
		assert.equal(transferred.usedReviews, 0);
		assert.equal(transferred.maxUsd, 10);
		assert.deepEqual(transferred.commands, ["node pair.mjs", "bun test"]);

		assert.equal(journal.active("parent-1", "/repo", "orders"), undefined);
		assert.equal(journal.list("parent-1", "/repo").find((g) => g.id === source.id)?.status, "revoked");
		assert.equal(journal.consumeCheck(source.id, ["node pair.mjs"], 0), false);
		assert.equal(journal.active("runner-1", "/repo", "orders")?.id, transferred.id);
		assert.equal(journal.list("runner-1", "/repo").find((g) => g.id === priorRunner.id)?.status, "superseded");

		assert.throws(() => journal.transfer(source.id, "runner-2"), /Active grant is no longer available/);

		const exhausted = journal.issue({
			parentId: "parent-2",
			origin: "/repo",
			workId: "orders",
			commands: ["node pair.mjs"],
			maxChecks: 1,
			maxRepairs: 0,
			maxReviews: 0,
		});
		assert.equal(journal.consumeCheck(exhausted.id, ["node pair.mjs"], 0), true);
		assert.throws(
			() => journal.transfer(exhausted.id, "runner-3"),
			/Active grant has no remaining allowances to transfer\./,
		);
		assert.equal(journal.active("parent-2", "/repo", "orders")?.id, exhausted.id);
		assert.equal(journal.active("runner-3", "/repo", "orders"), undefined);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
