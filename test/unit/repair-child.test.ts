import { test } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { registerChild, registerRepairPolicy } from "../../src/child.ts";
import type { PolicyTool } from "../../src/config.ts";
import { type CoreLaunch, type CoreTerminal, coreExecutor } from "../../src/core.ts";
import type { CoreClient } from "../../src/core-rpc.ts";
import { HANDBACK_TOOL_NAME } from "../../src/protocol.ts";

function builtinTool(name: string): PolicyTool {
	return {
		name,
		sourceInfo: { source: "builtin", path: `builtin:${name}`, scope: "temporary", origin: "top-level" },
		exposure: "direct",
	};
}

function extensionTool(name: string, extPath = "/ext/custom/index.ts"): PolicyTool {
	return {
		name,
		sourceInfo: { source: "local", path: extPath, scope: "user", origin: "top-level" },
		exposure: "direct",
	};
}

function mcpTool(name: string, server = "demo"): PolicyTool {
	return {
		name,
		sourceInfo: { source: "builtin", path: "builtin:mcp", scope: "temporary", origin: "top-level" },
		namespace: { name: `mcp__${server}`, description: "demo" },
		exposure: "direct",
	};
}

function createRepairHarness(cwd: string, tools: PolicyTool[], initialActive?: string[]) {
	const handlers = new Map<string, Array<(event: any, ctx: ExtensionContext) => any>>();
	let activeTools = initialActive ? [...initialActive] : tools.map((tool) => tool.name);
	const notifications: Array<{ message: string; level?: string }> = [];
	let shutdownCalled = false;

	const pi = {
		getAllTools: () => tools,
		getActiveTools: () => activeTools,
		setActiveTools(next: string[]) {
			activeTools = [...next];
		},
		getThinkingLevel: () => "medium",
		registerTool() {},
		on(event: string, handler: (event: any, ctx: ExtensionContext) => any) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
	} as unknown as ExtensionAPI;

	const ctx = {
		cwd,
		model: { provider: "fixture", id: "test-model" },
		sessionManager: {
			getEntries: () => [],
			getBranch: () => [],
			getSessionFile: () => path.join(cwd, "session.jsonl"),
		},
		ui: {
			notify(message: string, level?: string) {
				notifications.push({ message, level });
			},
		},
		abort() {},
		shutdown() {
			shutdownCalled = true;
		},
	} as unknown as ExtensionContext;

	const emit = async (eventName: string, event: Record<string, unknown> = {}) => {
		let result: unknown;
		for (const handler of handlers.get(eventName) ?? []) {
			const next = await handler(event, ctx);
			if (next !== undefined) result = next;
			if (eventName === "tool_call" && (next as ToolCallEventResult | undefined)?.block) {
				return next as ToolCallEventResult;
			}
		}
		return result;
	};

	return {
		pi,
		ctx,
		emit,
		getActiveTools: () => activeTools,
		notifications,
		isShutdown: () => shutdownCalled,
	};
}

async function withRepoFixture(body: (repo: string, outside: string) => Promise<void>) {
	const base = await realpath(await mkdtemp(path.join(tmpdir(), "herald-repair-test-")));
	const repo = path.join(base, "repo");
	const outside = path.join(base, "outside");
	await mkdir(path.join(repo, "src"), { recursive: true });
	await mkdir(path.join(repo, ".git"), { recursive: true });
	await mkdir(path.join(repo, "sub", ".git"), { recursive: true });
	await mkdir(outside, { recursive: true });
	await writeFile(path.join(repo, "src", "target.ts"), "export const x = 1;\n");
	await writeFile(path.join(repo, "src", "other.ts"), "export const y = 2;\n");
	await writeFile(path.join(repo, "README.md"), "# repo\n");
	await writeFile(path.join(repo, ".git", "config"), "[core]\n");
	await writeFile(path.join(repo, "sub", ".git", "config"), "[core]\n");
	await writeFile(path.join(outside, "secret.txt"), "top-secret\n");
	await symlink(path.join(outside, "secret.txt"), path.join(repo, "src", "link-out.ts"));
	await symlink(path.join(repo, "src", "other.ts"), path.join(repo, "src", "link-in.ts"));
	await symlink(outside, path.join(repo, "linked-dir"));
	await link(path.join(outside, "secret.txt"), path.join(repo, "src", "hardlink.ts"));
	try {
		await body(repo, outside);
	} finally {
		await rm(base, { recursive: true, force: true });
	}
}

