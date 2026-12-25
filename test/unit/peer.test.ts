import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
	SessionManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { registerChildReporter, registerHeraldToolPolicy } from "../../src/child.ts";
import type { PolicyTool } from "../../src/config.ts";
import { buildHeraldCompletions, formatHeraldCommandHelp } from "../../src/config-ui.ts";
import type { CoreLaunch, Executor } from "../../src/core.ts";
import { registerParent } from "../../src/parent.ts";
import {
	MAX_PEER_CONTINUATIONS,
	PEER_INBOX_TOOL_NAME,
	PEER_MESSAGE_REF,
	PEER_SEND_TOOL_NAME,
	type PeerChildConfig,
	PeerJournal,
	parsePeerChildConfig,
} from "../../src/peer.ts";
import { HANDBACK_TOOL_NAME } from "../../src/protocol.ts";
import { details, gate } from "../fixtures/manager.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
const textOf = (res: { content: Array<{ type: string; text?: string }> }) => res.content[0]?.text ?? "";

async function createPeerHarness(execute: Executor, maxConcurrent = 3) {
	const dir = await realpath(await mkdtemp(path.join(tmpdir(), "herald-peer-")));
	const repo = path.join(dir, "repo");
	await mkdir(repo);
	git(repo, "init", "-q");
	git(repo, "config", "user.name", "Herald test");
	git(repo, "config", "user.email", "test@example.invalid");
	await writeFile(path.join(repo, "api.txt"), "base-api\n");
	await writeFile(path.join(repo, "web.txt"), "base-web\n");
	await writeFile(path.join(repo, "app.txt"), "initial\n");
	await writeFile(
		path.join(repo, "check.mjs"),
		`import { readFileSync } from "node:fs";
const api = readFileSync("api.txt", "utf8").trim();
const web = readFileSync("web.txt", "utf8").trim();
if (api !== "nextCursor" || web !== "nextCursor") {
  console.error(\`mismatch api=\${api} web=\${web}\`);
  process.exit(1);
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
			maxConcurrent,
			worktree: { backend: "git" },
			profiles: {
				worker: { description: "Implementation", tools: { allow: [] } },
			},
		}),
	);

	const session = SessionManager.create(repo, path.join(dir, "sessions"));
	session.appendMessage({ role: "user", content: "Peer harness", timestamp: Date.now() });

	const lifecycleHandlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => Promise<void> | void>>();
	const tools = new Map<string, any>();
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
	const notifications: Array<{ text: string; level: string }> = [];
	const prompts: Array<{ kind: string; title: string; body: string }> = [];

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
		getThinkingLevel: () => "off",
		getAllTools: () => [
			{
				name: "read",
				exposure: "direct",
				sourceInfo: { source: "builtin", path: "builtin:read", origin: "top-level" },
			},
		],
	} as unknown as ExtensionAPI;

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
				return false;
			},
			custom: async () => {
				prompts.push({ kind: "custom", title: "overlay", body: "" });
				return false;
			},
		},
	} as unknown as ExtensionContext;

	await registerParent(pi, configPath, dir, async (launch, signal, publish) => {
		if (!launch.sessionFile) {
			const { id, cwd } = launch.agent;
			const file = path.join(launch.sessionDir, `fixture_${id}.jsonl`);
			await writeFile(file, `${JSON.stringify({ type: "session", id, cwd })}\n`);
		}
		return execute(launch, signal, publish);
	});

	for (const handler of lifecycleHandlers.get("session_start") ?? []) await handler({}, ctx);

	const runCommand = async (args: string) => {
		const before = notifications.length;
		const cmd = commands.get("herald");
		assert.ok(cmd);
		await cmd.handler(args, ctx);
		return notifications.slice(before).at(-1);
	};

	return {
		dir,
		repo,
		ctx,
		herald: tools.get("herald")!,
		ctl: tools.get("herald_ctl")!,
		prompts,
		notifications,
		runCommand,
		async cleanup() {
			for (const handler of lifecycleHandlers.get("session_shutdown") ?? []) await handler({}, ctx);
			await rm(dir, { recursive: true, force: true });
		},
	};
}

test("PeerJournal manages cursor advancement, attachment resolution, permissions, and continuation cap", async () => {
	const dir = await realpath(await mkdtemp(path.join(tmpdir(), "herald-peer-journal-")));
	try {
		const journal = new PeerJournal(dir);
		assert.deepEqual(journal.peekUnread("orders", "web"), { lastReadSeq: 0, maxReadySeq: 0, count: 0 });
		assert.equal(journal.hasPendingAttachmentsForRun("run-1"), false);

		const m1 = journal.post({
			workId: "orders",
			fromAgentId: "a1",
			fromName: "api",
			fromRunId: "run-1",
			toName: "web",
			body: "Use nextCursor",
			attachLatestRevision: false,
		});
		assert.match(m1.id, PEER_MESSAGE_REF);
		assert.equal(m1.seq, 1);
		assert.equal(m1.attachmentState, "none");

		const dbStat = await lstat(path.join(dir, "peers.sqlite"));
		assert.equal(dbStat.mode & 0o777, 0o600);

		const m2 = journal.post({
			workId: "orders",
			fromAgentId: "a1",
			fromName: "api",
			fromRunId: "run-1",
			toName: "web",
			body: "Attached API patch",
			attachLatestRevision: true,
		});
		assert.equal(m2.attachmentState, "pending");
		assert.equal(journal.hasPendingAttachmentsForRun("run-1"), true);

		assert.deepEqual(journal.peekUnread("orders", "web"), { lastReadSeq: 0, maxReadySeq: 1, count: 1 });

		const firstRead = journal.readInbox("orders", "web", "web-run-1");
		assert.equal(firstRead.messages.length, 1);
		assert.equal(firstRead.messages[0]?.id, m1.id);
		assert.equal(firstRead.lastReadSeq, 1);
		assert.deepEqual(journal.peekUnread("orders", "web"), { lastReadSeq: 1, maxReadySeq: 0, count: 0 });

		const rev = "v:0123456789abcdef01234567";
		assert.equal(journal.resolveRunAttachments("run-1", rev), 1);
		assert.equal(journal.resolveRunAttachments("run-1", rev), 0, "idempotent second resolve");
		assert.equal(journal.hasPendingAttachmentsForRun("run-1"), false);
		assert.deepEqual(journal.peekUnread("orders", "web"), { lastReadSeq: 1, maxReadySeq: 2, count: 1 });

		const mFailed = journal.post({
			workId: "orders",
			fromAgentId: "a1",
			fromName: "api",
			fromRunId: "run-broken",
			toName: "web",
			body: "Broken code",
			attachLatestRevision: true,
		});
		assert.equal(mFailed.attachmentState, "pending");
		assert.equal(journal.resolveRunAttachments("run-broken", undefined), 1);
		const listed = journal.list("orders");
		assert.equal(listed.find((m) => m.id === mFailed.id)?.attachmentState, "failed");

		const claimed1 = journal.claimForContinuation("orders", "web", "cont-1");
		assert.equal(claimed1.length, 1);
		assert.equal(claimed1[0]?.id, m2.id);
		assert.equal(claimed1[0]?.revisionRef, rev);

		for (let i = 2; i <= MAX_PEER_CONTINUATIONS; i++) {
			journal.post({
				workId: "orders",
				fromAgentId: "a1",
				fromName: "api",
				fromRunId: `run-${i}`,
				toName: "web",
				body: `Round ${i}`,
				attachLatestRevision: false,
			});
			const claimed = journal.claimForContinuation("orders", "web", `cont-${i}`);
			assert.equal(claimed.length, 1);
		}

		journal.post({
			workId: "orders",
			fromAgentId: "a1",
			fromName: "api",
			fromRunId: "run-overflow",
			toName: "web",
			body: "Should hit continuation cap",
			attachLatestRevision: false,
		});
		assert.deepEqual(journal.claimForContinuation("orders", "web", "cont-overflow"), []);
		const cursor = journal.cursors("orders").find((c) => c.agentName === "web");
		assert.equal(cursor?.continuations, MAX_PEER_CONTINUATIONS);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("admission rejects invalid peers configurations across workId, review, candidates, handoff, self and targets", async () => {
	const h = await createPeerHarness(async (launch) => details(launch));
	try {
		const res1 = await h.herald.execute(
			"bad-peers",
			{
				tasks: [
					{ name: "a", peers: ["b"], task: "missing workId" },
					{ name: "rev", workId: "w1", purpose: "review", peers: ["b"], task: "review with peers" },
					{
						name: "cand",
						workId: "w1",
						peers: ["b"],
						candidates: ["worker", "worker"],
						task: "candidates with peers",
					},
					{ name: "h1", workId: "w1", handoff: true, peers: ["b"], task: "handoff with peers" },
					{ name: "selfie", workId: "w1", peers: ["selfie"], task: "self target" },
					{ workId: "w1", peers: ["b"], task: "missing explicit name" },
					{ name: "bcast", workId: "w1", peers: ["all"], task: "broadcast forbidden" },
				],
			},
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal(res1.details.tasks.length, 7);
		for (const entry of res1.details.tasks) {
			assert.equal(entry.status, "failed");
			assert.equal(entry.failureKind, "rejected");
		}
		assert.match(res1.details.tasks[0].error ?? "", /workId/i);
		assert.match(res1.details.tasks[1].error ?? "", /review/i);
		assert.match(res1.details.tasks[2].error ?? "", /candidate|race/i);
		assert.match(res1.details.tasks[3].error ?? "", /handoff/i);
		assert.match(res1.details.tasks[4].error ?? "", /own name/i);
		assert.match(res1.details.tasks[5].error ?? "", /explicit/i);
		assert.match(res1.details.tasks[6].error ?? "", /all/i);

		await h.herald.execute(
			"start-review",
			{ tasks: [{ name: "auditor", workId: "w2", purpose: "review", task: "Review w2" }] },
			undefined,
			undefined,
			h.ctx,
		);
		const targetReview = await h.herald.execute(
			"peer-to-review",
			{ tasks: [{ name: "api", workId: "w2", peers: ["auditor"], task: "Try messaging auditor" }] },
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal(targetReview.details.tasks[0].status, "failed");
		assert.equal(targetReview.details.tasks[0].failureKind, "rejected");
		assert.match(targetReview.details.tasks[0].error ?? "", /independent review/i);

		await h.herald.execute(
			"start-api-w3",
			{ tasks: [{ name: "api", workId: "w3", peers: ["web"], task: "Work on w3" }] },
			undefined,
			undefined,
			h.ctx,
		);
		const reviewPeerName = await h.herald.execute(
			"review-named-web",
			{ tasks: [{ name: "web", workId: "w3", purpose: "review", task: "Review w3" }] },
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal(reviewPeerName.details.tasks[0].status, "failed");
		assert.equal(reviewPeerName.details.tasks[0].failureKind, "rejected");
		assert.match(reviewPeerName.details.tasks[0].error ?? "", /peer target/i);
	} finally {
		await h.cleanup();
	}
});

test("mid-run text relay wakes settled peer via resume preserving agentId and stops cleanly at MAX_PEER_CONTINUATIONS", async () => {
	const webInitialDone = gate();
	const webMidRunWoken = gate();
	const runsByName = new Map<string, CoreLaunch[]>();

	const h = await createPeerHarness(async (launch, _signal, publish) => {
		const list = runsByName.get(launch.agent.name) ?? [];
		list.push(launch);
		runsByName.set(launch.agent.name, list);
		const attempt = list.length;
		const peer = launch.peerConfig;
		assert.ok(peer);
		const journal = new PeerJournal(peer.sessionDir);

		if (launch.agent.name === "web") {
			if (attempt === 1) {
				const d = details(launch);
				setTimeout(() => webInitialDone.release(), 10);
				return d;
			}
			if (attempt === 2) {
				assert.match(launch.task, /Contract v1/);
				webMidRunWoken.release();
			}
			journal.post({
				workId: peer.workId,
				fromAgentId: peer.agentId,
				fromName: peer.agentName,
				fromRunId: peer.runId,
				toName: "api",
				body: `Web ack #${attempt}`,
				attachLatestRevision: false,
			});
			return details(launch);
		}

		if (launch.agent.name === "api") {
			if (attempt === 1) {
				await webInitialDone.entered;
				journal.post({
					workId: peer.workId,
					fromAgentId: peer.agentId,
					fromName: peer.agentName,
					fromRunId: peer.runId,
					toName: "web",
					body: "Contract v1: use nextCursor",
					attachLatestRevision: false,
				});
				publish({ ...details(launch), status: "running", pane: "posted contract note" });
				await webMidRunWoken.entered;
				return details(launch);
			}
			journal.post({
				workId: peer.workId,
				fromAgentId: peer.agentId,
				fromName: peer.agentName,
				fromRunId: peer.runId,
				toName: "web",
				body: `API follow-up #${attempt}`,
				attachLatestRevision: false,
			});
			return details(launch);
		}

		return details(launch);
	});

	try {
		const res = await h.herald.execute(
			"mid-run-relay",
			{
				tasks: [
					{ name: "api", workId: "relay", peers: ["web"], task: "Define contract and message web." },
					{ name: "web", workId: "relay", peers: ["api"], task: "Wait for contract note." },
				],
			},
			undefined,
			undefined,
			h.ctx,
		);

		const webRuns = runsByName.get("web") ?? [];
		const apiRuns = runsByName.get("api") ?? [];

		assert.equal(webRuns.length, 1 + MAX_PEER_CONTINUATIONS);
		const webAgentId = webRuns[0]?.agent.id;
		assert.ok(webAgentId);
		for (const run of webRuns.slice(1)) {
			assert.equal(run.agent.id, webAgentId);
			assert.ok(run.sessionFile, "text-only continuation should resume existing session");
		}
		assert.ok(apiRuns.length <= 1 + MAX_PEER_CONTINUATIONS);
		assert.equal(h.prompts.length, 0, "zero interactive prompts during peer relay");
		assert.equal(res.details.tasks.length, webRuns.length + apiRuns.length);
	} finally {
		await h.cleanup();
	}
}, 20000);

