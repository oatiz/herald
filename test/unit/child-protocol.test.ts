import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionEntry, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { sourceRevision } from "../../src/checks.ts";
import { registerChild, registerChildReporter } from "../../src/child.ts";
import { observedChoice } from "../../src/config.ts";
import {
	formatHandbackMarkdown,
	HANDBACK_TOOL_NAME,
	parsePlainHandback,
	readChildPreview,
	readChildResult,
	readSteerAck,
	requestSteer,
} from "../../src/protocol.ts";
import { readSessionMetrics, recover } from "../../src/storage.ts";
import type { BatchEntry } from "../../src/types.ts";

const parseStatusOutcome = (text: string) => parsePlainHandback(text).outcome;
const sendSteer = async (dir: string, message: string, signal?: AbortSignal, timeoutMs?: number) => {
	const { id, state, reason } = await requestSteer(dir, message, signal, timeoutMs);
	return reason ? `Steer ${id} ${state}: ${reason}` : `Steer ${id} ${state}.`;
};

interface FakeHarness {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	tools: Map<string, ToolDefinition>;
	sentMessages: Array<{ content: unknown; options: unknown }>;
	emit(event: string, payload?: unknown): Promise<unknown>;
	setIdle(idle: boolean): void;
	setEntries(entries: SessionEntry[], branch?: SessionEntry[]): void;
	isShutdown(): boolean;
}

function makeUsage(input: number, output: number, costTotal: number) {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: costTotal },
	};
}

function makeAssistantEntry(
	id: string,
	text: string | null,
	opts?: { stopReason?: string; usage?: ReturnType<typeof makeUsage>; errorMessage?: string },
): SessionEntry {
	const content =
		text === null
			? [{ type: "toolCall", id: "tc-1", name: HANDBACK_TOOL_NAME, arguments: {} }]
			: [{ type: "text", text }];
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: new Date().toISOString(),
		message: {
			role: "assistant",
			content,
			provider: "test-provider",
			model: "test-model",
			stopReason: opts?.stopReason ?? "stop",
			...(opts?.errorMessage ? { errorMessage: opts.errorMessage } : {}),
			...(opts?.usage ? { usage: opts.usage } : {}),
		},
	} as unknown as SessionEntry;
}

function createFakeHarness(
	dir: string,
	opts?: { includeRegisterTool?: boolean; includeSendUserMessage?: boolean },
): FakeHarness {
	const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
	const tools = new Map<string, ToolDefinition>();
	const sentMessages: Array<{ content: unknown; options: unknown }> = [];
	let idle = false;
	let shutdownCalled = false;
	let currentEntries: SessionEntry[] = [];
	let currentBranch: SessionEntry[] = [];

	const piObj: Record<string, unknown> = {
		on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
			handlers.set(event, [...(handlers.get(event) ?? []), fn]);
		},
		getThinkingLevel: () => "medium",
	};

	if (opts?.includeRegisterTool !== false) {
		piObj.registerTool = (tool: ToolDefinition) => {
			tools.set(tool.name, tool);
		};
	}

	if (opts?.includeSendUserMessage !== false) {
		piObj.sendUserMessage = (content: unknown, options: unknown) => {
			sentMessages.push({ content, options });
		};
	}

	const ctx = {
		cwd: dir,
		model: { provider: "test-provider", id: "test-model" },
		isIdle: () => idle,
		getContextUsage: () => ({ tokens: 1200, contextWindow: 100_000, percent: 1.2 }),
		sessionManager: {
			getEntries: () => currentEntries,
			getBranch: () => currentBranch,
			getSessionFile: () => path.join(dir, "session.jsonl"),
		},
		shutdown() {
			shutdownCalled = true;
		},
	} as unknown as ExtensionContext;

	return {
		pi: piObj as unknown as ExtensionAPI,
		ctx,
		tools,
		sentMessages,
		async emit(event: string, payload?: unknown) {
			let result: unknown;
			for (const fn of handlers.get(event) ?? []) result = await fn(payload, ctx);
			return result;
		},
		setIdle(value: boolean) {
			idle = value;
		},
		setEntries(entries: SessionEntry[], branch?: SessionEntry[]) {
			currentEntries = entries;
			currentBranch = branch ?? entries;
		},
		isShutdown: () => shutdownCalled,
	};
}

test("parseStatusOutcome parses unique standalone Status lines and rejects missing or ambiguous cases", () => {
	assert.equal(parseStatusOutcome("Status: done\nAll verified."), "done");
	assert.equal(
		parseStatusOutcome("Checked files.\nRan tests.\nLooks good.\nStatus: partial\nRemaining: docs."),
		"partial",
	);
	assert.equal(parseStatusOutcome("**Status: blocked**\nMissing credentials."), "blocked");
	assert.equal(parseStatusOutcome("`Status: done`\nFinished."), "done");
	assert.equal(parseStatusOutcome("All tests passed without a status line."), "unknown");
	assert.equal(parseStatusOutcome("Status: done\nLater:\nStatus: blocked"), "unknown");
	assert.equal(parseStatusOutcome("Status: done\nStatus: done"), "unknown");
	assert.equal(parseStatusOutcome("Status: failed\nCould not run."), "unknown");
	assert.equal(parseStatusOutcome("The CI status: done was observed."), "unknown");
	assert.equal(parseStatusOutcome("Example:\n```markdown\nStatus: done\n```\nNo real status here."), "unknown");

	const parsed = parsePlainHandback("Preamble line.\nStatus: partial\nCompleted A, skipped B.");
	assert.equal(parsed.outcome, "partial");
	assert.equal(parsed.summary, "Preamble line.\nCompleted A, skipped B.");
});

test("plain handbacks keep fenced status examples and drop only the unique outside status", () => {
	const example = [
		"~~~~markdown",
		"Status: blocked",
		"~~~",
		"```",
		"~~~~ still inside",
		"Status: done",
		"~~~~~",
		"```",
		"Status: failed",
		"```",
	].join("\n");
	const text = `${example}\nStatus: partial\nChecked.`.replaceAll("\n", "\r\n");
	assert.equal(parseStatusOutcome(text), "partial");
	assert.deepEqual(parsePlainHandback(text), { outcome: "partial", summary: `${example}\nChecked.` });
	assert.deepEqual(parsePlainHandback("Status: done"), { outcome: "done", summary: "Status: done" });
	const ambiguous = "Status: done\r\nStatus: invalid";
	assert.deepEqual(parsePlainHandback(ambiguous), { outcome: "unknown", summary: ambiguous });
});