function makeLaunchFixture(root: string, overrides: Partial<CoreLaunch> = {}): CoreLaunch {
	const id = randomUUID();
	const parentId = randomUUID();
	const runId = randomUUID();
	return {
		agent: {
			id,
			parentId,
			name: "repair",
			cwd: root,
			trusted: false,
		},
		runDir: path.join(root, ".runs", parentId, "runs", runId),
		sessionDir: path.join(root, ".sessions"),
		task: "Fix the bug in src/target.ts",
		checks: ["bun test"],
		selection: {
			provider: "fixture",
			model: "test-model",
			thinking: "medium",
			allowedTools: ["read", "write"],
			sources: { provider: "parent", model: "parent", thinking: "parent" },
		},
		...overrides,
	};
}

function makeFakeCoreClient(runDir: string, cwd: string, captured: { params?: Record<string, unknown> }): CoreClient {
	const terminal: CoreTerminal = {
		address: "t1",
		created_ms: 100,
		cwd,
		state: "finished",
		keep: false,
		reason: "exited",
		exit_code: 0,
		status: null,
		parent: null,
		labels: {},
	};
	return {
		socket: "/var/tmp/fake.sock",
		parent: undefined,
		async identity() {
			return "core-1";
		},
		async call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
			if (method === "terminal.run") {
				captured.params = params;
				terminal.labels = (params?.labels as Record<string, string>) ?? {};
				await writeFile(
					path.join(runDir, "result.json"),
					JSON.stringify({ version: 1, status: "completed", outcome: "done", output: "ok", finishedAt: Date.now() }),
				);
				return terminal as T;
			}
			if (method === "terminal.get") return terminal as T;
			throw new Error(`Unexpected RPC method: ${method}`);
		},
	} as unknown as CoreClient;
}

test("coreExecutor passes repairPath, suppresses child bash checks while keeping launch.checks, and enforces --no-mcp", () =>
	withRepoFixture(async (repo) => {
		const launch = makeLaunchFixture(repo, {
			repairPath: "src/target.ts",
			checks: ["bun test ./test/unit/repair-child.test.ts"],
			selection: {
				provider: "fixture",
				model: "test-model",
				thinking: "medium",
				sources: { provider: "parent", model: "parent", thinking: "parent" },
			},
		});
		await mkdir(launch.runDir, { recursive: true });
		const captured: { params?: Record<string, unknown> } = {};
		const execute = coreExecutor(
			"/ext/herald.ts",
			"/cfg/herald.json",
			makeFakeCoreClient(launch.runDir, repo, captured),
			{
				invocation: ["pi"],
				agentDir: "/tmp/agent",
			},
		);

		await execute(launch, new AbortController().signal, () => {});

		const env = captured.params?.env as Record<string, string>;
		const argv = captured.params?.argv as string[];
		assert.equal(env.PI_HERALD_REPAIR_PATH, "src/target.ts");
		assert.equal(JSON.parse(env.PI_HERALD_LAUNCH_MODEL).target.model, launch.selection.model);
		assert.equal(env.PI_HERALD_CHECKS, "[]");
		assert.deepEqual(launch.checks, ["bun test ./test/unit/repair-child.test.ts"]);
		assert.ok(argv.includes("--no-mcp"));

		const taskMd = await readFile(path.join(launch.runDir, "task.md"), "utf8");
		assert.doesNotMatch(taskMd, /Declared checks/);
		assert.doesNotMatch(taskMd, /foreground bash/);
	}));

