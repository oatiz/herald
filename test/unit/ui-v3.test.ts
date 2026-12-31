import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, stripTerminalSequences, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { registerParent } from "../../src/parent.ts";
import type { RunExecutor } from "../../src/runner.ts";
import { type BatchEntry, NOTIFICATION, type RunDetails } from "../../src/types.ts";
import {
	type AnchorState,
	classifyBucket,
	formatModelDetailLines,
	formatStatusBadge,
	HeraldMonitorOverlay,
	type HeraldUiHost,
	middleTruncatePath,
	orderMonitorEntries,
	renderHeraldCall,
	renderHeraldCtlCall,
	renderHeraldCtlResult,
	renderHeraldNotification,
	renderHeraldResult,
	renderRunningDock,
	resolveAnchoredSelection,
	setupHeraldObserverUi,
} from "../../src/ui.ts";

const plainTheme = {
	fg: (_c: string, t: string) => t,
	bg: (_c: string, t: string) => t,
	bold: (t: string) => t,
} as unknown as Theme;

const ansiTheme = {
	fg(color: string, text: string) {
		const map: Record<string, string> = {
			accent: "\x1b[36m",
			success: "\x1b[32m",
			warning: "\x1b[33m",
			error: "\x1b[31m",
			muted: "\x1b[90m",
			dim: "\x1b[2m",
			border: "\x1b[90m",
			mdCode: "\x1b[35m",
			text: "",
		};
		return map[color] ? `${map[color]}${text}\x1b[39m\x1b[22m` : text;
	},
	bg: (c: string, t: string) => (c === "selectedBg" ? `\x1b[48;5;236m${t}\x1b[49m` : t),
	bold: (t: string) => `\x1b[1m${t}\x1b[22m`,
} as unknown as Theme;

function makeMockTui(columns = 120, rows = 28): { tui: TUI; renders: () => number } {
	let count = 0;
	const tui = {
		terminal: { columns, rows },
		requestRender() {
			count++;
		},
	} as unknown as TUI;
	return { tui, renders: () => count };
}

const BASE_TIME = 1_767_160_000_000;
const HOME = homedir();

function makeEntry(overrides: Partial<BatchEntry> & { runId: string; name: string }): BatchEntry {
	const workspaceDir =
		overrides.workspaceDir ??
		path.join(HOME, "Code", "企业级工作区", "多仓库项目", "services", "order-billing-engine-v2", "migrations");
	return {
		batchId: "batch-1",
		agentId: `ag-${overrides.runId}`,
		task: "test task",
		mode: "write",
		isolation: "clone",
		status: "completed",
		originCwd: workspaceDir,
		workspaceDir,
		admittedAt: BASE_TIME - 60_000,
		modelPlan: {
			provider: "antigravity",
			model: "gemini-4-neon",
			thinking: "high",
			family: "google",
			presetUsed: "neon-high",
			fallbackUsed: false,
			diversityDegraded: false,
		},
		...overrides,
	};
}

