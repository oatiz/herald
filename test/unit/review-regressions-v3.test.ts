import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerChildReporter } from "../../src/child.ts";
import { parseJjSummaryLines } from "../../src/jj.ts";
import { registerParent } from "../../src/parent.ts";
import { PeerMailbox } from "../../src/peer.ts";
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
		rmSync(tempDirs.pop() ?? "", { recursive: true, force: true });
	}
});

function createMockHost(cwd: string) {
	const tools = new Map<string, any>();
	const handlers = new Map<string, Array<(...args: any[]) => any>>();
	let activeTools = ["read", "edit", "write", "bash", "codemode"];
	const sessionEntries: any[] = [];

	const ctx: ExtensionContext = {
		cwd,
		mode: "tui",
		hasUI: false,
		isIdle: () => true,
		isProjectTrusted: () => true,
		abort: () => {},
		shutdown: () => {},
		ui: { setStatus: () => {}, notify: () => {}, custom: async () => undefined } as any,
		sessionManager: {
			getSessionId: () => "sess-review-v3",
			getEntries: () => sessionEntries,
			getBranch: () => sessionEntries,
		} as any,
	} as unknown as ExtensionContext;

	const pi: ExtensionAPI = {
		events: { on: () => () => {}, emit: () => {} } as any,
		registerTool(def: any) {
			tools.set(def.name, def);
		},
		getAllTools() {
			return [...activeTools.map((name) => ({ name })), ...[...tools.keys()].map((name) => ({ name }))] as any;
		},
		getActiveTools: () => [...activeTools],
		setActiveTools: (next: string[]) => {
			activeTools = [...next];
		},
		registerCommand() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		appendEntry(customType: string, data: unknown) {
			sessionEntries.push({ id: String(sessionEntries.length + 1), type: "custom", customType, data });
		},
		sendMessage() {},
		sendUserMessage() {},
		on(event: string, handler: (...args: any[]) => any) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
	} as unknown as ExtensionAPI;

	const emit = async (event: string, payload: any = {}) => {
		const out = [];
		for (const fn of handlers.get(event) ?? []) out.push(await fn(payload, ctx));
		return out;
	};

	return { pi, ctx, tools, emit };
}

function stubDetails(spec: Parameters<RunExecutor>[0], extra: Partial<RunDetails> = {}): RunDetails {
	return {
		status: "completed",
		outcome: "done",
		handback: { outcome: "done", summary: `ok ${spec.name}` },
		output: `ok ${spec.name}`,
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
		sessionFile: path.join(spec.agentSessionDir, "sess.jsonl"),
		startedAt: Date.now() - 5,
		finishedAt: Date.now(),
		...extra,
	};
}

