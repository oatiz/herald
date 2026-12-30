import { describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../../", import.meta.url));
const cli = path.join(repo, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");

async function runPi(node: string, cwd: string, env: NodeJS.ProcessEnv, prompt: string) {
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
		.filter(Boolean)
		.map((line) => JSON.parse(line));
	return { stderr, tools: events.filter((e) => e.type === "tool_execution_end") };
}

async function withCore(
	exercise: (ctx: {
		node: string;
		home: string;
		projectDir: string;
		socket: string;
		parentTerminalId: string;
		env: NodeJS.ProcessEnv;
	}) => Promise<void>,
) {
	const node = (await run("node", ["-p", "process.execPath"])).stdout.trim();
	const hc = Bun.which("hc");
	const jj = Bun.which("jj");
	const git = Bun.which("git");
	expect(Boolean(node && hc && jj && git)).toBe(true);

	const home = await realpath(await mkdtemp("/var/tmp/herald-e2e-v3-"));
	const agentDir = path.join(home, ".pi", "agent");
	const projectDir = path.join(home, "project");
	const socket = path.join(home, "core.sock");
	const pathDirs = [
		...new Set([path.dirname(node), path.dirname(hc!), path.dirname(jj!), path.dirname(git!), "/usr/bin", "/bin"]),
	];

	const env: NodeJS.ProcessEnv = {
		HOME: home,
		PI_CODING_AGENT_DIR: agentDir,
		PI_OFFLINE: "1",
		SHELL: "/bin/sh",
		TERM: "xterm-256color",
		PATH: pathDirs.join(":"),
		HC_SOCKET: socket,
		HC_SESSION: path.basename(home),
		XDG_RUNTIME_DIR: home,
		XDG_CONFIG_HOME: path.join(home, "config"),
		XDG_STATE_HOME: path.join(home, "state"),
	};

	const core = async (...args: string[]) =>
		JSON.parse((await run(hc!, args, { env, cwd: home, timeout: 5000 })).stdout);

	try {
		await core("server", "start", "--json");
		expect((await lstat(socket)).isSocket()).toBe(true);
		const { address: parentTerminalId } = await core("run", "--json", "--bg", "--", "/bin/cat");

		await mkdir(path.join(agentDir, "extensions"), { recursive: true });
		await mkdir(path.join(agentDir, "herald"), { recursive: true });
		await mkdir(projectDir, { recursive: true });

		await copyFile(path.join(repo, "test/fixtures/offline-provider.ts"), path.join(agentDir, "extensions/offline.ts"));
		await writeFile(
			path.join(agentDir, "settings.json"),
			JSON.stringify({ packages: [repo], lastChangelogVersion: "1.10.0" }),
		);
		await writeFile(path.join(agentDir, "trust.json"), JSON.stringify({ [projectDir]: true }));
		await writeFile(path.join(agentDir, "herald/config.json"), JSON.stringify({ mode: "auto", maxConcurrent: 4 }));

		await run(git!, ["init", "-q"], { cwd: projectDir, env });
		await writeFile(path.join(projectDir, "hello.txt"), "hello-world-v3\n");
		await run(git!, ["add", "."], { cwd: projectDir, env });
		await run(git!, ["-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "init"], {
			cwd: projectDir,
			env,
		});

		await exercise({
			node,
			home,
			projectDir,
			socket,
			parentTerminalId,
			env: { ...env, HC_TERMINAL_ID: parentTerminalId, HC_TERMINAL_SOCKET: socket },
		});
	} finally {
		try {
			await run(hc!, ["server", "stop"], { env, cwd: home, timeout: 5000 });
		} catch {}
		await rm(home, { recursive: true, force: true });
	}
}

describe("Real Pi + herdr-core + jj v3 integration", () => {
	test("background mode: read enforces tool ceiling, settles via herald_ctl wait, and resumes cleanly", () =>
		withCore(async ({ node, projectDir, env }) => {
			const { tools, stderr } = await runPi(node, projectDir, env, "e2e-read-and-resume");
			expect(tools.length).toBe(3);
			for (const t of tools) {
				expect(t.isError).toBeFalsy();
			}
			const waitResultText = JSON.stringify(tools[1].result.content);
			expect(waitResultText.includes("read-ok:true:isolated-tools:true")).toBe(true);

			const resumeResultText = JSON.stringify(tools[2].result.content);
			expect(resumeResultText.includes("resumed-with-memory")).toBe(true);
			expect(stderr).not.toContain("Fatal");
		}));

	test("clone write + active check gate + apply + exec disposable sandbox leaves zero dangling jj/git workspaces", () =>
		withCore(async ({ node, projectDir, env }) => {
			const { tools } = await runPi(node, projectDir, env, "e2e-clone-apply-revert");
			expect(tools.length).toBe(3);
			for (const t of tools) {
				expect(t.isError).toBeFalsy();
			}

			// Builder's feature.txt was merged cleanly into projectDir
			const featureContent = await readFile(path.join(projectDir, "feature.txt"), "utf8");
			expect(featureContent).toBe("new-feature-v3\n");

			// Exec worker's ephemeral-only.txt never touched projectDir and its clone was auto-destroyed
			const ephExists = await lstat(path.join(projectDir, "ephemeral-only.txt")).then(
				() => true,
				() => false,
			);
			expect(ephExists).toBe(false);

			// Zero dangling jj workspaces or git worktrees
			const jjWs = (await run("jj", ["workspace", "list"], { cwd: projectDir, env })).stdout.trim().split("\n");
			const gitWts = (await run("git", ["worktree", "list"], { cwd: projectDir, env })).stdout.trim().split("\n");
			expect(jjWs.length).toBe(1);
			expect(gitWts.length).toBe(1);
		}));
});