test("coreExecutor does not pollute normal launches without repairPath", () =>
	withRepoFixture(async (repo) => {
		const launch = makeLaunchFixture(repo, {
			checks: ["bun test"],
			selection: {
				provider: "fixture",
				model: "test-model",
				thinking: "medium",
				sources: { provider: "parent", model: "parent", thinking: "parent" },
			},
		});
		await mkdir(launch.runDir, { recursive: true });
		const captured: { params?: Record<string, unknown> } = {};
		const execute = coreExecutor(
			"/ext/herald.ts",
			"/cfg/herald.json",
			makeFakeCoreClient(launch.runDir, repo, captured),
			{
				invocation: ["pi"],
				agentDir: "/tmp/agent",
			},
		);

		await execute(launch, new AbortController().signal, () => {});

		const env = captured.params?.env as Record<string, string>;
		assert.equal("PI_HERALD_REPAIR_PATH" in env, false);
		assert.equal(env.PI_HERALD_CHECKS, JSON.stringify(["bun test"]));
		const taskMd = await readFile(path.join(launch.runDir, "task.md"), "utf8");
		assert.match(taskMd, /Declared checks/);
	}));

test("coreExecutor rejects invalid repairPath and handoff combinations before spawning", () =>
	withRepoFixture(async (repo) => {
		const invalidCases: Array<{ label: string; overrides: Partial<CoreLaunch> }> = [
			{ label: "handoff", overrides: { handoff: true, repairPath: "src/target.ts" } },
			{ label: "empty", overrides: { repairPath: "" } },
			{ label: "traversal", overrides: { repairPath: "../outside/secret.txt" } },
			{ label: "dot prefix", overrides: { repairPath: "./src/target.ts" } },
			{ label: "at prefix", overrides: { repairPath: "@src/target.ts" } },
			{ label: "tilde prefix", overrides: { repairPath: "~/secret.txt" } },
			{ label: "absolute", overrides: { repairPath: path.join(repo, "src", "target.ts") } },
			{ label: "git file", overrides: { repairPath: ".git/config" } },
			{ label: "uppercase git", overrides: { repairPath: ".GIT/config" } },
			{ label: "missing file", overrides: { repairPath: "src/missing.ts" } },
			{ label: "directory", overrides: { repairPath: "src" } },
			{ label: "symlink out", overrides: { repairPath: "src/link-out.ts" } },
			{ label: "symlink in", overrides: { repairPath: "src/link-in.ts" } },
			{ label: "symlink parent", overrides: { repairPath: "linked-dir/secret.txt" } },
			{ label: "hardlink", overrides: { repairPath: "src/hardlink.ts" } },
		];

		for (const testCase of invalidCases) {
			const launch = makeLaunchFixture(repo, testCase.overrides);
			await mkdir(launch.runDir, { recursive: true });
			const captured: { params?: Record<string, unknown> } = {};
			const execute = coreExecutor(
				"/ext/herald.ts",
				"/cfg/herald.json",
				makeFakeCoreClient(launch.runDir, repo, captured),
				{ invocation: ["pi"], agentDir: "/tmp/agent" },
			);
			await assert.rejects(
				execute(launch, new AbortController().signal, () => {}),
				`Expected rejection for ${testCase.label}`,
			);
			assert.equal(captured.params, undefined, `Should not spawn terminal for ${testCase.label}`);
		}
	}));

test("registerRepairPolicy permits only builtin read, builtin write, and herald_report", () =>
	withRepoFixture(async (repo) => {
		const tools: PolicyTool[] = [
			builtinTool("read"),
			builtinTool("write"),
			builtinTool("edit"),
			builtinTool("bash"),
			builtinTool("grep"),
			builtinTool("find"),
			builtinTool("ls"),
			extensionTool(HANDBACK_TOOL_NAME, "/ext/herald/index.ts"),
			extensionTool("herald", "/ext/herald/index.ts"),
			extensionTool("codemode", "/ext/codemode/index.ts"),
			mcpTool("mcp__demo__run"),
		];
		const harness = createRepairHarness(repo, tools);
		registerRepairPolicy(harness.pi, "src/target.ts");

		await harness.emit("session_start");
		assert.deepEqual(harness.getActiveTools(), ["read", "write", HANDBACK_TOOL_NAME]);

		const selectedTools = ["read", "write", "edit", "bash", HANDBACK_TOOL_NAME];
		await harness.emit("before_agent_start", { systemPromptOptions: { selectedTools } });
		assert.deepEqual(selectedTools, ["read", "write", HANDBACK_TOOL_NAME]);

		for (const forbidden of ["edit", "bash", "grep", "find", "ls", "herald", "codemode", "mcp__demo__run", "unknown"]) {
			const res = (await harness.emit("tool_call", {
				toolName: forbidden,
				input: {},
			})) as ToolCallEventResult | undefined;
			assert.equal(res?.block, true, `Expected ${forbidden} to be blocked`);
		}

		const reportRes = await harness.emit("tool_call", {
			toolName: HANDBACK_TOOL_NAME,
			input: { outcome: "done", summary: "fixed" },
		});
		assert.equal(reportRes, undefined);
	}));

