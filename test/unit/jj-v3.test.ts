import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
	applyCloneSandbox,
	captureRepoCommitId,
	cleanCloneSandbox,
	inspectCloneSandbox,
	inspectSharedDiff,
	prepareCloneSandbox,
	revertRunChanges,
	sweepExpiredSandboxes,
} from "../../src/jj.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
	const dir = mkdtempSync(path.join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function sh(cmd: string, args: string[], cwd: string): string {
	return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("JjDriver (src/jj.ts)", () => {
	test("auto-colocates pure git repo invisibly, captures dirty + untracked, mounts monorepo node_modules, copies .env/.worktreeinclude, and cleans spotlessly", async () => {
		const root = createTempDir("herald-jj-unit-");
		const repo = path.join(root, "repo");
		const runDir = path.join(root, "runs", "run-001");
		mkdirSync(path.join(repo, "web", "node_modules", "vitest"), { recursive: true });
		mkdirSync(path.join(repo, "src"), { recursive: true });

		sh("git", ["init", "-q"], repo);
		writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n.env*\nlocal.secret\n");
		writeFileSync(path.join(repo, ".worktreeinclude"), "local.secret\n");
		writeFileSync(path.join(repo, "src", "lib.rs"), "pub fn a() -> i32 { 1 }\n\npub fn b() -> i32 { 2 }\n");
		sh("git", ["add", "."], repo);
		sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], repo);

		// Ignored files & dependency dirs
		writeFileSync(path.join(repo, "web", "node_modules", "vitest", "index.js"), "module.exports = 'ok';\n");
		writeFileSync(path.join(repo, ".env"), "API_TOKEN=secret\n");
		writeFileSync(path.join(repo, "local.secret"), "LOCAL_ONLY=1\n");

		// Uncommitted dirty modification + untracked source file in origin
		writeFileSync(
			path.join(repo, "src", "lib.rs"),
			"// dirty header\npub fn a() -> i32 { 1 }\n\npub fn b() -> i32 { 2 }\n",
		);
		writeFileSync(path.join(repo, "src", "helper.rs"), "pub fn h() -> i32 { 9 }\n");

		const sb = await prepareCloneSandbox({
			runId: "run-001-aaaa",
			runDir,
			cwd: repo,
		});

		// Silent colocation did not pollute git untracked status with .jj
		const gitPorcelain = sh("git", ["status", "--porcelain"], repo);
		expect(gitPorcelain.includes(".jj")).toBe(false);

		// Sandbox inherited dirty edit, untracked source file, nested monorepo node_modules symlink, and copied .env + .worktreeinclude
		expect(readFileSync(path.join(sb.sandboxRoot, "src", "lib.rs"), "utf8").startsWith("// dirty header")).toBe(true);
		expect(existsSync(path.join(sb.sandboxRoot, "src", "helper.rs"))).toBe(true);
		expect(lstatSync(path.join(sb.sandboxRoot, "web", "node_modules")).isSymbolicLink()).toBe(true);
		expect(lstatSync(path.join(sb.sandboxRoot, ".env")).isSymbolicLink()).toBe(false);
		expect(readFileSync(path.join(sb.sandboxRoot, "local.secret"), "utf8")).toBe("LOCAL_ONLY=1\n");

		// Concurrent edit in origin while worker edits sandbox (must not make sandbox stale!)
		writeFileSync(
			path.join(repo, "src", "lib.rs"),
			"// dirty header\npub fn a() -> i32 { 100 }\n\npub fn b() -> i32 { 2 }\n",
		);
		writeFileSync(
			path.join(sb.sandboxRoot, "src", "lib.rs"),
			"// dirty header\npub fn a() -> i32 { 1 }\n\npub fn b() -> i32 { 200 }\n",
		);

		const inspected = await inspectCloneSandbox(runDir);
		expect(inspected.changedFiles).toEqual([{ path: "src/lib.rs", status: "modified" }]);
		expect(inspected.diffText.includes("+pub fn b() -> i32 { 200 }")).toBe(true);

		const applied = await applyCloneSandbox(runDir);
		expect(applied.ok).toBe(true);
		expect(applied.conflicts).toEqual([]);

		// 3-way merge kept both origin's 100 and worker's 200!
		const mergedText = readFileSync(path.join(repo, "src", "lib.rs"), "utf8");
		expect(mergedText.includes("100")).toBe(true);
		expect(mergedText.includes("200")).toBe(true);

		// Auto-cleaned sandbox: symlink target in host node_modules is untouched, 0 dangling jj/git worktrees!
		expect(existsSync(path.join(repo, "web", "node_modules", "vitest", "index.js"))).toBe(true);
		expect(existsSync(sb.sandboxRoot)).toBe(false);
		expect(sh("jj", ["workspace", "list"], repo).split("\n").length).toBe(1);
		expect(sh("git", ["worktree", "list"], repo).split("\n").length).toBe(1);

		// Selective revert restores src/lib.rs back to pre-apply state (100 kept, 200 undone) while preserving another concurrent file!
		writeFileSync(path.join(repo, "src", "other_concurrent.rs"), "pub const KEEP: bool = true;\n");
		await revertRunChanges(applied.revertToken!);
		const afterRevert = readFileSync(path.join(repo, "src", "lib.rs"), "utf8");
		expect(afterRevert.includes("100")).toBe(true);
		expect(afterRevert.includes("200")).toBe(false);
		expect(existsSync(path.join(repo, "src", "other_concurrent.rs"))).toBe(true);
	});

	test("ignores CACHEDIR.TAG build directories and node_modules even when repo has no .gitignore", async () => {
		const root = createTempDir("herald-jj-cachedir-");
		const plain = path.join(root, "plain-rust");
		mkdirSync(path.join(plain, "src"), { recursive: true });
		writeFileSync(path.join(plain, "src", "main.rs"), "fn main() {}\n");

		const baseCid = await captureRepoCommitId(plain);

		// Simulate build dropping target/CACHEDIR.TAG + binary and __pycache__ without .gitignore
		mkdirSync(path.join(plain, "target", "debug"), { recursive: true });
		writeFileSync(path.join(plain, "target", "CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n");
		writeFileSync(path.join(plain, "target", "debug", "app"), "binary-bytes");
		mkdirSync(path.join(plain, "py", "__pycache__"), { recursive: true });
		writeFileSync(path.join(plain, "py", "__pycache__", "mod.pyc"), "pyc");
		writeFileSync(path.join(plain, "src", "main.rs"), 'fn main() { println!("hi"); }\n');

		const diff = await inspectSharedDiff(plain, baseCid);
		expect(diff.changedFiles).toEqual([{ path: "src/main.rs", status: "modified" }]);
	});

	test("detects conflicts via zero-touch preflight and supports umbrella loose docs + child repo + TTL sweep", async () => {
		const root = createTempDir("herald-jj-umbrella-");
		const umbrella = path.join(root, "inai-mono");
		const childRepo = path.join(umbrella, "inai");
		mkdirSync(path.join(childRepo, "src"), { recursive: true });
		mkdirSync(path.join(umbrella, ".scratch", "nested", ".git"), { recursive: true });
		writeFileSync(path.join(umbrella, "AGENTS.md"), "# Top Rule\n\nBody\n");

		sh("git", ["init", "-q"], childRepo);
		writeFileSync(path.join(childRepo, "src", "core.rs"), "pub const V: i32 = 1;\n");
		sh("git", ["add", "."], childRepo);
		sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], childRepo);

		const runDir = path.join(root, "herald-runs", "sess-1", "runs", "run-u1");
		const sb = await prepareCloneSandbox({
			runId: "run-u1",
			runDir,
			cwd: umbrella,
			scope: ["inai"],
		});

		expect(existsSync(path.join(sb.sandboxRoot, "AGENTS.md"))).toBe(true);
		expect(existsSync(path.join(sb.sandboxRoot, "inai", "src", "core.rs"))).toBe(true);

		// Create overlapping conflict in childRepo
		writeFileSync(path.join(childRepo, "src", "core.rs"), "pub const V: i32 = 100;\n");
		writeFileSync(path.join(sb.sandboxRoot, "inai", "src", "core.rs"), "pub const V: i32 = 200;\n");

		const aborted = await applyCloneSandbox(runDir);
		expect(aborted.ok).toBe(false);
		expect(aborted.conflicts).toEqual(["inai/src/core.rs"]);
		// Destination untouched on default conflict abort
		expect(readFileSync(path.join(childRepo, "src", "core.rs"), "utf8")).toBe("pub const V: i32 = 100;\n");

		// Materialize diff3 conflict markers when allowConflicts: true
		const materialized = await applyCloneSandbox(runDir, { allowConflicts: true });
		expect(materialized.ok).toBe(false);
		expect(materialized.appliedFiles).toContain("inai/src/core.rs");
		expect(readFileSync(path.join(childRepo, "src", "core.rs"), "utf8").includes("<<<<<<<")).toBe(true);

		// TTL sweep cleans remaining inactive sandbox
		const swept = await sweepExpiredSandboxes(path.join(root, "herald-runs"), { forceAllInactive: true });
		expect(swept.cleanedCount).toBe(1);
		expect(existsSync(sb.sandboxRoot)).toBe(false);
		await cleanCloneSandbox(runDir);
	});
});
