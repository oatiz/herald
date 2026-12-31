import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerChildReporter } from "../../src/child.ts";
import { registerParent } from "../../src/parent.ts";
import type { RunExecutor } from "../../src/runner.ts";
import type { RunDetails } from "../../src/types.ts";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
	const d = mkdtempSync(path.join(tmpdir(), prefix));
	tempDirs.push(d);
	return d;
}

function sh(cmd: string, args: string[], cwd: string): string {
	return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function createMockPi(cwd: string) {
	const tools = new Map<string, any>();
	const handlers = new Map<string, Array<(...args: any[]) => any>>();
	const events = new Map<string, Array<(payload: any) => void>>();
	const sessionEntries: any[] = [];
	const sentMessages: any[] = [];
	let activeTools = ["read", "edit", "write", "bash", "codemode", "ffgrep", "fffind"];

	const eventBus = {
		on(name: string, fn: (payload: any) => void) {
			const list = events.get(name) ?? [];
			list.push(fn);
			events.set(name, list);
			return () => {};
		},
		emit(name: string, payload: any) {
			for (const fn of events.get(name) ?? []) fn(payload);
		},
	};

	const ctx: ExtensionContext = {
		cwd,
		mode: "tui",
		hasUI: true,
		isIdle: () => true,
		isProjectTrusted: () => true,
		abort: () => {},
		shutdown: () => {},
		ui: {
			setStatus: () => {},
			notify: () => {},
			custom: async () => undefined,
		} as any,
		sessionManager: {
			getSessionId: () => "sess-unit-v3",
			getEntries: () => sessionEntries,
			getBranch: () => sessionEntries,
		} as any,
	} as unknown as ExtensionContext;

	const pi: ExtensionAPI = {
		events: eventBus as any,
		registerTool(def: any) {
			tools.set(def.name, def);
			if (!activeTools.includes(def.name)) activeTools.push(def.name);
		},
		getAllTools() {
			return [...activeTools.map((name) => ({ name })), ...[...tools.keys()].map((name) => ({ name }))] as any;
		},
		getActiveTools() {
			return [...activeTools];
		},
		setActiveTools(next: string[]) {
			activeTools = [...next];
		},
		registerCommand() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		appendEntry(customType: string, data: unknown) {
			sessionEntries.push({
				id: `e-${sessionEntries.length + 1}`,
				parentId: sessionEntries.at(-1)?.id,
				type: "custom",
				customType,
				data,
			});
		},
		sendMessage(msg: any) {
			sentMessages.push(msg);
		},
		sendUserMessage(msg: any) {
			sentMessages.push({ role: "user", content: msg });
		},
		on(event: string, handler: (...args: any[]) => any) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
	} as unknown as ExtensionAPI;

	const emitLifecycle = async (event: string, payload: any = {}) => {
		const results = [];
		for (const fn of handlers.get(event) ?? []) {
			results.push(await fn(payload, ctx));
		}
		return results;
	};

	return { pi, ctx, tools, eventBus, sentMessages, sessionEntries, emitLifecycle, getActiveTools: () => activeTools };
}

describe("Herald v3 Parent & Child 2-Tool Microkernel", () => {
	test("publishes the current run's compaction count without waiting for another message", async () => {
		const root = makeTmp("herald-compact-");
		const host = createMockPi(root);
		const preview = () => JSON.parse(readFileSync(path.join(root, "preview.json"), "utf8"));
		registerChildReporter(host.pi, path.join(root, "result.json"), { mode: "read", workspaceDir: root });
		host.sessionEntries.push({ type: "compaction" });
		await host.emitLifecycle("session_start");
		try {
			for (const count of [1, 2]) {
				host.sessionEntries.push({ type: "compaction" });
				await host.emitLifecycle("session_compact");
				expect(preview().metrics.compactions).toBe(count);
				expect(preview().metrics.sessionCompactions).toBe(count + 1);
			}
		} finally {
			await host.emitLifecycle("agent_settled", { aborted: false });
		}
	});

	test("live preview follows assistant text and streaming tool snapshots before either has finished", async () => {
		const root = makeTmp("herald-stream-");
		const host = createMockPi(root);
		const preview = () => JSON.parse(readFileSync(path.join(root, "preview.json"), "utf8"));
		registerChildReporter(host.pi, path.join(root, "result.json"), { mode: "read", workspaceDir: root });
		await host.emitLifecycle("session_start");
		const reply = (text: string) => ({
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "not public" },
					{ type: "text", text },
				],
			},
		});
		const tool = { toolCallId: "probe", toolName: "test", args: {} };
		const content = (text: string) => ({ content: [{ type: "text", text }] });
		try {
			await host.emitLifecycle("message_update", reply("One"));
			await host.emitLifecycle("message_update", reply("One reply"));
			await host.emitLifecycle("message_update", reply(""));
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(preview()).toMatchObject({ paneKind: "assistant", text: "One reply" });
			await host.emitLifecycle("message_end", reply("One reply"));
			await host.emitLifecycle("tool_execution_start", tool);
			await host.emitLifecycle("tool_execution_update", { ...tool, partialResult: content("line 1") });
			await host.emitLifecycle("tool_execution_update", { ...tool, partialResult: content("line 1\nline 2") });
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(preview()).toMatchObject({ paneKind: "tool", text: "One reply\ntest\nline 1\nline 2" });
			await host.emitLifecycle("tool_execution_end", { ...tool, result: content(`${"x".repeat(5000)}last line`) });
		} finally {
			await host.emitLifecycle("agent_settled", { aborted: false });
		}
		expect(preview().text.length).toBeLessThanOrEqual(4000);
		expect(preview().text.endsWith("last line")).toBe(true);
	});

	test("child reports Pi's thinkingLevel and preserves a failed provider response without a success summary", async () => {
		const root = makeTmp("herald-observation-");
		const host = createMockPi(root);
		const resultPath = path.join(root, "result.json");
		registerChildReporter(host.pi, resultPath, { mode: "read", workspaceDir: root });
		await host.emitLifecycle("session_start");
		const message = {
			role: "assistant",
			provider: "antigravity",
			model: "gemini-4-neon",
			thinkingLevel: "xhigh",
			content: [],
			stopReason: "error",
			errorMessage: "429 Resets in 2h 30m",
		};
		host.sessionEntries.push({ type: "message", message });
		await host.emitLifecycle("message_end", { message });
		await host.emitLifecycle("agent_settled", { aborted: false });
		const result = JSON.parse(readFileSync(resultPath, "utf8"));
		expect(result.observed.thinking).toBe("xhigh");
		expect(result.error).toBe(message.errorMessage);
		expect(result.handback).toBeUndefined();
		expect(result.status).toBe("failed");
		expect(JSON.parse(readFileSync(path.join(root, "preview.json"), "utf8")).observed.thinking).toBe("xhigh");
	});

	for (const [name, request, count, expected] of [
		["missing count", { preset: "primary" }, undefined, 1],
		["tool started", { preset: "primary" }, 1, 1],
		["explicit model", { model: "fixture/first" }, 0, 1],
		["no backup", { preset: "backup" }, 0, 1],
		["exhausted chain", { preset: "cycle" }, 0, 1],
		["confirmed zero", { preset: "primary" }, 0, 2],
	] as const) {
		test(`quota retry: ${name}`, async () => {
			const root = makeTmp("herald-quota-");
			const host = createMockPi(root);
			const cfg = path.join(root, "config.json");
			writeFileSync(
				cfg,
				JSON.stringify({
					modelPresets: {
						primary: { model: "fixture/first", thinking: "high", fallback: ["backup"] },
						backup: { model: "other/second", thinking: "low" },
						cycle: { model: "fixture/first", fallback: ["cycle"] },
					},
				}),
			);
			const launches: string[] = [];
			const error = "429 Resets in 2h 30m";
			const files = ["result.json", "preview.json", "exit-code", "worker.pid", "transcript.json", "target.json"];
			let stale: string[] = [];
			await registerParent(host.pi, cfg, path.join(root, "runs"), async (spec) => {
				launches.push(spec.modelPlan.model);
				if (launches.length === 1) {
					for (const file of files) writeFileSync(path.join(spec.runDir, file), "old");
				} else {
					stale = files.filter((file) => existsSync(path.join(spec.runDir, file)));
				}
				return {
					status: "failed",
					failureKind: "quota",
					output: error,
					startedToolCalls: count,
					task: spec.task,
					cwd: root,
					runId: spec.runId,
					socket: "",
					attachCommand: "",
					captureCommand: "",
					killCommand: "",
					...spec.modelPlan,
				};
			});
			await host.emitLifecycle("session_start");
			const result = await host.tools
				.get("herald")
				.execute("run", { tasks: [{ task: "quota", ...request }] }, undefined, undefined, host.ctx);
			expect(launches).toHaveLength(expected);
			expect(stale).toEqual([]);
			const receipt = result.structuredContent.runs[0];
			expect(receipt.error).toBe(error);
			if (expected === 2) {
				expect(launches).toEqual(["first", "second"]);
				expect(receipt.model).toMatchObject({
					requested: { preset: "primary", model: "first", thinking: "high" },
					selected: { model: "second", thinking: "low" },
					fallbackUsed: true,
				});
				const cooldowns = JSON.parse(readFileSync(path.join(root, "quota-cooldowns.json"), "utf8")).entries;
				expect(Object.keys(cooldowns).sort()).toEqual(["fixture/first", "other/second"]);
			}
		});
	}

	test("inspect uses the same live observation as the monitor, not the plan", async () => {
		const root = makeTmp("herald-live-model-");
		const host = createMockPi(root);
		const observed = { provider: "antigravity", model: "gemini-4-neon", thinking: "xhigh" } as const;
		let liveModel: unknown;
		await registerParent(host.pi, path.join(root, "config.json"), root, async (spec, signal, progress) => {
			progress({ observed });
			const res = await host.tools
				.get("herald_ctl")
				.execute("inspect", { action: "inspect" }, signal, undefined, host.ctx);
			liveModel = res.structuredContent.runs[0].model;
			return {
				status: "completed",
				task: spec.task,
				cwd: root,
				runId: spec.runId,
				socket: "",
				attachCommand: "",
				captureCommand: "",
				killCommand: "",
				...spec.modelPlan,
				observed,
			};
		});
		await host.emitLifecycle("session_start");
		const res = await host.tools
			.get("herald")
			.execute("run", { tasks: [{ task: "inspect", thinking: "high" }] }, undefined, undefined, host.ctx);
		expect(liveModel).toMatchObject({ ...observed, observed, selected: { thinking: "high" } });
		expect(res.structuredContent.runs[0].model).toEqual(liveModel);
	});

	test("child enforces mode: read tool/codemode ceilings, write scope boundaries, and active CausalMutationGate", async () => {
		const root = makeTmp("herald-child-v3-");
		const ws = path.join(root, "ws");
		mkdirSync(path.join(ws, "src", "allowed"), { recursive: true });
		mkdirSync(path.join(ws, "src", "forbidden"), { recursive: true });

		// 1. Read mode blocks write/bash and codemode tools.bash
		const readHost = createMockPi(ws);
		registerChildReporter(readHost.pi, path.join(root, "run-read", "result.json"), {
			mode: "read",
			workspaceDir: ws,
		});
		await readHost.emitLifecycle("session_start");
		expect(readHost.getActiveTools().includes("bash")).toBe(false);
		expect(readHost.getActiveTools().includes("edit")).toBe(false);
		const blockedBash = await readHost.emitLifecycle("tool_call", { toolName: "bash", input: { command: "ls" } });
		expect(blockedBash[0]?.block).toBe(true);
		const blockedCm = await readHost.emitLifecycle("tool_call", {
			toolName: "codemode",
			input: { code: 'await tools.bash({ command: "echo hi" })' },
		});
		expect(blockedCm[0]?.block).toBe(true);

		// 2. Write mode blocks edits outside scope and enforces declared checks without 2nd-try bypass
		let checkShouldPass = false;
		const writeHost = createMockPi(ws);
		registerChildReporter(writeHost.pi, path.join(root, "run-write", "result.json"), {
			mode: "write",
			workspaceDir: ws,
			scope: ["src/allowed"],
			checks: ["npm test"],
			checkRunner: async () => ({
				exitCode: checkShouldPass ? 0 : 1,
				output: checkShouldPass ? "all green" : "FAIL src/allowed/a.ts",
			}),
		});
		await writeHost.emitLifecycle("session_start");

		const outOfScope = await writeHost.emitLifecycle("tool_call", {
			toolName: "edit",
			input: { text: "[src/forbidden/x.ts]\n@APPEND\n+const x = 1;" },
		});
		expect(outOfScope[0]?.block).toBe(true);

		const inScope = await writeHost.emitLifecycle("tool_call", {
			toolName: "edit",
			input: { text: "[src/allowed/a.ts]\n@APPEND\n+const a = 1;" },
		});
		expect(inScope[0]).toBeUndefined();

		// Simulate edit execution followed by premature herald_report({ outcome: "done" })
		await writeHost.emitLifecycle("tool_execution_start", {
			toolCallId: "c1",
			toolName: "edit",
			args: { text: "[src/allowed/a.ts]\n@APPEND\n+const a = 1;" },
		});
		await writeHost.emitLifecycle("tool_execution_end", {
			toolCallId: "c1",
			toolName: "edit",
			result: { content: [{ type: "text", text: "Edited" }] },
			isError: false,
		});

		const reportTool = writeHost.tools.get("herald_report");
		await expect(reportTool.execute("r1", { outcome: "done", summary: "first try" })).rejects.toThrow(/failed/);
		// Second try MUST ALSO fail while check fails!
		await expect(reportTool.execute("r2", { outcome: "done", summary: "second try" })).rejects.toThrow(/failed/);

		checkShouldPass = true;
		const passed = await reportTool.execute("r3", { outcome: "done", summary: "verified fix" });
		expect(passed.terminate).toBe(true);
	});

	test("parent supports seats race, wait until: any, real-path apply, selective revert, exec auto-clean, multi-target fan-out, and contract/plan gates", async () => {
		const root = makeTmp("herald-parent-v3-");
		const repo = path.join(root, "repo");
		const baseDir = path.join(root, "herald-runs");
		const cfgPath = path.join(root, "config.json");
		mkdirSync(path.join(repo, "src"), { recursive: true });

		sh("git", ["init", "-q"], repo);
		writeFileSync(path.join(repo, "src", "app.ts"), "export const top = 1;\n\n\n\nexport const bottom = 2;\n");
		sh("git", ["add", "."], repo);
		sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], repo);

		writeFileSync(
			cfgPath,
			JSON.stringify({
				mode: "auto",
				maxConcurrent: 4,
				modelPresets: {
					"astra-high": { model: "openai-codex/gpt-6.3-astra", thinking: "high" },
					"neon-high": { model: "antigravity/gemini-4-neon", thinking: "high" },
				},
			}),
		);

		const host = createMockPi(repo);
		const executor: RunExecutor = async (spec) => {
			if (spec.name.includes("astra-high")) {
				writeFileSync(
					path.join(spec.workspaceDir, "src", "app.ts"),
					"export const top = 1;\n\n\n\nexport const bottom = 200;\n",
				);
			} else if (spec.name.includes("neon-high")) {
				await new Promise((r) => setTimeout(r, 40));
				writeFileSync(
					path.join(spec.workspaceDir, "src", "app.ts"),
					"export const top = 1;\n\n\n\nexport const bottom = 300;\n",
				);
			} else if (spec.mode === "exec") {
				writeFileSync(path.join(spec.workspaceDir, "temp-probe.txt"), "disposable\n");
			}
			const details: RunDetails = {
				status: "completed",
				outcome: "done",
				handback: { outcome: "done", summary: `Completed ${spec.name} in ${spec.mode}` },
				output: `Completed ${spec.name} in ${spec.mode}`,
				task: spec.task,
				cwd: spec.workspaceDir,
				runId: spec.runId,
				socket: "/tmp/hc.sock",
				attachCommand: "hc attach t1",
				captureCommand: "hc capture t1",
				killCommand: "hc kill t1",
				provider: spec.modelPlan.provider,
				model: spec.modelPlan.model,
				thinking: spec.modelPlan.thinking,
				startedAt: Date.now() - 10,
				finishedAt: Date.now(),
			};
			return details;
		};

		await registerParent(host.pi, cfgPath, baseDir, executor);
		await host.emitLifecycle("session_start");

		// Verify only 2 parent tools exist (`herald` and `herald_ctl` — NO `herald_space`!),
		// and `herald_ctl` stays inactive on empty branches until a run is dispatched.
		expect([...host.tools.keys()].sort()).toEqual(["herald", "herald_ctl"]);
		expect(host.getActiveTools().includes("herald")).toBe(true);
		expect(host.getActiveTools().includes("herald_ctl")).toBe(false);
		const heraldTool = host.tools.get("herald");
		const ctlTool = host.tools.get("herald_ctl");

		// Contract event bridge (`herald:contract:v1`)
		const contractPath = path.join(root, "worker.md");
		writeFileSync(contractPath, "# Worker Contract\nStay within scope.\n");
		let contractAck: any;
		host.eventBus.emit("herald:contract:v1", {
			action: "mount",
			filePath: contractPath,
			source: "pi-pstack",
			ack: (r: any) => {
				contractAck = r;
			},
		});
		expect(contractAck?.ok).toBe(true);

		// Plan Mode gate blocks write/exec while allowing read
		host.eventBus.emit("orchestrator:state:changed", { planning: true });
		const blockedPlan = await heraldTool.execute(
			"id-plan",
			{ tasks: [{ mode: "write", task: "blocked in plan" }] },
			new AbortController().signal,
			undefined,
			host.ctx,
		);
		expect(blockedPlan.isError).toBe(true);
		expect(host.getActiveTools().includes("herald_ctl")).toBe(false);
		host.eventBus.emit("orchestrator:state:changed", { planning: false });

		// 1. `mode: "exec"` runs in isolated clone, streams live `onUpdate` BatchDetails, and auto-cleans sandbox on exit
		const liveUpdates: any[] = [];
		const execRes = await heraldTool.execute(
			"id-exec",
			{ tasks: [{ name: "probe", mode: "exec", task: "run repro" }] },
			new AbortController().signal,
			(partial: any) => liveUpdates.push(partial),
			host.ctx,
		);
		expect(execRes.isError).toBeUndefined();
		expect(liveUpdates.length).toBeGreaterThan(0);
		expect(liveUpdates[0]?.details?.tasks?.[0]?.name).toBe("probe");
		expect(host.getActiveTools().includes("herald_ctl")).toBe(true);
		const execReceipt = execRes.structuredContent.runs[0];
		expect(existsSync(execReceipt.workspaceDir)).toBe(false);
		expect(existsSync(path.join(repo, "temp-probe.txt"))).toBe(false);

		// 2. Background 2-seat `mode: "write"` race + `wait({ until: "any" })` + `apply` + `revert` + array `clean`
		const raceRes = await heraldTool.execute(
			"id-race",
			{
				background: true,
				tasks: [
					{
						name: "cache-race",
						mode: "write",
						seats: [{ preset: "astra-high" }, { preset: "neon-high" }],
						task: "Implement bottom constant",
					},
				],
			},
			new AbortController().signal,
			undefined,
			host.ctx,
		);
		expect(raceRes.structuredContent.ok).toBe(true);
		const seatNames = raceRes.structuredContent.runs.map((r: any) => r.name);
		expect(seatNames).toEqual(["cache-race-1-astra-high", "cache-race-2-neon-high"]);

		const waitAny = await ctlTool.execute(
			"id-wait-any",
			{ action: "wait", target: seatNames, until: "any" },
			new AbortController().signal,
			undefined,
			host.ctx,
		);
		expect(waitAny.structuredContent.ok).toBe(true);

		const waitAll = await ctlTool.execute(
			"id-wait-all",
			{ action: "wait", target: seatNames, until: "all" },
			new AbortController().signal,
			undefined,
			host.ctx,
		);
		expect(waitAll.structuredContent.runs.length).toBe(2);
		expect((waitAll.details as any)?.action).toBe("wait");
		expect(Array.isArray((waitAll.details as any)?.runs)).toBe(true);

		// Concurrent edit in origin (top = 100) before applying winning seat 1 (bottom = 200)
		writeFileSync(path.join(repo, "src", "app.ts"), "export const top = 100;\n\n\n\nexport const bottom = 2;\n");

		const inspectedDiff = await ctlTool.execute(
			"id-inspect",
			{ action: "inspect", target: "cache-race-1-astra-high", includeDiff: true },
			new AbortController().signal,
			undefined,
			host.ctx,
		);
		expect(inspectedDiff.content[0].text.includes("+export const bottom = 200;")).toBe(true);

		const applyWinner = await ctlTool.execute(
			"id-apply",
			{ action: "apply", target: "cache-race-1-astra-high" },
			new AbortController().signal,
			undefined,
			host.ctx,
		);
		expect(applyWinner.structuredContent.ok).toBe(true);
		const mergedContent = readFileSync(path.join(repo, "src", "app.ts"), "utf8");
		expect(mergedContent.includes("top = 100")).toBe(true);
		expect(mergedContent.includes("bottom = 200")).toBe(true);

		// Multi-target `clean` fans out across array targets cleanly (cleans losing seat 2 too!)
		const cleanBoth = await ctlTool.execute(
			"id-clean",
			{ action: "clean", target: seatNames },
			new AbortController().signal,
			undefined,
			host.ctx,
		);
		expect(cleanBoth.structuredContent.ok).toBe(true);
		expect(cleanBoth.structuredContent.results.length).toBe(2);
		expect(sh("jj", ["workspace", "list"], repo).split("\n").length).toBe(1);
		expect(sh("git", ["worktree", "list"], repo).split("\n").length).toBe(1);

		// Selective `revert` undoes bottom = 200 while keeping origin's concurrent top = 100!
		const revertRes = await ctlTool.execute(
			"id-revert",
			{ action: "revert", target: "cache-race-1-astra-high" },
			new AbortController().signal,
			undefined,
			host.ctx,
		);
		expect(revertRes.structuredContent.ok).toBe(true);
		const revertedContent = readFileSync(path.join(repo, "src", "app.ts"), "utf8");
		expect(revertedContent.includes("top = 100")).toBe(true);
		expect(revertedContent.includes("bottom = 2;")).toBe(true);
	});
});
