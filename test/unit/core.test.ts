import { test } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
	CoreClient,
	CoreError,
	type CoreLaunch,
	type CoreTerminal,
	coreExecutor,
	LaunchUncertain,
	recoverCoreExit,
	releaseCoreTerminal,
	sendCoreTerminalInput,
	terminalMatches,
} from "../../src/core.ts";
import { applyReport } from "../../src/protocol.ts";
import { handoffExited } from "../../src/storage.ts";
import { UnconfirmedExit } from "../../src/types.ts";
import { details } from "../fixtures/manager.ts";

async function withSocket(
	body: (client: CoreClient, root: string, requests: string[]) => Promise<void>,
	runError?: CoreError,
) {
	const root = await realpath(await mkdtemp("/var/tmp/hc-rpc-"));
	const requests: string[] = [];
	const socket = join(root, "unit.sock"),
		connections = new Set<Socket>();
	const server = createServer((stream) => {
		connections.add(stream);
		stream.once("close", () => connections.delete(stream));
		createInterface({ input: stream }).on("line", (line) => {
			const { id, method } = JSON.parse(line);
			requests.push(method);
			if (method === "hello") {
				const result = { core: { id: "unit" }, generation: 1 };
				stream.write('{"jsonrpc":"2.0",');
				stream.write(`"id":${id},"result":${JSON.stringify(result)}}\n`);
			} else if (method === "terminal.run" && runError) {
				const error = { message: runError.detail, data: { kind: runError.kind } };
				stream.write(`${JSON.stringify({ jsonrpc: "2.0", id, error })}\n`);
			} else if (method === "events.subscribe") {
				stream.write(
					`{"jsonrpc":"2.0","id":${id},"result":{"seq":0,"terminals":[]}}\n` +
						'{"jsonrpc":"2.0","method":"event","params":{"seq":3,"type":"finished","terminal":"t1"}}\n' +
						'{"jsonrpc":"2.0","method":"missed","params":{"seq":9,"terminals":[]}}\n',
				);
			} else stream.end(); // e.g. accepted but unacknowledged run
		});
	});
	await new Promise<void>((resolve) => server.listen(socket, resolve));
	try {
		await body(new CoreClient({ HC_SOCKET: socket }), root, requests);
	} finally {
		for (const stream of connections) stream.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await rm(root, { recursive: true, force: true });
	}
}

test("registry mismatch stops before any mutation; a lost run reply is never retried", () =>
	withSocket(async (client, _root, calls) => {
		await assert.rejects(client.call("terminal.kill", { terminal: "t1" }, "replaced"), /registry changed/);
		assert.deepEqual(calls, ["hello"]);
		await assert.rejects(client.call("terminal.run", {}, "unit"), LaunchUncertain);
		assert.deepEqual(calls, ["hello", "hello", "terminal.run"]);
	}));

function fixture(root: string) {
	const id = randomUUID(),
		parentId = randomUUID(),
		runId = randomUUID();
	const agent = {
		provider: "fixture",
		thinking: "medium" as const,
		model: "test",
		cwd: root,
		name: "api",
		parentId,
		id,
		trusted: false,
		policy: "test",
		version: 1 as const,
	};
	const worker: CoreLaunch = {
		runDir: join(root, parentId, "runs", runId),
		sessionDir: join(root, "session"),
		task: "work",
		agent,
		selection: { ...agent, sources: { model: "parent", provider: "parent", thinking: "parent" } },
	};
	const terminal: CoreTerminal = {
		address: "t3",
		created_ms: 42,
		cwd: root,
		state: "finished",
		keep: false,
		reason: "exited",
		exit_code: 0,
		status: null,
		parent: null,
		labels: { "herald.run": runId, "herald.session": parentId, "herald.agent": id },
	};
	return { terminal, worker };
}