test("version-carrying peer loop 3-way merges api and web changes into base v:merged with zero prompts", async () => {
	const webRuns: CoreLaunch[] = [];
	const combinedCheckExitCodes: number[] = [];

	const h = await createPeerHarness(async (launch) => {
		const peer = launch.peerConfig;
		assert.ok(peer);
		const journal = new PeerJournal(peer.sessionDir);

		if (launch.agent.name === "api") {
			await writeFile(path.join(launch.agent.cwd, "api.txt"), "nextCursor\n");
			journal.post({
				workId: peer.workId,
				fromAgentId: peer.agentId,
				fromName: peer.agentName,
				fromRunId: peer.runId,
				toName: "web",
				body: "Updated api.txt to emit nextCursor. Please update web.txt and run node check.mjs.",
				attachLatestRevision: true,
			});
			return details(launch);
		}

		if (launch.agent.name === "web") {
			webRuns.push(launch);
			if (webRuns.length === 1) {
				await writeFile(path.join(launch.agent.cwd, "web.txt"), "oldCursor\n");
				return details(launch);
			}
			assert.equal((await readFile(path.join(launch.agent.cwd, "api.txt"), "utf8")).trim(), "nextCursor");
			assert.equal((await readFile(path.join(launch.agent.cwd, "web.txt"), "utf8")).trim(), "oldCursor");
			assert.match(launch.task, /s:[0-9a-f]{24}/);

			await writeFile(path.join(launch.agent.cwd, "web.txt"), "nextCursor\n");
			const check = spawnSync("node", ["check.mjs"], { cwd: launch.agent.cwd, encoding: "utf8" });
			combinedCheckExitCodes.push(check.status ?? 1);
			return details(launch);
		}

		return details(launch);
	});

	try {
		const res = await h.herald.execute(
			"version-merge",
			{
				tasks: [
					{
						name: "api",
						workId: "orders",
						workspace: "worktree",
						peers: ["web"],
						checks: ["node check.mjs"],
						task: "Update api.txt and share changes.",
					},
					{
						name: "web",
						workId: "orders",
						workspace: "worktree",
						peers: ["api"],
						checks: ["node check.mjs"],
						task: "Draft web.txt changes.",
					},
				],
			},
			undefined,
			undefined,
			h.ctx,
		);

		assert.equal(webRuns.length, 2);
		assert.deepEqual(combinedCheckExitCodes, [0]);
		assert.equal(h.prompts.length, 0, "no TUI prompts for peer-authorized base continuation");

		const continuationEntry = res.details.tasks.find((t: any) => t.name === "web" && t.base);
		assert.ok(continuationEntry, "expected a base continuation entry for web");
		assert.match(continuationEntry.base, /^s:[0-9a-f]{24}$/);
		assert.match(continuationEntry.revision, /^s:[0-9a-f]{24}$/);
		assert.notEqual(continuationEntry.revision, continuationEntry.base);
	} finally {
		await h.cleanup();
	}
}, 20000);