test("registerRepairPolicy blocks non-builtin extension tools shadowing read or write", () =>
	withRepoFixture(async (repo) => {
		const tools: PolicyTool[] = [
			extensionTool("read", "/ext/spoof/index.ts"),
			extensionTool("write", "/ext/spoof/index.ts"),
			extensionTool(HANDBACK_TOOL_NAME, "/ext/herald/index.ts"),
		];
		const harness = createRepairHarness(repo, tools);
		registerRepairPolicy(harness.pi, "src/target.ts");

		await harness.emit("session_start");
		assert.deepEqual(harness.getActiveTools(), [HANDBACK_TOOL_NAME]);

		const readRes = (await harness.emit("tool_call", {
			toolName: "read",
			input: { path: "src/target.ts" },
		})) as ToolCallEventResult | undefined;
		assert.equal(readRes?.block, true);

		const writeRes = (await harness.emit("tool_call", {
			toolName: "write",
			input: { path: "src/target.ts", content: "x" },
		})) as ToolCallEventResult | undefined;
		assert.equal(writeRes?.block, true);
	}));

test("registerRepairPolicy enforces strict write target and repo-only regular-file reads", () =>
	withRepoFixture(async (repo) => {
		const tools: PolicyTool[] = [
			builtinTool("read"),
			builtinTool("write"),
			extensionTool(HANDBACK_TOOL_NAME, "/ext/herald/index.ts"),
		];
		const harness = createRepairHarness(repo, tools);
		registerRepairPolicy(harness.pi, "src/target.ts");
		await harness.emit("session_start");

		// Allowed reads: regular files inside repo
		for (const okRead of ["src/target.ts", "src/other.ts", "README.md"]) {
			const res = await harness.emit("tool_call", { toolName: "read", input: { path: okRead } });
			assert.equal(res, undefined, `Expected read(${okRead}) to be allowed`);
		}

		// Allowed write: strictly identical approved path
		const okWrite = await harness.emit("tool_call", {
			toolName: "write",
			input: { path: "src/target.ts", content: "export const x = 2;\n" },
		});
		assert.equal(okWrite, undefined);

		// Blocked writes: other files and Pi-special / non-canonical variants of target
		const blockedWrites = [
			"src/other.ts",
			"src/new.ts",
			"./src/target.ts",
			"@src/target.ts",
			"~/src/target.ts",
			`file://${path.join(repo, "src", "target.ts")}`,
			path.join(repo, "src", "target.ts"),
			"src//target.ts",
			"src/../src/target.ts",
			"src\\target.ts",
			"src/target.ts\u00A0",
			".git/config",
			"src/link-in.ts",
			"src/hardlink.ts",
		];
		for (const badPath of blockedWrites) {
			const res = (await harness.emit("tool_call", {
				toolName: "write",
				input: { path: badPath, content: "x" },
			})) as ToolCallEventResult | undefined;
			assert.equal(res?.block, true, `Expected write(${JSON.stringify(badPath)}) to be blocked`);
		}

		// Blocked reads: .git, escapes, Pi @/~ special forms, symlinks, hardlinks, dirs, missing
		const blockedReads = [
			".git/config",
			".GIT/config",
			"sub/.git/config",
			"../outside/secret.txt",
			"/etc/passwd",
			"@src/other.ts",
			"@/etc/passwd",
			"~/.gitconfig",
			"~",
			`file://${path.join(repo, "src", "other.ts")}`,
			"./src/other.ts",
			"src/../src/other.ts",
			"src\\other.ts",
			"src/\u202Fother.ts",
			"src/link-out.ts",
			"src/link-in.ts",
			"linked-dir/secret.txt",
			"src/hardlink.ts",
			"src",
			"src/nonexistent.ts",
		];
		for (const badPath of blockedReads) {
			const res = (await harness.emit("tool_call", {
				toolName: "read",
				input: { path: badPath },
			})) as ToolCallEventResult | undefined;
			assert.equal(res?.block, true, `Expected read(${JSON.stringify(badPath)}) to be blocked`);
		}

		// Post-start symlink swap is also caught on write
		await unlink(path.join(repo, "src", "target.ts"));
		await symlink(path.join(repo, "src", "other.ts"), path.join(repo, "src", "target.ts"));
		const swappedWrite = (await harness.emit("tool_call", {
			toolName: "write",
			input: { path: "src/target.ts", content: "hijack" },
		})) as ToolCallEventResult | undefined;
		assert.equal(swappedWrite?.block, true);
	}));