function makeExtremeFixture(): BatchEntry[] {
	const longCjkDir = path.join(
		HOME,
		"Code",
		"企业级工作区",
		"多仓库项目",
		"services",
		"order-billing-engine-v2",
		"migrations",
	);
	return [
		// Archived failure: must NOT pollute Attention or status badge `!`
		makeEntry({
			runId: "r-arch-1",
			agentId: "ag-schema-1",
			name: "api-schema#1",
			archivedFrom: "api-schema",
			isolation: "shared",
			status: "failed",
			error: "Old archived compile error",
			admittedAt: BASE_TIME - 900_000,
			settledAt: BASE_TIME - 880_000,
		}),
		// Settled shared run
		makeEntry({
			runId: "r-schema",
			agentId: "ag-schema-2",
			name: "api-schema",
			isolation: "shared",
			status: "completed",
			hasRevertToken: true,
			admittedAt: BASE_TIME - 200_000,
			settledAt: BASE_TIME - 140_000,
			details: {
				status: "completed",
				outcome: "done",
				task: "schema",
				cwd: longCjkDir,
				runId: "r-schema",
				socket: "",
				attachCommand: "",
				captureCommand: "",
				killCommand: "",
				provider: "antigravity",
				model: "gemini-4-neon",
				thinking: "high",
				startedAt: BASE_TIME - 199_000,
				finishedAt: BASE_TIME - 140_000,
				handback: { outcome: "done", summary: "补齐退款契约类型与校验。" },
			},
		}),
		// Live blocked worker with CJK prompt & path
		makeEntry({
			runId: "r-blocked",
			name: "db-migrator",
			status: "blocked",
			workspaceDir: longCjkDir,
			workspaceState: "active",
			admittedAt: BASE_TIME - 195_000,
			details: {
				status: "blocked",
				task: "migrate",
				cwd: longCjkDir,
				runId: "r-blocked",
				socket: "/tmp/hc.sock",
				attachCommand: "hc attach t:7f2a",
				captureCommand: "hc capture t:7f2a",
				killCommand: "hc kill t:7f2a",
				provider: "antigravity",
				model: "gemini-4-neon",
				thinking: "high",
				terminalId: "t:7f2a",
				prompt: { kind: "confirm", message: "确认删除 staging_orders_v1 并重建索引? [y/N]" },
				startedAt: BASE_TIME - 194_000,
				metrics: {
					compactions: 1,
					turns: 4,
					toolCalls: 8,
					contextTokens: 168_000,
					contextWindow: 200_000,
					contextPercent: 84,
				},
				usage: {
					input: 14_000,
					output: 1_900,
					cacheRead: 9_000,
					cacheWrite: 0,
					estimatedCostUsd: 0.06,
					settled: false,
				},
			},
		}),
		// Apply conflict clone
		makeEntry({
			runId: "r-conflict",
			name: "refactor-rpc",
			status: "completed",
			workspaceState: "active",
			lastApplyConflicts: ["src/core-rpc.ts", "packages/中文模块/协议解析.ts"],
			admittedAt: BASE_TIME - 180_000,
			settledAt: BASE_TIME - 110_000,
			details: {
				status: "completed",
				outcome: "done",
				task: "rpc",
				cwd: longCjkDir,
				runId: "r-conflict",
				socket: "",
				attachCommand: "",
				captureCommand: "",
				killCommand: "",
				provider: "openai",
				model: "gpt-5.4",
				thinking: "high",
				changedFiles: [{ path: "src/core-rpc.ts", status: "modified" }],
			},
		}),
		// Multi-model seats (3 seats: 1 ready clone, 1 gate-failed, 1 running with peers)
		makeEntry({
			runId: "r-seat-1",
			name: "fix-parser-1-astra-high",
			seatGroup: "fix-parser",
			status: "completed",
			workspaceState: "active",
			admittedAt: BASE_TIME - 140_000,
			settledAt: BASE_TIME - 20_000,
			modelPlan: {
				provider: "openai",
				model: "gpt-5.4",
				thinking: "high",
				family: "openai",
				presetUsed: "astra-high",
				fallbackUsed: false,
				diversityDegraded: false,
			},
			details: {
				status: "completed",
				outcome: "done",
				task: "parser",
				cwd: longCjkDir,
				runId: "r-seat-1",
				socket: "",
				attachCommand: "",
				captureCommand: "",
				killCommand: "",
				provider: "openai",
				model: "gpt-5.4",
				thinking: "high",
				terminalId: "t:dead-1",
				changedFiles: [
					{ path: "src/parser/lexer.ts", status: "modified" },
					{ path: "test/parser.test.ts", status: "modified" },
				],
				postEditCheck: {
					edited: true,
					verified: true,
					mutationSeq: 3,
					results: [{ command: "bun test ./test/parser.test.ts", exitCode: 0, verifiedAtSeq: 3 }],
				},
				handback: { outcome: "done", summary: "修复 UTF-8 多字节解析边界并通过全部测试。" },
			},
		}),
		makeEntry({
			runId: "r-seat-2",
			name: "fix-parser-2-neon-high",
			seatGroup: "fix-parser",
			status: "completed",
			workspaceState: "active",
			admittedAt: BASE_TIME - 140_000,
			settledAt: BASE_TIME - 30_000,
			modelPlan: {
				provider: "antigravity",
				model: "gemini-4-neon",
				thinking: "high",
				family: "google",
				presetUsed: "neon-high",
				fallbackUsed: true,
				diversityDegraded: false,
			},
			details: {
				status: "completed",
				outcome: "partial",
				task: "parser",
				cwd: longCjkDir,
				runId: "r-seat-2",
				socket: "",
				attachCommand: "",
				captureCommand: "",
				killCommand: "",
				provider: "antigravity",
				model: "gemini-4-carbon",
				thinking: "medium",
				observed: { provider: "antigravity", model: "gemini-4-carbon", thinking: "medium" },
				startedAt: BASE_TIME - 139_000,
				finishedAt: BASE_TIME - 30_000,
				metrics: {
					compactions: 2,
					turns: 6,
					toolCalls: 15,
					contextTokens: 162_000,
					contextWindow: 200_000,
					contextPercent: 81,
				},
				usage: {
					input: 29_000,
					output: 4_400,
					cacheRead: 16_000,
					cacheWrite: 0,
					estimatedCostUsd: 0.14,
					settled: true,
				},
				changedFiles: [{ path: "src/parser/lexer.ts", status: "modified" }],
				warnings: ["Out-of-scope sandbox modification(s) outside [src/parser]: scripts/bench.ts"],
				postEditCheck: {
					edited: true,
					verified: false,
					mutationSeq: 5,
					results: [
						{ command: "bun run check", exitCode: 0, verifiedAtSeq: 5 },
						{
							command: "bun test ./test/parser.test.ts",
							exitCode: 1,
							outputTail: "FAIL surrogate split at 4KiB\nExpected: '中文测试' Received: '中文'",
						},
					],
				},
				handback: { outcome: "partial", summary: "CausalMutationGate 校验未通过。" },
			},
		}),
		makeEntry({
			runId: "r-seat-3",
			name: "claude-challenger",
			seatGroup: "fix-parser",
			peerGroup: "batch-seats",
			peers: ["fix-parser-1-astra-high"],
			status: "running",
			workspaceState: "active",
			admittedAt: BASE_TIME - 140_000,
			details: {
				status: "running",
				task: "parser",
				cwd: longCjkDir,
				runId: "r-seat-3",
				socket: "/tmp/hc.sock",
				attachCommand: "hc attach t:9a0c",
				captureCommand: "hc capture t:9a0c",
				killCommand: "hc kill t:9a0c",
				provider: "anthropic",
				model: "claude-opus-4",
				thinking: "medium",
				terminalId: "t:9a0c",
				startedAt: BASE_TIME - 138_000,
				recentSteps: [
					{ tool: "bash", target: "bun test ./test/parser.test.ts", status: "running", startedAt: BASE_TIME - 5_000 },
				],
				metrics: {
					compactions: 0,
					turns: 5,
					toolCalls: 11,
					contextTokens: 42_000,
					contextWindow: 200_000,
					contextPercent: 21,
				},
				usage: {
					input: 27_000,
					output: 3_100,
					cacheRead: 18_000,
					cacheWrite: 1_200,
					estimatedCostUsd: 0.22,
					settled: false,
				},
			},
		}),
		// Quota failed exec
		makeEntry({
			runId: "r-quota",
			name: "perf-bench",
			mode: "exec",
			isolation: "clone",
			status: "failed",
			workspaceState: "cleaned",
			error: "429 resource_exhausted: resets in 14m",
			admittedAt: BASE_TIME - 90_000,
			settledAt: BASE_TIME - 85_000,
			details: {
				status: "failed",
				failureKind: "quota",
				task: "bench",
				cwd: longCjkDir,
				runId: "r-quota",
				socket: "",
				attachCommand: "",
				captureCommand: "",
				killCommand: "",
				provider: "openai",
				model: "gpt-5.4",
				thinking: "high",
			},
		}),
		// Queued waiting on after
		makeEntry({
			runId: "r-queued",
			name: "ui-binding",
			isolation: "shared",
			status: "queued",
			after: ["api-schema", "claude-challenger"],
			queueReason: "after",
			waitingOn: ["claude-challenger"],
			admittedAt: BASE_TIME - 40_000,
		}),
	];
}

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Herald v3 UI redesign (src/ui.ts)", () => {
	test("enforces multi-width, height, CJK, and ANSI bounds across 40x10..160x32", () => {
		const entries = makeExtremeFixture();
		const host: HeraldUiHost = {
			getEntries: () => entries,
			getBranchMeta: () => ({ contract: null, isPlanning: false, activeSlots: 2, maxConcurrent: 5 }),
			getPeerSummary: () => ({ total: 3, unread: 1 }),
		};

		// Smart path compression keeps trailing two segments across 40, 60, 80 cols
		const longCjkDir = entries[2]!.workspaceDir;
		for (const w of [40, 60, 80]) {
			const compressed = middleTruncatePath(longCjkDir, w, HOME);
			expect(visibleWidth(compressed)).toBeLessThanOrEqual(w);
			expect(compressed).toContain("migrations");
			expect(compressed.startsWith("~")).toBe(true);
		}

		// Overlay invariant checks across 6 viewport sizes x both plain and ANSI themes
		for (const [w, h] of [
			[40, 10],
			[60, 12],
			[80, 24],
			[100, 24],
			[120, 24],
			[160, 32],
		] as const) {
			for (const theme of [plainTheme, ansiTheme]) {
				const { tui } = makeMockTui(w, h);
				const overlay = new HeraldMonitorOverlay(tui, theme, host, () => {}, {
					initialRunId: "r-seat-2",
					signal: new AbortController().signal,
					maxRowsOverride: h,
				});
				const lines = overlay.render(w);
				expect(lines.length).toBeLessThanOrEqual(h);
				expect(lines.length).toBeGreaterThan(0);
				for (const line of lines) {
					expect(visibleWidth(line)).toBeLessThanOrEqual(w);
					const stripped = stripTerminalSequences(line);
					const hasControl = [...stripped].some((ch) => {
						const code = ch.charCodeAt(0);
						return (code < 0x20 && code !== 0x09 && code !== 0x0a) || code === 0x7f;
					});
					expect(hasControl).toBe(false);
				}
				if (w >= 120 && h >= 16) {
					// Split layout renders inner vertical pane separator
					expect(lines.some((l) => stripTerminalSequences(l).slice(1, -1).includes("│"))).toBe(true);
				}
			}
		}
	});

	test("keeps live output visible, freezes a scrolled snapshot, and follows again at End", () => {
		for (const [width, height] of [
			[40, 10],
			[80, 14],
			[96, 24],
			[128, 24],
		]) {
			const entries = makeExtremeFixture();
			const worker = entries.find((entry) => entry.runId === "r-seat-3")!;
			const details = worker.details!;
			details.paneKind = "tool";
			details.pane = `${"start\n".repeat(55)}\x1b[2J最新输出 末尾`;
			let closed = false;
			const overlay = new HeraldMonitorOverlay(
				makeMockTui(width, height).tui,
				plainTheme,
				{ getEntries: () => entries },
				() => {
					closed = true;
				},
				{ initialRunId: worker.runId, signal: new AbortController().signal, maxRowsOverride: height },
			);
			const read = () => {
				const rows = overlay.render(width);
				expect(rows.length).toBeLessThanOrEqual(height);
				expect(rows.every((line) => visibleWidth(line) <= width && !line.includes("\x1b[2J"))).toBe(true);
				return rows.join("\n");
			};
			expect(read()).toContain("Live output · tool");
			expect(read()).toMatch(/ctx .*21%\)? · compactions 0/);
			details.metrics!.compactions = 2;
			expect(read()).toMatch(/ctx .*21%\)? · compactions 2/);
			expect(read()).toContain("最新输出 末尾");
			overlay.handleInput("o");
			expect(read()).toContain("最新输出 末尾");
			expect(read()).toMatch(/ctx .*21%\)? · compactions 2/);
			overlay.handleInput("[");
			const frozen = read();
			expect(frozen).toContain("Paused");
			details.paneKind = "assistant";
			details.pane = "a newer reply";
			expect(read()).toBe(frozen);
			overlay.handleInput("\x1b[F");
			expect(read()).toContain("a newer reply");
			overlay.handleInput("\x1b");
			expect(closed).toBe(false);
			expect(read()).toContain("Live output · reply");
			overlay.handleInput("\x1b");
			expect(closed).toBe(true);
		}
	});

	test("shows thinking-only drift and distinguishes the original request from the launch plan", () => {
		const entry = makeExtremeFixture().find((e) => e.runId === "r-seat-2")!;
		const { provider, model } = entry.modelPlan;
		entry.modelPlan.requested = { provider, model, thinking: "max", preset: "neon-max" };
		entry.details!.observed = { provider, model, thinking: "xhigh" };
		const lines = formatModelDetailLines(entry, 90, plainTheme).join("\n");
		expect(lines).toContain("antigravity/gemini-4-neon:xhigh");
		expect(lines).toContain("plan:gemini-4-neon:high");
		expect(lines).toContain("requested: antigravity/gemini-4-neon:max (preset:neon-max)");
	});

	test("renders model spec, context usage, compactions, token/cache breakdown, seats, and gate failures", () => {
		const entries = makeExtremeFixture();
		const gateFailEntry = entries.find((e) => e.runId === "r-seat-2")!;
		const modelLines = formatModelDetailLines(gateFailEntry, 90, plainTheme).join("\n");
		expect(modelLines).toContain("antigravity/gemini-4-carbon:medium");
		expect(modelLines).toContain("preset:neon-high");
		expect(modelLines).toContain("fallback");
		expect(modelLines).toContain("plan:gemini-4-neon");
		expect(modelLines).toContain("ctx 162k/200k (81%)");
		expect(modelLines).toContain("compactions 2");
		expect(modelLines).toContain("6t/15 calls");
		expect(modelLines).toContain("cache 16k");

		const { tui } = makeMockTui(130, 26);
		const overlay = new HeraldMonitorOverlay(
			tui,
			plainTheme,
			{
				getEntries: () => entries,
				getPeerSummary: () => ({ total: 2, unread: 1 }),
			},
			() => {},
			{ initialRunId: "r-seat-2", signal: new AbortController().signal, maxRowsOverride: 24 },
		);
		const rendered = overlay.render(130).join("\n");
		expect(rendered).toContain("seats[fix-parser]:");
		expect(rendered).toContain("checks: 1/2 FAILED (seq 5)");
		expect(rendered).toContain("bun test ./test/parser.test.ts (exit 1)");
		expect(rendered).toContain("compactions 2");
	});

	test("orders by attention severity, folds archived runs, and formats ∥ / ! / ◆ status badge", () => {
		const entries = makeExtremeFixture();
		const ordered = orderMonitorEntries(entries, { showArchived: false });
		expect(ordered.hiddenArchived).toBe(1);
		expect(ordered.items.some((e) => e.runId === "r-arch-1")).toBe(false);
		// Attention priority: live blocked > apply conflict > gate fail > quota fail
		expect(ordered.items.slice(0, 4).map((e) => e.name)).toEqual([
			"db-migrator",
			"refactor-rpc",
			"fix-parser-2-neon-high",
			"perf-bench",
		]);
		// Live bucket: running before queued
		expect(ordered.items.slice(4, 6).map((e) => e.name)).toEqual(["claude-challenger", "ui-binding"]);
		// Review Clone bucket
		expect(ordered.items[6]?.name).toBe("fix-parser-1-astra-high");
		expect(classifyBucket(entries.find((e) => e.runId === "r-arch-1")!)).toBe("settled");

		// Archived failure excluded from `!`, unapplied clone counted in `◆`
		expect(formatStatusBadge(entries)).toBe("∥ 2 ! 4 ◆ 1");
		// Idle branch hides badge
		expect(
			formatStatusBadge([entries.find((e) => e.runId === "r-schema")!, entries.find((e) => e.runId === "r-arch-1")!]),
		).toBeUndefined();
	});

	test("anchors cursor across concurrent inserts, bucket jumps, archive folds, resumes, and branch prunes", () => {
		let entries = makeExtremeFixture();
		const target = entries.find((e) => e.runId === "r-seat-2")!;
		target.status = "running";
		target.details!.postEditCheck = undefined;

		let list = orderMonitorEntries(entries).items;
		const initIdx = list.findIndex((e) => e.runId === "r-seat-2");
		let anchor: AnchorState = {
			runId: target.runId,
			agentId: target.agentId,
			baseName: target.name,
			visualIndex: initIdx,
		};
		let scrollTop = 0;

		// 1. New running task admitted -> stays pinned to r-seat-2
		entries.push(makeEntry({ runId: "r-new", name: "lint-check", status: "running", admittedAt: BASE_TIME + 1_000 }));
		list = orderMonitorEntries(entries).items;
		let res = resolveAnchoredSelection(list, anchor, scrollTop, 4);
		expect(res.entry?.runId).toBe("r-seat-2");
		expect(res.matchedBy).toBe("runId");
		anchor = res.nextAnchor;
		scrollTop = res.scrollTop;

		// 2. Target transitions Live -> Attention -> stays pinned to r-seat-2 & scroll stays in bounds
		target.status = "completed";
		target.details!.postEditCheck = {
			edited: true,
			verified: false,
			mutationSeq: 5,
			results: [{ command: "bun test", exitCode: 1 }],
		};
		list = orderMonitorEntries(entries).items;
		res = resolveAnchoredSelection(list, anchor, scrollTop, 4);
		expect(res.entry?.runId).toBe("r-seat-2");
		expect(res.index).toBeGreaterThanOrEqual(res.scrollTop);
		expect(res.index).toBeLessThan(res.scrollTop + 4);
		anchor = res.nextAnchor;
		scrollTop = res.scrollTop;

		// 3. Name reused: old run archived & folded, new run created with NEW agentId -> falls back to baseName
		target.archivedFrom = target.name;
		target.name = `${target.name}#1`;
		entries.push(
			makeEntry({
				runId: "r-seat-2-v2",
				agentId: "ag-brand-new",
				name: "fix-parser-2-neon-high",
				status: "running",
				admittedAt: BASE_TIME + 5_000,
			}),
		);
		list = orderMonitorEntries(entries).items;
		res = resolveAnchoredSelection(list, anchor, scrollTop, 4);
		expect(res.entry?.runId).toBe("r-seat-2-v2");
		expect(res.matchedBy).toBe("baseName");
		anchor = res.nextAnchor;
		scrollTop = res.scrollTop;

		// 4. Resume creates new runId with SAME agentId and old run disappears -> falls back to agentId
		entries = entries.filter((e) => e.runId !== "r-seat-2-v2");
		entries.push(
			makeEntry({
				runId: "r-seat-2-resumed",
				agentId: "ag-brand-new",
				name: "fix-parser-2-neon-high-renamed",
				status: "running",
				admittedAt: BASE_TIME + 8_000,
			}),
		);
		list = orderMonitorEntries(entries).items;
		res = resolveAnchoredSelection(list, anchor, scrollTop, 4);
		expect(res.entry?.runId).toBe("r-seat-2-resumed");
		expect(res.matchedBy).toBe("agentId");
		anchor = res.nextAnchor;
		scrollTop = res.scrollTop;

		// 5. Branch switch removes agent completely -> clamps to valid neighbor without throwing
		entries = entries.slice(0, 2);
		list = orderMonitorEntries(entries).items;
		res = resolveAnchoredSelection(list, anchor, scrollTop, 4);
		expect(res.matchedBy).toBe("neighbor");
		expect(res.index).toBeGreaterThanOrEqual(0);
		expect(res.index).toBeLessThan(list.length);
	});

	test("chat scopes typing to the selected worker, renders in-flight output, and respects plan mode", async () => {
		const worker = makeExtremeFixture().find((e) => e.runId === "r-seat-3")!;
		worker.details!.metrics!.sessionCompactions = 5;
		worker.details!.inFlight = { kind: "assistant", text: "streaming now" };
		let planning = false;
		let finish!: (s: { ok: boolean; state: string; message: string }) => void;
		const sent: string[] = [];
		const host: HeraldUiHost = {
			getEntries: () => [worker],
			getBranchMeta: () => ({ isPlanning: planning, contract: null, activeSlots: 1, maxConcurrent: 4 }),
			steerRun: (id, text) => {
				sent.push(`${id}:${text}`);
				return new Promise((resolve) => {
					finish = resolve;
				});
			},
			readTranscript: async () => [
				{ kind: "user", text: "inspect the parser" },
				{ kind: "tool", toolCallId: "t", text: "bash", state: "running" },
				{ kind: "tool", toolCallId: "t", text: "bash:\nlong command output", state: "ok" },
				{ kind: "assistant", text: "ready to check" },
			],
		};
		const overlay = new HeraldMonitorOverlay(makeMockTui().tui, plainTheme, host, () => {}, {
			signal: new AbortController().signal,
			maxRowsOverride: 20,
		});
		overlay.focused = true;
		const read = () => overlay.render(90).join("\n");
		expect(read()).toContain("[Live]");
		overlay.handleInput("\r");
		await Promise.resolve();
		expect(read()).toContain("compactions 0 run · 5 session");
		expect(read()).toContain("inspect the parser");
		expect(read()).toContain("ready to check");
		expect(read()).toContain("streaming now");
		expect(read()).not.toContain("long command output");
		overlay.handleInput("\t");
		expect(read()).toContain("long command output");
		expect(read()).not.toContain("✱ bash");
		for (const k of ["x", "q", "d", "先确认"]) overlay.handleInput(k);
		expect(read()).toContain("xqd先确认");
		expect(read()).toContain(CURSOR_MARKER);
		overlay.handleInput("\r");
		expect(sent).toEqual(["r-seat-3:xqd先确认"]);
		expect(read()).toContain("Sending");
		finish({ ok: true, state: "delivered", message: "delivered" });
		await Promise.resolve();
		expect(read()).toContain("Delivered");
		planning = true;
		overlay.handleInput("blocked");
		overlay.handleInput("\r");
		expect(read()).toContain("Plan mode · read only");
		expect(sent).toHaveLength(1);
		overlay.handleInput("\x1b");
		expect(read()).toContain("[Live]");
		overlay.dispose();
	});

	test("chat follows delivery acknowledgements and pauses on scroll, not on input", async () => {
		const worker = makeExtremeFixture().find((e) => e.runId === "r-seat-3")!;
		const details = worker.details!;
		details.pane = Array.from({ length: 32 }, (_, i) => `row ${i}`).join("\n");
		let acknowledge!: (s: { state: string }) => void;
		const overlay = new HeraldMonitorOverlay(
			makeMockTui().tui,
			plainTheme,
			{
				getEntries: () => [worker],
				steerRun: async () => ({
					ok: true,
					state: "queued",
					message: "queued",
					readAck: () =>
						new Promise((resolve) => {
							acknowledge = resolve;
						}),
				}),
			},
			() => {},
			{ initialChat: true, initialRunId: worker.runId, signal: new AbortController().signal, maxRowsOverride: 14 },
		);
		const read = () => overlay.render(80).join("\n");
		expect(read()).toContain("row 31");
		overlay.handleInput("\x1b[5~");
		expect(read()).toContain("Paused");
		details.pane = "new output";
		expect(read()).not.toContain("new output");
		overlay.handleInput("\x1b[F");
		expect(read()).toContain("new output");
		overlay.handleInput("send");
		overlay.handleInput("\r");
		await Promise.resolve();
		expect(read()).toContain("Queued");
		acknowledge({ state: "delivered" });
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(read()).toContain("Delivered");
		overlay.dispose();
	});

	test("detail tabs, clickable footer, diff, seat comparison and late loads remain run-scoped", async () => {
		const worker = makeExtremeFixture().find((e) => e.runId === "r-seat-2")!;
		const sibling = makeExtremeFixture().find((e) => e.runId === "r-seat-1")!;
		worker.details!.diffStats = { additions: 42, deletions: 18 };
		const unrelated = {
			...worker,
			runId: "other",
			batchId: "unrelated",
			modelPlan: { ...worker.modelPlan, presetUsed: "unrelated" },
			details: undefined,
		};
		let loads = 0;
		let release!: (lines: Array<{ kind: "assistant"; text: string }>) => void;
		const host: HeraldUiHost = {
			getEntries: () => [worker, sibling, unrelated],
			readTranscript: () =>
				new Promise((r) => {
					release = r;
				}),
			readDiff: async (id) => {
				loads++;
				return `diff --git ${id}\n+new\n-old`;
			},
		};
		const overlay = new HeraldMonitorOverlay(makeMockTui().tui, plainTheme, host, () => {}, {
			initialRunId: worker.runId,
			signal: new AbortController().signal,
			maxRowsOverride: 28,
		});
		const rows = () => overlay.render(132);
		const read = () => rows().join("\n");
		expect(read()).toContain("[Summary]");
		expect(read()).toContain("+42 -18");
		expect(read()).toContain("Candidates");
		expect(read().split("Candidates")[1]).not.toContain("unrelated");
		const click = (text: string) => {
			const current = rows();
			const y = current.findIndex((l) => l.includes(text));
			expect(y).toBeGreaterThanOrEqual(0);
			const x = visibleWidth(current[y]!.split(text)[0]!);
			overlay.handleMouse({ type: "click", button: "left", x, y } as Parameters<typeof overlay.handleMouse>[0]);
		};
		click("Transcript");
		expect(read()).toContain("[Transcript]");
		click("d Diff");
		expect(read()).toContain("[Diff]");
		await Promise.resolve();
		release([{ kind: "assistant", text: "stale reply" }]);
		await Promise.resolve();
		expect(read()).toContain("+new");
		expect(read()).not.toContain("stale reply");
		expect(read()).toContain("Read-only");
		expect(loads).toBe(1);
		overlay.handleInput("\t");
		expect(read()).toContain("[Summary]");
		click("Details");
		expect(read()).toContain("[Details]");
		expect(read()).toContain("usage:");
		overlay.dispose();
	});

	test("handles Kitty key protocol, x stop confirm, and s steer draft + Plan mode guard", async () => {
		const entries = makeExtremeFixture();
		const stopped: string[] = [];
		const steered: Array<{ runId: string; message: string }> = [];
		let isPlanning = false;
		let closed = false;

		const { tui } = makeMockTui(120, 24);
		const overlay = new HeraldMonitorOverlay(
			tui,
			plainTheme,
			{
				getEntries: () => entries,
				getBranchMeta: () => ({ contract: null, isPlanning, activeSlots: 2, maxConcurrent: 5 }),
				stopRun: (runId) => {
					stopped.push(runId);
					return { ok: true, message: `Stop requested for ${runId}` };
				},
				steerRun: async (runId, message) => {
					steered.push({ runId, message });
					return { ok: true, state: "delivered", message: "Steer delivered" };
				},
			},
			() => {
				closed = true;
			},
			{
				initialRunId: "r-seat-3",
				signal: new AbortController().signal,
				maxRowsOverride: 24,
			},
		);
		overlay.focused = true;

		// Kitty key release & repeat for 'x' MUST be ignored
		overlay.handleInput("\x1b[120;1:3u");
		overlay.handleInput("\x1b[120;1:2u");
		expect(overlay.render(120).at(-2)).not.toContain('Stop "');

		// 'x' opens stop confirmation; 'n' cancels without calling stopRun
		overlay.handleInput("x");
		expect(overlay.render(120).at(-2)).toContain('Stop "claude-challenger"?');
		overlay.handleInput("n");
		expect(stopped).toEqual([]);

		// 'x' then 'y' executes stopRun on exact anchored runId
		overlay.handleInput("x");
		overlay.handleInput("y");
		expect(stopped).toEqual(["r-seat-3"]);

		// Plan mode blocks 's' steer
		isPlanning = true;
		overlay.handleInput("s");
		expect(overlay.render(120).at(-2)).toContain("Plan mode");

		// Normal mode 's' accepts Chinese text + backspace + CURSOR_MARKER and submits on Enter
		isPlanning = false;
		overlay.handleInput("s");
		overlay.handleInput("请优先修复中文截断X");
		overlay.handleInput("\x7f"); // backspace removes X
		const draftFrame = overlay.render(120).at(-2) ?? "";
		expect(draftFrame).toContain("请优先修复中文截断");
		expect(draftFrame).toContain(CURSOR_MARKER);
		overlay.handleInput("\r");
		await new Promise((r) => setTimeout(r, 10));
		expect(steered).toEqual([{ runId: "r-seat-3", message: "请优先修复中文截断" }]);

		// 'a' toggles archived runs visibility
		overlay.handleInput("a");
		expect(overlay.render(120).join("\n")).toContain("api-schema#1");

		// 'alt+h' closes cleanly (not release)
		overlay.handleInput("\x1b[104;3:3u");
		expect(closed).toBe(false);
		overlay.handleInput("\x1bh");
		expect(closed).toBe(true);
	});

	test("above-editor tree shows the preset, duration and latest activity without duplicating the panel hint", () => {
		const worker = makeExtremeFixture().find((entry) => entry.runId === "r-seat-3")!;
		worker.name = "checkpoint-fix";
		worker.details!.observed = { provider: "antigravity", model: "gemini-4-neon", thinking: "high" };
		const dock = renderRunningDock([worker], 96, plainTheme);
		expect(dock.lines[0]).toBe("● Agents (1 running) · Alt+H panel");
		expect(dock.lines[1]).toMatch(/^└─ ✱ checkpoint-fix \[neon-high\] · \S+ │ bash bun test/);
		expect(dock.rowRunIds).toEqual([undefined, worker.runId]);
		worker.details!.observed.thinking = "xhigh";
		const quiet = renderRunningDock([worker], 96, plainTheme, { detailMode: "summary" });
		expect(quiet.lines[1]).toContain("[gemini-4-neon:xhigh]");
		expect(quiet.lines[1]).not.toContain("bun test");
	});

	test("maintains animated Agents tree and herald:ui:v1 protocol compatibility", async () => {
		let entries = makeExtremeFixture();
		const events = new Map<string, Array<(payload: any) => void>>();
		const statuses: Array<string | undefined> = [];
		const widgets: Array<{ key: string; mounted: boolean }> = [];
		let mountedWidget: any;
		let customOverlayOpts: any;
		let customCalls = 0;

		let uiBridge: any;
		let observerEmitted = false;
		const openedViews: string[] = [];
		const eventBus = {
			on(name: string, fn: (p: any) => void) {
				const list = events.get(name) ?? [];
				list.push(fn);
				events.set(name, list);
			},
			emit(name: string, payload: any) {
				if (name === "herald:ui:v1") uiBridge = payload;
				if (name === "herald:observer:v1") observerEmitted = true;
				for (const fn of events.get(name) ?? []) fn(payload);
			},
		};

		const pi = {
			events: eventBus,
			registerMessageRenderer() {},
			registerShortcut() {},
		} as unknown as ExtensionAPI;

		const ctx = {
			mode: "tui",
			hasUI: true,
			ui: {
				setStatus(_k: string, text: string | undefined) {
					statuses.push(text);
				},
				setWidget(key: string, factory: any) {
					widgets.push({ key, mounted: factory !== undefined });
					mountedWidget = factory ? factory(makeMockTui(100, 24).tui, plainTheme) : undefined;
				},
				notify() {},
				async custom(factory: any, opts: any) {
					customCalls++;
					customOverlayOpts = opts;
					const { tui } = makeMockTui(100, 24);
					let resolved = false;
					const comp = factory(tui, plainTheme, {}, () => {
						resolved = true;
					});
					openedViews.push(comp.render(100).join("\n"));
					// Verify non-reentrancy while open
					uiBridge.focus();
					expect(customCalls).toBe(openedViews.length);
					if (!resolved) comp.handleInput("\x1b");
					if (!resolved) comp.handleInput("q");
				},
			},
		} as unknown as ExtensionContext;

		const ui = setupHeraldObserverUi(pi, { getEntries: () => entries });
		expect(uiBridge).toBeDefined();
		expect(observerEmitted).toBe(false);
		expect(typeof uiBridge.compact).toBe("function");
		expect(typeof uiBridge.focus).toBe("function");
		expect(typeof uiBridge.connect).toBe("function");
		expect(uiBridge.signal.aborted).toBe(false);

		// Simulate ly-ui connecting with inset=8
		uiBridge.connect({
			inset: () => 8,
			activityVisible: () => true,
			toolDetail: () => "full",
		});

		// While live tasks exist: compact() returns true at 100x24, false when too small (30x10)
		expect(uiBridge.compact(100, 24)).toBe(true);
		expect(uiBridge.compact(30, 10)).toBe(false);

		ui.refreshStatus(ctx);
		expect(statuses.at(-1)).toBe("∥ 2 ! 4 ◆ 1");
		expect(widgets.at(-1)).toEqual({ key: "herald:dock", mounted: true });

		// One header and at most three workers, with inset padding and zero overflow.
		const dockLines = mountedWidget.render(100) as string[];
		expect(dockLines.length).toBeGreaterThanOrEqual(1);
		expect(dockLines.length).toBeLessThanOrEqual(4);
		expect(dockLines[0]?.startsWith("        ")).toBe(true);
		for (const l of dockLines) expect(visibleWidth(l)).toBeLessThanOrEqual(100);

		// Clicking dock row 0 opens floating overlay (`overlay: true`)
		mountedWidget.handleMouse({
			type: "click",
			button: "left",
			x: 10,
			y: 0,
			screenX: 10,
			screenY: 0,
			width: 100,
			height: dockLines.length,
			shift: false,
			alt: false,
			ctrl: false,
		});
		await new Promise((r) => setTimeout(r, 10));
		expect(customCalls).toBe(1);
		expect(customOverlayOpts?.overlay).toBe(true);
		expect(openedViews[0]).toContain("Herald Agents");
		const y = dockLines.findIndex((l) => l.includes("claude-challenger"));
		expect(y).toBeGreaterThan(0);
		mountedWidget.handleMouse({ type: "click", button: "left", x: 10, y });
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(openedViews[1]).toContain("claude-challenger");
		expect(openedViews[1]).toContain("Following live output");

		// Once all tasks settle: dock unmounts immediately (no linger) & compact() becomes false
		entries = entries.filter((e) => e.status === "completed");
		ui.refreshStatus(ctx);
		expect(uiBridge.compact(100, 24)).toBe(false);
		expect(widgets.at(-1)).toEqual({ key: "herald:dock", mounted: false });
		// Unapplied clone remains visible in status bar
		expect(statuses.at(-1)).toContain("◆ 1");

		// A short terminal reserves two worker rows. A tall one never shows more than three.
		const fourLive = [1, 2, 3, 4].map((n) =>
			makeEntry({ runId: `l-${n}`, name: `worker-${n}`, status: n === 1 ? "blocked" : "running" }),
		);
		const dock4 = renderRunningDock(fourLive, 80, plainTheme, { height: 18 });
		expect(dock4.lines.length).toBe(3);
		expect(dock4.lines[0]).toContain("Agents (1 blocked · 3 running) · +2 more");
		expect(dock4.lines[1]).toContain("├─ ! worker-1");
		expect(dock4.lines[2]).toContain("└─ ✱ worker-");
		expect(dock4.rowRunIds[0]).toBeUndefined();
		expect(dock4.rowRunIds[1]).toBe("l-1");
		const tall = renderRunningDock(fourLive, 80, plainTheme, { height: 28 });
		expect(tall.lines).toHaveLength(4);
		expect(tall.lines[0]).toContain("+1 more");
		expect(tall.lines[3]).toStartWith("└─ ");
		expect(tall.rowRunIds.slice(1).sort()).toEqual(["l-1", "l-2", "l-3"]);
		const frame = renderRunningDock(fourLive, 80, plainTheme, { height: 60, frame: 1 });
		expect(frame.lines[1]).toEqual(tall.lines[1]);
		expect(frame.lines[2]).toContain("✶");

		// Dispose aborts herald:ui:v1 signal and cleans up status
		ui.dispose();
		expect(uiBridge.signal.aborted).toBe(true);
		expect(statuses.at(-1)).toBeUndefined();
	});

	test("renders collapsible chat cards for herald, herald_ctl, and herald:completion without overflow", () => {
		const entries = makeExtremeFixture().slice(2, 6);
		const state: Record<string, unknown> = {};
		const callComp = renderHeraldCall({ tasks: entries, background: true }, plainTheme, {
			expanded: false,
			outputPad: 2,
			state,
		});
		expect(callComp.render(80)[0]).toContain("4 tasks · bg");

		const resCompCollapsed = renderHeraldResult(
			{ content: [], details: { background: true, batchId: "b1", tasks: entries } },
			{ expanded: false, isPartial: false },
			plainTheme,
			{ expanded: false, outputPad: 2, state },
		);
		// Once result renders, call header hides itself to prevent duplicate headers
		expect(callComp.render(80)).toEqual([]);
		const collapsedLines = resCompCollapsed.render(80);
		expect(collapsedLines.length).toBe(entries.length + 1);
		for (const l of collapsedLines) expect(visibleWidth(l)).toBeLessThanOrEqual(80);

		const resCompExpanded = renderHeraldResult(
			{ content: [], details: { background: false, batchId: "b1", tasks: entries } },
			{ expanded: true, isPartial: false },
			plainTheme,
			{ expanded: true, outputPad: 2, state: {} },
		);
		const expandedText = resCompExpanded.render(80).join("\n");
		expect(expandedText).toContain("ctx 162k/200k (81%)");
		expect(expandedText).toContain("compactions 2");
		expect(expandedText).toContain("check fail: bun test ./test/parser.test.ts");

		// herald_ctl renderers
		const ctlState: Record<string, unknown> = {};
		const ctlCall = renderHeraldCtlCall({ action: "inspect", target: ["fix-parser-1-astra-high"] }, plainTheme, {
			expanded: false,
			outputPad: 2,
			state: ctlState,
		});
		expect(ctlCall.render(80)[0]).toContain("herald_ctl inspect");
		const ctlRes = renderHeraldCtlResult(
			{
				content: [{ type: "text", text: "Applied fix-parser: 2 file(s) merged cleanly." }],
				details: { ok: true, action: "apply" },
			},
			{ expanded: false, isPartial: false },
			plainTheme,
			{ expanded: false, outputPad: 2, state: ctlState },
		);
		expect(ctlCall.render(80)).toEqual([]);
		expect(ctlRes.render(80).join("\n")).toContain("✓ ∥ herald_ctl apply");

		// Notification card click-to-toggle + gate fail & unapplied clone highlights
		const msg = {
			customType: NOTIFICATION,
			content: [{ type: "text", text: "fallback" }],
			details: {
				items: [
					{
						id: "r-seat-1",
						name: "fix-parser-1-astra-high",
						mode: "write" as const,
						isolation: "clone" as const,
						workspaceState: "active" as const,
						status: "completed" as const,
						outcome: "done" as const,
						statusLabel: "completed/done",
						duration: "2m8s",
						workspaceDir: entries[0]!.workspaceDir,
						changedCount: 2,
						headline: "修复完成",
						summary: "修复 UTF-8 边界。",
					},
					{
						id: "r-seat-2",
						name: "fix-parser-2-neon-high",
						mode: "write" as const,
						isolation: "clone" as const,
						status: "completed" as const,
						outcome: "partial" as const,
						statusLabel: "completed/partial",
						checksVerified: false,
						failedCheck: "bun test ./test/parser.test.ts",
						headline: "gate fail",
					},
				],
			},
		} as any;
		const card = renderHeraldNotification(msg, { expanded: false, outputPad: 1 } as any, plainTheme);
		const beforeClick = card.render(80);
		expect(beforeClick[0]).toContain("1 unapplied clone");
		expect(beforeClick[0]).toContain("1 gate fail");
		// No duplicate "2f" on unapplied clone row
		expect((beforeClick[1] ?? "").match(/2f/g)?.length).toBe(1);
		for (const l of beforeClick) expect(visibleWidth(l)).toBeLessThanOrEqual(80);

		// Simulate left-click toggling expanded state
		card.handleMouse?.({
			type: "click",
			button: "left",
			x: 4,
			y: 0,
			screenX: 4,
			screenY: 0,
			width: 80,
			height: beforeClick.length,
			shift: false,
			alt: false,
			ctrl: false,
		});
		const afterClick = card.render(80);
		expect(afterClick.length).toBeGreaterThan(beforeClick.length);
		expect(afterClick.join("\n")).toContain("check fail: bun test ./test/parser.test.ts");
	});

	test("wires /herald command (TUI overlay, non-TUI fallback, completions) and parent workspaceState projections", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "herald-ui-parent-"));
		tempDirs.push(root);
		const repo = path.join(root, "repo");
		const baseDir = path.join(root, "runs");
		const cfgPath = path.join(root, "config.json");
		mkdirSync(path.join(repo, "src"), { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd: repo });
		writeFileSync(path.join(repo, "src", "a.ts"), "export const v = 1;\n");
		execFileSync("git", ["add", "."], { cwd: repo });
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], { cwd: repo });
		writeFileSync(
			cfgPath,
			JSON.stringify({
				maxConcurrent: 4,
				modelPresets: { p1: { model: "antigravity/gemini-4-neon", thinking: "high" } },
			}),
		);

		const tools = new Map<string, any>();
		const commands = new Map<string, any>();
		const handlers = new Map<string, Array<(...args: any[]) => any>>();
		const notifications: string[] = [];
		let overlayOpened = 0;

		const pi = {
			events: { on() {}, emit() {} },
			registerTool(def: any) {
				tools.set(def.name, def);
			},
			getAllTools: () => [...tools.keys()].map((name) => ({ name })),
			getActiveTools: () => ["herald", "herald_ctl"],
			setActiveTools() {},
			registerCommand(name: string, def: any) {
				commands.set(name, def);
			},
			registerShortcut() {},
			registerMessageRenderer() {},
			appendEntry() {},
			sendMessage() {},
			on(ev: string, fn: any) {
				const l = handlers.get(ev) ?? [];
				l.push(fn);
				handlers.set(ev, l);
			},
		} as unknown as ExtensionAPI;

		const ctx = {
			cwd: repo,
			mode: "tui",
			hasUI: true,
			isProjectTrusted: () => true,
			ui: {
				setStatus() {},
				setWidget() {},
				notify(msg: string) {
					notifications.push(msg);
				},
				async custom(_f: any, opts: any) {
					if (opts?.overlay) overlayOpened++;
				},
			},
			sessionManager: {
				getSessionId: () => "sess-ui-1",
				getEntries: () => [],
				getBranch: () => [],
			},
		} as unknown as ExtensionContext;

		const executor: RunExecutor = async (spec) => {
			writeFileSync(path.join(spec.workspaceDir, "src", "a.ts"), "export const v = 2;\n");
			const d: RunDetails = {
				status: "completed",
				outcome: "done",
				handback: { outcome: "done", summary: `done ${spec.name}` },
				task: spec.task,
				cwd: spec.workspaceDir,
				runId: spec.runId,
				socket: "",
				attachCommand: "",
				captureCommand: "",
				killCommand: "",
				provider: spec.modelPlan.provider,
				model: spec.modelPlan.model,
				thinking: spec.modelPlan.thinking,
				startedAt: Date.now() - 10,
				finishedAt: Date.now(),
			};
			return d;
		};

		await registerParent(pi, cfgPath, baseDir, executor);
		for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);

		// Verify tool renderers registered on both tools (3A)
		expect(tools.get("herald")?.renderShell).toBe("self");
		expect(typeof tools.get("herald")?.renderCall).toBe("function");
		expect(typeof tools.get("herald")?.renderResult).toBe("function");
		expect(tools.get("herald_ctl")?.renderShell).toBe("self");
		expect(typeof tools.get("herald_ctl")?.renderCall).toBe("function");
		expect(typeof tools.get("herald_ctl")?.renderResult).toBe("function");

		// Verify /herald argument completions
		const cmd = commands.get("herald");
		expect(cmd.getArgumentCompletions("")?.map((c: any) => c.label)).toEqual(["clean", "contract"]);
		expect(cmd.getArgumentCompletions("contract ")?.map((c: any) => c.label)).toEqual(["show", "clear"]);

		// Dispatch a 2-seat clone write, then apply and revert, verifying workspaceState & seatGroup projections
		const res = await tools
			.get("herald")
			.execute(
				"c1",
				{ tasks: [{ name: "race", mode: "write", seats: [{ preset: "p1" }, { preset: "p1" }], task: "update a" }] },
				new AbortController().signal,
				undefined,
				ctx,
			);
		const tasks = res.details.tasks as BatchEntry[];
		expect(tasks[0]?.seatGroup).toBe("race");
		expect(tasks[0]?.details?.diffStats).toEqual({ additions: 1, deletions: 1 });
		const diffPath = path.join(baseDir, "sess-ui-1", "runs", tasks[0]!.runId, "diff-preview.json");
		const snapshot = JSON.parse(readFileSync(diffPath, "utf8"));
		expect(snapshot).toContain("+export const v = 2;");
		expect(tasks[0]?.workspaceState).toBe("active");

		// `/herald` in TUI mode opens overlay directly (5A)
		await cmd.handler("", ctx);
		expect(overlayOpened).toBe(1);

		// `/herald` in non-TUI mode emits text summary instead of overlay
		await cmd.handler("", { ...ctx, mode: "print" });
		expect(overlayOpened).toBe(1);
		expect(notifications.at(-1)).toContain("race-1-p1");

		// Apply -> workspaceState becomes "applied" with hasRevertToken = true
		await tools
			.get("herald_ctl")
			.execute("c2", { action: "apply", target: tasks[0]!.name }, new AbortController().signal, undefined, ctx);
		expect(tasks[0]?.workspaceState).toBe("applied");
		expect(tasks[0]?.hasRevertToken).toBe(true);

		// Revert -> workspaceState becomes "reverted" with hasRevertToken = false
		await tools
			.get("herald_ctl")
			.execute("c3", { action: "revert", target: tasks[0]!.name }, new AbortController().signal, undefined, ctx);
		expect(tasks[0]?.workspaceState).toBe("reverted");
		expect(JSON.parse(readFileSync(diffPath, "utf8"))).toBe(snapshot);
		expect(tasks[0]?.hasRevertToken).toBe(false);
	});

	test("audit regressions: Kitty CSI-u steer/confirm/scroll, compact footer, selectedBg continuity, and top header restore", async () => {
		const entries = makeExtremeFixture();
		const longWorker = entries.find((e) => e.runId === "r-seat-3")!;
		longWorker.name = "very-long-seat-worker-name-for-narrow-test";
		longWorker.details!.pane = Array.from({ length: 24 }, (_, i) => `line ${i + 1}`).join("\n");

		const stopped: string[] = [];
		const steered: Array<{ runId: string; message: string }> = [];
		const { tui } = makeMockTui(120, 24);
		const overlay = new HeraldMonitorOverlay(
			tui,
			ansiTheme,
			{
				getEntries: () => entries,
				stopRun: (runId) => {
					stopped.push(runId);
					return { ok: true, message: `Stop requested for ${runId}` };
				},
				steerRun: async (runId, message) => {
					steered.push({ runId, message });
					return { ok: true, state: "delivered", message: "ok" };
				},
			},
			() => {},
			{ initialRunId: "r-seat-3", signal: new AbortController().signal, maxRowsOverride: 24 },
		);
		overlay.focused = true;

		// 1. Kitty CSI-u printable keys, unhandled arrows/tilde/ctrl, C1 controls, and grapheme backspace in steerDraft
		overlay.handleInput("s");
		overlay.handleInput("\x1b[97u"); // 'a'
		overlay.handleInput("\x1b[20013u"); // '中'
		overlay.handleInput("\x1b[D"); // Left arrow -> ignored, must NOT append "[D"
		overlay.handleInput("\x1b[3~"); // Delete -> ignored, must NOT append "[3~"
		overlay.handleInput("\x1b[99;5u"); // Ctrl+c -> ignored, must NOT append "[99;5u"
		overlay.handleInput("\u0085"); // C1 control -> ignored
		overlay.handleInput("👨‍👩‍👧"); // single grapheme cluster
		overlay.handleInput("\x7f"); // backspace removes full grapheme cluster
		// Narrow framed steer footer preserves typed text AND CURSOR_MARKER even with long worker name
		const narrowFrame = overlay.render(48).at(-2) ?? "";
		expect(narrowFrame).toContain("a中");
		expect(narrowFrame).toContain(CURSOR_MARKER);
		expect(narrowFrame).not.toContain("[D");
		expect(narrowFrame).not.toContain("[3~");
		expect(narrowFrame).not.toContain("[97u");
		overlay.handleInput("\r");
		await new Promise((r) => setTimeout(r, 10));
		expect(steered).toEqual([{ runId: "r-seat-3", message: "a中" }]);

		// 2. Kitty standalone Shift modifier must NOT cancel confirmStop; Shift+Y confirms
		overlay.handleInput("x");
		overlay.handleInput("\x1b[57441u"); // Kitty Shift press
		expect(stripTerminalSequences(overlay.render(120).at(-2) ?? "")).toContain("Stop ");
		overlay.handleInput("\x1b[89;2u"); // Shift+Y
		expect(stopped).toEqual(["r-seat-3"]);

		// 3. Compact mode (40x10) renders live sub-prompts & notices via renderFooterLine
		const compactOverlay = new HeraldMonitorOverlay(
			makeMockTui(40, 10).tui,
			plainTheme,
			{ getEntries: () => entries },
			() => {},
			{ initialRunId: "r-seat-3", signal: new AbortController().signal, maxRowsOverride: 10 },
		);
		compactOverlay.focused = true;
		compactOverlay.handleInput("s");
		compactOverlay.handleInput("hi");
		const compactFooter = compactOverlay.render(40).at(-1) ?? "";
		expect(compactFooter).toContain("hi");
		expect(compactFooter).toContain(CURSOR_MARKER);

		// 4. CSI-u '[' and ']' scroll detail pane
		const beforeScroll = overlay.render(120).join("\n");
		overlay.handleInput("\x1b[93u"); // ']'
		const afterScroll = overlay.render(120).join("\n");
		expect(afterScroll).not.toBe(beforeScroll);
		overlay.handleInput("\x1b[91u"); // '['
		expect(overlay.render(120).join("\n")).toBe(beforeScroll);

		// 5. selectedBg remains continuous after truncateToWidth \x1b[0m reset on truncated split row
		const splitLines = overlay.render(120);
		const selectedLine = splitLines.find((l) => l.includes("\x1b[48;5;236m")) ?? "";
		expect(selectedLine.length).toBeGreaterThan(0);
		const resetIdx = selectedLine.indexOf("\x1b[0m");
		if (resetIdx >= 0) {
			expect(selectedLine.slice(resetIdx, resetIdx + 16)).toContain("\x1b[48;5;236m");
		}

		// 6. Returning to index 0 restores top "─ Attention" header into view
		const shortOverlay = new HeraldMonitorOverlay(
			makeMockTui(80, 14).tui,
			plainTheme,
			{ getEntries: () => entries },
			() => {},
			{ initialRunId: "r-seat-2", signal: new AbortController().signal, maxRowsOverride: 14 },
		);
		shortOverlay.render(80);
		shortOverlay.handleInput("k");
		shortOverlay.handleInput("k");
		expect(shortOverlay.render(80).join("\n")).toContain("─ Attention");
	});

	test("audit regressions: middleTruncatePath CJK/relative/Windows and renderRunningDock narrow symmetry + errors mode", () => {
		// Relative CJK path must NOT gain bogus leading slash
		const rel = middleTruncatePath("企业级工作区/多仓库项目/订单服务", 20, HOME);
		expect(rel.startsWith("/")).toBe(false);
		expect(visibleWidth(rel)).toBeLessThanOrEqual(20);
		expect(rel).toContain("订单服务");

		// 2-segment absolute CJK path compresses cleanly via cand1
		expect(middleTruncatePath("/企业级工作区/多仓库项目", 18, HOME)).toBe("/…/多仓库项目");

		// Non-home ~foo stays relative
		const tildeUser = middleTruncatePath("~foo/bar/baz/leaf", 12, HOME);
		expect(tildeUser.startsWith("~/")).toBe(false);
		expect(visibleWidth(tildeUser)).toBeLessThanOrEqual(12);

		// Tight CJK slice fills available columns without wasting a CJK cell
		const tight = middleTruncatePath("~/企业级工作区/超级长的中文目录", 11, HOME);
		expect(visibleWidth(tight)).toBe(11);
		expect(tight).toBe("~/…中文目录");

		// Windows backslash path compresses by segments
		const win = middleTruncatePath("C:\\Users\\dev\\proj\\dir\\leaf", 16, HOME);
		expect(visibleWidth(win)).toBeLessThanOrEqual(16);
		expect(win).toContain("leaf");

		// maxCols <= 6 emits zero ANSI reset sequences
		const tiny = middleTruncatePath("~/a/b/c", 5, HOME);
		expect(tiny.includes("\x1b")).toBe(false);
		expect(visibleWidth(tiny)).toBeLessThanOrEqual(5);

		// renderRunningDock keeps symmetric inset at narrow width=40, inset=12 and respects detailMode="errors"
		const liveEntries = [
			makeEntry({
				runId: "d1",
				name: "db-migrator",
				status: "blocked",
				details: {
					status: "blocked",
					task: "t",
					cwd: "/tmp",
					runId: "d1",
					socket: "",
					attachCommand: "",
					captureCommand: "",
					killCommand: "",
					provider: "p",
					model: "m",
					thinking: "low",
					prompt: { message: "confirm?" },
				},
			}),
			makeEntry({
				runId: "d2",
				name: "runner-two",
				status: "running",
				details: {
					status: "running",
					task: "t",
					cwd: "/tmp",
					runId: "d2",
					socket: "",
					attachCommand: "",
					captureCommand: "",
					killCommand: "",
					provider: "p",
					model: "m",
					thinking: "low",
					recentSteps: [{ tool: "bash", target: "verbose-command", status: "running", startedAt: BASE_TIME }],
				},
			}),
			makeEntry({ runId: "d3", name: "runner-three", status: "running" }),
			makeEntry({ runId: "d4", name: "runner-four", status: "queued" }),
		];

		const narrowDock = renderRunningDock(liveEntries, 40, plainTheme, { inset: 12, height: 18, detailMode: "errors" });
		expect(narrowDock.lines.length).toBe(3);
		// Symmetric padLeft = floor((40 - 20) / 2) = 10, contentW = 20, total width <= 30 (leaving 10 right margin)
		for (const l of narrowDock.lines) {
			expect(l.startsWith("          ")).toBe(true);
			expect(visibleWidth(l)).toBeLessThanOrEqual(30);
		}
		// Even at 20 content columns the header keeps the blocked and overflow counts.
		expect(narrowDock.lines[0]).toContain("Agents 4 !1 +2");
		expect(narrowDock.lines[2]).not.toContain("verbose-command");
		const wideDock = renderRunningDock(liveEntries, 90, plainTheme, { detailMode: "errors" });
		expect(wideDock.lines[1]).toContain("confirm?");
		expect(wideDock.lines[2]).not.toContain("verbose-command");
	});

	test("audit regressions: parent foreground abort->stopping, after-abort unblocks, revert clears conflicts, clean persists", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "herald-parent-audit-"));
		tempDirs.push(root);
		const repo = path.join(root, "repo");
		const baseDir = path.join(root, "runs");
		const cfgPath = path.join(root, "config.json");
		mkdirSync(path.join(repo, "src"), { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd: repo });
		writeFileSync(path.join(repo, "src", "x.ts"), "export const x = 1;\n");
		execFileSync("git", ["add", "."], { cwd: repo });
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], { cwd: repo });
		writeFileSync(cfgPath, JSON.stringify({ maxConcurrent: 4, modelPresets: {} }));

		const tools = new Map<string, any>();
		const handlers = new Map<string, Array<(...args: any[]) => any>>();
		const sessionEntries: any[] = [];

		const pi = {
			events: { on() {}, emit() {} },
			registerTool(def: any) {
				tools.set(def.name, def);
			},
			getAllTools: () => [...tools.keys()].map((name) => ({ name })),
			getActiveTools: () => ["herald", "herald_ctl"],
			setActiveTools() {},
			registerCommand() {},
			registerShortcut() {},
			registerMessageRenderer() {},
			appendEntry(customType: string, data: unknown) {
				sessionEntries.push({ type: "custom", customType, data });
			},
			sendMessage() {},
			on(ev: string, fn: any) {
				const l = handlers.get(ev) ?? [];
				l.push(fn);
				handlers.set(ev, l);
			},
		} as unknown as ExtensionAPI;

		const ctx = {
			cwd: repo,
			mode: "tui",
			hasUI: true,
			isProjectTrusted: () => true,
			ui: {
				setStatus() {},
				setWidget() {},
				notify() {},
				custom: async () => undefined,
			},
			sessionManager: {
				getSessionId: () => "sess-audit",
				getEntries: () => sessionEntries,
				getBranch: () => sessionEntries,
			},
		} as unknown as ExtensionContext;

		let observedStoppingBeforeSettle = false;
		const executor: RunExecutor = async (spec, signal, onProgress) => {
			if (spec.name === "slow-head") {
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, 250);
					signal.addEventListener(
						"abort",
						() => {
							// Emitting late onProgress after abort must NOT overwrite status back from "stopping"
							onProgress({ status: "running" });
							clearTimeout(timer);
							setTimeout(resolve, 15);
						},
						{ once: true },
					);
				});
				signal.throwIfAborted();
			}
			writeFileSync(path.join(spec.workspaceDir, "src", "x.ts"), "export const x = 2;\n");
			return {
				status: "completed",
				outcome: "done",
				handback: { outcome: "done", summary: "ok" },
				task: spec.task,
				cwd: spec.workspaceDir,
				runId: spec.runId,
				socket: "",
				attachCommand: "",
				captureCommand: "",
				killCommand: "",
				provider: spec.modelPlan.provider,
				model: spec.modelPlan.model,
				thinking: spec.modelPlan.thinking,
				startedAt: Date.now() - 5,
				finishedAt: Date.now(),
			};
		};

		await registerParent(pi, cfgPath, baseDir, executor);
		for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);

		// 1. Foreground cancel sets status = "stopping", unblocks `after` waiter immediately, and ignores late running patch
		const fgAbort = new AbortController();
		const fgPromise = tools.get("herald").execute(
			"fg-1",
			{
				tasks: [
					{ name: "slow-head", mode: "read", task: "wait" },
					{ name: "after-tail", mode: "read", after: ["slow-head"], task: "follow" },
				],
			},
			fgAbort.signal,
			(partial: any) => {
				if (partial?.details?.tasks?.some((t: BatchEntry) => t.status === "stopping")) {
					observedStoppingBeforeSettle = true;
				}
			},
			ctx,
		);
		await new Promise((r) => setTimeout(r, 35));
		const t0 = Date.now();
		fgAbort.abort();
		const fgRes = await fgPromise;
		expect(Date.now() - t0).toBeLessThan(180);
		expect(observedStoppingBeforeSettle).toBe(true);
		const fgTasks = fgRes.details.tasks as BatchEntry[];
		expect(fgTasks.every((t) => t.status === "stopped")).toBe(true);
		expect(fgTasks.every((t) => t.queueReason === undefined && t.waitingOn === undefined)).toBe(true);

		// 2. Clone clean (untargeted) persists workspaceState = "cleaned" to receipt-entry.json
		const cloneRes = await tools
			.get("herald")
			.execute(
				"cl-1",
				{ tasks: [{ name: "cloner", mode: "write", isolation: "clone", task: "edit x" }] },
				new AbortController().signal,
				undefined,
				ctx,
			);
		const cloneEntry = (cloneRes.details.tasks as BatchEntry[])[0]!;
		expect(cloneEntry.workspaceState).toBe("active");
		await tools
			.get("herald_ctl")
			.execute("cl-clean", { action: "clean" }, new AbortController().signal, undefined, ctx);
		expect(cloneEntry.workspaceState).toBe("cleaned");
		const persisted = JSON.parse(
			readFileSync(path.join(baseDir, "sess-audit", "runs", cloneEntry.runId, "receipt-entry.json"), "utf8"),
		) as BatchEntry;
		expect(persisted.workspaceState).toBe("cleaned");
	});
});
