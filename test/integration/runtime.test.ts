import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { type ExtensionAPI, type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { CoreClient, type CoreLaunch, coreExecutor, readCoreTarget, recoverCoreExit } from "../../src/core.ts";
import { registerParent } from "../../src/parent.ts";
import { recover } from "../../src/storage.ts";
import { type BatchEntry, DELIVER_OP_REF, type RunDetails, SNAP_REF } from "../../src/types.ts";
import { fixture } from "../fixtures/manager.ts";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../../", import.meta.url));
const cli = path.join(repo, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");

// Pi reads piped stdin before starting a print-mode session. Close it explicitly.
async function runPi(node: string, cwd: string, env: NodeJS.ProcessEnv, prompt: string, flags: string[] = []) {
	const args = [
		node,
		cli,
		"--offline",
		"--approve",
		"--provider",
		"fixture",
		"--model",
		"fixture",
		"--thinking",
		"off",
		...flags,
		"--mode",
		"json",
		"-p",
		prompt,
	];
	const { stdout, stderr } = await run("/bin/sh", ["-c", 'exec "$@" </dev/null', "sh", ...args], {
		cwd,
		env,
		timeout: 45_000,
		maxBuffer: 8 * 1024 * 1024,
	});
	const events = stdout
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	return { stderr, tools: events.filter((e) => e.type === "tool_execution_end") };
}

async function withCore(
	exercise: (fixture: {
		node: string;
		home: string;
		dir: string;
		socket: string;
		parentTerminalId: string;
		coreId: string;
		env: NodeJS.ProcessEnv;
		core: (...args: string[]) => Promise<any>;
	}) => Promise<void>,
) {
	const node = (await run("node", ["-p", "process.execPath"])).stdout.trim(),
		hc = Bun.which("hc");
	assert.ok(node && hc);
	const home = await realpath(await mkdtemp("/var/tmp/herald-"));
	const dir = path.join(home, ".pi", "agent");
	const socket = path.join(home, "core.sock");
	const env = {
		HOME: home,
		PI_CODING_AGENT_DIR: dir,
		PI_OFFLINE: "1",
		SHELL: "/bin/sh",
		TERM: "xterm-256color",
		PATH: [path.dirname(node), path.dirname(hc), "/usr/bin", "/bin"].join(":"),
		HC_SOCKET: socket,
		HC_SESSION: path.basename(home),
		XDG_RUNTIME_DIR: home,
		XDG_CONFIG_HOME: path.join(home, "config"),
		XDG_STATE_HOME: path.join(home, "state"),
	};
	const core = async (...args: string[]) => JSON.parse((await run(hc, args, { env, cwd: home, timeout: 5000 })).stdout);
	try {
		const server = await core("server", "start", "--json");
		assert.ok((await lstat(socket)).isSocket());
		const coreId = server.core.id;
		assert.ok(coreId);
		const { address: parentTerminalId } = await core(
			"run",
			"--json",
			"--bg",
			"--label",
			"herdr.space=scratch",
			"--label",
			"herdr.tab=parent",
			"--",
			"/bin/cat",
		);
		assert.match(parentTerminalId, /^t\d+$/);
		await mkdir(path.join(dir, "extensions"), { recursive: true });
		await mkdir(path.join(dir, "herald"));
		await copyFile(path.join(repo, "test/fixtures/offline-provider.ts"), path.join(dir, "extensions/offline.ts"));
		await writeFile(
			path.join(dir, "settings.json"),
			JSON.stringify({ packages: [repo], lastChangelogVersion: "1.10.0" }),
		);
		await writeFile(
			path.join(dir, "herald/config.json"),
			JSON.stringify({
				profiles: {
					worker: {
						description: "Offline worker",
						model: "fixture/fixture",
						thinking: "off",
						tools: { allow: [] },
					},
				},
			}),
		);
		await exercise({ node, home, dir, socket, parentTerminalId, coreId, env, core });
	} finally {
		try {
			if (
				await lstat(socket).then(
					(stat) => stat.isSocket(),
					() => false,
				)
			) {
				await run(hc, ["server", "stop"], { env, cwd: home, timeout: 5000 });
			}
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	}
}

test(
	"isolated Pi: background → wait → resume → automatic handback in isolated Core terminals",
	() =>
		withCore(async ({ node, home, dir, socket, parentTerminalId, coreId, env, core }) => {
			const { tools, stderr } = await runPi(
				node,
				home,
				{
					...env,
					HC_TERMINAL_ID: parentTerminalId,
					HC_TERMINAL_SOCKET: socket,
				},
				"exercise",
			);
			assert.equal(tools.length, 3, stderr + JSON.stringify(tools).slice(-2000));
			assert.ok(
				tools.every((t) => !t.isError),
				JSON.stringify(tools).slice(-2000),
			);
			const first = tools[0].result.details.tasks[0];
			const second = tools[2].result.details.tasks[0];
			assert.equal(first.status, "queued");
			assert.equal(first.agentId, second.agentId);
			assert.notEqual(first.runId, second.runId);
			const root = path.join(dir, "herald-runs");
			const parent = path.join(root, (await readdir(root))[0]!);
			const load = async (id: string, file: string) =>
				JSON.parse(await readFile(path.join(parent, "runs", id, file), "utf8"));
			const a = await load(first.runId, "state.json"),
				b = await load(second.runId, "state.json");
			assert.equal(a.details.handback.summary, "fresh-session");
			assert.equal(b.details?.handback?.summary, "restored-session", JSON.stringify(b));
			assert.equal(a.details.sessionFile, b.details.sessionFile);
			assert.deepEqual([...a.details.handback.verification].sort(), ["herald_artifact", "herald_report"]);
			assert.notEqual(a.details.terminalId, b.details.terminalId);
			const missedCheckpoint: BatchEntry = { ...first, details: undefined };
			await recover(missedCheckpoint, path.join(parent, "runs", first.runId));
			assert.equal(missedCheckpoint.status, "completed");
			assert.equal(missedCheckpoint.details?.terminalId, a.details.terminalId);
			assert.deepEqual(missedCheckpoint.details?.handback, a.details.handback);
			const { terminals } = await core("ls", "--all", "--json");
			const parentSessionId = path.basename(parent);
			for (const [task, state, brief] of [
				[first, a, "first-brief"],
				[second, b, "second-brief"],
			] as const) {
				const { runId, agentId } = task;
				const { terminalId } = state.details;
				assert.match(terminalId, /^t\d+$/);
				assert.notEqual(terminalId, parentTerminalId);
				assert.equal(state.details.socket, socket);
				assert.equal(state.details.coreId, coreId);
				assert.equal(state.details.parentTerminalId, parentTerminalId);
				const target = await load(runId, "target.json");
				assert.ok(Number.isSafeInteger(target.createdMs) && target.createdMs > 0);
				assert.deepEqual(target, {
					version: 2,
					backend: "hc",
					coreId,
					socket,
					parentSessionId,
					agentId,
					runId,
					terminalId,
					parentTerminalId,
					createdMs: target.createdMs,
					cwd: home,
				});
				assert.ok(terminals.some((t: { address: string }) => t.address === terminalId));
				// hc ls emits compact rows; hc get exposes the full lifecycle flags.
				const record = await core("get", terminalId, "--json");
				assert.equal(record.state, "finished");
				assert.equal(record.exit_code, 0);
				assert.equal(record.die_with_parent, true);
				assert.equal(record.parent, parentTerminalId);
				assert.equal(record.notify, false);
				assert.equal(record.keep, false);
				assert.equal(record.labels["herald.session"], parentSessionId);
				assert.equal(record.labels["herald.agent"], agentId);
				assert.equal(record.labels["herald.run"], runId);
				assert.equal(record.labels["herdr.space"], undefined);
				assert.equal(record.labels["herdr.tab"], undefined);
				const result = await load(runId, "result.json");
				assert.equal(result.status, "completed");
				assert.equal(result.handback.summary, state.details.handback.summary);
				assert.ok(JSON.stringify(await load(runId, "transcript.json")).includes(brief));
			}
			assert.deepEqual([...b.details.handback.verification].sort(), ["herald_artifact", "herald_report"]);
			const projection = await load(second.runId, "transcript.json");
			assert.match(JSON.stringify(projection), /second-brief/);
			assert.doesNotMatch(JSON.stringify(projection), /first-brief/);
			assert.ok(
				projection.some((line: { kind: string; state?: string }) => line.kind === "tool" && line.state === "ok"),
			);
			assert.equal(b.details.usage.output, 5);
			assert.equal((await load(first.runId, "delivery.json")).consumedBy, "wait");
			assert.equal((await load(second.runId, "delivery.json")).consumedBy, "notification");
			// Boundary entries are durable Pi custom messages, not streamed message_end events.
			const sessions = path.join(dir, "sessions");
			const files = await readdir(sessions, { recursive: true });
			const log = files.find((f) => f.endsWith(`_${path.basename(parent)}.jsonl`));
			assert.ok(log);
			const entries = (await readFile(path.join(sessions, log), "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			const notices = entries.filter((e) => e.type === "custom_message" && e.customType === "herald:completion");
			assert.equal(notices.length, 1);
			assert.deepEqual(notices[0].details.heraldReads, [second.runId]);
			assert.match(notices[0].content, /restored-session/);
		}),
	75000,
);

test(
	"solo hides idle declarations but codemode dispatch restores controls; wait only acknowledges complete handbacks",
	() =>
		withCore(async ({ node, home, dir, socket, parentTerminalId, env }) => {
			const config = path.join(dir, "herald/config.json");
			await writeFile(config, JSON.stringify({ ...JSON.parse(await readFile(config, "utf8")), mode: "solo" }));
			const { tools, stderr } = await runPi(
				node,
				home,
				{
					...env,
					HC_TERMINAL_ID: parentTerminalId,
					HC_TERMINAL_SOCKET: socket,
				},
				"exercise-solo",
				["--tools", "+codemode"],
			);
			const ctlCalls = tools.filter((e) => e.toolName === "herald_ctl");
			const waited = ctlCalls[0];
			const expanded = ctlCalls[1];
			assert.ok(waited && expanded && tools.every((t) => !t.isError), stderr + JSON.stringify(tools).slice(-1500));
			const compact = waited.result.content[0].text;
			assert.match(compact, /Pending decision/);
			assert.equal(compact.match(/Truncated/g)?.length, 2);
			assert.doesNotMatch(compact, /end-of-evidence|Loaded configuration|Run files:/);
			const lastId = /last · completed\/done · ([\da-f-]+)\n(?:Report: .*\n)?fresh-session/.exec(compact)?.[1];
			assert.ok(lastId);
			assert.deepEqual(waited.result.details.heraldReads, [lastId]);
			assert.match(expanded.result.content[0].text, /end-of-evidence/);
			assert.equal(expanded.result.details.heraldReads.length, 1);
			const runs = path.join(dir, "herald-runs");
			const parent = path.join(runs, (await readdir(runs))[0]!);
			const consumed = await Promise.all(
				(await readdir(path.join(parent, "runs"))).map(
					async (id) => JSON.parse(await readFile(path.join(parent, "runs", id, "delivery.json"), "utf8")).consumedBy,
				),
			);
			assert.deepEqual(consumed.sort(), ["notification", "notification", "wait"]);
		}),
	75000,
);

test(
	"three real child terminals: prompt, cancel, normal exit, direct identity and missing checkpoint recovery",
	() =>
		withCore(async ({ node, home, dir, socket, parentTerminalId, coreId, env, core }) => {
			const client = new CoreClient({ ...env, HC_TERMINAL_ID: parentTerminalId, HC_TERMINAL_SOCKET: socket });
			const launch = coreExecutor(path.join(repo, "index.ts"), path.join(dir, "herald/config.json"), client, {
				invocation: [node, cli, "--offline"],
				agentDir: dir,
			});
			await writeFile(
				path.join(dir, "extensions/dialog.ts"),
				`export default function(pi) {
			pi.on("before_agent_start", async (_event, ctx) => {
				if (ctx.cwd.endsWith("question") || ctx.cwd.endsWith("cancel"))
					await ctx.ui.select("DEMO_DATASET", ["fixture"], {timeout: 2000});
			});
		}`,
			);
			const parentId = randomUUID();
			async function start(name: string) {
				const runId = randomUUID(),
					agentId = randomUUID();
				const runDir = path.join(dir, "herald-runs", parentId, "runs", runId);
				const cwd = path.join(home, "working dir", name),
					sessionDir = path.join(home, "session", agentId);
				for (const folder of [runDir, sessionDir, cwd]) await mkdir(folder, { recursive: true });
				const model = { provider: "fixture", model: "fixture", thinking: "off" as const };
				const worker: CoreLaunch = {
					agent: { id: agentId, name, parentId, cwd, trusted: false, profile: "worker" },
					runDir,
					sessionDir,
					task: "first-brief",
					selection: {
						...model,
						allowedTools: [],
						sources: { provider: "profile", model: "profile", thinking: "profile" },
					},
				};
				const controller = new AbortController();
				const updates: RunDetails[] = [];
				const result = launch(worker, controller.signal, (details) => {
					updates.push(details);
					if (name === "cancel" && details.status === "blocked") controller.abort(new Error("test-stop"));
				});
				if (name === "cancel") await assert.rejects(result, /test-stop/);
				else assert.equal((await result).outcome, "done");
				if (name !== "normal") {
					const blocked = updates.find((d) => d.status === "blocked");
					assert.equal(blocked?.prompt?.kind, "question");
					assert.equal(blocked?.prompt?.message, "DEMO_DATASET");
				}
				const target = await readCoreTarget(runDir);
				assert.ok(target);
				const actual = await core("get", target.terminalId, "--json");
				assert.equal(actual.cwd, cwd);
				assert.equal(actual.parent, parentTerminalId);
				assert.equal(actual.state, "finished");
				assert.equal(actual.reason, name === "cancel" ? "killed" : "exited");
				if (name === "normal") {
					await rm(path.join(runDir, "exit-code"));
					await rm(path.join(runDir, "target.json"));
					assert.ok(await recoverCoreExit(runDir, client));
					assert.deepEqual(await readCoreTarget(runDir), target);
				}
				return actual.address;
			}
			const results = await Promise.allSettled([start("normal"), start("question"), start("cancel")]);
			for (const item of results) if (item.status === "rejected") throw item.reason;
			const list = await client.call<{ terminals: { address: string }[] }>(
				"terminal.list",
				{ all: true, labels: { "herald.session": parentId } },
				coreId,
			);
			assert.equal(new Set(list.terminals.map((item) => item.address)).size, 3);
			assert.equal((await core("get", parentTerminalId, "--json")).state, "live");
		}),
	45000,
);

test(
	"outside an hc terminal the CLI resolves the configured Core without inheriting another caller",
	() =>
		withCore(async ({ home, socket, coreId, env, core }) => {
			const config = path.join(home, "config", "herdr-core");
			await mkdir(config, { recursive: true });
			await writeFile(path.join(config, "config.toml"), `socket = ${JSON.stringify(socket)}\n`);
			const standalone = { ...env };
			delete standalone.HC_SOCKET;
			const client = new CoreClient(standalone);
			assert.equal(client.parent, undefined);
			assert.equal(client.socket, "");
			assert.equal(await client.identity(), coreId);
			const terminal = await client.call<{ address: string; parent: string | null }>(
				"terminal.run",
				{
					argv: ["/usr/bin/true"],
					cwd: home,
					no_parent: true,
					no_notify: true,
				},
				coreId,
			);
			assert.equal(terminal.parent, null);
			const wait = await core("wait", terminal.address, "--timeout", "3", "--json");
			assert.equal(wait.exit_code, 0);
		}),
	30000,
);

for (const template of [false, true]) {
	test(
		`standalone Pi ${template ? "with public template" : "without config"}: inherit, wait and resume`,
		() =>
			withCore(async ({ node, home, dir, env }) => {
				const config = path.join(dir, "herald/config.json");
				if (template) {
					await copyFile(path.join(repo, "profiles.example.json"), config);
					const agentsDir = path.join(dir, "herald/agents");
					await mkdir(agentsDir, { recursive: true });
					await copyFile(path.join(repo, "examples/agents/coder.md"), path.join(agentsDir, "coder.md"));
				} else {
					await rm(config);
				}
				const { tools, stderr } = await runPi(node, home, env, template ? "exercise-template" : "exercise-default");
				assert.deepEqual(
					tools.map((t) => t.toolName),
					["herald", "herald_ctl", "herald"],
					stderr,
				);
				assert.ok(tools.every((t) => !t.isError));
				assert.match(tools[1].result.content[0].text, /fresh-session/);
				const resumed = tools[2].result.details.tasks[0];
				const root = path.join(dir, "herald-runs");
				const state = path.join(root, (await readdir(root))[0]!, "runs", resumed.runId, "state.json");
				const { details } = JSON.parse(await readFile(state, "utf8"));
				assert.equal(details.handback.summary, "restored-session");
				assert.equal(details.profile, template ? "coder" : undefined);
				assert.equal(details.parentTerminalId, undefined);
				assert.equal(details.provider, "fixture");
				assert.equal(details.model, "fixture");
				assert.ok(details.handback.verification.includes("read"));
				assert.ok(details.handback.verification.includes("herald_report"));
			}),
		75000,
	);
}

test(
	"a profile outside the Pi cycling list launches and resumes with its configured model",
	() =>
		withCore(async ({ node, home, dir, env }) => {
			const settings = path.join(dir, "settings.json");
			const scoped = JSON.stringify({
				...JSON.parse(await readFile(settings, "utf8")),
				enabledModels: ["fixture/fixture"],
			});
			await writeFile(settings, scoped);
			await writeFile(
				path.join(dir, "herald/config.json"),
				JSON.stringify({
					mode: "lead",
					profiles: { worker: { description: "Offline worker", model: "fixture/deep", thinking: "high" } },
				}),
			);
			const { tools, stderr } = await runPi(node, home, env, "exercise");
			assert.equal(tools.length, 3, stderr + JSON.stringify(tools).slice(-2000));
			const root = path.join(dir, "herald-runs");
			const runs = path.join(root, (await readdir(root))[0]!, "runs");
			for (const index of [0, 2]) {
				const task = tools[index].result.details.tasks[0];
				const state = JSON.parse(await readFile(path.join(runs, task.runId, "state.json"), "utf8"));
				assert.equal(state.status, "completed", state.error);
				assert.deepEqual(state.details.observed, { provider: "fixture", model: "deep", thinking: "high" });
			}
			assert.equal(await readFile(settings, "utf8"), scoped);
		}),
	75000,
);

test(
	"the real child receives a resume override and keeps the original Pi session",
	() =>
		withCore(async ({ node, home, dir, env }) => {
			const { tools, stderr } = await runPi(node, home, env, "exercise-model", ["--models", "fixture/fixture"]);
			assert.equal(tools.length, 3, stderr);
			const root = path.join(dir, "herald-runs");
			const parent = path.join(root, (await readdir(root))[0]!);
			const load = async (n: number) =>
				JSON.parse(
					await readFile(path.join(parent, "runs", tools[n].result.details.tasks[0].runId, "state.json"), "utf8"),
				);
			const first = await load(0),
				last = await load(2);
			assert.equal(last.status, "completed", String(last.error));
			assert.equal(last.details.sessionFile, first.details.sessionFile);
			assert.equal(last.details.handback.summary, "restored-session");
			assert.equal(last.baseline.model, "fixture");
			assert.deepEqual(last.details.observed, { provider: "fixture", model: "deep", thinking: "high" });
			assert.deepEqual(last.details.launchConfig.allowedTools, []);
		}),
	75000,
);

test(
	"real Pi delivers steering after a terminating report without reusing the superseded verdict",
	() =>
		withCore(async ({ node, home, dir, env }) => {
			await writeFile(
				path.join(dir, "extensions/late.ts"),
				`
				export default function late(pi) {
					if (process.env.PI_HERALD_CHILD !== "1") return;
					let sent = false;
					pi.on("tool_execution_end", (event) => {
						if (event.toolName !== "herald_report" || sent) return;
						sent = true;
						pi.sendUserMessage("please revise", { deliverAs: "steer", expandPromptTemplates: false });
					});
				}`,
			);
			const { tools, stderr } = await runPi(node, home, env, "exercise-late-steer");
			assert.equal(tools.length, 1, stderr);
			const tasks = tools[0].result.details.tasks;
			assert.equal(tasks.length, 3);
			const root = path.join(dir, "herald-runs");
			const runs = path.join(root, (await readdir(root))[0]!, "runs");
			for (const [i, expected] of ["unknown", "blocked", "partial"].entries()) {
				const task = tasks[i];
				assert.equal(task.status, "completed", task.error);
				assert.equal(task.details.supersededReports, 1);
				assert.equal(task.details.outcome, expected, task.details.output);
				assert.equal(task.details.handback.summary, "revised");
				const folder = path.join(runs, task.runId);
				assert.equal(await readFile(path.join(folder, "provider-called"), "utf8"), "fixture:off\nfixture:off\n");
				assert.deepEqual(JSON.parse(await readFile(path.join(folder, "superseded-1.json"), "utf8")), {
					outcome: "done",
					summary: "before steer",
					verification: ["first"],
				});
			}
			assert.doesNotMatch(tools[0].result.content[0].text, /before steer/);
		}),
	75000,
);

test(
	"a thinking-only override rejects a child capability mismatch before the first request",
	() =>
		withCore(async ({ node, home, dir, env }) => {
			const parentEnv = { ...env, HERALD_TEST_PARENT_REASONING: "1" };
			const { tools, stderr } = await runPi(node, home, parentEnv, "exercise-thinking-only");
			assert.equal(tools.length, 1, stderr);
			const task = tools[0].result.details.tasks[0];
			assert.deepEqual(task.plan.sources, { provider: "parent", model: "parent", thinking: "argument" });
			const root = path.join(dir, "herald-runs");
			const folder = path.join(root, (await readdir(root))[0]!, "runs", task.runId);
			await assert.rejects(lstat(path.join(folder, "provider-called")), /ENOENT/);
			assert.equal(task.status, "failed");
			assert.match(task.error, /Thinking level high is not supported/);
		}),
	45000,
);

test(
	"an explicit near-match suggests the exact available model without starting a Pi child",
	() =>
		withCore(async ({ node, home, dir, env }) => {
			const { tools, stderr } = await runPi(node, home, env, "exercise-close-model");
			assert.equal(tools.length, 1, stderr);
			const result = tools[0].result;
			const task = result.details.tasks[0];
			assert.equal(task.failureKind, "rejected");
			assert.match(result.content[0].text, /mistyped · rejected.*[\s\S]*Did you mean fixture\/fixture\?/);
			const root = path.join(dir, "herald-runs");
			const folder = path.join(root, (await readdir(root))[0]!, "runs", task.runId);
			for (const file of ["hc-launch.json", "target.json", "provider-called"])
				await assert.rejects(lstat(path.join(folder, file)), /ENOENT/);
		}),
	45000,
);

test(
	"real child reports: preserve length cutoff and blockers without demoting verified toolUse",
	() =>
		withCore(async ({ node, home, env }) => {
			const { tools, stderr } = await runPi(node, home, env, "exercise-report-integrity");
			assert.equal(tools.length, 1, stderr);
			const result = tools[0].result;
			const [cut, conflict, verified, question] = result.details.tasks;
			assert.equal(question.details.handback.attention.question, "Which fixture version?");
			assert.equal(question.details.handback.attention.canContinue, false);
			assert.match(result.content[0].text, /Settled worker question.*Which fixture version\?.*v1 and v2/s);
			assert.equal(cut.details.stopReason, "length");
			assert.equal(cut.details.outcome, "unknown");
			assert.equal(cut.details.handback.truncated, true);
			assert.equal(conflict.details.outcome, "blocked");
			assert.equal(verified.details.outcome, "done");
			assert.match(
				result.content[0].text,
				/completed\/unconfirmed.*truncated.*last assertion was.*completed\/blocked.*Missing test fixture.*completed\/done/is,
			);
		}),
	75000,
);

test(
	"Lead coordinates implementation and review runs grouped by workId without manual UUID ceremony",
	() =>
		withCore(async ({ node, home, dir, env }) => {
			const config = path.join(dir, "herald/config.json");
			const settings = JSON.parse(await readFile(config, "utf8"));
			settings.profiles.worker.tools.allow = ["read", "bash", "edit", "write", "fake_*"];
			await writeFile(config, JSON.stringify({ ...settings, mode: "lead" }));
			await installLateTools(dir);
			const { tools, stderr } = await runPi(node, home, env, "exercise-lead-contract");
			assert.equal(tools.length, 3, stderr + JSON.stringify(tools).slice(-1600));
			assert.ok(
				tools.every((t) => !t.isError),
				JSON.stringify(tools.filter((t) => t.isError)),
			);
			const [implementation, review] = tools.slice(0, 2).map((t) => t.result.details.tasks[0]);
			const work = tools[2].result.content[0].text;
			assert.match(work, /Work pagination|group pagination/i);
			assert.match(work, /changes[- ]requested/i);
			assert.equal(tools[2].result.structuredContent?.group?.reviewVerdict, "changes-requested");
			assert.equal(tools[2].result.details?.heraldReads, undefined);
			assert.equal(implementation.details.handback.summary, "task delivered");
			assert.equal(review.details.outcome, "done");
			assert.equal(review.details.handback.review.verdict, "changes-requested");
			const root = path.join(dir, "herald-runs");
			const runs = path.join(root, (await readdir(root))[0]!, "runs");
			await checkRequestTools(runs, review.runId, ["herald_artifact", "herald_report", "read"], 1, "worker");
			await checkRequestTools(
				runs,
				implementation.runId,
				["bash", "edit", "fake_ask_user", "fake_web_enable", "herald_artifact", "herald_report", "read", "write"],
				1,
				"worker",
			);
			assert.match(tools[1].result.content[0].text, /changes-requested.*fixture-v1.*Missing edge case/s);
		}),
	75000,
);

test(
	"Pi provider sees Lead strategy only in the parent and shared text once in named, plain, resumed and forked children",
	() =>
		withCore(async ({ node, home, dir, env }) => {
			const folder = path.join(dir, "herald");
			await writeFile(path.join(folder, "shared.md"), "fixture-shared");
			await writeFile(path.join(folder, "lead.md"), "fixture-lead");
			await writeFile(path.join(folder, "strategy.md"), "fixture-strategy");
			await writeFile(
				path.join(folder, "config.json"),
				JSON.stringify({
					mode: "lead",
					sharedPromptFile: "shared.md",
					leadPromptFile: "lead.md",
					strategy: "feature",
					strategies: {
						feature: { description: "Coordinate a change", promptFile: "strategy.md" },
						debug: { description: "Find a fault", prompt: "fixture-unused" },
					},
					profiles: { worker: { description: "Worker", systemPrompt: "fixture-role" } },
				}),
			);
			const { tools, stderr } = await runPi(node, home, env, "exercise-prompt-layers");
			assert.equal(tools.length, 2, stderr + JSON.stringify(tools).slice(-1600));
			const [named, plain] = tools[0].result.details.tasks;
			const [resumed, branched] = tools[1].result.details.tasks;
			assert.equal(resumed.agentId, named.agentId);
			assert.equal(branched.forkedFrom, "parent");
			for (const worker of [named, plain, resumed, branched]) {
				assert.equal(worker.details?.outcome, "done", JSON.stringify(worker));
				assert.deepEqual(JSON.parse(worker.details.handback.summary), {
					parentHistory: false,
					markers: worker === plain || worker === branched ? ["fixture-shared"] : ["fixture-shared", "fixture-role"],
					extra: [],
					protocol: true,
				});
			}
		}),
	75000,
);

// Load after Herald and re-enable tools during session_start, as user extensions do.
async function installLateTools(dir: string) {
	await writeFile(
		path.join(dir, "extensions/late-tools.ts"),
		`import { Type } from "typebox";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
export default function lateTools(pi) {
	const names = ["fake_ask_user", "fake_web_enable"];
	for (const name of names) {
		pi.registerTool({
			name, label: name, description: "Extra extension tool", parameters: Type.Object({}),
			async execute() { return { content: [{ type: "text", text: name }], details: {} }; },
		});
	}
	pi.on("session_start", () => {
		pi.setActiveTools([...new Set([...pi.getActiveTools(), ...names, "codemode"])]);
		const result = process.env.PI_HERALD_RESULT;
		if (result) writeFileSync(join(dirname(result), "activation.json"), JSON.stringify(pi.getActiveTools()));
	});
}`,
	);
}

async function checkRequestTools(
	runs: string,
	id: string,
	expected: readonly string[],
	turns: number,
	mode: "consult" | "worker",
) {
	const dir = path.join(runs, id);
	const activated: string[] = JSON.parse(await readFile(path.join(dir, "activation.json"), "utf8"));
	// Consult uses an explicit CLI allowlist. A normal worker must instead
	// remove the late activation before the very first provider request.
	assert.equal(activated.includes("fake_web_enable"), mode === "worker", JSON.stringify(activated));
	const rows = (await readFile(path.join(dir, "provider-tools.jsonl"), "utf8")).trim().split("\n");
	assert.equal(rows.length, turns);
	for (const row of rows) assert.deepEqual(JSON.parse(row).sort(), expected);
}

test(
	"restricted workers exclude late-activated extension tools from the first model request",
	() =>
		withCore(async ({ node, home, dir, env }) => {
			await writeFile(
				path.join(dir, "herald/config.json"),
				JSON.stringify({
					profiles: {
						worker: {
							description: "Read-only worker",
							model: "fixture/fixture",
							thinking: "off",
							tools: { allow: ["read"] },
						},
					},
				}),
			);
			await installLateTools(dir);
			const { tools, stderr } = await runPi(node, home, env, "exercise");
			assert.equal(tools.length, 3, stderr + JSON.stringify(tools).slice(-2000));
			assert.ok(tools.every((t) => !t.isError));
			const root = path.join(dir, "herald-runs");
			const runs = path.join(root, (await readdir(root))[0]!, "runs");
			for (const index of [0, 2]) {
				const runId = tools[index].result.details.tasks[0].runId;
				await checkRequestTools(runs, runId, ["herald_artifact", "herald_report", "read"], 1, "worker");
			}
		}),
	75000,
);

test(
	"real Pi binds declared check exits and independent review to the same source revision",
	() =>
		withCore(async ({ node, home, env }) => {
			const project = path.join(home, "project");
			await mkdir(project);
			await run("git", ["init", "-q"], { cwd: project, env });
			await run(
				"git",
				["-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "initial"],
				{ cwd: project, env },
			);
			const { tools, stderr } = await runPi(node, project, env, "exercise-declared-checks");
			assert.equal(tools.length, 2, stderr + JSON.stringify(tools).slice(-600));
			const [writer, reviewer] = tools.map((t) => t.result.details.tasks[0]);
			assert.equal(writer.details.handback.summary, "received checks");
			const check = writer.details.postEditCheck;
			assert.equal(check?.verified, true, JSON.stringify(check));
			assert.equal(check.results[0].command, "test -f sample.txt");
			assert.equal(check.results[0].exitCode, 0);
			assert.ok(check.revision);
			assert.equal(reviewer.details.reviewRevision, check.revision);
			assert.equal((await run("git", ["diff", "--cached", "--name-only"], { cwd: project, env })).stdout, "");
		}),
	75000,
);

test(
	"Pi uses selected context, dependencies and read-only verification without running declared commands",
	() =>
		withCore(async ({ node, home, env }) => {
			const cwd = path.join(home, "project");
			await mkdir(cwd);
			await run("git", ["init", "-q"], { cwd, env });
			await writeFile(path.join(cwd, "source"), "ok");
			const { tools, stderr } = await runPi(node, cwd, env, "exercise-delivery");
			assert.equal(tools.length, 5, stderr + JSON.stringify(tools).slice(-1400));
			assert.ok(
				tools.slice(0, 4).every((e) => !e.isError),
				JSON.stringify(tools.filter((e) => e.isError)),
			);
			const [lookup, build] = tools[0].result.details.tasks;
			assert.equal(lookup.details.handback.summary, "received decision");
			assert.equal(build.status, "completed");
			assert.ok(build.details.startedAt >= lookup.details.finishedAt);
			assert.match(tools[1].result.content[0].text, /group delivery/);
			assert.match(tools[1].result.content[0].text, /Integration: not run/);
			assert.match(tools[1].result.content[0].text, /touch MUST_NOT_RUN/);
			assert.equal(tools[1].result.structuredContent?.group?.goal, "Prepare the checkout change");
			assert.equal(tools[1].result.details?.heraldReads, undefined);
			assert.match(tools[2].result.content[0].text, /look/);
			assert.match(tools[2].result.content[0].text, /build/);
			assert.match(tools[3].result.content[0].text, /Snaps:/);
			assert.ok(tools[4].isError);
			assert.match(tools[4].result.content[0].text, /Specify target for action: stop/);
			await assert.rejects(lstat(path.join(cwd, "MUST_NOT_RUN")), { code: "ENOENT" });
		}),
	75000,
);

test(
	"a real Pi revision worker gets the saved files, not the later checkout or the producer's session",
	() =>
		withCore(async ({ node, dir, env, parentTerminalId, socket }) => {
			const client = new CoreClient({ ...env, HC_TERMINAL_ID: parentTerminalId, HC_TERMINAL_SOCKET: socket });
			const execute = coreExecutor(path.join(repo, "index.ts"), path.join(dir, "herald/config.json"), client, {
				invocation: [node, cli, "--offline"],
				agentDir: dir,
			});
			const f = await fixture(execute, 2, {}, {}, true);
			try {
				const cwd = path.join(f.cwd, "project");
				await mkdir(cwd);
				const git = (...args: string[]) => run("git", args, { cwd, env });
				await git("init", "-q");
				await writeFile(path.join(cwd, "sample.txt"), "original");
				await git("add", ".");
				await git("-c", "user.name=Herald", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial");
				f.ctx.cwd = cwd;
				f.config.worktree = { backend: "git" };
				assert.ok(f.ctx.model);
				const ctx = {
					...f.ctx,
					mode: "tui" as const,
					model: { ...f.ctx.model, id: "fixture", provider: "fixture" },
					ui: { ...f.ctx.ui, confirm: async () => true },
				};
				const [source] = (
					await f.manager.dispatch(
						[
							{
								task: "verify-the-fixture",
								name: "source",
								workId: "repair",
								workspace: "worktree",
								checks: ["test -f sample.txt"],
							},
						],
						false,
						ctx,
					)
				).tasks;
				assert.equal(source.status, "completed", source.error ?? "launch");
				const base = source.snapId ?? source.details?.snapId;
				assert.ok(base);
				await f.manager.discard(f.manager.lookup("source"));
				await writeFile(path.join(cwd, "sample.txt"), "main changed later");
				const [next] = (await f.manager.dispatch([{ task: "revise-the-fixture", name: "fix", from: base }], false, ctx))
					.tasks;
				assert.equal(next.status, "completed", next.error ?? "launch");
				assert.notEqual(source.details?.sessionFile, next.details?.sessionFile);
				const ref = next.snapId ?? next.details?.snapId;
				assert.ok(ref && ref !== base);
				const diffRes = await f.manager.spaceDiff({ target: ref });
				assert.match(diffRes.diff, /-original\n/);
				await writeFile(path.join(cwd, "sample.txt"), "original");
				const checkRes = await f.manager.spaceCheck({
					target: ref,
					executeCheck: async (cmd, dir, signal) => {
						assert.notEqual(dir, cwd);
						const result = await run("bash", ["-c", cmd], { cwd: dir, env, signal });
						return { ...result, code: 0, killed: false };
					},
					ctx,
				});
				assert.equal(checkRes.receipt.passed, true);
				const deliverRes = await f.manager.spaceDeliver({ target: ref, mode: "exact", ctx });
				assert.equal(deliverRes.ok, true);
				assert.equal(await readFile(path.join(cwd, "sample.txt"), "utf8"), "revised");
				assert.equal((await git("show", ":sample.txt")).stdout, "original");
			} finally {
				await f.cleanup();
			}
		}),
	45000,
);

test(
	"v2 end-to-end with real child Pi processes: contract mount, verify ephemeral, artifact scalar outputs, 2-writer worktree -> combine -> deliver",
	() =>
		withCore(async ({ node, home, dir, env, parentTerminalId, socket }) => {
			const projectDir = path.join(home, "v2-project");
			await mkdir(projectDir, { recursive: true });
			const git = (...args: string[]) => run("git", args, { cwd: projectDir, env });
			await git("init", "-q");
			await writeFile(path.join(projectDir, "a.txt"), "base-a\n");
			await writeFile(path.join(projectDir, "b.txt"), "base-b\n");
			await git("add", ".");
			await git("-c", "user.name=Herald", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial");

			const contractPath = path.join(home, "worker-contract.md");
			await writeFile(contractPath, "CONTRACT_SENTINEL_V2: Always stay within scope.\n");

			const configPath = path.join(dir, "herald", "v2-config.json");
			await writeFile(
				configPath,
				JSON.stringify({
					mode: "auto",
					maxConcurrent: 2,
					worktree: { backend: "git" },
					profiles: {
						worker: { description: "Offline worker", model: "fixture/fixture", thinking: "off" },
					},
				}),
			);

			const client = new CoreClient({ ...env, HC_TERMINAL_ID: parentTerminalId, HC_TERMINAL_SOCKET: socket });
			const execute = coreExecutor(path.join(repo, "index.ts"), configPath, client, {
				invocation: [node, cli, "--offline"],
				agentDir: dir,
			});

			const session = SessionManager.inMemory(projectDir);
			const registeredTools = new Map<string, any>();
			const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
			const pi = {
				events: { on: () => () => {} },
				on(event: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
					const list = handlers.get(event) ?? [];
					list.push(fn);
					handlers.set(event, list);
				},
				registerTool(tool: any) {
					registeredTools.set(tool.name, tool);
				},
				registerCommand() {},
				registerMessageRenderer() {},
				registerShortcut() {},
				appendEntry(customType: string, data: unknown) {
					session.appendCustomEntry(customType, data);
				},
				sendMessage() {},
				getThinkingLevel: () => "off",
				getAllTools: () => [
					{ name: "read" },
					{ name: "write" },
					{ name: "edit" },
					{ name: "bash" },
					{ name: "herald_artifact" },
					{ name: "herald_report" },
				],
			} as unknown as ExtensionAPI;

			const model = { provider: "fixture", id: "fixture", reasoning: false };
			const overlayTui = { terminal: { rows: 30, columns: 100 }, requestRender() {} };
			const overlayTheme = { bold: (s: string) => s, fg: (_c: string, s: string) => s };
			const ctx = {
				cwd: projectDir,
				mode: "tui",
				hasUI: true,
				sessionManager: session,
				model,
				modelRegistry: {
					find: () => model,
					getAvailable: () => [model],
					hasConfiguredAuth: () => true,
				},
				isProjectTrusted: () => true,
				isIdle: () => true,
				ui: {
					notify() {},
					setStatus() {},
					setWidget() {},
					confirm: async () => true,
					custom: async (factory: any) => {
						let outcome = false;
						const comp = factory(overlayTui, overlayTheme, {}, (v: boolean) => {
							outcome = v;
						});
						comp.render(100);
						comp.handleInput("\x1b[C");
						comp.render(100);
						comp.handleInput("\r");
						return outcome;
					},
				},
			} as unknown as ExtensionContext;

			const runsRoot = path.join(dir, "herald-runs-v2-e2e");
			await registerParent(pi, configPath, runsRoot, execute);
			const emit = async (event: string, payload: unknown = {}) => {
				for (const fn of handlers.get(event) ?? []) await fn(payload, ctx);
			};
			await emit("session_start");
			try {
				const heraldTool = registeredTools.get("herald");
				const ctlTool = registeredTools.get("herald_ctl");
				const spaceTool = registeredTools.get("herald_space");
				assert.ok(heraldTool && ctlTool && spaceTool);

				// 1) Mount branch contract
				const contractRes = await ctlTool.execute(
					"c-1",
					{ action: "contract", contractFile: contractPath },
					undefined,
					undefined,
					ctx,
				);
				assert.equal(contractRes.isError ?? false, false);
				assert.equal((contractRes.structuredContent as { ok: boolean }).ok, true);

				// 2) authority: "verify" ephemeral execution (sees contract, mutates disposable copy, leaves Main untouched)
				const verifyRes = await heraldTool.execute(
					"v-1",
					{
						tasks: [
							{
								name: "ephem-verify",
								authority: "verify",
								task: "v2-verify-ephemeral",
							},
						],
					},
					undefined,
					undefined,
					ctx,
				);
				assert.equal(verifyRes.isError ?? false, false, JSON.stringify(verifyRes.structuredContent));
				const vSc = verifyRes.structuredContent as {
					ok: boolean;
					runs: Array<{ name: string; status: string; report?: { summary?: string } }>;
				};
				assert.equal(vSc.ok, true);
				assert.equal(vSc.runs[0]?.report?.summary, "verify-ok-with-contract");
				await assert.rejects(lstat(path.join(projectDir, "ephemeral-scratch.txt")), { code: "ENOENT" });

				// 3) authority: "artifact" with scalar outputs string
				const artRes = await heraldTool.execute(
					"a-1",
					{
						tasks: [
							{
								name: "art-scalar",
								authority: "artifact",
								outputs: "docs/summary.md",
								task: "v2-artifact-scalar",
							},
						],
					},
					undefined,
					undefined,
					ctx,
				);
				assert.equal(artRes.isError ?? false, false, JSON.stringify(artRes.structuredContent));
				const aSc = artRes.structuredContent as {
					ok: boolean;
					runs: Array<{ report?: { summary?: string } }>;
				};
				assert.equal(aSc.ok, true);
				assert.equal(aSc.runs[0]?.report?.summary, "artifact-ok-with-contract");
				assert.equal(
					await readFile(path.join(projectDir, "docs/summary.md"), "utf8"),
					"# V2 Artifact\nContract verified.\n",
				);

				// 4) 2-writer worktree -> herald_space combine -> deliver
				const writersRes = await heraldTool.execute(
					"w-1",
					{
						tasks: [
							{ name: "wa", group: "v2-e2e", authority: "write", space: "worktree", task: "v2-write-a" },
							{ name: "wb", group: "v2-e2e", authority: "write", space: "worktree", task: "v2-write-b" },
						],
					},
					undefined,
					undefined,
					ctx,
				);
				assert.equal(writersRes.isError ?? false, false, JSON.stringify(writersRes.structuredContent));
				const wSc = writersRes.structuredContent as {
					ok: boolean;
					runs: Array<{ name: string; snapId?: string }>;
				};
				assert.equal(wSc.ok, true);
				const snapA = wSc.runs.find((r) => r.name === "wa")?.snapId;
				const snapB = wSc.runs.find((r) => r.name === "wb")?.snapId;
				assert.ok(snapA && SNAP_REF.test(snapA), `expected snapA, got ${snapA}`);
				assert.ok(snapB && SNAP_REF.test(snapB), `expected snapB, got ${snapB}`);
				// Main still untouched before delivery
				assert.equal(await readFile(path.join(projectDir, "a.txt"), "utf8"), "base-a\n");
				assert.equal(await readFile(path.join(projectDir, "b.txt"), "utf8"), "base-b\n");

				const combRes = await spaceTool.execute(
					"s-comb",
					{ action: "combine", target: [snapA, snapB], group: "v2-e2e" },
					undefined,
					undefined,
					ctx,
				);
				const cSc = combRes.structuredContent as { ok: boolean; snapId?: string };
				assert.equal(cSc.ok, true, JSON.stringify(cSc));
				assert.ok(cSc.snapId && SNAP_REF.test(cSc.snapId));

				const delRes = await spaceTool.execute(
					"s-del",
					{ action: "deliver", target: cSc.snapId },
					undefined,
					undefined,
					ctx,
				);
				const dSc = delRes.structuredContent as { ok: boolean; delivered?: boolean; opId?: string };
				assert.equal(dSc.ok, true, JSON.stringify(dSc));
				assert.equal(dSc.delivered, true);
				assert.ok(dSc.opId && DELIVER_OP_REF.test(dSc.opId));
				assert.equal(await readFile(path.join(projectDir, "a.txt"), "utf8"), "v2-from-writer-a\n");
				assert.equal(await readFile(path.join(projectDir, "b.txt"), "utf8"), "v2-from-writer-b\n");
			} finally {
				await emit("session_shutdown");
			}
		}),
	90000,
);

test(
	"v2 QuickJS codemode non-blocking dispatch -> top-level wait -> QuickJS structuredContent combine & stage",
	() =>
		withCore(async ({ node, home, dir, socket, parentTerminalId, env }) => {
			const projectDir = path.join(home, "v2-cm-repo");
			await mkdir(projectDir, { recursive: true });
			const git = (...args: string[]) => run("git", args, { cwd: projectDir, env });
			await git("init", "-q", "-b", "main");
			await writeFile(path.join(projectDir, "a.txt"), "base-a\n");
			await writeFile(path.join(projectDir, "b.txt"), "base-b\n");
			await git("add", ".");
			await git("-c", "user.name=Herald", "-c", "user.email=test@example.invalid", "commit", "-qm", "init");
			await writeFile(
				path.join(dir, "herald/config.json"),
				JSON.stringify({
					mode: "lead",
					maxConcurrent: 2,
					worktree: { backend: "git" },
					profiles: {
						coder: { description: "Offline coder", model: "fixture/fixture", thinking: "off" },
					},
				}),
			);

			const { tools, stderr } = await runPi(
				node,
				projectDir,
				{
					...env,
					HC_TERMINAL_ID: parentTerminalId,
					HC_TERMINAL_SOCKET: socket,
				},
				"exercise-v2-codemode-combine",
				["--tools", "+codemode"],
			);
			assert.ok(
				tools.every((t) => !t.isError),
				stderr + JSON.stringify(tools).slice(-2000),
			);
			const topTools = tools.filter((t) => !t.parentToolCallId);
			assert.equal(topTools.length, 3, stderr + JSON.stringify(topTools).slice(-2000));
			assert.equal(topTools[0]!.toolName, "codemode");
			const cmDispatchOut = (topTools[0]!.result.content ?? []).map((c: { text?: string }) => c.text ?? "").join("");
			assert.match(cmDispatchOut, /"names":\["wa","wb"\]/);
			assert.equal(topTools[1]!.toolName, "herald_ctl");
			assert.equal(topTools[2]!.toolName, "codemode");
			const cmOut = (topTools[2]!.result.content ?? []).map((c: { text?: string }) => c.text ?? "").join("");
			assert.match(cmOut, /"ok":true/);
			assert.match(cmOut, /"snapId":"s:[0-9a-f]{24}"/);
			assert.match(cmOut, /"stagedSnapId":"s:[0-9a-f]{24}"/);
		}),
	90000,
);