test("registerRepairPolicy fails closed on invalid repairPath", () =>
	withRepoFixture(async (repo) => {
		const tools: PolicyTool[] = [
			builtinTool("read"),
			builtinTool("write"),
			extensionTool(HANDBACK_TOOL_NAME, "/ext/herald/index.ts"),
		];
		for (const badRepairPath of [
			"",
			"../outside/secret.txt",
			".git/config",
			"src/missing.ts",
			"src/link-out.ts",
			"src/hardlink.ts",
		]) {
			const harness = createRepairHarness(repo, tools);
			registerRepairPolicy(harness.pi, badRepairPath);
			await harness.emit("session_start");
			assert.equal(harness.isShutdown(), true, `Expected shutdown for ${JSON.stringify(badRepairPath)}`);
			assert.deepEqual(harness.getActiveTools(), []);
			const readRes = (await harness.emit("tool_call", {
				toolName: "read",
				input: { path: "README.md" },
			})) as ToolCallEventResult | undefined;
			assert.equal(readRes?.block, true);
			const reportRes = (await harness.emit("tool_call", {
				toolName: HANDBACK_TOOL_NAME,
				input: { outcome: "done", summary: "x" },
			})) as ToolCallEventResult | undefined;
			assert.equal(reportRes?.block, true);
		}
	}));

test("registerChild independently enforces repair policy even with overly broad PI_HERALD_ALLOWED_TOOLS", () =>
	withRepoFixture(async (repo) => {
		const prevEnv = {
			PI_HERALD_RESULT: process.env.PI_HERALD_RESULT,
			PI_HERALD_REPAIR_PATH: process.env.PI_HERALD_REPAIR_PATH,
			PI_HERALD_ALLOWED_TOOLS: process.env.PI_HERALD_ALLOWED_TOOLS,
			PI_HERALD_CHECKS: process.env.PI_HERALD_CHECKS,
		};
		const runDir = path.join(repo, ".run-child");
		await mkdir(runDir, { recursive: true });
		process.env.PI_HERALD_RESULT = path.join(runDir, "result.json");
		process.env.PI_HERALD_REPAIR_PATH = "src/target.ts";
		process.env.PI_HERALD_ALLOWED_TOOLS = JSON.stringify(["bash", "edit", "read", "write"]);
		process.env.PI_HERALD_CHECKS = "[]";

		try {
			const tools: PolicyTool[] = [
				builtinTool("read"),
				builtinTool("write"),
				builtinTool("edit"),
				builtinTool("bash"),
				extensionTool(HANDBACK_TOOL_NAME, "/ext/herald/index.ts"),
			];
			const harness = createRepairHarness(repo, tools);
			await registerChild(harness.pi);
			await harness.emit("session_start");

			assert.deepEqual(harness.getActiveTools(), ["read", "write", HANDBACK_TOOL_NAME]);

			const bashRes = (await harness.emit("tool_call", {
				toolName: "bash",
				input: { command: "echo hi" },
			})) as ToolCallEventResult | undefined;
			assert.equal(bashRes?.block, true);

			const otherWriteRes = (await harness.emit("tool_call", {
				toolName: "write",
				input: { path: "src/other.ts", content: "nope" },
			})) as ToolCallEventResult | undefined;
			assert.equal(otherWriteRes?.block, true);

			const okWriteRes = await harness.emit("tool_call", {
				toolName: "write",
				input: { path: "src/target.ts", content: "ok" },
			});
			assert.equal(okWriteRes, undefined);
		} finally {
			for (const [key, value] of Object.entries(prevEnv)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	}));