test("uncertain launch retains evidence, refuses ambiguous workers, and reconciles a single matching terminal", () =>
	withSocket(async (client, root, calls) => {
		const { worker, terminal } = fixture(root);
		await mkdir(worker.runDir, { recursive: true });
		const execute = coreExecutor("/test/index.ts", "/test/config.json", client);
		await assert.rejects(
			execute(worker, new AbortController().signal, () => {}),
			UnconfirmedExit,
		);
		assert.equal(calls.filter((c) => c === "terminal.run").length, 1);
		const get = (list: CoreTerminal[]) => ({
			socket: client.socket,
			async call<T>(method: string) {
				assert.ok(["terminal.list", "terminal.get"].includes(method));
				return (method === "terminal.get" ? list[0] : { terminals: list }) as T;
			},
		});
		assert.equal(await recoverCoreExit(worker.runDir, get([terminal, terminal])), false);
		assert.equal(await recoverCoreExit(worker.runDir, get([{ ...terminal, state: "live" }])), false);
		assert.equal(await recoverCoreExit(worker.runDir, get([{ ...terminal, address: "other/t3" }])), false);
		assert.equal(await recoverCoreExit(worker.runDir, get([terminal])), true);
		assert.equal((await readFile(join(worker.runDir, "exit-code"), "utf8")).trim(), "0");
		const target = JSON.parse(await readFile(join(worker.runDir, "target.json"), "utf8"));
		assert.ok(terminalMatches(terminal, target));
		await rm(join(worker.runDir, "exit-code"));
		const missing = (kind: string) => ({
			socket: client.socket,
			async call<T>(): Promise<T> {
				throw new CoreError(kind, "missing");
			},
		});
		assert.equal(await recoverCoreExit(worker.runDir, missing("identity")), false);
		assert.equal(await recoverCoreExit(worker.runDir, missing("unavailable")), false);
		assert.equal(await recoverCoreExit(worker.runDir, missing("not_found")), true);
		assert.equal(await handoffExited(worker.runDir, missing("not_found")), false);
		assert.equal((await readFile(join(worker.runDir, "exit-code"), "utf8")).trim(), "-1");
		await writeFile(join(worker.runDir, "target.json"), JSON.stringify({ ...target, coreId: "other" }));
		assert.equal(await recoverCoreExit(worker.runDir, get([terminal])), false);
	}));

test("reject definite pre-spawn errors but preserve the lease on ambiguous acknowledgements", () => {
	assert.ok(new CoreError("unavailable", "no holder: no link").rejectedBeforeSpawn);
	assert.ok(new CoreError("unavailable", "the core is stopping").rejectedBeforeSpawn);
	assert.ok(new CoreError("spawn_failed", "No such file or directory").rejectedBeforeSpawn);
	assert.ok(!new CoreError("spawn_failed", "the holder did not answer").rejectedBeforeSpawn);
	assert.ok(
		!new CoreError("unavailable", "cannot save terminals: operation may already have completed").rejectedBeforeSpawn,
	);
});

test("live and recovered exits require exact zero and a completed report to publish a verdict", () => {
	const run = details(fixture("/tmp").worker);
	const result = {
		version: 1,
		status: "completed",
		outcome: "partial",
		handback: { summary: "evidence", outcome: "partial" },
		output: "evidence",
		finishedAt: 1,
	} as const;
	for (const code of [0, "0\n"]) {
		const live = applyReport(run, result, code);
		assert.equal(live.status, "completed");
		assert.equal(live.outcome, "partial");
		assert.deepEqual(live.handback, result.handback);
	}
	for (const code of [undefined, -1, 1, "1", "", "00", "0x0", "0 extra", 0, "0"]) {
		const report = code === 0 || code === "0" ? { ...result, status: "failed" as const } : result;
		const failed = applyReport(run, report, code);
		assert.equal(failed.status, "failed");
		assert.equal(failed.output, "evidence");
		assert.equal(failed.outcome, undefined);
		assert.equal(failed.handback, undefined);
	}
});

