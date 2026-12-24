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
const refOf = (text: string) => {
	const match = text.match(/v:[a-f0-9]{24}/);
	assert.ok(match, text);
	return match[0];
};
const previewOf = (text: string) => {
	const match = text.match(/p:[a-f0-9]{24}/);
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
			assert.ok(reviewRevision);
			const review: Review = { verdict: "pass" };
			return {
				...details(launch),
				...(usage ? { usage } : {}),
				reviewRevision,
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
		manage: tools.get("herald_manage")!,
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

test("active grant auto-approves check, base repair, base review and preview with zero prompts while apply still prompts", async () => {
	const h = await createGrantHarness();
	try {
		await h.herald.execute(
			"dispatch-initial",
			{
				tasks: [
					{ name: "api", workId: "orders", workspace: "worktree", task: "api:nextCursor", checks: ["node pair.mjs"] },
					{ name: "web", workId: "orders", workspace: "worktree", task: "web:cursor", checks: ["node pair.mjs"] },
				],
			},
			undefined,
			undefined,
			h.ctx,
		);
		const apiRef = refOf(
			textOf(await h.manage.execute("save-api", { action: "save", agent: "api" }, undefined, undefined, h.ctx)),
		);
		const webRef = refOf(
			textOf(await h.manage.execute("save-web", { action: "save", agent: "web" }, undefined, undefined, h.ctx)),
		);
		const combined = refOf(
			textOf(
				await h.manage.execute(
					"compose",
					{ action: "compose", revisions: [apiRef, webRef] },
					undefined,
					undefined,
					h.ctx,
				),
			),
		);

		h.setApproveOverlay(true);
		const issued = await h.runCommand("grant orders checks=2 repairs=1 reviews=1 usd=5");
		assert.match(
			issued?.text ?? "",
			/active · checks 0\/2 · repairs 0\/1 · reviews 0\/1 · usd limit \$5 · commands: 1/,
		);

		h.prompts.length = 0;

		const failedCheck = textOf(
			await h.manage.execute("chk-1", { action: "check", revision: combined }, undefined, undefined, h.ctx),
		);
		assert.match(failedCheck, /failed/i);
		assert.equal(h.prompts.length, 0);

		const repairRes = await h.herald.execute(
			"repair-1",
			{
				tasks: [
					{
						name: "fix-web",
						base: combined,
						task: "repair:nextCursor",
						scope: { access: "write", paths: ["web"] },
					},
				],
			},
			undefined,
			undefined,
			h.ctx,
		);
		const repairedRef = refOf(textOf(repairRes));
		assert.equal(h.prompts.length, 0);

		const passedCheck = textOf(
			await h.manage.execute("chk-2", { action: "check", revision: repairedRef }, undefined, undefined, h.ctx),
		);
		assert.match(passedCheck, /passed/i);
		assert.equal(h.prompts.length, 0);

		const reviewRes = await h.herald.execute(
			"review-1",
			{
				tasks: [
					{
						name: "audit",
						purpose: "review",
						base: repairedRef,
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

		const workSummary = textOf(
			await h.manage.execute("work-1", { action: "work", workId: "orders" }, undefined, undefined, h.ctx),
		);
		assert.match(
			workSummary,
			/Grant g:[a-f0-9]{24} · work orders · active · checks 2\/2 · repairs 1\/1 · reviews 1\/1/,
		);

		const previewText = textOf(
			await h.manage.execute(
				"prev-1",
				{ action: "preview", revision: repairedRef, requireReview: true },
				undefined,
				undefined,
				h.ctx,
			),
		);
		const previewId = previewOf(previewText);
		assert.equal(h.prompts.length, 0, "preview staging should auto-approve under active grant");

		h.setApproveOverlay(false);
		const declinedApply = textOf(
			await h.manage.execute("apply-no", { action: "apply", preview: previewId }, undefined, undefined, h.ctx),
		);
		assert.match(declinedApply, /Declined/i);
		assert.equal(h.prompts.length, 1);
		assert.equal(h.prompts[0]?.kind, "overlay");
		assert.equal(h.prompts[0]?.title, "Apply this exact preview to Main once?");
		assert.equal(await readFile(path.join(h.repo, "api"), "utf8"), "old");

		const previewId2 = previewOf(
			textOf(
				await h.manage.execute(
					"prev-2",
					{ action: "preview", revision: repairedRef, requireReview: true },
					undefined,
					undefined,
					h.ctx,
				),
			),
		);
		assert.equal(h.prompts.length, 1, "re-staging preview under active grant still needs no prompt");

		h.setApproveOverlay(true);
		const applied = textOf(
			await h.manage.execute("apply-ok", { action: "apply", preview: previewId2 }, undefined, undefined, h.ctx),
		);
		assert.match(applied, /applied/i);
		assert.equal(h.prompts.length, 2);
		assert.equal(h.prompts[1]?.title, "Apply this exact preview to Main once?");
		assert.equal(await readFile(path.join(h.repo, "api"), "utf8"), "nextCursor");
		assert.equal(await readFile(path.join(h.repo, "web"), "utf8"), "nextCursor");
	} finally {
		await h.cleanup();
	}
}, 30000);

test("quota exhaustion, unapproved commands, USD ceiling and revoke fall back to interactive confirmation", async () => {
	const h = await createGrantHarness();
	try {
		await h.herald.execute(
			"dispatch-initial",
			{
				tasks: [
					{ name: "api", workId: "orders", workspace: "worktree", task: "api:nextCursor", checks: ["node pair.mjs"] },
					{ name: "web", workId: "orders", workspace: "worktree", task: "web:nextCursor", checks: ["node pair.mjs"] },
				],
			},
			undefined,
			undefined,
			h.ctx,
		);
		const apiRef = refOf(
			textOf(await h.manage.execute("s1", { action: "save", agent: "api" }, undefined, undefined, h.ctx)),
		);
		const webRef = refOf(
			textOf(await h.manage.execute("s2", { action: "save", agent: "web" }, undefined, undefined, h.ctx)),
		);
		const combined = refOf(
			textOf(
				await h.manage.execute("cmp", { action: "compose", revisions: [apiRef, webRef] }, undefined, undefined, h.ctx),
			),
		);

		h.setApproveOverlay(true);
		await h.runCommand('grant orders --check "node pair.mjs" checks=1 repairs=1 reviews=1');
		h.prompts.length = 0;

		await h.manage.execute("chk-1", { action: "check", revision: combined }, undefined, undefined, h.ctx);
		assert.equal(h.prompts.length, 0);

		h.setApproveOverlay(false);
		const secondCheck = textOf(
			await h.manage.execute("chk-2", { action: "check", revision: combined }, undefined, undefined, h.ctx),
		);
		assert.match(secondCheck, /Cancelled/i);
		assert.equal(h.prompts.length, 1);
		assert.equal(h.prompts[0]?.title, "Check isolated candidate?");

		h.setApproveConfirm(false);
		const unapprovedRepair = await h.herald.execute(
			"rep-extra",
			{
				tasks: [
					{
						name: "fix-extra",
						base: combined,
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
		assert.equal(h.prompts[1]?.title, "Start a worker from this revision?");

		const repair1 = await h.herald.execute(
			"rep-1",
			{
				tasks: [{ name: "fix-1", base: combined, task: "repair:nextCursor" }],
			},
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal(h.prompts.length, 2);
		assert.match(textOf(repair1), /v:[a-f0-9]{24}/);

		const repair2 = await h.herald.execute(
			"rep-2",
			{
				tasks: [{ name: "fix-2", base: combined, task: "repair:nextCursor" }],
			},
			undefined,
			undefined,
			h.ctx,
		);
		assert.match(textOf(repair2), /Cancelled/i);
		assert.equal(h.prompts.length, 3);
		assert.equal(h.prompts[2]?.title, "Start a worker from this revision?");

		await h.herald.execute(
			"rev-1",
			{
				tasks: [{ name: "rev-1", purpose: "review", base: combined, task: "Review 1" }],
			},
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal(h.prompts.length, 3);

		const rev2 = await h.herald.execute(
			"rev-2",
			{
				tasks: [{ name: "rev-2", purpose: "review", base: combined, task: "Review 2" }],
			},
			undefined,
			undefined,
			h.ctx,
		);
		assert.match(textOf(rev2), /Cancelled/i);
		assert.equal(h.prompts.length, 4);
		assert.equal(h.prompts[3]?.title, "Review this revision read-only?");

		h.setCostPerRunUsd(2.0);
		await h.herald.execute(
			"cost-run",
			{
				tasks: [{ name: "costly", workId: "orders", workspace: "worktree", task: "web:nextCursor" }],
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
			await h.manage.execute("chk-usd", { action: "check", revision: combined }, undefined, undefined, h.ctx),
		);
		assert.match(usdBlockedCheck, /Cancelled/i);
		assert.equal(h.prompts.length, 1);
		assert.equal(h.prompts[0]?.title, "Check isolated candidate?");

		const usdBlockedPreview = textOf(
			await h.manage.execute("prev-usd", { action: "preview", revision: combined }, undefined, undefined, h.ctx),
		);
		assert.match(usdBlockedPreview, /Cancelled/i);
		assert.equal(h.prompts.length, 2);
		assert.equal(h.prompts[1]?.title, "Select this write-back preview?");

		h.setApproveOverlay(true);
		await h.runCommand('grant orders --check "node pair.mjs" checks=3 repairs=2 reviews=2 usd=50');
		const revoked = await h.runCommand("grant revoke orders");
		assert.match(revoked?.text ?? "", /^Revoked grant g:[a-f0-9]{24} for work orders\.$/);
		const revokeAgain = await h.runCommand("grant revoke orders");
		assert.equal(revokeAgain?.text, "No active grant for work orders.");

		h.prompts.length = 0;
		h.setApproveOverlay(false);
		const postRevokeCheck = textOf(
			await h.manage.execute("chk-revoked", { action: "check", revision: combined }, undefined, undefined, h.ctx),
		);
		assert.match(postRevokeCheck, /Cancelled/i);
		assert.equal(h.prompts.length, 1);
		assert.equal(h.prompts[0]?.title, "Check isolated candidate?");
	} finally {
		await h.cleanup();
	}
}, 30000);

test("branch rewind cannot revive spent grant permits stored in SQLite", async () => {
	const h = await createGrantHarness();
	try {
		await h.herald.execute(
			"dispatch-initial",
			{
				tasks: [
					{ name: "api", workId: "orders", workspace: "worktree", task: "api:nextCursor", checks: ["node pair.mjs"] },
					{ name: "web", workId: "orders", workspace: "worktree", task: "web:nextCursor", checks: ["node pair.mjs"] },
				],
			},
			undefined,
			undefined,
			h.ctx,
		);
		const apiRef = refOf(
			textOf(await h.manage.execute("s1", { action: "save", agent: "api" }, undefined, undefined, h.ctx)),
		);
		const webRef = refOf(
			textOf(await h.manage.execute("s2", { action: "save", agent: "web" }, undefined, undefined, h.ctx)),
		);
		const combined = refOf(
			textOf(
				await h.manage.execute("cmp", { action: "compose", revisions: [apiRef, webRef] }, undefined, undefined, h.ctx),
			),
		);

		h.setApproveOverlay(true);
		await h.runCommand('grant orders --check "node pair.mjs" checks=1 repairs=0 reviews=0');
		const leafAfterGrant = h.session.getLeafId()!;
		h.prompts.length = 0;

		const first = textOf(
			await h.manage.execute("chk-1", { action: "check", revision: combined }, undefined, undefined, h.ctx),
		);
		assert.match(first, /passed/i);
		assert.equal(h.prompts.length, 0);

		await h.switchBranch(leafAfterGrant);

		const statusAfterRewind = await h.runCommand("grant status orders");
		assert.match(statusAfterRewind?.text ?? "", /checks 1\/1/);

		h.setApproveOverlay(false);
		const retried = textOf(
			await h.manage.execute("chk-after-rewind", { action: "check", revision: combined }, undefined, undefined, h.ctx),
		);
		assert.match(retried, /Cancelled/i);
		assert.equal(h.prompts.length, 1);
		assert.equal(h.prompts[0]?.title, "Check isolated candidate?");
	} finally {
		await h.cleanup();
	}
}, 30000);

test("model tools cannot issue grants, planning mode blocks issuing grants, and completions include grant", async () => {
	const h = await createGrantHarness();
	try {
		const manageActions: string[] = h.manage.parameters.properties.action.enum ?? [];
		assert.equal(manageActions.includes("grant"), false);

		h.setPlanning(true);
		h.setApproveOverlay(true);
		h.prompts.length = 0;
		const blocked = await h.runCommand('grant orders --check "node pair.mjs" checks=1');
		assert.equal(blocked?.level, "error");
		assert.match(blocked?.text ?? "", /Finish planning before issuing an autonomous grant\./);
		assert.equal(h.prompts.length, 0);

		h.setPlanning(false);
		assert.match(formatHeraldCommandHelp(), /\/herald grant /);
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
		const rootCompletions = buildHeraldCompletions("gr", completionCtx);
		assert.equal(rootCompletions?.[0]?.value, "grant ");
		assert.deepEqual(
			buildHeraldCompletions("grant ", completionCtx)?.map((item) => item.label),
			["list", "status", "revoke", "orders"],
		);
		assert.deepEqual(
			buildHeraldCompletions("grant revoke ", completionCtx)?.map((item) => item.value),
			["grant revoke orders"],
		);
		assert.deepEqual(
			buildHeraldCompletions("grant status ", completionCtx)?.map((item) => item.value),
			["grant status orders"],
		);
		assert.ok(buildHeraldCompletions("grant orders ", completionCtx)?.some((item) => item.label === "--check"));
	} finally {
		await h.cleanup();
	}
});

test("preview staging does not auto-approve when replacing an open preview from another workId", async () => {
	const h = await createGrantHarness();
	try {
		await h.herald.execute(
			"dispatch-two-works",
			{
				tasks: [
					{ name: "other-a", workId: "billing", workspace: "worktree", task: "api:billing", checks: ["node pair.mjs"] },
					{ name: "ord-a", workId: "orders", workspace: "worktree", task: "api:orders", checks: ["node pair.mjs"] },
				],
			},
			undefined,
			undefined,
			h.ctx,
		);
		const billingRef = refOf(
			textOf(await h.manage.execute("s-b", { action: "save", agent: "other-a" }, undefined, undefined, h.ctx)),
		);
		const ordersRef = refOf(
			textOf(await h.manage.execute("s-o", { action: "save", agent: "ord-a" }, undefined, undefined, h.ctx)),
		);

		h.setApproveOverlay(true);
		await h.manage.execute("chk-b", { action: "check", revision: billingRef }, undefined, undefined, h.ctx);
		await h.manage.execute("prev-b", { action: "preview", revision: billingRef }, undefined, undefined, h.ctx);

		await h.runCommand('grant orders --check "node pair.mjs" checks=2 repairs=0 reviews=0');
		h.prompts.length = 0;

		await h.manage.execute("chk-o", { action: "check", revision: ordersRef }, undefined, undefined, h.ctx);
		assert.equal(h.prompts.length, 0);

		h.setApproveOverlay(false);
		const blockedPreview = textOf(
			await h.manage.execute("prev-o", { action: "preview", revision: ordersRef }, undefined, undefined, h.ctx),
		);
		assert.match(blockedPreview, /Cancelled/i);
		assert.equal(h.prompts.length, 1);
		assert.equal(h.prompts[0]?.title, "Select this write-back preview?");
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