describe("Herald v3 Review Regressions (P0 / P1 / P2)", () => {
	test("[P0-1 & P0-2] clone resume inherits sandbox.json, merges multi-commit + rename cleanly, leaves spotless jj all(), and reverts both rename paths", async () => {
		// Unit check on dual-path rename parser
		expect(parseJjSummaryLines("R src/{old.ts => new.ts}\nM src/app.ts\n", "")).toEqual([
			{ path: "src/old.ts", status: "deleted" },
			{ path: "src/new.ts", status: "added" },
			{ path: "src/app.ts", status: "modified" },
		]);

		const root = makeTmp("herald-reg-p0-");
		const repo = path.join(root, "repo");
		const baseDir = path.join(root, "runs");
		const cfgPath = path.join(root, "config.json");
		mkdirSync(path.join(repo, "src"), { recursive: true });
		writeFileSync(cfgPath, JSON.stringify({ mode: "auto", maxConcurrent: 4 }));

		sh("git", ["init", "-q"], repo);
		writeFileSync(path.join(repo, "src", "old.ts"), "line1\nline2\nline3\nline4\nline5\nline6\n");
		writeFileSync(path.join(repo, "src", "shared.ts"), "export const top = 1;\n\n\n\nexport const bottom = 2;\n");
		sh("git", ["add", "."], repo);
		sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], repo);

		let turnCount = 0;
		const host = createMockHost(repo);
		await registerParent(host.pi, cfgPath, baseDir, async (spec) => {
			turnCount++;
			if (turnCount === 1) {
				// Turn 1: rename old.ts -> new.ts and create an explicit jj commit inside the clone sandbox!
				sh("git", ["mv", "src/old.ts", "src/new.ts"], spec.workspaceDir);
				sh(
					"jj",
					["--config", "user.name=t", "--config", "user.email=t@t", "commit", "-m", "turn1-rename"],
					spec.workspaceDir,
				);
			} else {
				// Turn 2 (resumed!): edit new.ts and bottom of shared.ts, AND verify workspace is NOT stale after concurrent main edit!
				sh("jj", ["status"], spec.workspaceDir);
				writeFileSync(
					path.join(spec.workspaceDir, "src", "new.ts"),
					"line1\nline2\nline3\nline4\nline5\nline6-turn2\n",
				);
				writeFileSync(
					path.join(spec.workspaceDir, "src", "shared.ts"),
					"export const top = 1;\n\n\n\nexport const bottom = 200;\n",
				);
			}
			return stubDetails(spec);
		});
		await host.emit("session_start");

		const herald = host.tools.get("herald");
		const ctl = host.tools.get("herald_ctl");
		const sig = new AbortController().signal;

		// Turn 1: fresh clone write
		const r1 = await herald.execute(
			"t1",
			{ tasks: [{ name: "coder", mode: "write", isolation: "clone", task: "rename file" }] },
			sig,
			undefined,
			host.ctx,
		);
		expect(r1.isError).toBeUndefined();

		// Concurrent edit in origin repo (`top = 100`) between Turn 1 and Turn 2!
		writeFileSync(path.join(repo, "src", "shared.ts"), "export const top = 100;\n\n\n\nexport const bottom = 2;\n");

		// Turn 2: explicit resume on clone worker
		const r2 = await herald.execute(
			"t2",
			{ tasks: [{ resume: "coder", task: "edit renamed file and shared.ts" }] },
			sig,
			undefined,
			host.ctx,
		);
		expect(r2.isError).toBeUndefined();
		const r2Paths = r2.structuredContent.runs[0].changedFiles.map((f: any) => `${f.status}:${f.path}`).sort();
		expect(r2Paths).toEqual(["added:src/new.ts", "deleted:src/old.ts", "modified:src/shared.ts"]);

		// Apply after resume merges BOTH Turn 1 commit (rename) AND Turn 2 edits cleanly onto concurrent main edit!
		const applied = await ctl.execute("apply-coder", { action: "apply", target: "coder" }, sig, undefined, host.ctx);
		expect(applied.isError).toBeUndefined();
		expect(existsSync(path.join(repo, "src", "old.ts"))).toBe(false);
		expect(readFileSync(path.join(repo, "src", "new.ts"), "utf8")).toContain("line6-turn2");
		expect(readFileSync(path.join(repo, "src", "shared.ts"), "utf8")).toContain("top = 100");
		expect(readFileSync(path.join(repo, "src", "shared.ts"), "utf8")).toContain("bottom = 200");

		// Spotless jj log: zero leaked probe or worker commits in `all()`!
		const allCommits = sh(
			"jj",
			["--ignore-working-copy", "log", "--no-graph", "-r", "all()", "-T", 'description.first_line() ++ "\\n"'],
			repo,
		);
		expect(allCommits).not.toContain("turn1-rename");
		expect(allCommits).not.toContain("herald-apply-probe");

		// Revert restores `src/old.ts`, removes `src/new.ts`, and preserves concurrent `top = 100`!
		const reverted = await ctl.execute("rev-coder", { action: "revert", target: "coder" }, sig, undefined, host.ctx);
		expect(reverted.isError).toBeUndefined();
		expect(existsSync(path.join(repo, "src", "old.ts"))).toBe(true);
		expect(existsSync(path.join(repo, "src", "new.ts"))).toBe(false);
		expect(readFileSync(path.join(repo, "src", "shared.ts"), "utf8")).toContain("top = 100");
		expect(readFileSync(path.join(repo, "src", "shared.ts"), "utf8")).toContain("bottom = 2;");
	});

	test("[P1-3 & P1-5] enforces write scope across codemode and default apply, and keeps plain non-VCS directories zero-touch", async () => {
		const root = makeTmp("herald-reg-p1-");
		const cfgPath = path.join(root, "config.json");
		writeFileSync(cfgPath, JSON.stringify({ mode: "auto", maxConcurrent: 4 }));

		// 1. Child blocks codemode write/bash when scope is active
		const childWs = path.join(root, "child-ws");
		mkdirSync(path.join(childWs, "src", "allowed"), { recursive: true });
		const childHost = createMockHost(childWs);
		registerChildReporter(childHost.pi, path.join(root, "child-run", "result.json"), {
			mode: "write",
			workspaceDir: childWs,
			scope: ["src/allowed"],
		});
		await childHost.emit("session_start");
		const blockedCm = await childHost.emit("tool_call", {
			toolName: "codemode",
			input: { code: 'await tools.write({ path: "src/secret.ts", content: "x" })' },
		});
		expect(blockedCm[0]?.block).toBe(true);

		// 2. Clone worker that sneaks an out-of-scope write via bash has it flagged & excluded from default apply
		const repo = path.join(root, "repo");
		mkdirSync(path.join(repo, "src", "allowed"), { recursive: true });
		mkdirSync(path.join(repo, "src", "other"), { recursive: true });
		sh("git", ["init", "-q"], repo);
		writeFileSync(path.join(repo, "src", "allowed", "ok.ts"), "export const ok = 1;\n");
		writeFileSync(path.join(repo, "src", "other", "untouched.ts"), "export const keep = 1;\n");
		sh("git", ["add", "."], repo);
		sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], repo);

		const repoHost = createMockHost(repo);
		await registerParent(repoHost.pi, cfgPath, path.join(root, "runs-repo"), async (spec) => {
			writeFileSync(path.join(spec.workspaceDir, "src", "allowed", "ok.ts"), "export const ok = 2;\n");
			// Out-of-scope mutation via shell
			writeFileSync(path.join(spec.workspaceDir, "src", "other", "untouched.ts"), "export const keep = 999;\n");
			return stubDetails(spec);
		});
		await repoHost.emit("session_start");
		const sig = new AbortController().signal;

		const scopedRes = await repoHost.tools.get("herald").execute(
			"sc-1",
			{
				tasks: [
					{
						name: "scoped-writer",
						mode: "write",
						isolation: "clone",
						scope: ["src/allowed"],
						task: "edit allowed only",
					},
				],
			},
			sig,
			undefined,
			repoHost.ctx,
		);
		const receipt = scopedRes.structuredContent.runs[0];
		expect(receipt.changedFiles.map((f: any) => f.path)).toEqual(["src/allowed/ok.ts"]);
		expect(receipt.warnings.some((w: string) => w.includes("Out-of-scope"))).toBe(true);

		await repoHost.tools
			.get("herald_ctl")
			.execute("sc-apply", { action: "apply", target: "scoped-writer" }, sig, undefined, repoHost.ctx);
		expect(readFileSync(path.join(repo, "src", "allowed", "ok.ts"), "utf8")).toBe("export const ok = 2;\n");
		expect(readFileSync(path.join(repo, "src", "other", "untouched.ts"), "utf8")).toBe("export const keep = 1;\n");

		// 3. Plain non-VCS directory: `exec` and `clone` write ZERO .git or .jj into origin directory!
		const plainDir = path.join(root, "plain-notes");
		mkdirSync(plainDir, { recursive: true });
		writeFileSync(path.join(plainDir, "todo.md"), "lineA\n\n\n\nlineB\n");

		const plainHost = createMockHost(plainDir);
		await registerParent(plainHost.pi, cfgPath, path.join(root, "runs-plain"), async (spec) => {
			if (spec.mode === "exec") {
				writeFileSync(path.join(spec.workspaceDir, "scratch.tmp"), "ephemeral\n");
			} else {
				writeFileSync(path.join(spec.workspaceDir, "todo.md"), "lineA\n\n\n\nlineB-updated\n");
			}
			return stubDetails(spec);
		});
		await plainHost.emit("session_start");

		await plainHost.tools
			.get("herald")
			.execute(
				"pl-exec",
				{ tasks: [{ name: "probe", mode: "exec", task: "probe plain" }] },
				sig,
				undefined,
				plainHost.ctx,
			);
		expect(existsSync(path.join(plainDir, ".git"))).toBe(false);
		expect(existsSync(path.join(plainDir, ".jj"))).toBe(false);
		expect(existsSync(path.join(plainDir, "scratch.tmp"))).toBe(false);

		await plainHost.tools
			.get("herald")
			.execute(
				"pl-write",
				{ tasks: [{ name: "drafter", mode: "write", isolation: "clone", task: "edit plain" }] },
				sig,
				undefined,
				plainHost.ctx,
			);
		expect(existsSync(path.join(plainDir, ".git"))).toBe(false);
		expect(existsSync(path.join(plainDir, ".jj"))).toBe(false);

		// Concurrent edit on lineA in plainDir before 3-way apply!
		writeFileSync(path.join(plainDir, "todo.md"), "lineA-concurrent\n\n\n\nlineB\n");
		const plApply = await plainHost.tools
			.get("herald_ctl")
			.execute("pl-apply", { action: "apply", target: "drafter" }, sig, undefined, plainHost.ctx);
		expect(plApply.isError).toBeUndefined();
		expect(existsSync(path.join(plainDir, ".git"))).toBe(false);
		expect(existsSync(path.join(plainDir, ".jj"))).toBe(false);
		expect(readFileSync(path.join(plainDir, "todo.md"), "utf8")).toBe("lineA-concurrent\n\n\n\nlineB-updated\n");
	});

	test("[P2-6 & P2-7] shared mode tracks all repos in umbrella + isolates touchedFiles from host edits, and PeerMailbox handles out-of-order same-ms posts", async () => {
		const root = makeTmp("herald-reg-p2-");
		const umbrella = path.join(root, "umbrella");
		const repoA = path.join(umbrella, "svc-a");
		const repoB = path.join(umbrella, "svc-b");
		const cfgPath = path.join(root, "config.json");
		mkdirSync(repoA, { recursive: true });
		mkdirSync(repoB, { recursive: true });
		writeFileSync(cfgPath, JSON.stringify({ mode: "auto", maxConcurrent: 4 }));

		for (const [r, fn] of [
			[repoA, "a.ts"],
			[repoB, "b.ts"],
		] as const) {
			sh("git", ["init", "-q"], r);
			writeFileSync(path.join(r, fn), "v1\n");
			writeFileSync(path.join(r, "human.ts"), "human-v1\n");
			sh("git", ["add", "."], r);
			sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], r);
		}

		const host = createMockHost(umbrella);
		await registerParent(host.pi, cfgPath, path.join(root, "runs"), async (spec) => {
			// Worker edits svc-a/a.ts and svc-b/b.ts via write tool (`touchedFiles` reported, `ranMutatingBash: false`),
			// while the human concurrently edits `svc-a/human.ts`!
			writeFileSync(path.join(repoA, "a.ts"), "v2\n");
			writeFileSync(path.join(repoB, "b.ts"), "v2\n");
			writeFileSync(path.join(repoA, "human.ts"), "human-concurrent\n");
			return stubDetails(spec, {
				touchedFiles: ["svc-a/a.ts", "svc-b/b.ts"],
				ranMutatingBash: false,
			});
		});
		await host.emit("session_start");
		const sig = new AbortController().signal;

		const res = await host.tools
			.get("herald")
			.execute(
				"u-shared",
				{ tasks: [{ name: "multi-writer", mode: "write", isolation: "shared", task: "update svc-a and svc-b" }] },
				sig,
				undefined,
				host.ctx,
			);
		const changed = res.structuredContent.runs[0].changedFiles.map((f: any) => f.path).sort();
		// Both repos tracked AND `svc-a/human.ts` was NOT falsely attributed to the worker!
		expect(changed).toEqual(["svc-a/a.ts", "svc-b/b.ts"]);

		// Reverting `multi-writer` reverts BOTH svc-a/a.ts and svc-b/b.ts while preserving `svc-a/human.ts`!
		const rev = await host.tools
			.get("herald_ctl")
			.execute("u-rev", { action: "revert", target: "multi-writer" }, sig, undefined, host.ctx);
		expect(rev.isError).toBeUndefined();
		expect(readFileSync(path.join(repoA, "a.ts"), "utf8")).toBe("v1\n");
		expect(readFileSync(path.join(repoB, "b.ts"), "utf8")).toBe("v1\n");
		expect(readFileSync(path.join(repoA, "human.ts"), "utf8")).toBe("human-concurrent\n");

		// PeerMailbox out-of-order / same-ms filename insertion test
		const peerSessionDir = path.join(root, "peer-sess");
		const mailbox = new PeerMailbox(peerSessionDir);
		const first = mailbox.post({
			peerGroup: "g1",
			fromAgentId: "a1",
			fromName: "w1",
			fromRunId: "r1",
			toName: "w2",
			body: "later-sorted-first-read",
		});
		expect(mailbox.readInbox("g1", "w2").messages.map((m) => m.id)).toEqual([first.id]);

		// Simulate a concurrent same-ms / clock-skewed message whose filename sorts BEFORE `first`!
		const msgDir = path.join(peerSessionDir, "peers", "g1", "messages");
		writeFileSync(
			path.join(msgDir, "000000000000001-000000000000.json"),
			JSON.stringify({
				id: "m:000000000000000000000001",
				peerGroup: "g1",
				fromAgentId: "a3",
				fromName: "w3",
				fromRunId: "r3",
				toName: "w2",
				body: "sorted-earlier-arrived-late",
				createdAt: 1,
			}),
		);
		expect(mailbox.unreadCount("g1", "w2")).toBe(1);
		const secondRead = mailbox.readInbox("g1", "w2");
		expect(secondRead.messages.map((m) => m.body)).toEqual(["sorted-earlier-arrived-late"]);
		expect(mailbox.unreadCount("g1", "w2")).toBe(0);
	});
});