test("coreExecutor passes --no-mcp when allowedTools excludes MCP and sets PI_HERALD_FORKED when forked", async () => {
	const root = await realpath(await mkdtemp("/var/tmp/hc-launch-flags-"));
	try {
		const captureLaunch = async (patch: { allowedTools?: string[]; disableSkills?: boolean; forked?: boolean }) => {
			const { worker, terminal } = fixture(root);
			worker.selection = {
				...worker.selection,
				allowedTools: patch.allowedTools,
				...(patch.disableSkills !== undefined && { disableSkills: patch.disableSkills }),
			};
			worker.forked = patch.forked;
			await mkdir(worker.runDir, { recursive: true });
			await writeFile(
				join(worker.runDir, "result.json"),
				JSON.stringify({ version: 1, status: "completed", outcome: "done", output: "ok", finishedAt: 1 }),
			);
			let captured: { argv?: string[]; env?: Record<string, string> } | undefined;
			const fakeClient = {
				socket: "",
				parent: undefined,
				identity: async () => "unit",
				async call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
					if (method === "terminal.run") {
						captured = params as { argv?: string[]; env?: Record<string, string> };
						return terminal as T;
					}
					if (method === "terminal.get") return terminal as T;
					throw new Error(`unexpected method ${method}`);
				},
			} as unknown as CoreClient;
			const execute = coreExecutor("/test/index.ts", "/test/config.json", fakeClient);
			await execute(worker, new AbortController().signal, () => {});
			return captured!;
		};

		const readOnlyRun = await captureLaunch({ allowedTools: ["group:read", "fffind"], forked: true });
		assert.ok(readOnlyRun.argv?.includes("--no-mcp"));
		assert.equal(readOnlyRun.env?.PI_HERALD_FORKED, "1");

		const mcpRun = await captureLaunch({ allowedTools: ["codemode", "mcp:example-gui"] });
		assert.equal(mcpRun.argv?.includes("--no-mcp"), false);
		assert.equal(mcpRun.env?.PI_HERALD_FORKED, undefined);

		const unrestrictedRun = await captureLaunch({ allowedTools: undefined });
		assert.equal(unrestrictedRun.argv?.includes("--no-mcp"), false);
		assert.ok(readOnlyRun.argv?.includes("--no-skills"));
		assert.ok(mcpRun.argv?.includes("--no-skills"));
		assert.ok(readOnlyRun.argv?.includes("--no-themes"));
		assert.ok(readOnlyRun.argv?.includes("--no-prompt-templates"));
		assert.equal(unrestrictedRun.argv?.includes("--no-skills"), false);

		const explicitSkillRun = await captureLaunch({ allowedTools: ["group:read", "load_skill"] });
		assert.equal(explicitSkillRun.argv?.includes("--no-skills"), false);

		const skillRun = await captureLaunch({ allowedTools: ["extension:*"] });
		assert.equal(skillRun.argv?.includes("--no-skills"), false);

		const resolvedReadSkillsRun = await captureLaunch({
			allowedTools: ["group:read", "fffind"],
			disableSkills: false,
		});
		assert.equal(resolvedReadSkillsRun.argv?.includes("--no-skills"), false);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

for (const [detail, rejected] of [
	["No such file or directory", true],
	["the holder did not answer", false],
] as const) {
	test(`handoff cleanup after terminal.run spawn_failed: ${detail}`, () =>
		withSocket(async (client, root, calls) => {
			const { worker } = fixture(root);
			worker.handoff = true;
			await mkdir(worker.runDir, { recursive: true });
			const execute = coreExecutor("/test/index.ts", "/test/config.json", client);
			await assert.rejects(
				execute(worker, new AbortController().signal, () => {}),
				CoreError,
			);
			assert.equal((await readFile(join(worker.runDir, "exit-code"), "utf8")).trim(), "-1");
			assert.equal(await handoffExited(worker.runDir, client), rejected);
			assert.deepEqual(calls, rejected ? ["hello", "terminal.run"] : ["hello", "terminal.run", "terminal.list"]);
		}, new CoreError("spawn_failed", detail)));
}

test("handoff cleanup remembers a verified signal exit after Core removes the terminal", async () => {
	const root = await realpath(await mkdtemp("/var/tmp/hc-handoff-signal-"));
	try {
		const { worker, terminal } = fixture(root);
		worker.handoff = true;
		worker.split = false;
		await mkdir(worker.runDir, { recursive: true });
		const calls: string[] = [];
		const client = new CoreClient({});
		client.identity = async () => "unit";
		client.call = async <T>(method: string) => {
			calls.push(method);
			if (method === "terminal.run") return { ...terminal, state: "live" } as T;
			if (method === "terminal.get") return { ...terminal, reason: "signal", exit_code: null } as T;
			throw new Error(`unexpected method ${method}`);
		};
		const execute = coreExecutor("/test/index.ts", "/test/config.json", client);
		await execute(worker, new AbortController().signal, () => {});
		assert.equal(await handoffExited(worker.runDir, client), true);
		assert.equal((await readFile(join(worker.runDir, "exit-code"), "utf8")).trim(), "-1");
		client.call = async (method) => {
			calls.push(method);
			throw new CoreError("not_found", "missing");
		};
		assert.equal(await handoffExited(worker.runDir, client), true);
		assert.deepEqual(calls, ["terminal.run", "terminal.get"]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("handoff errors leave the detached terminal alone until Core verifies its exit", async () => {
	const root = await realpath(await mkdtemp("/var/tmp/hc-handoff-error-"));
	try {
		const { worker, terminal } = fixture(root);
		worker.handoff = true;
		worker.split = false;
		await mkdir(worker.runDir, { recursive: true });
		const calls: string[] = [];
		let state = "live";
		const client = {
			socket: "",
			identity: async () => "unit",
			async call<T>(method: string): Promise<T> {
				calls.push(method);
				if (state === "missing") throw new CoreError("not_found", "missing");
				return { ...terminal, state } as T;
			},
		} as unknown as CoreClient;
		const execute = coreExecutor("/test/index.ts", "/test/config.json", client);
		await assert.rejects(
			execute(worker, new AbortController().signal, () => {
				throw new Error("publish failed");
			}),
			UnconfirmedExit,
		);
		assert.equal(await handoffExited(worker.runDir, client), false);
		state = "missing";
		assert.equal(await handoffExited(worker.runDir, client), false);
		await assert.rejects(readFile(join(worker.runDir, "exit-code")), { code: "ENOENT" });
		await writeFile(join(worker.runDir, "exit-code"), "-1\n");
		assert.equal(await handoffExited(worker.runDir, client), false);
		state = "finished";
		assert.equal(await handoffExited(worker.runDir, client), true);
		assert.equal((await readFile(join(worker.runDir, "exit-code"), "utf8")).trim(), "0");
		assert.equal(calls.includes("terminal.kill"), false);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("coreExecutor handoff launches detached interactive terminal, skips monitorTerminal, and triggers hc-emacs split", async () => {
	const root = await realpath(await mkdtemp("/var/tmp/hc-handoff-"));
	try {
		const { worker, terminal } = fixture(root);
		worker.handoff = true;
		worker.split = true;
		await mkdir(worker.runDir, { recursive: true });

		let runParams: Record<string, unknown> | undefined;
		let getCalled = false;
		const fakeClient = {
			socket: "",
			parent: undefined,
			identity: async () => "unit",
			async call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
				if (method === "terminal.run") {
					runParams = params;
					return { ...terminal, state: "live" } as T;
				}
				if (method === "terminal.get") {
					getCalled = true;
					return terminal as T;
				}
				throw new Error(`unexpected method ${method}`);
			},
		} as unknown as CoreClient;

		const emacsCalls: Array<{ args: readonly string[] }> = [];
		const execute = coreExecutor(
			"/test/index.ts",
			"/test/config.json",
			fakeClient,
			{ invocation: ["pi"], agentDir: root },
			{
				env: { HC_TERMINAL_ID: "t0", HC_EMACS_BIN: "/fake/hc-emacs" },
				exec: async (_bin, args) => {
					emacsCalls.push({ args });
					if (args[0] === "status") return { exitCode: 0, stdout: "ok", stderr: "" };
					return { exitCode: 0, stdout: JSON.stringify({ ok: true, queued: false }), stderr: "" };
				},
			},
		);

		const result = await execute(worker, new AbortController().signal, () => {});
		assert.equal(result.status, "completed");
		assert.equal(result.outcome, "done");
		assert.equal(result.terminalId, terminal.address);
		assert.equal(getCalled, false, "handoff must return immediately without monitoring terminal");
		assert.equal(runParams?.outlive_parent, true);
		assert.equal((runParams?.labels as Record<string, string>)?.["herald.handoff"], "1");
		const env = runParams?.env as Record<string, string>;
		assert.equal(env.PI_HERALD_CHILD, undefined);
		assert.equal(env.PI_HERALD_OWNER_PID, undefined);
		assert.equal(env.PI_HERALD_RESULT, undefined);
		assert.equal(emacsCalls.length, 2);
		assert.deepEqual(emacsCalls[1]?.args, [
			"--json",
			"split-run",
			"--target",
			terminal.address,
			"--direction",
			"right",
		]);
		const taskMd = await readFile(join(worker.runDir, "task.md"), "utf8");
		assert.match(taskMd, /^# Handed-off task/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("releaseCoreTerminal removes verified finished terminals, skips live/kept/unverified, and handles not_found", async () => {
	const root = await realpath(await mkdtemp("/var/tmp/hc-release-"));
	try {
		const { worker, terminal } = fixture(root);
		await mkdir(worker.runDir, { recursive: true });
		const target = {
			version: 2,
			backend: "hc",
			coreId: "unit",
			socket: "",
			parentSessionId: worker.agent.parentId,
			agentId: worker.agent.id,
			runId: worker.runDir.split("/").pop()!,
			terminalId: terminal.address,
			createdMs: terminal.created_ms,
			cwd: worker.agent.cwd,
		};
		await writeFile(join(worker.runDir, "target.json"), JSON.stringify(target));
		await writeFile(join(worker.runDir, "exit-code"), "0\n");
		await writeFile(
			join(worker.runDir, "result.json"),
			JSON.stringify({ version: 1, status: "completed", outcome: "done", output: "ok", finishedAt: 1 }),
		);

		let currentState: "live" | "finished" = "live";
		let keep = false;
		let exists = true;
		const removed: string[] = [];
		const fakeClient = {
			socket: "",
			async call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
				if (method === "terminal.get") {
					if (!exists) throw new CoreError("not_found", "missing");
					return { ...terminal, state: currentState, keep } as T;
				}
				if (method === "terminal.rm") {
					removed.push(String(params?.terminal));
					exists = false;
					return {} as T;
				}
				throw new Error(`unexpected ${method}`);
			},
		} as unknown as CoreClient;

		// Live terminal is skipped
		assert.equal(await releaseCoreTerminal(worker.runDir, {}, fakeClient), "skipped");
		// Kept terminal is skipped
		currentState = "finished";
		keep = true;
		assert.equal(await releaseCoreTerminal(worker.runDir, {}, fakeClient), "skipped");
		// Non-zero exit is skipped without force, removed with force
		keep = false;
		await writeFile(join(worker.runDir, "exit-code"), "1\n");
		assert.equal(await releaseCoreTerminal(worker.runDir, {}, fakeClient), "skipped");
		assert.equal(await releaseCoreTerminal(worker.runDir, { force: true }, fakeClient), "removed");
		assert.deepEqual(removed, [terminal.address]);
		// Subsequent call sees not_found -> already-removed
		assert.equal(await releaseCoreTerminal(worker.runDir, { force: true }, fakeClient), "already-removed");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("sendCoreTerminalInput verifies terminal ownership and live state before sending text or keys", async () => {
	const root = await realpath(await mkdtemp("/var/tmp/hc-input-"));
	try {
		const { worker, terminal } = fixture(root);
		await mkdir(worker.runDir, { recursive: true });
		const target = {
			version: 2,
			backend: "hc",
			coreId: "unit",
			socket: "",
			parentSessionId: worker.agent.parentId,
			agentId: worker.agent.id,
			runId: worker.runDir.split("/").pop()!,
			terminalId: terminal.address,
			createdMs: terminal.created_ms,
			cwd: worker.agent.cwd,
		};
		await writeFile(join(worker.runDir, "target.json"), JSON.stringify(target));

		let state: "live" | "finished" = "live";
		const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
		const fakeClient = {
			socket: "",
			async call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
				calls.push({ method, params });
				if (method === "terminal.get") return { ...terminal, state } as T;
				if (method === "terminal.send" || method === "terminal.keys") return {} as T;
				throw new Error(`unexpected ${method}`);
			},
		} as unknown as CoreClient;

		await sendCoreTerminalInput(worker.runDir, { text: "yes" }, fakeClient);
		assert.deepEqual(calls.at(-1), {
			method: "terminal.send",
			params: { terminal: terminal.address, text: "yes", force: true, wait: false },
		});

		await sendCoreTerminalInput(worker.runDir, { keys: ["esc"] }, fakeClient);
		assert.deepEqual(calls.at(-1), {
			method: "terminal.keys",
			params: { terminal: terminal.address, keys: ["esc"] },
		});

		state = "finished";
		await assert.rejects(sendCoreTerminalInput(worker.runDir, { text: "late" }, fakeClient), /no longer live/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