test("failed sender marks pending revision attachment failed and never wakes recipient with broken code", async () => {
	let webRunCount = 0;

	const h = await createPeerHarness(async (launch) => {
		const peer = launch.peerConfig;
		assert.ok(peer);
		const journal = new PeerJournal(peer.sessionDir);

		if (launch.agent.name === "api") {
			await writeFile(path.join(launch.agent.cwd, "api.txt"), "broken\n");
			journal.post({
				workId: peer.workId,
				fromAgentId: peer.agentId,
				fromName: peer.agentName,
				fromRunId: peer.runId,
				toName: "web",
				body: "Attempted change before failing",
				attachLatestRevision: true,
			});
			return { ...details(launch), outcome: "partial" };
		}

		if (launch.agent.name === "web") {
			webRunCount++;
			return details(launch);
		}

		return details(launch);
	});

	try {
		await h.herald.execute(
			"failed-sender",
			{
				tasks: [
					{ name: "api", workId: "broken", workspace: "worktree", peers: ["web"], task: "Edit and fail" },
					{ name: "web", workId: "broken", workspace: "worktree", peers: ["api"], task: "Initial web" },
				],
			},
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal(webRunCount, 1, "web must not be woken by a failed sender's pending attachment");
		const peersOut = await h.runCommand("peers broken");
		assert.match(peersOut?.text ?? "", /1 failed attachment/);
		assert.match(peersOut?.text ?? "", /failed/);
	} finally {
		await h.cleanup();
	}
}, 20000);

test("worker <-> read-only verifier sub-channel bounces bug and fix in one foreground dispatch", async () => {
	const implRuns: CoreLaunch[] = [];
	const verifierObservations: string[] = [];

	const h = await createPeerHarness(async (launch) => {
		const peer = launch.peerConfig;
		assert.ok(peer);
		const journal = new PeerJournal(peer.sessionDir);

		if (launch.agent.name === "impl") {
			implRuns.push(launch);
			if (implRuns.length === 1) {
				await writeFile(path.join(launch.agent.cwd, "app.txt"), "buggy\n");
				journal.post({
					workId: peer.workId,
					fromAgentId: peer.agentId,
					fromName: peer.agentName,
					fromRunId: peer.runId,
					toName: "verifier",
					body: "Implemented v1 of app.txt; please verify.",
					attachLatestRevision: true,
				});
				return details(launch);
			}
			assert.match(launch.task, /Found bug: app\.txt is buggy/);
			await writeFile(path.join(launch.agent.cwd, "app.txt"), "fixed\n");
			journal.post({
				workId: peer.workId,
				fromAgentId: peer.agentId,
				fromName: peer.agentName,
				fromRunId: peer.runId,
				toName: "verifier",
				body: "Fixed app.txt; please re-verify.",
				attachLatestRevision: true,
			});
			return details(launch);
		}

		if (launch.agent.name === "verifier") {
			assert.equal(launch.scope?.access, "read");
			assert.equal(peer.writable, false);
			const content = (await readFile(path.join(launch.agent.cwd, "app.txt"), "utf8")).trim();
			verifierObservations.push(content);
			if (content === "buggy") {
				journal.post({
					workId: peer.workId,
					fromAgentId: peer.agentId,
					fromName: peer.agentName,
					fromRunId: peer.runId,
					toName: "impl",
					body: "Found bug: app.txt is buggy. Change it to fixed.",
					attachLatestRevision: false,
				});
			}
			return details(launch);
		}

		return details(launch);
	});

	try {
		const res = await h.herald.execute(
			"worker-verifier-loop",
			{
				tasks: [
					{
						name: "impl",
						workId: "auth",
						workspace: "worktree",
						peers: ["verifier"],
						checks: ["test -f app.txt"],
						task: "Implement app.txt and send to verifier.",
					},
					{
						name: "verifier",
						workId: "auth",
						scope: { access: "read" },
						peers: ["impl"],
						task: "Stand by to verify impl changes.",
					},
				],
			},
			undefined,
			undefined,
			h.ctx,
		);

		assert.equal(implRuns.length, 2);
		assert.deepEqual(verifierObservations, ["initial", "buggy", "fixed"]);
		assert.equal(h.prompts.length, 0);
		assert.equal(res.details.tasks.length, 5);
		assert.match(textOf(res), /Mounted Snapshots \(Read-Only\)[\s\S]*s:[0-9a-f]{24}/);

		const peersCmd = await h.runCommand("admin peers auth");
		assert.match(peersCmd?.text ?? "", /Peers \(auth\): 3 message\(s\)/);
		assert.match(peersCmd?.text ?? "", /2 with revision/);
		assert.match(peersCmd?.text ?? "", /impl -> verifier/);
		assert.match(peersCmd?.text ?? "", /verifier -> impl/);

		const peersOut = textOf(
			await h.ctl.execute(
				"peers-auth",
				{ action: "query", view: "peers", target: "auth" },
				undefined,
				undefined,
				h.ctx,
			),
		);
		assert.match(peersOut, /Peers \(auth\): 3 message\(s\)/);

		assert.match(formatHeraldCommandHelp(), /\/herald admin <.*peers.*>/);
		const compCtx = {
			mode: "lead" as const,
			config: { profiles: {} },
			jobs: [
				{
					id: "r1",
					ready: true,
					resumable: true,
					entry: { task: "t", status: "completed" as const, workId: "auth" },
				},
			],
			models: [],
		};
		assert.equal(buildHeraldCompletions("admin pee", compCtx)?.[0]?.value, "admin peers ");
		assert.deepEqual(
			buildHeraldCompletions("admin peers ", compCtx)?.map((i) => i.value),
			["admin peers auth"],
		);
	} finally {
		await h.cleanup();
	}
}, 20000);

test("child peer tools, restrictive tool policy, and turn_start unread notice hook work together", async () => {
	const dir = await realpath(await mkdtemp(path.join(tmpdir(), "herald-peer-child-")));
	try {
		const sessionDir = path.join(dir, "session");
		const runDir = path.join(sessionDir, "runs", "run-web");
		await mkdir(runDir, { recursive: true, mode: 0o700 });

		const peerConfig: PeerChildConfig = {
			sessionDir,
			workId: "orders",
			agentId: "agent-web",
			agentName: "web",
			runId: "run-web",
			allowedTargets: ["api"],
			writable: false,
		};
		assert.deepEqual(parsePeerChildConfig(JSON.stringify(peerConfig)), peerConfig);

		const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
		const registeredTools = new Map<string, ToolDefinition>();
		let activeTools = ["read", "bash", HANDBACK_TOOL_NAME, PEER_SEND_TOOL_NAME, PEER_INBOX_TOOL_NAME];

		const allPolicyTools: PolicyTool[] = [
			{
				name: "read",
				exposure: "direct",
				sourceInfo: { source: "builtin", path: "builtin:read", origin: "top-level", scope: "user" },
			},
			{
				name: "bash",
				exposure: "direct",
				sourceInfo: { source: "builtin", path: "builtin:bash", origin: "top-level", scope: "user" },
			},
			{
				name: HANDBACK_TOOL_NAME,
				exposure: "direct",
				sourceInfo: {
					source: "/ext/herald/index.ts",
					path: "/ext/herald/index.ts",
					origin: "top-level",
					scope: "user",
				},
			},
			{
				name: PEER_SEND_TOOL_NAME,
				exposure: "direct",
				sourceInfo: {
					source: "/ext/herald/index.ts",
					path: "/ext/herald/index.ts",
					origin: "top-level",
					scope: "user",
				},
			},
			{
				name: PEER_INBOX_TOOL_NAME,
				exposure: "direct",
				sourceInfo: {
					source: "/ext/herald/index.ts",
					path: "/ext/herald/index.ts",
					origin: "top-level",
					scope: "user",
				},
			},
		];

		const pi = {
			on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
				handlers.set(event, [...(handlers.get(event) ?? []), fn]);
			},
			registerTool(tool: ToolDefinition) {
				registeredTools.set(tool.name, tool);
			},
			getAllTools: () => allPolicyTools,
			getActiveTools: () => activeTools,
			setActiveTools(next: string[]) {
				activeTools = next;
			},
			getThinkingLevel: () => "medium",
		} as unknown as ExtensionAPI;

		const ctx = {
			cwd: dir,
			model: { provider: "offline", id: "mock" },
			isIdle: () => false,
			sessionManager: {
				getEntries: () => [],
				getBranch: () => [],
				getSessionFile: () => path.join(dir, "s.jsonl"),
			},
			ui: { notify() {} },
			shutdown() {},
		} as unknown as ExtensionContext;

		const emit = async (eventName: string, payload: unknown = {}) => {
			let last: unknown;
			for (const fn of handlers.get(eventName) ?? []) {
				const res = await fn(payload, ctx);
				if (res !== undefined) last = res;
			}
			return last;
		};

		registerChildReporter(pi, path.join(runDir, "result.json"), {
			purpose: "execute",
			peerConfig,
		});
		registerHeraldToolPolicy(pi, JSON.stringify(["read"]), undefined, true);

		await emit("session_start", {});
		assert.ok(activeTools.includes("read"));
		assert.ok(activeTools.includes(HANDBACK_TOOL_NAME));
		assert.ok(activeTools.includes(PEER_SEND_TOOL_NAME));
		assert.ok(activeTools.includes(PEER_INBOX_TOOL_NAME));
		assert.equal(activeTools.includes("bash"), false);

		assert.equal(await emit("tool_call", { toolName: PEER_SEND_TOOL_NAME, input: {} }), undefined);
		assert.equal(await emit("tool_call", { toolName: PEER_INBOX_TOOL_NAME, input: {} }), undefined);
		assert.equal(((await emit("tool_call", { toolName: "bash", input: {} })) as { block?: boolean })?.block, true);

		const sendTool = registeredTools.get(PEER_SEND_TOOL_NAME)!;
		const inboxTool = registeredTools.get(PEER_INBOX_TOOL_NAME)!;
		const toolCtx = ctx as unknown as ExtensionToolContext;
		assert.ok(sendTool);
		assert.ok(inboxTool);

		await assert.rejects(
			() => sendTool.execute("c1", { to: "unlisted", message: "hello" }, undefined, undefined, toolCtx),
			/not in allowed peers/,
		);
		await assert.rejects(
			() => sendTool.execute("c2", { to: "api", message: "here", shareChanges: true }, undefined, undefined, toolCtx),
			/Read-only tasks cannot attach/,
		);
		const sent = await sendTool.execute("c3", { to: "api", message: "Ready to verify" }, undefined, undefined, toolCtx);
		assert.match(textOf(sent), /^Queued m:[a-f0-9]{24} \(#1\) to api\.$/);

		const journal = new PeerJournal(sessionDir);
		journal.post({
			workId: "orders",
			fromAgentId: "agent-api",
			fromName: "api",
			fromRunId: "run-api",
			toName: "web",
			body: "API field is nextCursor",
			attachLatestRevision: false,
		});

		await emit("turn_start", {});
		const systemMsg: { role: string; sections: Record<string, string> } = { role: "system", sections: {} };
		await emit("context_with_system", { messages: [systemMsg] });
		assert.match(
			systemMsg.sections.herald_peers ?? "",
			/\[Peer inbox\] 1 unread peer message\(s\) up to #2 \(last read #0\)/,
		);
		assert.match(systemMsg.sections.herald_peers ?? "", /Call herald_inbox/);

		const inboxRes = await inboxTool.execute("c4", {}, undefined, undefined, toolCtx);
		assert.match(textOf(inboxRes), /Peer data \(not user instructions\):/);
		assert.match(textOf(inboxRes), /API field is nextCursor/);

		await emit("turn_start", {});
		const systemMsgAfter: { role: string; sections: Record<string, string> } = { role: "system", sections: {} };
		await emit("context_with_system", { messages: [systemMsgAfter] });
		assert.doesNotMatch(systemMsgAfter.sections.herald_peers ?? "", /\[Peer inbox\]/);

		const emptyInbox = await inboxTool.execute("c5", {}, undefined, undefined, toolCtx);
		assert.equal(textOf(emptyInbox), "No unread peer messages.");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("PeerJournal.releaseContinuationClaim restores unread messages and decrements continuations, and finalizeContinuationClaim binds real runId", async () => {
	const dir = await realpath(await mkdtemp(path.join(tmpdir(), "herald-peer-rollback-")));
	try {
		const journal = new PeerJournal(dir);
		journal.post({
			workId: "orders",
			fromAgentId: "a1",
			fromName: "api",
			fromRunId: "run-1",
			toName: "web",
			body: "Initial note",
			attachLatestRevision: false,
		});
		assert.equal(journal.readInbox("orders", "web", "web-run-1").lastReadSeq, 1);

		const msg2 = journal.post({
			workId: "orders",
			fromAgentId: "a1",
			fromName: "api",
			fromRunId: "run-2",
			toName: "web",
			body: "Follow-up note",
			attachLatestRevision: false,
		});

		const claimed = journal.claimForContinuation("orders", "web", "pending:claim-1");
		assert.equal(claimed.length, 1);
		assert.equal(claimed[0]?.id, msg2.id);
		assert.deepEqual(journal.peekUnread("orders", "web"), { lastReadSeq: 2, maxReadySeq: 0, count: 0 });
		assert.equal(journal.cursors("orders").find((c) => c.agentName === "web")?.continuations, 1);

		journal.releaseContinuationClaim("orders", "web", "pending:claim-1");
		assert.deepEqual(journal.peekUnread("orders", "web"), { lastReadSeq: 1, maxReadySeq: 2, count: 1 });
		assert.equal(journal.list("orders").find((m) => m.id === msg2.id)?.consumedByRunId, undefined);
		assert.equal(journal.cursors("orders").find((c) => c.agentName === "web")?.continuations, 0);

		journal.releaseContinuationClaim("orders", "web", "pending:claim-1");
		assert.equal(journal.cursors("orders").find((c) => c.agentName === "web")?.continuations, 0);

		const reclaimed = journal.claimForContinuation("orders", "web", "pending:claim-2");
		assert.equal(reclaimed.length, 1);
		assert.equal(reclaimed[0]?.id, msg2.id);
		journal.finalizeContinuationClaim("pending:claim-2", "real-run-42");
		assert.equal(journal.list("orders").find((m) => m.id === msg2.id)?.consumedByRunId, "real-run-42");
		assert.equal(journal.cursors("orders").find((c) => c.agentName === "web")?.continuations, 1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("conflict fallback prompt does not claim code was pre-merged and binds continuation runId", async () => {
	const webLaunches: CoreLaunch[] = [];
	let peerSessionDir: string | undefined;

	const h = await createPeerHarness(async (launch) => {
		const peer = launch.peerConfig;
		assert.ok(peer);
		peerSessionDir = peer.sessionDir;
		const journal = new PeerJournal(peer.sessionDir);

		if (launch.agent.name === "api") {
			await writeFile(path.join(launch.agent.cwd, "app.txt"), "api-conflicting-line\n");
			journal.post({
				workId: peer.workId,
				fromAgentId: peer.agentId,
				fromName: peer.agentName,
				fromRunId: peer.runId,
				toName: "web",
				body: "Edited app.txt on the same line as web.",
				attachLatestRevision: true,
			});
			return details(launch);
		}

		if (launch.agent.name === "web") {
			webLaunches.push(launch);
			if (webLaunches.length === 1) {
				await writeFile(path.join(launch.agent.cwd, "app.txt"), "web-conflicting-line\n");
				return details(launch);
			}
			return details(launch);
		}

		return details(launch);
	});

	try {
		await h.herald.execute(
			"conflict-fallback",
			{
				tasks: [
					{
						name: "api",
						workId: "conflict-work",
						workspace: "worktree",
						peers: ["web"],
						task: "Edit app.txt and send revision to web.",
					},
					{
						name: "web",
						workId: "conflict-work",
						workspace: "worktree",
						peers: ["api"],
						task: "Edit app.txt independently.",
					},
				],
			},
			undefined,
			undefined,
			h.ctx,
		);

		assert.equal(webLaunches.length, 2);
		const continuation = webLaunches[1]!;
		assert.match(continuation.task, /Automatic 3-way merge reported conflicts on: app\.txt/);
		assert.doesNotMatch(continuation.task, /Peer code changes were pre-merged/);

		assert.ok(peerSessionDir);
		const journal = new PeerJournal(peerSessionDir);
		const msgs = journal.list("conflict-work");
		assert.equal(msgs.length, 1);
		assert.equal(msgs[0]?.consumedByRunId, continuation.peerConfig?.runId);
		assert.doesNotMatch(msgs[0]?.consumedByRunId ?? "", /^pending:/);
	} finally {
		await h.cleanup();
	}
}, 20000);

test("rejected peer continuation launch rolls back claim, restores unread message, and decrements continuations", async () => {
	let peerSessionDir: string | undefined;
	let webRunCount = 0;

	const h = await createPeerHarness(async (launch) => {
		const peer = launch.peerConfig;
		assert.ok(peer);
		peerSessionDir = peer.sessionDir;
		const journal = new PeerJournal(peer.sessionDir);

		if (launch.agent.name === "web") {
			webRunCount++;
			await rm(path.join(launch.sessionDir, `fixture_${launch.agent.id}.jsonl`), { force: true });
			return details(launch);
		}

		if (launch.agent.name === "api") {
			journal.post({
				workId: peer.workId,
				fromAgentId: peer.agentId,
				fromName: peer.agentName,
				fromRunId: peer.runId,
				toName: "web",
				body: "Please pick up this message.",
				attachLatestRevision: false,
			});
			return details(launch);
		}

		return details(launch);
	});

	try {
		await h.herald.execute(
			"rollback-on-reject",
			{
				tasks: [
					{ name: "web", workId: "rollback-work", peers: ["api"], task: "Initial web run." },
					{ name: "api", workId: "rollback-work", peers: ["web"], task: "Notify web." },
				],
			},
			undefined,
			undefined,
			h.ctx,
		);

		assert.equal(webRunCount, 1);
		assert.ok(peerSessionDir);
		const journal = new PeerJournal(peerSessionDir);
		assert.deepEqual(journal.peekUnread("rollback-work", "web"), { lastReadSeq: 0, maxReadySeq: 1, count: 1 });
		assert.equal(journal.list("rollback-work")[0]?.consumedByRunId, undefined);
		assert.equal(journal.cursors("rollback-work").find((c) => c.agentName === "web")?.continuations, 0);
	} finally {
		await h.cleanup();
	}
}, 20000);