test("registerChildReporter isolates resumed session boundary for output, usage, handback, and preview", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-resume-"));
	try {
		const resultPath = path.join(dir, "result.json");
		const previewPath = path.join(dir, "preview.json");
		const harness = createFakeHarness(dir);

		const historical = [
			makeAssistantEntry("hist-1", "Status: done\nOld historical result.", {
				usage: makeUsage(5000, 1000, 0.25),
			}),
		];
		harness.setEntries(historical);
		registerChildReporter(harness.pi, resultPath);

		await harness.emit("session_start", { reason: "resume" });
		await harness.emit("turn_end", {});

		const previewBeforeOutput = await readChildPreview(previewPath);
		assert.ok(previewBeforeOutput);
		assert.equal(previewBeforeOutput.text, "");
		assert.equal(previewBeforeOutput.usage, undefined);

		// Child aborts without producing any new assistant entry: must NOT attribute historical output or usage.
		await harness.emit("agent_settled", { aborted: true });
		const result = await readChildResult(resultPath);
		assert.ok(result);
		assert.equal(result.status, "failed");
		assert.equal(result.output, "");
		assert.equal(result.outcome, undefined);
		assert.equal(result.handback, undefined);
		assert.equal(result.usage, undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("registerChildReporter attributes only post-resume output and usage on resumed run", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-resume-new-"));
	try {
		const resultPath = path.join(dir, "result.json");
		const harness = createFakeHarness(dir);

		const historical = [
			makeAssistantEntry("hist-1", "Status: blocked\nOld failure.", {
				usage: makeUsage(5000, 1000, 0.25),
			}),
		];
		harness.setEntries(historical);
		registerChildReporter(harness.pi, resultPath);
		await harness.emit("session_start", { reason: "resume" });

		const current = makeAssistantEntry("new-1", "Preamble.\nMore info.\nReady.\nStatus: done\nNew work complete.", {
			usage: makeUsage(200, 50, 0.01),
		});
		harness.setEntries([...historical, current]);
		await harness.emit("agent_settled", { aborted: false });

		const result = await readChildResult(resultPath);
		assert.ok(result);
		assert.equal(result.status, "completed");
		assert.equal(result.outcome, "done");
		assert.equal(result.handback?.outcome, "done");
		assert.match(result.output, /New work complete/);
		assert.doesNotMatch(result.output, /Old failure/);
		assert.equal(result.usage?.input, 200);
		assert.equal(result.usage?.output, 50);
		assert.equal(result.usage?.estimatedCostUsd, 0.01);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a resumed child with a missing history tip uses only new entries and the active branch", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-resume-branch-"));
	try {
		const resultPath = path.join(dir, "result.json");
		const harness = createFakeHarness(dir, { includeSendUserMessage: false });
		registerChildReporter(harness.pi, resultPath);
		const root = makeAssistantEntry("root", "Old work", { usage: makeUsage(1000, 200, 1) });
		harness.setEntries([root, makeAssistantEntry("tip", "Old answer")]);
		await harness.emit("session_start", { reason: "resume" });

		const answer = makeAssistantEntry("current", "Status: done\nCurrent answer", { usage: makeUsage(30, 6, 0.25) });
		const other = makeAssistantEntry("other", "Status: blocked", { usage: makeUsage(20, 4, 0.5) });
		harness.setEntries([root, answer, other], [root, answer]);
		await harness.emit("session_compact", {});
		const preview = await readChildPreview(path.join(dir, "preview.json"));
		assert.equal(preview?.usage?.input, 50);
		assert.equal(preview?.usage?.settled, false);
		await harness.emit("agent_settled", { aborted: false });
		const result = await readChildResult(resultPath);
		assert.equal(result?.handback?.summary, "Current answer");
		assert.deepEqual(result?.usage, { ...preview?.usage, settled: true, estimatedCostUsd: 0.75 });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("length-limited replies preserve evidence without confirming a prefix, including old results", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-length-"));
	try {
		const file = path.join(dir, "result.json");
		const harness = createFakeHarness(dir, { includeSendUserMessage: false });
		registerChildReporter(harness.pi, file);
		await harness.emit("session_start", { reason: "startup" });
		const output = "Status: done\nPatched API but";
		harness.setEntries([makeAssistantEntry("cut", output, { stopReason: "length" })]);
		await harness.emit("agent_settled", { aborted: false });
		const raw = JSON.parse(await readFile(file, "utf8"));
		assert.equal(raw.status, "completed");
		assert.equal(raw.output, output);
		assert.equal(raw.outcome, "unknown");
		assert.equal(raw.handback.truncated, true);
		await writeFile(file, JSON.stringify({ ...raw, outcome: "done", handback: parsePlainHandback(output) }));
		const old = await readChildResult(file);
		assert.equal(old?.outcome, "unknown");
		assert.equal(old?.handback?.truncated, true);
		assert.match(old!.handback!.summary, /Patched API/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("herald_report tool terminates cleanly with toolUse stopReason and meaningful Markdown output", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-report-tool-"));
	try {
		const resultPath = path.join(dir, "result.json");
		const harness = createFakeHarness(dir);
		registerChildReporter(harness.pi, resultPath, { purpose: "review" });

		const sections: Record<string, string> = {};
		await harness.emit("before_agent_start", { systemPromptOptions: { sections } });
		assert.ok(sections.herald_handback);
		assert.match(sections.herald_handback, /herald_report/);
		assert.match(sections.herald_handback, /Status: done/);
		assert.match(sections.herald_handback, /complete answer.*summary/i);
		assert.match(sections.herald_handback, /attention/i);
		assert.match(sections.herald_handback, /blockers/i);
		assert.match(sections.herald_handback, /review\.findings.*not blockers/i);
		assert.match(sections.herald_handback, /missingEvidence/i);

		const tool = harness.tools.get(HANDBACK_TOOL_NAME);
		assert.ok(tool);

		// Reject empty summary
		await assert.rejects(async () => {
			await tool.execute(
				"tc-empty",
				{ outcome: "done", summary: "   " } as never,
				undefined,
				undefined,
				harness.ctx as never,
			);
		}, /non-empty summary/);

		const toolResult = await tool.execute(
			"tc-1",
			{
				outcome: "partial",
				summary: "Implemented child protocol.",
				artifacts: ["herald/src/child.ts", "herald/src/steering.ts"],
				verification: ["bun test test/child-protocol.test.ts: pass"],
				remaining: ["Wire parent steer command"],
			} as never,
			undefined,
			undefined,
			harness.ctx as never,
		);
		assert.equal(toolResult.terminate, true);

		// Final assistant message has stopReason "toolUse" and no text content
		harness.setEntries([makeAssistantEntry("a-1", null, { stopReason: "toolUse" })]);
		await harness.emit("agent_settled", { aborted: false });

		const result = await readChildResult(resultPath);
		assert.ok(result);
		assert.equal(result.status, "completed");
		assert.equal(result.stopReason, "toolUse");
		assert.equal(result.outcome, "partial");
		assert.deepEqual(result.handback, {
			outcome: "partial",
			summary: "Implemented child protocol.",
			artifacts: ["herald/src/child.ts", "herald/src/steering.ts"],
			verification: ["bun test test/child-protocol.test.ts: pass"],
			remaining: ["Wire parent steer command"],
		});
		assert.equal(result.output, formatHandbackMarkdown(result.handback));
		assert.match(result.output, /^Status: partial/);
		assert.match(result.output, /### Artifacts/);
		assert.match(result.output, /### Remaining/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("stale herald_report from an earlier non-terminating turn is cleared on next turn_start", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-stale-report-"));
	try {
		const resultPath = path.join(dir, "result.json");
		const harness = createFakeHarness(dir);
		registerChildReporter(harness.pi, resultPath);

		const tool = harness.tools.get(HANDBACK_TOOL_NAME)!;
		await tool.execute(
			"tc-1",
			{ outcome: "done", summary: "Premature report." } as never,
			undefined,
			undefined,
			harness.ctx as never,
		);

		// Another turn runs (e.g. after steering or non-terminating sibling tool)
		await harness.emit("turn_start", {});
		harness.setEntries([makeAssistantEntry("a-2", "Status: blocked\nFound missing API key.")]);
		await harness.emit("agent_settled", { aborted: false });

		const result = await readChildResult(resultPath);
		assert.ok(result);
		assert.equal(result.outcome, "blocked");
		assert.equal(result.handback?.outcome, "blocked");
		assert.match(result.output, /Found missing API key/);
		assert.equal(result.supersededReports, 1);
		assert.equal(JSON.parse(await readFile(path.join(dir, "superseded-1.json"), "utf8")).summary, "Premature report.");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("readChildResult validates optional outcome/handback and accepts text-only results", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-result-"));
	try {
		const plainPath = path.join(dir, "plain.json");
		await writeFile(
			plainPath,
			JSON.stringify({
				version: 1,
				status: "completed",
				output: "Plain output",
				finishedAt: Date.now(),
			}),
		);
		const plain = await readChildResult(plainPath);
		assert.ok(plain);
		assert.equal(plain.outcome, undefined);
		assert.equal(plain.handback, undefined);

		const badOutcomePath = path.join(dir, "bad-outcome.json");
		await writeFile(
			badOutcomePath,
			JSON.stringify({
				version: 1,
				status: "completed",
				outcome: "bogus",
				output: "Bad",
				finishedAt: Date.now(),
			}),
		);
		await assert.rejects(() => readChildResult(badOutcomePath), /Invalid Herald subagent result file/);

		const badHandbackPath = path.join(dir, "bad-handback.json");
		await writeFile(
			badHandbackPath,
			JSON.stringify({
				version: 1,
				status: "completed",
				handback: { outcome: "done", summary: "ok", artifacts: [123] },
				output: "Bad",
				finishedAt: Date.now(),
			}),
		);
		await assert.rejects(() => readChildResult(badHandbackPath), /Invalid Herald subagent result file/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("late instructions retain prior evidence without assigning its outcome to plain text", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-superseded-"));
	try {
		const file = path.join(dir, "result.json");
		const h = createFakeHarness(dir);
		registerChildReporter(h.pi, file);
		await h.emit("session_start");
		const system = { role: "system", sections: { keep: "existing", herald_handback: "original" } };
		await h.emit("context_with_system", { messages: [system] });
		assert.equal(system.sections.herald_handback, "original");
		for (const outcome of ["done", "partial"]) {
			await h.tools
				.get(HANDBACK_TOOL_NAME)!
				.execute(
					"report",
					{ outcome, summary: "old", verification: ["check"] } as never,
					undefined,
					undefined,
					h.ctx as never,
				);
			await h.emit("turn_start");
			await h.emit("message_start", { message: { role: "user", content: "revise" } });
			await h.emit("context_with_system", { messages: [system] });
			assert.match(system.sections.herald_handback, /fresh outcome.*Status: done/s);
			assert.equal(system.sections.keep, "existing");
		}
		await h.emit("turn_start");
		h.setEntries([makeAssistantEntry("new", "Revised answer")]);
		await h.emit("agent_settled", { aborted: false });
		const result = await readChildResult(file);
		assert.equal(result?.status, "completed");
		assert.equal(result?.supersededReports, 2);
		assert.deepEqual(result?.handback, { outcome: "unknown", summary: "Revised answer" });
		assert.equal(result?.output, "Revised answer");
		assert.equal(h.sentMessages.length, 0);
		for (const [index, outcome] of ["done", "partial"].entries()) {
			assert.deepEqual(JSON.parse(await readFile(path.join(dir, `superseded-${index + 1}.json`), "utf8")), {
				outcome,
				summary: "old",
				verification: ["check"],
			});
		}
		await writeFile(file, JSON.stringify({ ...result, supersededReports: -1 }));
		await assert.rejects(readChildResult(file), /Invalid Herald/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("steering delivers to running child with deliverAs steer, no expansion, and distinct queued vs delivered ack", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-steer-live-"));
	try {
		const resultPath = path.join(dir, "result.json");
		const harness = createFakeHarness(dir);
		registerChildReporter(harness.pi, resultPath);

		await harness.emit("session_start", { reason: "startup" });
		await harness.emit("agent_start", {});

		// 1. Queued but not yet delivered within parent's bounded wait
		const queuedReceipt = await sendSteer(dir, "/skill:should-not-expand focus on tests", undefined, 250);
		assert.match(queuedReceipt, /\bqueued\b/);
		assert.doesNotMatch(queuedReceipt, /\bdelivered\b/);
		assert.equal(harness.sentMessages.length, 1);
		assert.equal(harness.sentMessages[0]!.content, "/skill:should-not-expand focus on tests");
		assert.deepEqual(harness.sentMessages[0]!.options, {
			deliverAs: "steer",
			expandPromptTemplates: false,
		});

		// Simulate Pi delivering the queued steering message into the conversation
		await harness.emit("message_start", {
			message: { role: "user", content: "/skill:should-not-expand focus on tests" },
		});

		// Verify ack file transitioned to delivered
		const idMatch = /^Steer (\S+) queued/.exec(queuedReceipt);
		assert.ok(idMatch);
		const ackJson = JSON.parse(await readFile(path.join(dir, "steering", `${idMatch[1]}.ack.json`), "utf8"));
		assert.equal(ackJson.state, "delivered");

		// 2. Second steer delivered while parent is waiting
		const deliverPromise = sendSteer(dir, "Check edge case B", undefined, 1500);
		// Wait briefly for child to poll and queue, then emit message_start
		await new Promise((resolve) => setTimeout(resolve, 160));
		await harness.emit("message_start", {
			message: { role: "user", content: [{ type: "text", text: "Check edge case B" }] },
		});
		const deliveredReceipt = await deliverPromise;
		assert.match(deliveredReceipt, /\bdelivered\b/);
		assert.equal(harness.sentMessages.length, 2);

		// Clean shutdown stops timers
		await harness.emit("session_shutdown", { reason: "quit" });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("steering handles exit races, idle child, and post-exit requests without re-delivery or restart", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-steer-races-"));
	try {
		const resultPath = path.join(dir, "result.json");
		const harness = createFakeHarness(dir);
		registerChildReporter(harness.pi, resultPath);

		// Idle child: must NOT call sendUserMessage
		harness.setIdle(true);
		await harness.emit("session_start", { reason: "startup" });
		await harness.emit("agent_start", {});
		const idleReceipt = await sendSteer(dir, "Do not restart idle child", undefined, 200);
		assert.match(idleReceipt, /\bundelivered\b/);
		assert.equal(harness.sentMessages.length, 0);

		// Now child becomes active, queues a steer, then settles BEFORE message_start delivers it
		harness.setIdle(false);
		const racePromise = sendSteer(dir, "Queued right before exit", undefined, 1500);
		await new Promise((resolve) => setTimeout(resolve, 160));
		harness.setEntries([makeAssistantEntry("a-1", "Status: done\nFinished before steer.")]);
		await harness.emit("agent_settled", { aborted: false });

		const raceReceipt = await racePromise;
		assert.match(raceReceipt, /\bundelivered\b/);
		assert.equal(harness.isShutdown(), true);
		assert.deepEqual(
			harness.sentMessages.map((m) => m.content),
			["Queued right before exit"],
		);

		// After exit (result.json exists): sendSteer immediately returns undelivered and never calls sendUserMessage
		const sentCountAfterExit = harness.sentMessages.length;
		const postExitReceipt = await sendSteer(dir, "Too late", undefined, 500);
		assert.match(postExitReceipt, /\bundelivered\b/);
		assert.equal(harness.sentMessages.length, sentCountAfterExit);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("sendSteer handles missing runDir and AbortSignal cleanly", async () => {
	const missingReceipt = await sendSteer(
		path.join(os.tmpdir(), `herald-missing-${Date.now()}`),
		"hello",
		undefined,
		100,
	);
	assert.match(missingReceipt, /\bundelivered\b/);

	const controller = new AbortController();
	controller.abort();
	const abortedReceipt = await sendSteer(os.tmpdir(), "hello", controller.signal, 100);
	assert.match(abortedReceipt, /\bundelivered\b/);
});

test("one user message cannot acknowledge two identical steer requests", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-steer-repeat-"));
	const harness = createFakeHarness(dir);
	registerChildReporter(harness.pi, path.join(dir, "result.json"));
	try {
		const inbox = path.join(dir, "steering");
		await mkdir(inbox);
		const message = "Check the next item.";
		const ids = ["1000-aaaaaaaa", "1001-bbbbbbbb"];
		for (const id of ids) {
			const request = { version: 1, id, message, createdAt: Date.now() };
			await writeFile(path.join(inbox, `${id}.req.json`), JSON.stringify(request));
		}
		await harness.emit("session_start", { reason: "startup" });
		await harness.emit("agent_start", {});
		const event = { message: { role: "user", content: message } };
		await harness.emit("message_start", event);
		await harness.emit("message_end", event);
		assert.equal(harness.sentMessages.length, 2);
		const acks = await Promise.all(ids.map((id) => readSteerAck(dir, id)));
		assert.deepEqual(
			acks.map((ack) => ack?.state),
			["delivered", "queued"],
		);

		await harness.emit("message_start", { message: { role: "assistant", content: message } });
		await harness.emit("message_start", { message: { role: "user", content: "Another message" } });
		assert.equal((await readSteerAck(dir, ids[1]!))?.state, "queued");

		// A second real user delivery, even with the same text, consumes the second request.
		const next = { message: { role: "user", content: [{ type: "text", text: message }] } };
		await harness.emit("message_start", next);
		assert.equal((await readSteerAck(dir, ids[1]!))?.state, "delivered");
		await harness.emit("message_end", next);
	} finally {
		await harness.emit("session_shutdown", { reason: "quit" });
		await rm(dir, { recursive: true, force: true });
	}
});

test("a virtual model preserves the physical model and reasoning of the same assistant response", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-model-report-"));
	try {
		const file = path.join(dir, "result.json");
		const h = createFakeHarness(dir);
		registerChildReporter(h.pi, file);
		await h.emit("session_start");
		const entry = makeAssistantEntry("routed", "Status: done");
		assert.ok(entry.type === "message" && entry.message.role === "assistant");
		Object.assign(entry.message, { provider: "physical", model: "large", thinkingLevel: "high" });
		h.setEntries([entry]);
		await h.emit("message_end", { message: entry.message });
		await h.emit("agent_settled", { aborted: false });
		const preview = await readChildPreview(path.join(dir, "preview.json"));
		const result = await readChildResult(file);
		assert.deepEqual(result?.selected, { provider: "test-provider", model: "test-model", thinking: "medium" });
		assert.deepEqual(result?.observed, { provider: "physical", model: "large", thinking: "high" });
		assert.deepEqual(preview?.observed, result?.observed);
		assert.equal(result?.thinking, "high");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("an unreadable launch snapshot fails the child before it starts an agent", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-launch-gate-"));
	try {
		const file = path.join(dir, "result.json"),
			h = createFakeHarness(dir);
		registerChildReporter(h.pi, file, { error: "Missing launch snapshot" });
		await h.emit("session_start");
		await h.emit("input", { text: "not sent" });
		assert.equal(h.isShutdown(), true);
		const result = await readChildResult(file);
		assert.equal(result?.status, "failed");
		assert.equal(result?.error, "Missing launch snapshot");
		assert.equal(result?.observed, undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a routing failure without a physical response is not an observation", () => {
	const entry = makeAssistantEntry("unrouted", null, { stopReason: "error" });
	assert.ok(entry.type === "message" && entry.message.role === "assistant");
	Object.assign(entry.message, { api: "pi-virtual", thinkingLevel: "low" });
	assert.equal(observedChoice(entry.message), undefined);
});

test("herald_report rejects invalid reviews and execute-task reviews before termination; truncated pass recovers", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-review-guard-"));
	try {
		// Execute task cannot submit a review.
		const execFile = path.join(dir, "exec-result.json");
		const execHarness = createFakeHarness(dir);
		registerChildReporter(execHarness.pi, execFile, { purpose: "execute" });
		const execTool = execHarness.tools.get(HANDBACK_TOOL_NAME)!;
		assert.doesNotMatch(JSON.stringify(execTool.parameters), /"review"/);
		await assert.rejects(
			() =>
				execTool.execute(
					"tc-exec-review",
					{
						outcome: "done",
						summary: "done",
						review: { verdict: "pass", reviewedRevision: "rev-1" },
					} as never,
					undefined,
					undefined,
					execHarness.ctx as never,
				),
			/Execute tasks cannot submit a review/,
		);

		// Review task rejects invalid reviews without terminating, then accepts a valid report.
		const reviewFile = path.join(dir, "review-result.json");
		const reviewHarness = createFakeHarness(dir);
		registerChildReporter(reviewHarness.pi, reviewFile, { purpose: "review" });
		const reviewTool = reviewHarness.tools.get(HANDBACK_TOOL_NAME)!;
		for (const bad of [
			{
				outcome: "done",
				summary: "checked",
				review: { verdict: "changes-requested", reviewedRevision: "rev-1", findings: ["legacy string"] },
			},
			{
				outcome: "done",
				summary: "checked",
				review: { verdict: "approved", reviewedRevision: "rev-1" },
			},
			{
				outcome: "done",
				summary: "checked",
				review: { verdict: "pass", reviewedRevision: " " },
			},
		]) {
			await assert.rejects(
				() => reviewTool.execute("tc-bad", bad as never, undefined, undefined, reviewHarness.ctx as never),
				/review/i,
			);
		}

		// After rejections, a valid pass report terminates cleanly.
		const validRes = await reviewTool.execute(
			"tc-good",
			{
				outcome: "done",
				summary: "All checks passed",
				review: { verdict: "pass", reviewedRevision: "rev-1" },
			} as never,
			undefined,
			undefined,
			reviewHarness.ctx as never,
		);
		assert.equal(validRes.terminate, true);

		// Truncated completion (stopReason: "length") preserves handback with truncated: true, outcome: "unknown" and recovers cleanly.
		reviewHarness.setEntries([makeAssistantEntry("a-trunc", null, { stopReason: "length" })]);
		await reviewHarness.emit("agent_settled", { aborted: false });
		const recovered = await readChildResult(reviewFile);
		assert.ok(recovered);
		assert.equal(recovered.outcome, "unknown");
		assert.equal(recovered.handback?.truncated, true);
		assert.equal(recovered.handback?.review?.verdict, "pass");

		// Persisted invalid review (e.g., legacy string findings or pass with blockers) is rejected on read.
		await writeFile(
			reviewFile,
			JSON.stringify({
				...recovered,
				stopReason: "toolUse",
				outcome: "done",
				handback: {
					outcome: "done",
					summary: "legacy",
					review: { verdict: "changes-requested", reviewedRevision: "rev-1", findings: ["legacy"] },
				},
			}),
		);
		await assert.rejects(readChildResult(reviewFile), /Invalid Herald/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("only declared checks that finished on the final revision count, not unrelated shell commands", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-post-edit-"));
	const cwd = path.join(dir, "project");
	await mkdir(cwd);
	const git = (...args: string[]) => {
		const result = Bun.spawnSync(["git", ...args], { cwd });
		assert.equal(result.exitCode, 0, result.stderr.toString());
	};
	try {
		git("init", "-q");
		git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-q", "--allow-empty", "-m", "init");
		const exercise = async (name: string, checks: string[] | undefined, events: string[]) => {
			const runDir = path.join(dir, name);
			await mkdir(runDir);
			const file = path.join(runDir, "result.json");
			const h = createFakeHarness(cwd);
			registerChildReporter(h.pi, file, { checks });
			await h.emit("session_start");
			let seq = 0;
			for (const event of events) {
				const toolCallId = String(++seq);
				const toolName = event === "edit" || event === "write" ? event : "bash";
				const command = event.startsWith("fail:") ? event.slice(5) : event;
				await h.emit("tool_execution_start", { toolCallId, toolName, args: { command } });
				if (event === "change") await writeFile(path.join(cwd, "new.ts"), "changed");
				const isError = command !== event;
				const result =
					event === "pending"
						? { details: { status: "running" } }
						: { structuredContent: { exit_code: isError ? 2 : 0 } };
				await h.emit("tool_execution_end", { toolCallId, toolName, isError, result });
			}
			h.setEntries([makeAssistantEntry("a1", "Done.\\nStatus: done")]);
			await h.emit("agent_settled", { aborted: false });
			return (await readChildResult(file))?.postEditCheck;
		};
		assert.equal((await exercise("none", undefined, ["edit", "git status"]))?.verified, false);
		assert.equal(await exercise("read", undefined, ["git status"]), undefined);
		const expected = ["bun test", "bun run check"];
		const pass = await exercise("pass", expected, ["write", ...expected, "git status"]);
		assert.equal(pass?.verified, true);
		assert.deepEqual(
			pass?.results?.map((r) => [r.command, r.exitCode]),
			[
				["bun test", 0],
				["bun run check", 0],
			],
		);
		const fail = await exercise("fail", expected, ["edit", "fail:bun test", "bun run check", "git status"]);
		assert.equal(fail?.verified, false);
		assert.equal(fail?.results?.[0]?.exitCode, 2);
		assert.equal((await exercise("partial", expected, ["edit", "bun test"]))?.verified, false);
		assert.equal((await exercise("reset", expected, ["edit", ...expected, "edit"]))?.verified, false);
		assert.equal((await exercise("pending", ["pending"], ["edit", "pending"]))?.verified, false);
		assert.equal((await exercise("compound", ["bun test"], ["edit", "bun test || true"]))?.verified, false);
		assert.equal((await exercise("dirty", expected, ["edit", ...expected, "change"]))?.verified, false);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("registerChildReporter collects SessionMetrics across compactions and turns, and readSessionMetrics backfills JSONL", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-metrics-"));
	try {
		const resultPath = path.join(dir, "result.json");
		const previewPath = path.join(dir, "preview.json");
		const harness = createFakeHarness(dir);

		const historicalCompaction = {
			type: "compaction",
			id: "cmp-old",
			parentId: null,
			timestamp: new Date().toISOString(),
			summary: "old",
			firstKeptEntryId: "hist-1",
			tokensBefore: 50_000,
		} as unknown as SessionEntry;
		const historicalMsg = makeAssistantEntry("hist-1", "Old.\nStatus: done", {
			usage: makeUsage(1000, 200, 0.01),
		});

		harness.setEntries([historicalCompaction, historicalMsg]);
		registerChildReporter(harness.pi, resultPath);
		await harness.emit("session_start", { reason: "resume" });

		const runCompaction = {
			type: "compaction",
			id: "cmp-new",
			parentId: "hist-1",
			timestamp: new Date().toISOString(),
			summary: "new",
			firstKeptEntryId: "a-1",
			tokensBefore: 80_000,
		} as unknown as SessionEntry;
		const turn1 = makeAssistantEntry("a-1", "Working...", { usage: makeUsage(1500, 300, 0.02) });
		const toolRes1 = {
			type: "message",
			id: "tr-1",
			parentId: "a-1",
			timestamp: new Date().toISOString(),
			message: { role: "toolResult", toolCallId: "tc-1", toolName: "bash", content: [{ type: "text", text: "ok" }] },
		} as unknown as SessionEntry;
		const toolRes2 = {
			type: "message",
			id: "tr-2",
			parentId: "tr-1",
			timestamp: new Date().toISOString(),
			message: { role: "toolResult", toolCallId: "tc-2", toolName: "read", content: [{ type: "text", text: "ok" }] },
		} as unknown as SessionEntry;
		const turn2 = makeAssistantEntry("a-2", "Done.\nStatus: done", { usage: makeUsage(2200, 400, 0.03) });

		const allEntries = [historicalCompaction, historicalMsg, runCompaction, turn1, toolRes1, toolRes2, turn2];
		harness.setEntries(allEntries);

		await harness.emit("turn_end", {});
		const preview = await readChildPreview(previewPath);
		assert.deepEqual(preview?.metrics, {
			compactions: 1,
			sessionCompactions: 2,
			turns: 2,
			toolCalls: 2,
			contextTokens: 1200,
			contextWindow: 100_000,
			contextPercent: 1,
		});

		await harness.emit("agent_settled", { aborted: false });
		const result = await readChildResult(resultPath);
		assert.deepEqual(result?.metrics, {
			compactions: 1,
			sessionCompactions: 2,
			turns: 2,
			toolCalls: 2,
			contextTokens: 1200,
			contextWindow: 100_000,
			contextPercent: 1,
		});

		// Verify JSONL backfill via readSessionMetrics
		const jsonlPath = path.join(dir, "historical.jsonl");
		const abortedTurn = makeAssistantEntry("a-err", "", {
			stopReason: "aborted",
			usage: makeUsage(9999, 9999, 1.0),
		});
		await writeFile(
			jsonlPath,
			[
				JSON.stringify({ type: "session", id: "s1", cwd: dir }),
				JSON.stringify(historicalCompaction),
				JSON.stringify(runCompaction),
				JSON.stringify(turn1),
				JSON.stringify(toolRes1),
				JSON.stringify(toolRes2),
				JSON.stringify(turn2),
				JSON.stringify(abortedTurn),
				"not-valid-json",
			].join("\n"),
		);
		const backfilled = await readSessionMetrics(jsonlPath);
		assert.deepEqual(backfilled, {
			compactions: 2,
			turns: 3,
			toolCalls: 2,
			contextTokens: 2600,
		});
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("registerChildReporter uses forked handback instructions and isolates pre-fork history metrics", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-forked-child-"));
	try {
		const resultPath = path.join(dir, "result.json");
		const harness = createFakeHarness(dir);
		harness.setEntries([
			{
				type: "message",
				id: "pre-1",
				parentId: null,
				timestamp: "2026-01-01T00:00:00Z",
				message: { role: "user", content: "Parent context", timestamp: 1 },
			} as SessionEntry,
			{
				type: "message",
				id: "pre-2",
				parentId: "pre-1",
				timestamp: "2026-01-01T00:00:01Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "Parent reply" }],
					api: "openai-responses",
					provider: "p",
					model: "m",
					usage: makeUsage(1000, 200, 0.05),
					stopReason: "stop",
					timestamp: 2,
				},
			} as SessionEntry,
		]);

		registerChildReporter(harness.pi, resultPath, { forked: true });
		await harness.emit("session_start");
		const sections: Record<string, string> = {};
		await harness.emit("before_agent_start", { systemPromptOptions: { sections } });
		assert.match(sections.herald_handback ?? "", /forked conversation snapshot/);
		assert.doesNotMatch(sections.herald_handback ?? "", /do not see parent history/);

		const postReply = {
			type: "message",
			id: "post-1",
			parentId: "pre-2",
			timestamp: "2026-01-01T00:00:02Z",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "Forked result\nStatus: done" }],
				api: "openai-responses",
				provider: "p",
				model: "m",
				usage: makeUsage(50, 20, 0.002),
				stopReason: "stop",
				timestamp: 3,
			},
		} as SessionEntry;
		harness.setEntries([...harness.ctx.sessionManager.getEntries(), postReply]);
		await harness.emit("agent_settled", { aborted: false });

		const result = await readChildResult(resultPath);
		assert.equal(result?.status, "completed");
		assert.equal(result?.usage?.input, 50);
		assert.equal(result?.usage?.output, 20);
		assert.equal(result?.metrics?.turns, 1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a changed checkout during review cannot retain a passing verdict", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-review-change-"));
	try {
		const cwd = path.join(dir, "repo");
		await mkdir(cwd);
		for (const argv of [
			["init", "-q"],
			["-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "initial"],
		]) {
			assert.equal(Bun.spawnSync(["git", ...argv], { cwd }).exitCode, 0);
		}
		const harness = createFakeHarness(cwd);
		const file = path.join(dir, "result.json");
		registerChildReporter(harness.pi, file, { purpose: "review" });
		await harness.emit("session_start");
		await writeFile(path.join(cwd, "source.ts"), "new content");
		const tool = harness.tools.get(HANDBACK_TOOL_NAME)!;
		await tool.execute(
			"review",
			{ outcome: "done", summary: "checked", review: { verdict: "pass" } } as never,
			undefined,
			undefined,
			harness.ctx as never,
		);
		await harness.emit("agent_settled", { aborted: false });
		const result = await readChildResult(file);
		assert.equal(result?.handback?.review?.verdict, "inconclusive");
		assert.equal(result?.reviewRevision, undefined);
		assert.doesNotMatch(result?.output ?? "", /review: pass/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("registerChildReporter classifies zero-token gateway quota banners and quota errors as failureKind quota", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-quota-"));
	try {
		const banner =
			"⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 9h31m23s.";

		const runQuotaCase = async (name: string, entries: SessionEntry[]) => {
			const file = path.join(dir, `${name}.json`);
			const h = createFakeHarness(dir);
			registerChildReporter(h.pi, file);
			await h.emit("session_start");
			h.setEntries(entries);
			await h.emit("agent_settled", { aborted: false });
			return readChildResult(file);
		};

		const turn1 = await runQuotaCase("turn1", [
			makeAssistantEntry("q1", banner, { stopReason: "stop", usage: makeUsage(0, 0, 0) }),
		]);
		assert.equal(turn1?.status, "failed");
		assert.equal(turn1?.failureKind, "quota");
		assert.match(turn1?.error ?? "", /Third-party quota reached/);
		assert.equal(turn1?.outcome, undefined);
		assert.equal(turn1?.handback, undefined);

		const turnN = await runQuotaCase("turnN", [
			makeAssistantEntry("a1", "Working on task.", { usage: makeUsage(400, 100, 0.02) }),
			makeAssistantEntry("q2", banner, { stopReason: "stop", usage: makeUsage(0, 0, 0) }),
		]);
		assert.equal(turnN?.status, "failed");
		assert.equal(turnN?.failureKind, "quota");
		assert.equal(turnN?.usage?.input, 400);

		const errQuota = await runQuotaCase("err-quota", [
			makeAssistantEntry("e1", "", {
				stopReason: "error",
				errorMessage: "RESOURCE_EXHAUSTED: quota exceeded",
			}),
		]);
		assert.equal(errQuota?.status, "failed");
		assert.equal(errQuota?.failureKind, "quota");
		assert.equal(errQuota?.error, "RESOURCE_EXHAUSTED: quota exceeded");

		const errRuntime = await runQuotaCase("err-runtime", [
			makeAssistantEntry("e2", "", { stopReason: "error", errorMessage: "Internal server error" }),
		]);
		assert.equal(errRuntime?.status, "failed");
		assert.equal(errRuntime?.failureKind, undefined);
		assert.equal(errRuntime?.error, "Internal server error");

		const syntheticNoUsage = await runQuotaCase("no-usage", [
			makeAssistantEntry("s1", "Status: done\nDocumented quota exceeded handling."),
		]);
		assert.equal(syntheticNoUsage?.status, "completed");
		assert.equal(syntheticNoUsage?.failureKind, undefined);
		assert.equal(syntheticNoUsage?.outcome, "done");

		const nonZeroUsage = await runQuotaCase("nonzero-usage", [
			makeAssistantEntry("s2", "Status: done\nAdded rate limit exceeded test.", {
				usage: makeUsage(120, 40, 0.005),
			}),
		]);
		assert.equal(nonZeroUsage?.status, "completed");
		assert.equal(nonZeroUsage?.failureKind, undefined);

		const runDir = path.join(dir, "recover-quota");
		await mkdir(runDir);
		await writeFile(path.join(runDir, "exit-code"), "0\n");
		await writeFile(path.join(runDir, "result.json"), await readFile(path.join(dir, "turn1.json"), "utf8"));
		const quotaEntry: BatchEntry = {
			task: "quota task",
			status: "running",
			details: {
				status: "running",
				task: "quota task",
				cwd: dir,
				runId: "run-1",
				socket: "sock",
				attachCommand: "attach",
				provider: "p",
				model: "m",
				thinking: "medium",
			},
		};
		assert.equal(await recover(quotaEntry, runDir), true);
		assert.equal(quotaEntry.status, "failed");
		assert.equal(quotaEntry.failureKind, "quota");
		assert.equal(quotaEntry.details?.failureKind, "quota");

		const runtimeRunDir = path.join(dir, "recover-runtime");
		await mkdir(runtimeRunDir);
		await writeFile(path.join(runtimeRunDir, "exit-code"), "0\n");
		await writeFile(
			path.join(runtimeRunDir, "result.json"),
			await readFile(path.join(dir, "err-runtime.json"), "utf8"),
		);
		const runtimeEntry: BatchEntry = {
			...quotaEntry,
			status: "running",
			failureKind: undefined,
			error: undefined,
			details: { ...quotaEntry.details!, status: "running", failureKind: undefined },
		};
		assert.equal(await recover(runtimeEntry, runtimeRunDir), true);
		assert.equal(runtimeEntry.status, "failed");
		assert.equal(runtimeEntry.failureKind, "runtime");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("registerChildReporter passes launch.purpose into parsePlainHandback for JSON fallback", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-json-purpose-"));
	try {
		const execFile = path.join(dir, "exec.json");
		const execHarness = createFakeHarness(dir);
		registerChildReporter(execHarness.pi, execFile, { purpose: "execute" });
		await execHarness.emit("session_start");
		execHarness.setEntries([
			makeAssistantEntry("a1", JSON.stringify({ outcome: "done", summary: "done", review: { verdict: "pass" } })),
		]);
		await execHarness.emit("agent_settled", { aborted: false });
		const execResult = await readChildResult(execFile);
		assert.equal(execResult?.status, "completed");
		assert.equal(execResult?.outcome, "unknown");

		const reviewFile = path.join(dir, "review.json");
		const reviewHarness = createFakeHarness(dir);
		registerChildReporter(reviewHarness.pi, reviewFile, { purpose: "review" });
		await reviewHarness.emit("session_start");
		reviewHarness.setEntries([
			makeAssistantEntry("a2", JSON.stringify({ outcome: "done", summary: "looks good", review: { verdict: "pass" } })),
		]);
		await reviewHarness.emit("agent_settled", { aborted: false });
		const reviewResult = await readChildResult(reviewFile);
		assert.equal(reviewResult?.status, "completed");
		assert.equal(reviewResult?.outcome, "done");
		assert.equal(reviewResult?.handback?.review?.verdict, "pass");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("herald_report gates done once per unverified post-edit check state and allows verified && chains or partial", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-report-gate-"));
	const cwd = path.join(dir, "repo");
	await mkdir(cwd);
	const git = (...args: string[]) => {
		const result = Bun.spawnSync(["git", ...args], { cwd });
		assert.equal(result.exitCode, 0, result.stderr.toString());
	};
	try {
		git("init", "-q");
		git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-q", "--allow-empty", "-m", "init");

		const checks = ["bun test", "bun run check"];
		const file = path.join(dir, "result.json");
		const h = createFakeHarness(cwd);
		registerChildReporter(h.pi, file, { purpose: "execute", checks });
		await h.emit("session_start");
		const tool = h.tools.get(HANDBACK_TOOL_NAME)!;

		const preEdit = await tool.execute(
			"r-pre",
			{ outcome: "done", summary: "No edits needed." } as never,
			undefined,
			undefined,
			undefined as never,
		);
		assert.equal(preEdit.terminate, true);
		assert.notEqual(preEdit.isError, true);
		await h.emit("turn_start", {});

		await h.emit("tool_execution_start", { toolCallId: "e1", toolName: "edit", args: { path: "a.ts" } });
		await writeFile(path.join(cwd, "a.ts"), "export const x = 1;\n");
		await h.emit("tool_execution_end", { toolCallId: "e1", toolName: "edit", isError: false, result: {} });

		const firstGate = await tool.execute(
			"r-1",
			{ outcome: "done", summary: "Edited file." } as never,
			undefined,
			undefined,
			undefined as never,
		);
		assert.equal(firstGate.isError, true);
		assert.equal(firstGate.terminate, undefined);
		assert.match((firstGate.content[0] as { text: string }).text, /Declared post-edit checks are not yet confirmed/);

		const secondSameState = await tool.execute(
			"r-2",
			{ outcome: "done", summary: "Edited file anyway." } as never,
			undefined,
			undefined,
			h.ctx as never,
		);
		assert.equal(secondSameState.terminate, true);
		assert.notEqual(secondSameState.isError, true);
		await h.emit("turn_start", {});

		await h.emit("tool_execution_start", { toolCallId: "b1", toolName: "bash", args: { command: "bun test" } });
		await h.emit("tool_execution_end", {
			toolCallId: "b1",
			toolName: "bash",
			isError: false,
			result: { structuredContent: { exit_code: 0 } },
		});
		const partialGate = await tool.execute(
			"r-3",
			{ outcome: "done", summary: "Ran one check." } as never,
			undefined,
			undefined,
			h.ctx as never,
		);
		assert.equal(partialGate.isError, true);
		assert.equal(partialGate.terminate, undefined);

		const partialOk = await tool.execute(
			"r-partial",
			{ outcome: "partial", summary: "Second check pending." } as never,
			undefined,
			undefined,
			h.ctx as never,
		);
		assert.equal(partialOk.terminate, true);
		assert.notEqual(partialOk.isError, true);
		await h.emit("turn_start", {});

		await h.emit("tool_execution_start", {
			toolCallId: "b2",
			toolName: "bash",
			args: { command: "bun test && bun run check" },
		});
		await h.emit("tool_execution_end", {
			toolCallId: "b2",
			toolName: "bash",
			isError: false,
			result: { structuredContent: { exit_code: 0 } },
		});
		const verifiedDone = await tool.execute(
			"r-done",
			{ outcome: "done", summary: "All checks verified." } as never,
			undefined,
			undefined,
			h.ctx as never,
		);
		assert.equal(verifiedDone.terminate, true);
		assert.notEqual(verifiedDone.isError, true);
		h.setEntries([makeAssistantEntry("a-end", null, { stopReason: "toolUse" })]);
		await h.emit("agent_settled", { aborted: false });
		const finalResult = await readChildResult(file);
		assert.equal(finalResult?.postEditCheck?.verified, true);

		const nonGitDir = await mkdtemp(path.join(os.tmpdir(), "herald-nongit-gate-"));
		try {
			const nonGitFile = path.join(nonGitDir, "result.json");
			const nh = createFakeHarness(nonGitDir);
			registerChildReporter(nh.pi, nonGitFile, { purpose: "execute", checks: ["bun test"] });
			await nh.emit("session_start");
			await nh.emit("tool_execution_start", { toolCallId: "e1", toolName: "edit", args: { path: "x.ts" } });
			await nh.emit("tool_execution_end", { toolCallId: "e1", toolName: "edit", isError: false, result: {} });
			await nh.emit("tool_execution_start", { toolCallId: "b1", toolName: "bash", args: { command: "bun test" } });
			await nh.emit("tool_execution_end", {
				toolCallId: "b1",
				toolName: "bash",
				isError: false,
				result: { structuredContent: { exit_code: 0 } },
			});
			const nonGitTool = nh.tools.get(HANDBACK_TOOL_NAME)!;
			const nonGitRes = await nonGitTool.execute(
				"r-ng",
				{ outcome: "done", summary: "Passed in non-git." } as never,
				undefined,
				undefined,
				nh.ctx as never,
			);
			assert.equal(nonGitRes.terminate, true);
			assert.notEqual(nonGitRes.isError, true);
		} finally {
			await rm(nonGitDir, { recursive: true, force: true });
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("reviewSnapshotRevision binds snapshot capture to child startup and downgrades pass on mismatch or drift", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-review-snap-rev-"));
	try {
		const cwd = path.join(dir, "repo");
		await mkdir(cwd);
		for (const argv of [
			["init", "-q"],
			["-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "initial"],
		]) {
			assert.equal(Bun.spawnSync(["git", ...argv], { cwd }).exitCode, 0);
		}
		const initialRev = await sourceRevision(cwd);
		assert.ok(initialRev);

		const matchedFile = path.join(dir, "matched-result.json");
		const matchedHarness = createFakeHarness(cwd);
		registerChildReporter(matchedHarness.pi, matchedFile, {
			purpose: "review",
			reviewSnapshotRevision: initialRev,
		});
		await matchedHarness.emit("session_start");
		await matchedHarness.tools
			.get(HANDBACK_TOOL_NAME)!
			.execute(
				"r-match",
				{ outcome: "done", summary: "checked", review: { verdict: "pass" } } as never,
				undefined,
				undefined,
				matchedHarness.ctx as never,
			);
		await matchedHarness.emit("agent_settled", { aborted: false });
		const matchedResult = await readChildResult(matchedFile);
		assert.equal(matchedResult?.handback?.review?.verdict, "pass");
		assert.equal(matchedResult?.reviewRevision, initialRev);

		await writeFile(path.join(cwd, "changed.ts"), "export const v = 1;\n");

		const mismatchFile = path.join(dir, "mismatch-result.json");
		const mismatchHarness = createFakeHarness(cwd);
		const prevEnv = {
			PI_HERALD_RESULT: process.env.PI_HERALD_RESULT,
			PI_HERALD_PURPOSE: process.env.PI_HERALD_PURPOSE,
			PI_HERALD_CHECKS: process.env.PI_HERALD_CHECKS,
			PI_HERALD_REVIEW_SNAPSHOT_REVISION: process.env.PI_HERALD_REVIEW_SNAPSHOT_REVISION,
			PI_HERALD_SYSTEM_PROMPT_FILE: process.env.PI_HERALD_SYSTEM_PROMPT_FILE,
			PI_HERALD_OWNER_PID: process.env.PI_HERALD_OWNER_PID,
			PI_HERALD_REPAIR_PATH: process.env.PI_HERALD_REPAIR_PATH,
			PI_HERALD_ALLOWED_TOOLS: process.env.PI_HERALD_ALLOWED_TOOLS,
			PI_HERALD_PEERS: process.env.PI_HERALD_PEERS,
		};
		try {
			process.env.PI_HERALD_RESULT = mismatchFile;
			process.env.PI_HERALD_PURPOSE = "review";
			process.env.PI_HERALD_CHECKS = "[]";
			process.env.PI_HERALD_REVIEW_SNAPSHOT_REVISION = initialRev;
			delete process.env.PI_HERALD_SYSTEM_PROMPT_FILE;
			delete process.env.PI_HERALD_OWNER_PID;
			delete process.env.PI_HERALD_REPAIR_PATH;
			delete process.env.PI_HERALD_ALLOWED_TOOLS;
			delete process.env.PI_HERALD_PEERS;
			await registerChild(mismatchHarness.pi);
		} finally {
			for (const [k, v] of Object.entries(prevEnv)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
		await mismatchHarness.emit("session_start");
		await mismatchHarness.tools
			.get(HANDBACK_TOOL_NAME)!
			.execute(
				"r-mismatch",
				{ outcome: "done", summary: "checked", review: { verdict: "pass" } } as never,
				undefined,
				undefined,
				mismatchHarness.ctx as never,
			);
		await mismatchHarness.emit("agent_settled", { aborted: false });
		const mismatchResult = await readChildResult(mismatchFile);
		assert.equal(mismatchResult?.handback?.review?.verdict, "inconclusive");
		assert.equal(
			mismatchResult?.handback?.review?.missingEvidence,
			"Checkout changed or became unavailable during review. Review again.",
		);
		assert.equal(mismatchResult?.reviewRevision, undefined);
		assert.doesNotMatch(mismatchResult?.output ?? "", /review: pass/);

		const driftedFile = path.join(dir, "drifted-result.json");
		const driftedHarness = createFakeHarness(cwd);
		registerChildReporter(driftedHarness.pi, driftedFile, {
			purpose: "review",
			reviewSnapshotRevision: "drifted",
		});
		await driftedHarness.emit("session_start");
		await driftedHarness.tools
			.get(HANDBACK_TOOL_NAME)!
			.execute(
				"r-drifted",
				{ outcome: "done", summary: "checked", review: { verdict: "pass" } } as never,
				undefined,
				undefined,
				driftedHarness.ctx as never,
			);
		await driftedHarness.emit("agent_settled", { aborted: false });
		const driftedResult = await readChildResult(driftedFile);
		assert.equal(driftedResult?.handback?.review?.verdict, "inconclusive");
		assert.equal(driftedResult?.reviewRevision, undefined);

		const headRepo = path.join(dir, "head-repo");
		await mkdir(headRepo);
		for (const argv of [
			["init", "-q"],
			["-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "c1"],
			["-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "c2"],
		]) {
			assert.equal(Bun.spawnSync(["git", ...argv], { cwd: headRepo }).exitCode, 0);
		}
		const revBeforeReset = await sourceRevision(headRepo);
		const headBeforeReset = Bun.spawnSync(["git", "rev-parse", "--verify", "HEAD"], { cwd: headRepo })
			.stdout.toString()
			.trim();
		assert.equal(Bun.spawnSync(["git", "reset", "--soft", "HEAD~1"], { cwd: headRepo }).exitCode, 0);
		assert.equal(await sourceRevision(headRepo), revBeforeReset);
		const softResetFile = path.join(dir, "soft-reset-result.json");
		const softResetHarness = createFakeHarness(headRepo);
		registerChildReporter(softResetHarness.pi, softResetFile, {
			purpose: "review",
			reviewSnapshotRevision: revBeforeReset,
			reviewSnapshotHead: headBeforeReset,
		});
		await softResetHarness.emit("session_start");
		await softResetHarness.tools
			.get(HANDBACK_TOOL_NAME)!
			.execute(
				"r-soft-reset",
				{ outcome: "done", summary: "checked", review: { verdict: "pass" } } as never,
				undefined,
				undefined,
				softResetHarness.ctx as never,
			);
		await softResetHarness.emit("agent_settled", { aborted: false });
		const softResetResult = await readChildResult(softResetFile);
		assert.equal(softResetResult?.handback?.review?.verdict, "inconclusive");
		assert.equal(softResetResult?.reviewRevision, undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
