import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type ExtensionAPI,
	type ExtensionContext,
	SessionManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { registerParent, workerReports } from "../../src/parent.ts";
import { blocked, details } from "../fixtures/manager.ts";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		stdio: "pipe",
		encoding: "utf8",
		env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
	}).trim();
}

test("herald_wait coalesces repeated short-timeout polling on the same running target and advises omitting timeout", async () => {
	const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "herald-wait-poll-")));
	try {
		const configPath = path.join(dir, "config.json");
		await writeFile(configPath, JSON.stringify({ mode: "lead" }));
		const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
		const tools = new Map<string, ToolDefinition>();
		const session = SessionManager.inMemory(dir);

		const pi = {
			on(name: string, fn: (event: any, ctx: any) => any) {
				handlers.set(name, [...(handlers.get(name) ?? []), fn]);
			},
			appendEntry: (customType: string, data: unknown) => session.appendCustomEntry(customType, data),
			getThinkingLevel: () => "off",
			getAllTools: () => [],
			registerTool(tool: ToolDefinition) {
				tools.set(tool.name, tool);
			},
			registerMessageRenderer() {},
			registerCommand() {},
		} as unknown as ExtensionAPI;

		const ctx = {
			cwd: dir,
			mode: "tui",
			isIdle: () => false,
			isProjectTrusted: () => true,
			sessionManager: session,
			model: { id: "mock", provider: "offline", reasoning: false },
			modelRegistry: { find: () => ({ id: "mock", provider: "offline", reasoning: false }) },
			ui: { notify() {} },
		} as unknown as ExtensionContext & Parameters<ToolDefinition["execute"]>[4];

		const slow = blocked();
		await registerParent(pi, configPath, dir, async (launch, signal, update) => slow.run(launch, signal, update));
		for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);

		const heraldTool = tools.get("herald")!;
		const waitTool = tools.get("herald_wait")!;

		await heraldTool.execute(
			"c1",
			{ background: true, tasks: [{ name: "worker-a", task: "long job" }] },
			undefined,
			undefined,
			ctx,
		);
		await slow.started;

		const firstWait = await waitTool.execute("w1", { agents: ["worker-a"], timeout: 0.02 }, undefined, undefined, ctx);
		const firstText = (firstWait.content[0] as { text: string }).text;
		assert.match(firstText, /Timed out waiting for: worker-a/);
		assert.match(firstText, /Omit timeout on herald_wait/);

		setTimeout(() => slow.finish(), 80);
		const secondWait = await waitTool.execute("w2", { agents: ["worker-a"], timeout: 0.02 }, undefined, undefined, ctx);
		const secondText = (secondWait.content[0] as { text: string }).text;
		assert.doesNotMatch(secondText, /Timed out waiting/);
		assert.match(secondText, /worker-a · completed/);

		for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("fromWorktree seeds a fresh low-context worktree agent from a settled worktree agent and workerReports emits high-context advisory", async () => {
	const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "herald-from-wt-")));
	try {
		const repoDir = path.join(dir, "repo");
		const stateDir = path.join(dir, "state");
		await writeFile(path.join(dir, "config.json"), JSON.stringify({ mode: "lead", worktree: { backend: "git" } }));
		execFileSync("mkdir", ["-p", repoDir, stateDir]);
		git(repoDir, "init", "-q");
		git(repoDir, "config", "user.name", "T");
		git(repoDir, "config", "user.email", "t@e.co");
		await writeFile(path.join(repoDir, "feature.ts"), "export const v = 1;\n");
		git(repoDir, "add", "-A");
		git(repoDir, "commit", "-qm", "init");

		const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
		const tools = new Map<string, ToolDefinition>();
		const session = SessionManager.inMemory(repoDir);

		const pi = {
			on(name: string, fn: (event: any, ctx: any) => any) {
				handlers.set(name, [...(handlers.get(name) ?? []), fn]);
			},
			appendEntry: (customType: string, data: unknown) => session.appendCustomEntry(customType, data),
			getThinkingLevel: () => "off",
			getAllTools: () => [],
			registerTool(tool: ToolDefinition) {
				tools.set(tool.name, tool);
			},
			registerMessageRenderer() {},
			registerCommand() {},
		} as unknown as ExtensionAPI;

		const ctx = {
			cwd: repoDir,
			mode: "tui",
			isIdle: () => false,
			isProjectTrusted: () => true,
			sessionManager: session,
			model: { id: "mock", provider: "offline", reasoning: false },
			modelRegistry: { find: () => ({ id: "mock", provider: "offline", reasoning: false }) },
			ui: { notify() {} },
		} as unknown as ExtensionContext & Parameters<ToolDefinition["execute"]>[4];

		let relayedTask = "";
		let relayedFileContent = "";

		await registerParent(pi, path.join(dir, "config.json"), stateDir, async (launch) => {
			if (launch.agent.name === "phase1") {
				await writeFile(path.join(launch.agent.cwd, "feature.ts"), "export const v = 2;\n");
				await writeFile(path.join(launch.agent.cwd, "extra.ts"), "export const extra = true;\n");
				return {
					...details(launch),
					handback: { outcome: "partial", summary: "Implemented v=2, still need v=3." },
					metrics: { compactions: 0, turns: 65, toolCalls: 140, contextTokens: 340_000 },
				};
			}
			relayedTask = launch.task;
			relayedFileContent = await readFile(path.join(launch.agent.cwd, "feature.ts"), "utf8");
			const hasExtra = await readFile(path.join(launch.agent.cwd, "extra.ts"), "utf8");
			assert.equal(hasExtra, "export const extra = true;\n");
			await writeFile(path.join(launch.agent.cwd, "feature.ts"), "export const v = 3;\n");
			return {
				...details(launch),
				handback: { outcome: "done", summary: "Completed v=3 cleanly in fresh session." },
				metrics: { compactions: 0, turns: 4, toolCalls: 6, contextTokens: 18_000 },
			};
		});
		for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);

		const heraldTool = tools.get("herald")!;
		const res1 = await heraldTool.execute(
			"c1",
			{
				tasks: [{ name: "phase1", workspace: "worktree", task: "Start feature" }],
			},
			undefined,
			undefined,
			ctx,
		);
		const text1 = (res1.content[0] as { text: string }).text;
		assert.match(text1, /Context advisory: child context reached 340,000 tokens/);
		assert.match(text1, /fromWorktree: "phase1"/);

		const res2 = await heraldTool.execute(
			"c2",
			{
				tasks: [{ name: "phase2", workspace: "worktree", fromWorktree: "phase1", task: "Finish v=3" }],
			},
			undefined,
			undefined,
			ctx,
		);
		assert.equal(relayedFileContent, "export const v = 2;\n");
		assert.match(relayedTask, /Relayed from settled worktree agent 'phase1'/);
		assert.match(relayedTask, /Implemented v=2, still need v=3\./);
		const text2 = (res2.content[0] as { text: string }).text;
		assert.match(text2, /phase2 · completed/);
		assert.doesNotMatch(text2, /Context advisory/);

		const lowReport = workerReports([
			{
				task: "t",
				status: "completed",
				name: "low",
				details: {
					status: "completed",
					task: "t",
					cwd: repoDir,
					runId: "00000000-0000-4000-8000-000000000099",
					socket: "",
					attachCommand: "",
					provider: "offline",
					model: "mock",
					thinking: "off",
					outcome: "done",
					handback: { outcome: "done", summary: "ok" },
					metrics: { compactions: 0, turns: 5, toolCalls: 5, contextTokens: 45_000 },
				},
			},
		]);
		assert.doesNotMatch(lowReport.text, /Context advisory/);

		for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
