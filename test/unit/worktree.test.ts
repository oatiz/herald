import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { loadHeraldConfig } from "../../src/config.ts";
import type { CoreLaunch, Executor } from "../../src/core.ts";
import { HeraldManager } from "../../src/manager.ts";
import { acquireLease, restoreBatch } from "../../src/storage.ts";
import { UnconfirmedExit } from "../../src/types.ts";
import {
	applyAgentWorkspace,
	childWorktreeEnv,
	createBaseSnapshotCache,
	discardAgentWorkspace,
	discoverWorkspaceTargets,
	prepareAgentWorkspace,
	readAgentWorkspaceDiff,
	readWorkspaceRecord,
	settleAgentWorkspace,
} from "../../src/worktree.ts";
import { blocked, details, gate, writeSession } from "../fixtures/manager.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return realpath(dir);
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
});

function git(cwd: string, args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: { ...process.env, ...childWorktreeEnv() },
	}).trim();
}

function jj(cwd: string, args: string[]): string {
	return execFileSync("jj", args, {
		cwd,
		encoding: "utf8",
		env: { ...process.env, ...childWorktreeEnv() },
	}).trim();
}

async function initGitRepo(dir: string, files: Record<string, string> = { "README.md": "hello\n" }): Promise<void> {
	await mkdir(dir, { recursive: true });
	git(dir, ["init", "-q"]);
	git(dir, ["config", "user.name", "Test User"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	for (const [relPath, content] of Object.entries(files)) {
		const full = join(dir, relPath);
		await mkdir(join(full, ".."), { recursive: true });
		await writeFile(full, content, "utf8");
	}
	git(dir, ["add", "-A"]);
	git(dir, ["commit", "-q", "-m", "initial"]);
}

async function writeTempConfig(content: unknown): Promise<string> {
	const dir = await makeTempDir("herald-wt-cfg-");
	const filePath = join(dir, "config.json");
	await writeFile(filePath, JSON.stringify(content), "utf8");
	return filePath;
}

// ---------------------------------------------------------------------------
// 1. Config validation tests
// ---------------------------------------------------------------------------

test("loadHeraldConfig validates worktree config and omits worktree key when unconfigured", async () => {
	const plainPath = await writeTempConfig({ mode: "auto" });
	const plainCfg = await loadHeraldConfig(plainPath);
	assert.equal("worktree" in plainCfg, false);

	const validPath = await writeTempConfig({
		worktree: {
			backend: "jj",
			autoInitJj: true,
			copyFiles: [".env", "config/local.json"],
			symlinkDirs: ["node_modules", ".venv"],
			setup: "echo ready",
			setupTimeoutSec: 30,
			maxAutoRepos: 12,
		},
	});
	const validCfg = await loadHeraldConfig(validPath);
	assert.deepEqual(validCfg.worktree, {
		backend: "jj",
		autoInitJj: true,
		copyFiles: [".env", "config/local.json"],
		symlinkDirs: ["node_modules", ".venv"],
		setup: "echo ready",
		setupTimeoutSec: 30,
		maxAutoRepos: 12,
	});

	for (const badWorktree of [
		{ backend: "hg" },
		{ autoInitJj: "yes" },
		{ copyFiles: ["../secret.env"] },
		{ copyFiles: ["/etc/passwd"] },
		{ copyFiles: ["a\0b"] },
		{ copyFiles: ["   "] },
		{ symlinkDirs: ["a/../../b"] },
		{ symlinkDirs: ["/tmp/node_modules"] },
		{ setup: "   " },
		{ setupTimeoutSec: 0 },
		{ setupTimeoutSec: 3601 },
		{ setupTimeoutSec: 1.5 },
		{ maxAutoRepos: 0 },
		{ maxAutoRepos: 65 },
		{ unknownKey: true },
	]) {
		await assert.rejects(loadHeraldConfig(await writeTempConfig({ worktree: badWorktree })), /Invalid Herald config/);
	}
});

// ---------------------------------------------------------------------------
// 2. Pure git single-repo lifecycle (dirty base + 3-way merge + cleanup)
// ---------------------------------------------------------------------------

test("git single-repo lifecycle inherits dirty state, 3-way merges with concurrent main edits, and cleans up", async () => {
	const root = await makeTempDir("herald-git-single-");
	const repoDir = join(root, "repo");
	const baseDir = join(root, "state");
	const agentDir = join(baseDir, "agents", "agent-git-1");
	const runDir = join(agentDir, "runs", "run-1");

	await initGitRepo(repoDir, {
		"shared.txt": "line1\nline2\nline3\nline4\nline5\nline6\nline7\n",
		"staged.txt": "original\n",
	});

	// Create dirty main state: staged change + unstaged change + untracked file.
	await writeFile(join(repoDir, "staged.txt"), "staged-v2\n", "utf8");
	git(repoDir, ["add", "staged.txt"]);
	await writeFile(join(repoDir, "shared.txt"), "line1\nline2-dirty\nline3\nline4\nline5\nline6\nline7\n", "utf8");
	await writeFile(join(repoDir, "untracked.txt"), "untracked-content\n", "utf8");

	const statusBefore = git(repoDir, ["status", "--porcelain"]);
	const indexBefore = await readFile(join(repoDir, ".git", "index"));

	const record = await prepareAgentWorkspace({
		agentId: "agent-git-1",
		baseDir,
		agentDir,
		runDir,
		cwd: repoDir,
		config: { backend: "git" },
	});

	assert.equal(record.kind, "single-repo");
	assert.equal(record.state, "active");
	assert.equal(record.members[0]?.backend, "git");

	// Main git status and .git/index must be untouched.
	assert.equal(git(repoDir, ["status", "--porcelain"]), statusBefore);
	assert.deepEqual(await readFile(join(repoDir, ".git", "index")), indexBefore);

	// Worker inherited all 3 dirty states.
	assert.equal(await readFile(join(record.workerCwd, "staged.txt"), "utf8"), "staged-v2\n");
	assert.equal(
		await readFile(join(record.workerCwd, "shared.txt"), "utf8"),
		"line1\nline2-dirty\nline3\nline4\nline5\nline6\nline7\n",
	);
	assert.equal(await readFile(join(record.workerCwd, "untracked.txt"), "utf8"), "untracked-content\n");

	// Worker edits bottom of shared.txt and adds worker-new.txt.
	await writeFile(
		join(record.workerCwd, "shared.txt"),
		"line1\nline2-dirty\nline3\nline4\nline5\nline6\nline7-worker\n",
		"utf8",
	);
	await writeFile(join(record.workerCwd, "worker-new.txt"), "created by worker\n", "utf8");

	// Meanwhile, main checkout edits the top of shared.txt!
	await writeFile(join(repoDir, "shared.txt"), "line1-main\nline2-dirty\nline3\nline4\nline5\nline6\nline7\n", "utf8");

	const report = await settleAgentWorkspace(agentDir, runDir);
	assert.ok(report);
	assert.equal(report.state, "ready");
	assert.equal(report.backend, "git");
	assert.ok(report.patchPath);
	assert.deepEqual(
		report.changedFiles.map((f) => ({ path: f.path, status: f.status })).sort((a, b) => a.path.localeCompare(b.path)),
		[
			{ path: "shared.txt", status: "modified" },
			{ path: "worker-new.txt", status: "added" },
		],
	);

	const diffText = await readAgentWorkspaceDiff(agentDir);
	assert.match(diffText, /line7-worker/);
	assert.match(diffText, /worker-new\.txt/);

	const applied = await applyAgentWorkspace(agentDir);
	assert.equal(applied.state, "applied");

	// Main checkout has BOTH main's edit and worker's edit merged cleanly!
	assert.equal(
		await readFile(join(repoDir, "shared.txt"), "utf8"),
		"line1-main\nline2-dirty\nline3\nline4\nline5\nline6\nline7-worker\n",
	);
	assert.equal(await readFile(join(repoDir, "worker-new.txt"), "utf8"), "created by worker\n");
	assert.equal(await readFile(join(repoDir, "staged.txt"), "utf8"), "staged-v2\n");
	assert.equal(await readFile(join(repoDir, "untracked.txt"), "utf8"), "untracked-content\n");

	// Temp worktree directory was removed, archived diff is still readable.
	await assert.rejects(lstat(record.wsRoot));
	assert.match(await readAgentWorkspaceDiff(agentDir), /line7-worker/);
});

// ---------------------------------------------------------------------------
// 3. Conflict preflight test (zero side effects on conflict)
// ---------------------------------------------------------------------------

test("applyAgentWorkspace rejects on conflict without touching main working tree", async () => {
	const root = await makeTempDir("herald-git-conflict-");
	const repoDir = join(root, "repo");
	const baseDir = join(root, "state");
	const agentDir = join(baseDir, "agents", "agent-conflict");
	const runDir = join(agentDir, "runs", "run-1");

	await initGitRepo(repoDir, { "conflict.txt": "alpha\nbeta\ngamma\n" });

	const record = await prepareAgentWorkspace({
		agentId: "agent-conflict",
		baseDir,
		agentDir,
		runDir,
		cwd: repoDir,
		config: { backend: "git" },
	});

	await writeFile(join(record.workerCwd, "conflict.txt"), "alpha\nworker-edit\ngamma\n", "utf8");
	await writeFile(join(repoDir, "conflict.txt"), "alpha\nmain-edit\ngamma\n", "utf8");

	const report = await settleAgentWorkspace(agentDir, runDir);
	assert.equal(report?.state, "ready");

	await assert.rejects(applyAgentWorkspace(agentDir), /conflicts in: conflict\.txt/);
	// Main working tree is 100% untouched.
	assert.equal(await readFile(join(repoDir, "conflict.txt"), "utf8"), "alpha\nmain-edit\ngamma\n");
	assert.equal((await readWorkspaceRecord(agentDir))?.state, "ready");

	await discardAgentWorkspace(agentDir);
	assert.equal((await readWorkspaceRecord(agentDir))?.state, "discarded");
});

// ---------------------------------------------------------------------------
// 4. Symlink safety, copyFiles, setup, and empty diff auto-dispose
// ---------------------------------------------------------------------------

test("copyFiles, gitignored symlinkDirs safety, setup script, and empty-diff auto-dispose", async () => {
	const root = await makeTempDir("herald-symlink-");
	const repoDir = join(root, "repo");
	const baseDir = join(root, "state");

	await initGitRepo(repoDir, {
		".gitignore": "node_modules/\n.env\n",
		"index.ts": "export const x = 1;\n",
	});
	await writeFile(join(repoDir, ".env"), "SECRET=123\n", "utf8");
	await mkdir(join(repoDir, "node_modules", "pkg"), { recursive: true });
	await writeFile(join(repoDir, "node_modules", "pkg", "real.txt"), "do-not-delete\n", "utf8");
	await mkdir(join(repoDir, "tracked-dir"), { recursive: true });
	await writeFile(join(repoDir, "tracked-dir", "a.txt"), "tracked\n", "utf8");

	// Non-gitignored symlinkDirs must be rejected.
	const badAgentDir = join(baseDir, "agents", "agent-bad-link");
	await assert.rejects(
		prepareAgentWorkspace({
			agentId: "agent-bad-link",
			baseDir,
			agentDir: badAgentDir,
			cwd: repoDir,
			config: { backend: "git", symlinkDirs: ["tracked-dir"] },
		}),
		/not ignored by Git/,
	);

	// Failing setup cleans up wsRoot and reports log tail.
	const failSetupDir = join(baseDir, "agents", "agent-fail-setup");
	const failRunDir = join(failSetupDir, "runs", "run-1");
	await assert.rejects(
		prepareAgentWorkspace({
			agentId: "agent-fail-setup",
			baseDir,
			agentDir: failSetupDir,
			runDir: failRunDir,
			cwd: repoDir,
			config: { backend: "git", setup: "echo setup-boom >&2; exit 42" },
		}),
		/setup-boom/,
	);
	await assert.rejects(lstat(join(baseDir, "workspaces", "agent-fail-setup")));

	// Valid copyFiles + symlinkDirs + setup, then discardAgentWorkspace must NOT delete real node_modules contents!
	const goodAgentDir = join(baseDir, "agents", "agent-good-link");
	const goodRunDir = join(goodAgentDir, "runs", "run-1");
	const record = await prepareAgentWorkspace({
		agentId: "agent-good-link",
		baseDir,
		agentDir: goodAgentDir,
		runDir: goodRunDir,
		cwd: repoDir,
		config: {
			backend: "git",
			symlinkDirs: ["node_modules"],
			setup: "echo setup-ok",
		},
	});

	assert.equal(await readFile(join(record.workerCwd, ".env"), "utf8"), "SECRET=123\n");
	const linkStat = await lstat(join(record.workerCwd, "node_modules"));
	assert.equal(linkStat.isSymbolicLink(), true);
	assert.equal((await readFile(join(goodRunDir, "setup.log"), "utf8")).trim(), "setup-ok");

	await discardAgentWorkspace(goodAgentDir);
	// Real node_modules in origin repo must be completely intact!
	assert.equal(await readFile(join(repoDir, "node_modules", "pkg", "real.txt"), "utf8"), "do-not-delete\n");

	// Empty diff run auto-disposes to state: "empty".
	const emptyAgentDir = join(baseDir, "agents", "agent-empty");
	const emptyRunDir = join(emptyAgentDir, "runs", "run-1");
	const emptyRecord = await prepareAgentWorkspace({
		agentId: "agent-empty",
		baseDir,
		agentDir: emptyAgentDir,
		runDir: emptyRunDir,
		cwd: repoDir,
		config: { backend: "git", symlinkDirs: ["node_modules"] },
	});
	const emptyReport = await settleAgentWorkspace(emptyAgentDir, emptyRunDir);
	assert.equal(emptyReport?.state, "empty");
	assert.equal(emptyReport?.changedFiles.length, 0);
	await assert.rejects(lstat(emptyRecord.wsRoot));
	assert.equal(await readFile(join(repoDir, "node_modules", "pkg", "real.txt"), "utf8"), "do-not-delete\n");
});

// ---------------------------------------------------------------------------
// 5. jj colocated lifecycle & autoInitJj gates
// ---------------------------------------------------------------------------

test("jj colocated lifecycle handles dirty @, concurrent main edits without staleness, and 3-way apply", async () => {
	const root = await makeTempDir("herald-jj-colocated-");
	const repoDir = join(root, "repo");
	const baseDir = join(root, "state");
	const agentDir = join(baseDir, "agents", "agent-jj-1");
	const runDir = join(agentDir, "runs", "run-1");

	await initGitRepo(repoDir, {
		"doc.txt": "top\nmid1\nmid2\nmid3\nmid4\nbottom\n",
	});
	jj(repoDir, ["git", "init", "--colocate", "--config", 'user.name="Test"', "--config", 'user.email="t@e.com"']);

	// Dirty primary @ before spawning worker.
	await writeFile(join(repoDir, "doc.txt"), "top\nmid1-dirty\nmid2\nmid3\nmid4\nbottom\n", "utf8");

	const cache = createBaseSnapshotCache();
	const record1 = await prepareAgentWorkspace({
		agentId: "agent-jj-1",
		baseDir,
		agentDir,
		runDir,
		cwd: repoDir,
		config: { backend: "auto" },
		baseSnapshotCache: cache,
	});
	assert.equal(record1.members[0]?.backend, "jj");

	// Second agent in same batch shares exact same baseCommitId.
	const agentDir2 = join(baseDir, "agents", "agent-jj-2");
	const record2 = await prepareAgentWorkspace({
		agentId: "agent-jj-2",
		baseDir,
		agentDir: agentDir2,
		cwd: repoDir,
		config: { backend: "auto" },
		baseSnapshotCache: cache,
	});
	assert.equal(record2.members[0]?.baseCommitId, record1.members[0]?.baseCommitId);

	// Edit in main AND edit in worker simultaneously.
	await writeFile(join(repoDir, "doc.txt"), "top-main\nmid1-dirty\nmid2\nmid3\nmid4\nbottom\n", "utf8");
	jj(repoDir, [
		"-R",
		repoDir,
		"--config",
		'user.name="Test"',
		"--config",
		'user.email="t@e.com"',
		"status",
		"--no-pager",
	]);

	await writeFile(join(record1.workerCwd, "doc.txt"), "top\nmid1-dirty\nmid2\nmid3\nmid4\nbottom-worker\n", "utf8");
	// Verify worker workspace is NOT stale!
	const workerStatus = jj(record1.workerCwd, [
		"-R",
		record1.workerCwd,
		"--config",
		'user.name="Test"',
		"--config",
		'user.email="t@e.com"',
		"status",
		"--no-pager",
	]);
	assert.doesNotMatch(workerStatus, /stale/i);

	const report = await settleAgentWorkspace(agentDir, runDir);
	assert.equal(report?.state, "ready");
	assert.equal(report?.backend, "jj");

	const applied = await applyAgentWorkspace(agentDir);
	assert.equal(applied.state, "applied");
	assert.equal(
		await readFile(join(repoDir, "doc.txt"), "utf8"),
		"top-main\nmid1-dirty\nmid2\nmid3\nmid4\nbottom-worker\n",
	);

	// Discard second agent and verify jj log stays clean.
	await discardAgentWorkspace(agentDir2);
	const logOut = jj(repoDir, ["-R", repoDir, "log", "--no-graph", "-T", 'change_id.short() ++ "\\n"']);
	const lines = logOut.trim().split("\n").filter(Boolean);
	// Should only have @, initial commit, and root commit (3 revisions), no leaked herald revisions.
	assert.equal(lines.length, 3);
});

test("jj autoInitJj gates: auto-inits plain git repo, falls back on submodules/LFS/linked-worktree, rejects MERGE_HEAD", async () => {
	const root = await makeTempDir("herald-jj-gates-");
	const baseDir = join(root, "state");

	// 1. Plain git repo with backend: "jj" auto-inits colocated jj and creates marker.
	const plainRepo = join(root, "plain");
	await initGitRepo(plainRepo, { "a.txt": "one\n" });
	const headBefore = git(plainRepo, ["rev-parse", "HEAD"]);
	const plainAgentDir = join(baseDir, "agents", "auto-init");
	const plainRec = await prepareAgentWorkspace({
		agentId: "auto-init",
		baseDir,
		agentDir: plainAgentDir,
		cwd: plainRepo,
		config: { backend: "jj" },
	});
	assert.equal(plainRec.members[0]?.backend, "jj");
	assert.deepEqual(plainRec.autoInitializedJj, [plainRepo]);
	assert.ok(await lstat(join(plainRepo, ".jj", "herald-auto-init")));
	assert.equal(git(plainRepo, ["rev-parse", "HEAD"]), headBefore);
	await discardAgentWorkspace(plainAgentDir);

	// 2. Submodules (.gitmodules) -> falls back to "git", does NOT run jj git init.
	const subRepo = join(root, "sub");
	await initGitRepo(subRepo, { ".gitmodules": '[submodule "x"]\n\tpath = x\n\turl = https://example.com/x.git\n' });
	const subAgentDir = join(baseDir, "agents", "sub-agent");
	const subRec = await prepareAgentWorkspace({
		agentId: "sub-agent",
		baseDir,
		agentDir: subAgentDir,
		cwd: subRepo,
		config: { backend: "jj" },
	});
	assert.equal(subRec.members[0]?.backend, "git");
	await assert.rejects(lstat(join(subRepo, ".jj")));
	await discardAgentWorkspace(subAgentDir);

	// 3. Git LFS (.gitattributes with filter=lfs) -> falls back to "git".
	const lfsRepo = join(root, "lfs");
	await initGitRepo(lfsRepo, { ".gitattributes": "*.bin filter=lfs diff=lfs merge=lfs -text\n" });
	const lfsAgentDir = join(baseDir, "agents", "lfs-agent");
	const lfsRec = await prepareAgentWorkspace({
		agentId: "lfs-agent",
		baseDir,
		agentDir: lfsAgentDir,
		cwd: lfsRepo,
		config: { backend: "jj" },
	});
	assert.equal(lfsRec.members[0]?.backend, "git");
	await assert.rejects(lstat(join(lfsRepo, ".jj")));
	await discardAgentWorkspace(lfsAgentDir);

	// 4. Linked Git worktree -> falls back to "git", does NOT run jj git init.
	const mainRepo = join(root, "main-for-wt");
	const linkedWt = join(root, "linked-wt");
	await initGitRepo(mainRepo, { "a.txt": "hello\n" });
	git(mainRepo, ["worktree", "add", "--detach", linkedWt, "HEAD"]);
	const linkedAgentDir = join(baseDir, "agents", "linked-agent");
	const linkedRec = await prepareAgentWorkspace({
		agentId: "linked-agent",
		baseDir,
		agentDir: linkedAgentDir,
		cwd: linkedWt,
		config: { backend: "jj" },
	});
	assert.equal(linkedRec.members[0]?.backend, "git");
	await assert.rejects(lstat(join(linkedWt, ".jj")));
	await discardAgentWorkspace(linkedAgentDir);

	// 5. Mid-operation Git state (MERGE_HEAD) -> rejected for both git and jj.
	const mergeRepo = join(root, "merge-in-progress");
	await initGitRepo(mergeRepo, { "a.txt": "hello\n" });
	await writeFile(join(mergeRepo, ".git", "MERGE_HEAD"), `${git(mergeRepo, ["rev-parse", "HEAD"])}\n`, "utf8");
	await assert.rejects(
		prepareAgentWorkspace({
			agentId: "merge-git",
			baseDir,
			agentDir: join(baseDir, "agents", "merge-git"),
			cwd: mergeRepo,
			config: { backend: "git" },
		}),
		/MERGE_HEAD/,
	);
	await assert.rejects(
		prepareAgentWorkspace({
			agentId: "merge-jj",
			baseDir,
			agentDir: join(baseDir, "agents", "merge-jj"),
			cwd: mergeRepo,
			config: { backend: "jj" },
		}),
		/MERGE_HEAD/,
	);
});

// ---------------------------------------------------------------------------
// 6. Multi-repo plain-folder umbrella lifecycle
// ---------------------------------------------------------------------------

test("multi-repo umbrella isolates loose files and enforces two-phase all-or-nothing apply across repos", async () => {
	const root = await makeTempDir("herald-umbrella-");
	const umbrella = join(root, "workspace");
	const baseDir = join(root, "state");
	const agentDir = join(baseDir, "agents", "agent-multi");
	const runDir = join(agentDir, "runs", "run-1");

	await mkdir(umbrella, { recursive: true });
	await writeFile(join(umbrella, "AGENTS.md"), "# Umbrella Rules\n", "utf8");
	await initGitRepo(join(umbrella, "pkg-a"), { "a.txt": "a-base\n" });
	await initGitRepo(join(umbrella, "pkg-b"), { "b.txt": "b-base\n" });
	await initGitRepo(join(umbrella, "pkg-c"), { "c.txt": "c-base\n" });

	const discovered = await discoverWorkspaceTargets(umbrella, undefined, ["pkg-a", "pkg-b"]);
	assert.equal(discovered.kind, "multi-repo");
	assert.deepEqual(
		discovered.members.map((m) => m.relPath),
		["pkg-a", "pkg-b"],
	);

	const record = await prepareAgentWorkspace({
		agentId: "agent-multi",
		baseDir,
		agentDir,
		runDir,
		cwd: umbrella,
		config: { backend: "git" },
		scopePaths: ["pkg-a", "pkg-b"],
	});

	assert.equal(record.kind, "multi-repo");
	assert.equal(record.members.length, 2);

	// Loose AGENTS.md is a CoW copy, NOT a symlink.
	const wsAgentsStat = await lstat(join(record.wsRoot, "AGENTS.md"));
	assert.equal(wsAgentsStat.isSymbolicLink(), false);
	assert.equal(wsAgentsStat.isFile(), true);

	// Worker edits pkg-a, pkg-b, and loose AGENTS.md.
	await writeFile(join(record.wsRoot, "pkg-a", "a.txt"), "a-worker\n", "utf8");
	await writeFile(join(record.wsRoot, "pkg-b", "b.txt"), "b-worker\n", "utf8");
	await writeFile(join(record.wsRoot, "AGENTS.md"), "# Umbrella Rules\nUpdated by worker\n", "utf8");

	// Parent's AGENTS.md must remain untouched while worker runs.
	assert.equal(await readFile(join(umbrella, "AGENTS.md"), "utf8"), "# Umbrella Rules\n");

	const report = await settleAgentWorkspace(agentDir, runDir);
	assert.equal(report?.state, "ready");
	assert.deepEqual(report?.changedFiles.map((f) => f.path).sort(), ["AGENTS.md", "pkg-a/a.txt", "pkg-b/b.txt"]);

	// Introduce a conflicting edit in pkg-b in main.
	await writeFile(join(umbrella, "pkg-b", "b.txt"), "b-main-conflict\n", "utf8");

	// Phase 1 preflight MUST reject and touch NEITHER pkg-a NOR pkg-b NOR AGENTS.md!
	await assert.rejects(applyAgentWorkspace(agentDir), /conflicts in: pkg-b\/b\.txt/);
	assert.equal(await readFile(join(umbrella, "pkg-a", "a.txt"), "utf8"), "a-base\n");
	assert.equal(await readFile(join(umbrella, "pkg-b", "b.txt"), "utf8"), "b-main-conflict\n");
	assert.equal(await readFile(join(umbrella, "AGENTS.md"), "utf8"), "# Umbrella Rules\n");

	// Resolve conflict in pkg-b (restore base content), then apply succeeds atomically across all!
	await writeFile(join(umbrella, "pkg-b", "b.txt"), "b-base\n", "utf8");
	const applied = await applyAgentWorkspace(agentDir);
	assert.equal(applied.state, "applied");
	assert.equal(await readFile(join(umbrella, "pkg-a", "a.txt"), "utf8"), "a-worker\n");
	assert.equal(await readFile(join(umbrella, "pkg-b", "b.txt"), "utf8"), "b-worker\n");
	assert.equal(await readFile(join(umbrella, "AGENTS.md"), "utf8"), "# Umbrella Rules\nUpdated by worker\n");
});

// ---------------------------------------------------------------------------
// 7. HeraldManager end-to-end worktree lifecycle (parallel, diff, apply, discard, resume)
// ---------------------------------------------------------------------------

async function createManagerInRepo(repoDir: string, execute: Executor, maxConcurrent = 4) {
	const stateRoot = await makeTempDir("herald-mgr-state-");
	const configPath = join(stateRoot, "config.json");
	await writeFile(configPath, JSON.stringify({ maxConcurrent, worktree: { backend: "git" } }), "utf8");
	const config = await loadHeraldConfig(configPath);
	const session = SessionManager.inMemory(repoDir);
	const notifications: Array<{ message: string; level?: string }> = [];
	const pi = {
		appendEntry: (name: string, data: unknown) => session.appendCustomEntry(name, data),
		getThinkingLevel: () => "off",
		getAllTools: () => [],
	} as unknown as ExtensionAPI;
	const model = { id: "mock", provider: "offline", reasoning: false };
	const ctx = {
		cwd: repoDir,
		sessionManager: session,
		model,
		modelRegistry: {
			find: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
		},
		isProjectTrusted: () => true,
		ui: {
			notify: (message: string, level?: string) => {
				notifications.push({ message, level });
			},
		},
	} as unknown as ExtensionContext;
	const reopen = async () => {
		const manager = new HeraldManager(
			pi,
			ctx,
			stateRoot,
			config,
			configPath,
			execute,
			() => {},
			async () => false,
		);
		await manager.selectBranch(ctx);
		return manager;
	};
	return { manager: await reopen(), ctx, notifications, stateRoot, reopen };
}

test("discard after a partial application does not tell the user to start over, even after reopening", async () => {
	const repo = await makeTempDir("herald-partial-history-");
	await initGitRepo(repo);
	const { manager, ctx, reopen } = await createManagerInRepo(repo, async (launch) => {
		await writeFile(join(launch.agent.cwd, "label"), "Orders");
		await writeFile(join(launch.agent.cwd, "notes"), "Draft");
		return details(launch);
	});
	try {
		await manager.dispatch(
			[{ name: "labels", task: "edit", workId: "labels", workspace: "worktree", checks: ["test -f label"] }],
			false,
			ctx,
		);
		const job = manager.lookup("labels");
		await manager.apply(job, { paths: ["label"] });
		await manager.discard(job);
		assert.equal(await readFile(join(repo, "label"), "utf8"), "Orders");
		await assert.rejects(lstat(join(repo, "notes")), { code: "ENOENT" });
		const restored = await reopen();
		try {
			for (const text of [
				await restored.work("labels"),
				await restored.report("labels"),
				await restored.inspectWork(),
			]) {
				assert.ok(text.includes(repo));
				assert.match(text, /discarded.*partial write recorded/i);
				assert.match(text, /Manual partial write.*label/i);
				assert.doesNotMatch(text, /prior partial writes unknown/i);
				assert.doesNotMatch(text, /start a new writer|changes were discarded|Declare 1 to 32/i);
			}
		} finally {
			await restored.shutdown();
		}
	} finally {
		await manager.shutdown();
	}
});

test("HeraldManager runs parallel worktree writers concurrently on same file, diffs, applies winner, and discards loser", async () => {
	const repoDir = await makeTempDir("herald-mgr-parallel-");
	await initGitRepo(repoDir, { "app.txt": "base\n" });
	// Dirty main state before dispatch -> both parallel workers must inherit it.
	await writeFile(join(repoDir, "app.txt"), "base-dirty\n", "utf8");

	const bothEntered = gate();
	let activeCount = 0;
	let peakActive = 0;

	const execute: Executor = async (launch: CoreLaunch) => {
		activeCount++;
		peakActive = Math.max(peakActive, activeCount);
		if (activeCount === 2) bothEntered.release();
		await bothEntered.entered;

		assert.equal(launch.isolated, true);
		// Both workers inherit the exact admission-time dirty snapshot.
		assert.equal(await readFile(join(launch.agent.cwd, "app.txt"), "utf8"), "base-dirty\n");

		const suffix = launch.agent.name === "winner" ? "winner-impl\n" : "loser-impl\n";
		await writeFile(join(launch.agent.cwd, "app.txt"), `base-dirty\n${suffix}`, "utf8");
		activeCount--;
		return writeSession(launch, new AbortController().signal, () => {});
	};

	const { manager, ctx } = await createManagerInRepo(repoDir, execute, 4);
	try {
		const batch = await manager.dispatch(
			[
				{
					name: "winner",
					task: "try approach A",
					workspace: "worktree",
					scope: { access: "write", paths: ["app.txt"] },
				},
				{
					name: "loser",
					task: "try approach B",
					workspace: "worktree",
					scope: { access: "write", paths: ["app.txt"] },
				},
			],
			false,
			ctx,
		);

		// Both tasks ran truly concurrently without RunQueue blocking them!
		assert.equal(peakActive, 2);
		assert.equal(batch.tasks[0]?.status, "completed");
		assert.equal(batch.tasks[1]?.status, "completed");
		assert.equal(batch.tasks[0]?.details?.worktree?.state, "ready");
		assert.equal(batch.tasks[1]?.details?.worktree?.state, "ready");

		const winnerJob = manager.lookup("winner");
		const loserJob = manager.lookup("loser");

		const winnerDiff = await manager.diff(winnerJob);
		assert.match(winnerDiff, /\+winner-impl/);
		const loserDiff = await manager.diff(loserJob);
		assert.match(loserDiff, /\+loser-impl/);

		// Apply winner and discard loser.
		const applyMsg = await manager.apply(winnerJob);
		assert.match(applyMsg, /Applied 1 file\(s\)/);
		assert.equal(winnerJob.entry.details?.worktree?.state, "applied");
		assert.equal(await readFile(join(repoDir, "app.txt"), "utf8"), "base-dirty\nwinner-impl\n");

		const discardMsg = await manager.discard(loserJob);
		assert.match(discardMsg, /Discarded isolated workspace/);
		assert.equal(loserJob.entry.details?.worktree?.state, "discarded");
	} finally {
		await manager.shutdown();
	}
});

test("HeraldManager handles worktree resume (ready and empty), and rejects invalid workspace transitions", async () => {
	const repoDir = await makeTempDir("herald-mgr-resume-");
	await initGitRepo(repoDir, { "notes.txt": "v0\n" });

	const execute: Executor = async (launch: CoreLaunch) => {
		if (launch.task === "run1-edit") {
			await writeFile(join(launch.agent.cwd, "notes.txt"), "v0\npart1\n", "utf8");
		} else if (launch.task === "run2-edit") {
			const prev = await readFile(join(launch.agent.cwd, "notes.txt"), "utf8");
			assert.equal(prev, "v0\npart1\n");
			await writeFile(join(launch.agent.cwd, "notes.txt"), `${prev}part2\n`, "utf8");
		} else if (launch.task === "noop") {
			// Make 0 edits -> settles to state: "empty" and auto-disposes wsRoot.
		} else if (launch.task === "after-empty-edit") {
			// wsRoot must have been cleanly re-materialized!
			assert.equal(await readFile(join(launch.agent.cwd, "notes.txt"), "utf8"), "v0\n");
			await writeFile(join(launch.agent.cwd, "notes.txt"), "v0\nfrom-rematerialized\n", "utf8");
		}
		return writeSession(launch, new AbortController().signal, () => {});
	};

	const { manager, ctx } = await createManagerInRepo(repoDir, execute, 2);
	try {
		// Reject workspace: "worktree" on review or read-only scope.
		const rejected = await manager.dispatch(
			[
				{ task: "review", purpose: "review", workspace: "worktree" },
				{ task: "read", scope: { access: "read" }, workspace: "worktree" },
			],
			false,
			ctx,
		);
		assert.equal(rejected.tasks[0]?.failureKind, "rejected");
		assert.match(rejected.tasks[0]?.error ?? "", /Read-only and review tasks/);
		assert.equal(rejected.tasks[1]?.failureKind, "rejected");
		assert.match(rejected.tasks[1]?.error ?? "", /Read-only and review tasks/);

		// 1. Resume inside an existing "ready" worktree preserves run 1 edits and lands combined edits.
		const r1 = await manager.dispatch([{ name: "iter", task: "run1-edit", workspace: "worktree" }], false, ctx);
		assert.equal(r1.tasks[0]?.details?.worktree?.state, "ready");

		// Reject changing workspace mode on resume.
		const badMode = await manager.dispatch([{ resume: "iter", task: "switch", workspace: "inherit" }], false, ctx);
		assert.equal(badMode.tasks[0]?.failureKind, "rejected");
		assert.match(badMode.tasks[0]?.error ?? "", /Cannot change workspace isolation mode/);

		const r2 = await manager.dispatch([{ resume: "iter", task: "run2-edit" }], false, ctx);
		assert.equal(r2.tasks[0]?.status, "completed");
		assert.equal(r2.tasks[0]?.details?.worktree?.state, "ready");

		await manager.apply(manager.lookup("iter"));
		assert.equal(await readFile(join(repoDir, "notes.txt"), "utf8"), "v0\npart1\npart2\n");

		// Resume after "applied" is rejected.
		const afterApplied = await manager.dispatch([{ resume: "iter", task: "too-late" }], false, ctx);
		assert.equal(afterApplied.tasks[0]?.failureKind, "rejected");
		assert.match(afterApplied.tasks[0]?.error ?? "", /workspace is applied/);

		// 2. Resume after an "empty" 0-diff run re-materializes agent.cwd cleanly.
		await writeFile(join(repoDir, "notes.txt"), "v0\n", "utf8");
		const e1 = await manager.dispatch([{ name: "empty-agent", task: "noop", workspace: "worktree" }], false, ctx);
		assert.equal(e1.tasks[0]?.details?.worktree?.state, "empty");
		await assert.rejects(lstat(e1.tasks[0]!.details!.worktree!.path));

		const e2 = await manager.dispatch([{ resume: "empty-agent", task: "after-empty-edit" }], false, ctx);
		assert.equal(e2.tasks[0]?.status, "completed");
		assert.equal(e2.tasks[0]?.details?.worktree?.state, "ready");

		// Discard and verify resume after "discarded" is rejected.
		await manager.discard(manager.lookup("empty-agent"));
		const afterDiscarded = await manager.dispatch([{ resume: "empty-agent", task: "too-late" }], false, ctx);
		assert.equal(afterDiscarded.tasks[0]?.failureKind, "rejected");
		assert.match(afterDiscarded.tasks[0]?.error ?? "", /workspace is discarded/);
		assert.ok(details);
	} finally {
		await manager.shutdown();
	}
});

// ---------------------------------------------------------------------------
// 8. Audit regression tests (binary/non-UTF-8, unleased settle, jj symlinks,
//    jj secondary & non-colocated repos, active jj discard, new loose files,
//    multi-run ref cleanup, lease-guarded recovery)
// ---------------------------------------------------------------------------

test("non-UTF-8 and binary file edits survive settleAgentWorkspace and applyAgentWorkspace byte-for-byte", async () => {
	const root = await makeTempDir("herald-binary-");
	const repoDir = join(root, "repo");
	const baseDir = join(root, "state");
	const agentDir = join(baseDir, "agents", "agent-bin");
	const runDir = join(agentDir, "runs", "run-1");

	await initGitRepo(repoDir, { "README.md": "init\n" });

	const record = await prepareAgentWorkspace({
		agentId: "agent-bin",
		baseDir,
		agentDir,
		runDir,
		cwd: repoDir,
		config: { backend: "git" },
	});

	const latin1Bytes = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]); // "café\n" in Latin-1
	const binaryBytes = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x01, 0x7f, 0x0a]);
	await writeFile(join(record.workerCwd, "latin1.txt"), latin1Bytes);
	await writeFile(join(record.workerCwd, "blob.bin"), binaryBytes);

	const report = await settleAgentWorkspace(agentDir, runDir);
	assert.equal(report?.state, "ready");
	assert.ok(report?.patchPath);
	// Verify changes.patch does not contain UTF-8 replacement character EF BF BD.
	const patchBuf = await readFile(report.patchPath);
	assert.equal(patchBuf.includes(Buffer.from([0xef, 0xbf, 0xbd])), false);

	await applyAgentWorkspace(agentDir);
	assert.deepEqual(await readFile(join(repoDir, "latin1.txt")), latin1Bytes);
	assert.deepEqual(await readFile(join(repoDir, "blob.bin")), binaryBytes);
});

test("resumed worktree run failing acquireLease, aborted while queued, or after exit-unconfirmed never settles/deletes workspace", async () => {
	const repoDir = await makeTempDir("herald-lease-race-");
	await initGitRepo(repoDir, { "f.txt": "base\n" });

	const hold = blocked();
	const execute: Executor = async (launch, signal, update) => {
		if (launch.task === "block-slot") return hold.run(launch, signal, update);
		if (launch.task === "edit-1") {
			await writeFile(join(launch.agent.cwd, "f.txt"), "base\nfrom-run-1\n", "utf8");
			return writeSession(launch, signal, update);
		}
		if (launch.task === "unconfirmed-run") {
			await writeFile(join(launch.runDir, "worker.pid"), String(process.pid), "utf8");
			throw new UnconfirmedExit("lost terminal");
		}
		return writeSession(launch, signal, update);
	};

	const { manager, ctx, stateRoot } = await createManagerInRepo(repoDir, execute, 1);
	try {
		// Create a ready worktree with edits.
		const first = await manager.dispatch([{ name: "w", task: "edit-1", workspace: "worktree" }], false, ctx);
		const agentId = first.tasks[0]!.agentId!;
		const agentDir = join(stateRoot, ctx.sessionManager.getSessionId(), "agents", agentId);
		const sessionDir = join(agentDir, "session");
		const wsBefore = await readWorkspaceRecord(agentDir);
		assert.equal(wsBefore?.state, "ready");

		// 1. Occupy the only concurrency slot, queue a resume of "w", then stop it while queued.
		await manager.dispatch([{ name: "blocker", task: "block-slot" }], true, ctx);
		await hold.started;
		await manager.dispatch([{ resume: "w", task: "queued-resume" }], true, ctx);
		const queuedJob = manager.lookup("w");
		await manager.stop(queuedJob);
		assert.equal(queuedJob.entry.status, "stopped");
		// Workspace must still be intact and untouched!
		const wsAfterQueueStop = await readWorkspaceRecord(agentDir);
		assert.equal(wsAfterQueueStop?.state, "ready");
		assert.equal(await readFile(join(wsAfterQueueStop!.workerCwd, "f.txt"), "utf8"), "base\nfrom-run-1\n");

		hold.finish();
		await manager.wait([manager.lookup("blocker")], "all");

		// 2. Hold an active session lease from another run -> resumed run fails acquireLease and must NOT settle/delete workspace.
		const externalRunDir = join(
			stateRoot,
			ctx.sessionManager.getSessionId(),
			"runs",
			"00000000-0000-4000-8000-000000000001",
		);
		const releaseExternal = await acquireLease(sessionDir, externalRunDir);
		try {
			const failedLease = await manager.dispatch([{ resume: "w", task: "lease-blocked" }], false, ctx);
			assert.equal(failedLease.tasks[0]?.status, "failed");
			assert.match(failedLease.tasks[0]?.error ?? "", /Previous worker may still be running/);
			const wsAfterLeaseFail = await readWorkspaceRecord(agentDir);
			assert.equal(wsAfterLeaseFail?.state, "ready");
			assert.equal(await readFile(join(wsAfterLeaseFail!.workerCwd, "f.txt"), "utf8"), "base\nfrom-run-1\n");
		} finally {
			await releaseExternal(false);
		}

		// 3. After an exit-unconfirmed run, resuming the agent is rejected immediately at admission.
		const unc = await manager.dispatch([{ resume: "w", task: "unconfirmed-run" }], false, ctx);
		assert.equal(unc.tasks[0]?.failureKind, "exit-unconfirmed");
		const rejectedResume = await manager.dispatch([{ resume: "w", task: "too-soon" }], false, ctx);
		assert.equal(rejectedResume.tasks[0]?.failureKind, "rejected");
		assert.match(rejectedResume.tasks[0]?.error ?? "", /Worker exit unconfirmed/);
	} finally {
		hold.finish();
		await manager.shutdown();
	}
});

test("jj backend ignores symlinkDirs with trailing-slash .gitignore, skips missing symlinkDirs, and cleans up active discard", async () => {
	const root = await makeTempDir("herald-jj-symlink-");
	const repoDir = join(root, "repo");
	const baseDir = join(root, "state");
	const agentDir = join(baseDir, "agents", "agent-jj-sym");
	const runDir = join(agentDir, "runs", "run-1");

	await initGitRepo(repoDir, {
		".gitignore": "node_modules/\n",
		"app.ts": "export const v = 1;\n",
	});
	await mkdir(join(repoDir, "node_modules", "dep"), { recursive: true });
	await writeFile(join(repoDir, "node_modules", "dep", "keep.txt"), "safe\n", "utf8");
	jj(repoDir, ["git", "init", "--colocate", "--config", 'user.name="Test"', "--config", 'user.email="t@e.com"']);

	// Includes both an existing gitignored dir ("node_modules") and a non-existent dir ("missing_cache").
	const record = await prepareAgentWorkspace({
		agentId: "agent-jj-sym",
		baseDir,
		agentDir,
		runDir,
		cwd: repoDir,
		config: { backend: "jj", symlinkDirs: ["node_modules", "missing_cache"] },
	});
	assert.equal(record.members[0]?.backend, "jj");
	assert.equal((await lstat(join(record.workerCwd, "node_modules"))).isSymbolicLink(), true);

	// Simulate worker editing app.ts AND running plain `jj status` (which would auto-track node_modules symlink).
	await writeFile(join(record.workerCwd, "app.ts"), "export const v = 2;\n", "utf8");
	jj(record.workerCwd, [
		"-R",
		record.workerCwd,
		"--config",
		'user.name="Test"',
		"--config",
		'user.email="t@e.com"',
		"status",
		"--no-pager",
	]);

	const report = await settleAgentWorkspace(agentDir, runDir);
	assert.equal(report?.state, "ready");
	assert.deepEqual(
		report?.changedFiles.map((f) => f.path),
		["app.ts"],
	);

	await applyAgentWorkspace(agentDir);
	assert.equal(await readFile(join(repoDir, "app.ts"), "utf8"), "export const v = 2;\n");
	assert.equal(await readFile(join(repoDir, "node_modules", "dep", "keep.txt"), "utf8"), "safe\n");

	// Active discard (without settling) must abandon both workspace commit and base duplicate commit cleanly.
	const activeAgentDir = join(baseDir, "agents", "agent-jj-active-discard");
	await prepareAgentWorkspace({
		agentId: "agent-jj-active-discard",
		baseDir,
		agentDir: activeAgentDir,
		cwd: repoDir,
		config: { backend: "jj" },
	});
	await discardAgentWorkspace(activeAgentDir);
	const logLines = jj(repoDir, ["-R", repoDir, "log", "--no-graph", "-T", 'change_id.short() ++ "\\n"'])
		.split("\n")
		.filter(Boolean);
	assert.equal(logLines.length, 3);
});

test("jj secondary workspace (subpath) and non-colocated jj repo isolate, diff, and apply cleanly", async () => {
	const root = await makeTempDir("herald-jj-sec-nc-");
	const baseDir = join(root, "state");

	// 1. Secondary jj workspace with subpath.
	const mainRepo = join(root, "main-repo");
	const secRepo = join(root, "sec-ws");
	await initGitRepo(mainRepo, { "sub/file.txt": "main-base\n" });
	jj(mainRepo, ["git", "init", "--colocate", "--config", 'user.name="Test"', "--config", 'user.email="t@e.com"']);
	jj(mainRepo, [
		"-R",
		mainRepo,
		"--config",
		'user.name="Test"',
		"--config",
		'user.email="t@e.com"',
		"workspace",
		"add",
		"--name",
		"sec",
		"-r",
		"@",
		secRepo,
	]);
	// Dirty secRepo's @ differently from mainRepo.
	await writeFile(join(secRepo, "sub", "file.txt"), "sec-dirty\n", "utf8");

	const secAgentDir = join(baseDir, "agents", "agent-sec");
	const secRunDir = join(secAgentDir, "runs", "run-1");
	const secRec = await prepareAgentWorkspace({
		agentId: "agent-sec",
		baseDir,
		agentDir: secAgentDir,
		runDir: secRunDir,
		cwd: join(secRepo, "sub"),
		config: { backend: "auto" },
	});
	assert.equal(secRec.originRoot, secRepo);
	assert.equal(secRec.subpath, "sub");
	assert.equal(await readFile(join(secRec.workerCwd, "file.txt"), "utf8"), "sec-dirty\n");

	await writeFile(join(secRec.workerCwd, "file.txt"), "sec-dirty\nsec-worker\n", "utf8");
	const secReport = await settleAgentWorkspace(secAgentDir, secRunDir);
	assert.equal(secReport?.state, "ready");
	await applyAgentWorkspace(secAgentDir);
	assert.equal(await readFile(join(secRepo, "sub", "file.txt"), "utf8"), "sec-dirty\nsec-worker\n");
	// Main repo must remain completely untouched!
	assert.equal(await readFile(join(mainRepo, "sub", "file.txt"), "utf8"), "main-base\n");

	// 2. Non-colocated jj repo (no .git in originRepoRoot).
	const ncRepo = join(root, "non-colocated");
	await mkdir(ncRepo, { recursive: true });
	jj(ncRepo, ["git", "init", "--no-colocate", "--config", 'user.name="Test"', "--config", 'user.email="t@e.com"']);
	await writeFile(join(ncRepo, "nc.txt"), "nc-init\n", "utf8");
	jj(ncRepo, [
		"-R",
		ncRepo,
		"--config",
		'user.name="Test"',
		"--config",
		'user.email="t@e.com"',
		"commit",
		"-m",
		"init",
	]);
	await writeFile(join(ncRepo, "nc.txt"), "nc-dirty\n", "utf8");

	const ncAgentDir = join(baseDir, "agents", "agent-nc");
	const ncRunDir = join(ncAgentDir, "runs", "run-1");
	const ncRec = await prepareAgentWorkspace({
		agentId: "agent-nc",
		baseDir,
		agentDir: ncAgentDir,
		runDir: ncRunDir,
		cwd: ncRepo,
		config: { backend: "auto" },
	});
	assert.equal(ncRec.members[0]?.backend, "jj");
	assert.equal(await readFile(join(ncRec.workerCwd, "nc.txt"), "utf8"), "nc-dirty\n");

	await writeFile(join(ncRec.workerCwd, "nc.txt"), "nc-dirty\nnc-worker\n", "utf8");
	const ncReport = await settleAgentWorkspace(ncAgentDir, ncRunDir);
	assert.equal(ncReport?.state, "ready");
	assert.match(await readAgentWorkspaceDiff(ncAgentDir), /\+nc-worker/);
	await applyAgentWorkspace(ncAgentDir);
	assert.equal(await readFile(join(ncRepo, "nc.txt"), "utf8"), "nc-dirty\nnc-worker\n");
}, 15_000);

test("umbrella newly-created loose files use relative patch headers, detect conflicts, and multi-run refs clean up", async () => {
	const root = await makeTempDir("herald-loose-new-");
	const umbrella = join(root, "umbrella");
	const baseDir = join(root, "state");
	const agentDir = join(baseDir, "agents", "agent-loose-new");
	const run1Dir = join(agentDir, "runs", "run-1");
	const run2Dir = join(agentDir, "runs", "run-2");

	await mkdir(umbrella, { recursive: true });
	await initGitRepo(join(umbrella, "pkg-a"), { "a.txt": "a0\n" });

	const record = await prepareAgentWorkspace({
		agentId: "agent-loose-new",
		baseDir,
		agentDir,
		runDir: run1Dir,
		cwd: umbrella,
		config: { backend: "git" },
	});

	await writeFile(join(record.wsRoot, "NEW_GUIDE.md"), "# New Guide\n", "utf8");
	await writeFile(join(record.wsRoot, "pkg-a", "a.txt"), "a1\n", "utf8");
	const r1 = await settleAgentWorkspace(agentDir, run1Dir);
	assert.equal(r1?.state, "ready");
	assert.ok(r1?.patchPath);
	const patchText = await readFile(r1.patchPath, "utf8");
	assert.match(patchText, /^--- \/dev\/null$/m);
	assert.match(patchText, /^\+\+\+ b\/NEW_GUIDE\.md$/m);
	assert.equal(patchText.includes(umbrella), false, "patch must not contain absolute origin path");

	// Simulate a second settled run (resume) creating a second result ref.
	await writeFile(join(record.wsRoot, "pkg-a", "a.txt"), "a2\n", "utf8");
	await settleAgentWorkspace(agentDir, run2Dir);

	// Conflict on newly-created loose file if main created it with different content.
	await writeFile(join(umbrella, "NEW_GUIDE.md"), "# Conflicting Guide\n", "utf8");
	await assert.rejects(applyAgentWorkspace(agentDir), /conflicts in: NEW_GUIDE\.md/);

	// Remove conflicting file in main -> apply succeeds and cleans up ALL result refs!
	await rm(join(umbrella, "NEW_GUIDE.md"));
	await applyAgentWorkspace(agentDir);
	assert.equal(await readFile(join(umbrella, "NEW_GUIDE.md"), "utf8"), "# New Guide\n");
	assert.equal(await readFile(join(umbrella, "pkg-a", "a.txt"), "utf8"), "a2\n");
	const remainingRefs = git(join(umbrella, "pkg-a"), ["for-each-ref", "refs/herald/"]);
	assert.equal(remainingRefs, "");
});

test("restoreBatch recovery skips worktree cleanup when another process holds the session lease", async () => {
	const root = await makeTempDir("herald-recover-lease-");
	const repoDir = join(root, "repo");
	const baseDir = join(root, "state");
	const parentId = "parent-1";
	const batchId = "11111111-1111-4111-8111-111111111111";
	const runId = "22222222-2222-4222-8222-222222222222";
	const agentId = "33333333-3333-4333-8333-333333333333";

	await initGitRepo(repoDir, { "a.txt": "init\n" });
	const agentDir = join(baseDir, "agents", agentId);
	const sessionDir = join(agentDir, "session");
	const runDir = join(baseDir, "runs", runId);
	await mkdir(sessionDir, { recursive: true });
	await mkdir(join(baseDir, "batches"), { recursive: true });
	await mkdir(runDir, { recursive: true });

	const record = await prepareAgentWorkspace({
		agentId,
		baseDir,
		agentDir,
		runDir,
		cwd: repoDir,
		config: { backend: "git" },
	});
	await writeFile(join(record.workerCwd, "a.txt"), "edited-while-active\n", "utf8");

	await writeFile(
		join(baseDir, "batches", `${batchId}.json`),
		JSON.stringify({ id: batchId, parentId, background: true, runIds: [runId] }),
	);
	await writeFile(
		join(runDir, "state.json"),
		JSON.stringify({
			runId,
			agentId,
			task: "recover me",
			status: "running",
			workspaceMode: "worktree",
		}),
	);
	// Hold an active lease owned by current live process.
	const otherRunDir = join(baseDir, "runs", "44444444-4444-4444-8444-444444444444");
	const release = await acquireLease(sessionDir, otherRunDir);
	try {
		await restoreBatch(baseDir, parentId, batchId, () => {});
		// Workspace must still be "active" and untouched on disk!
		const wsAfter = await readWorkspaceRecord(agentDir);
		assert.equal(wsAfter?.state, "active");
		assert.equal(await readFile(join(record.workerCwd, "a.txt"), "utf8"), "edited-while-active\n");
	} finally {
		await release(false);
		await discardAgentWorkspace(agentDir);
	}
});

test("resumed ready worktree transitions to active before execute; unconfirmed exit blocks apply until confirmed then lands V2", async () => {
	const repoDir = await makeTempDir("herald-resume-active-");
	await initGitRepo(repoDir, { "ver.txt": "v0\n" });

	const execute: Executor = async (launch, signal, update) => {
		if (launch.task === "run1-v1") {
			await writeFile(join(launch.agent.cwd, "ver.txt"), "v1\n", "utf8");
			return writeSession(launch, signal, update);
		}
		if (launch.task === "run2-v2-unconfirmed") {
			// Overwrite with V2 on disk, then simulate an unconfirmed exit (live worker.pid).
			await writeFile(join(launch.agent.cwd, "ver.txt"), "v2\n", "utf8");
			await writeFile(join(launch.runDir, "worker.pid"), String(process.pid), "utf8");
			throw new UnconfirmedExit("worker terminal disconnected");
		}
		return writeSession(launch, signal, update);
	};

	const { manager, ctx, stateRoot } = await createManagerInRepo(repoDir, execute, 2);
	try {
		const r1 = await manager.dispatch([{ name: "rev", task: "run1-v1", workspace: "worktree" }], false, ctx);
		const agentId = r1.tasks[0]!.agentId!;
		const agentDir = join(stateRoot, ctx.sessionManager.getSessionId(), "agents", agentId);
		assert.equal((await readWorkspaceRecord(agentDir))?.state, "ready");

		// Run 2 (resume) writes V2 and exits unconfirmed -> workspace MUST be "active" (not stale "ready" V1!).
		const r2 = await manager.dispatch([{ resume: "rev", task: "run2-v2-unconfirmed" }], false, ctx);
		assert.equal(r2.tasks[0]?.failureKind, "exit-unconfirmed");

		const wsAfterR2 = await readWorkspaceRecord(agentDir);
		assert.equal(wsAfterR2?.state, "active");
		assert.equal(wsAfterR2?.members[0]?.resultCommitId, undefined);
		assert.equal(wsAfterR2?.latestReport, undefined);

		const revJob = manager.lookup("rev");
		// Live diff while active shows V2, not stale V1.
		const liveDiff = await manager.diff(revJob);
		assert.match(liveDiff, /\+v2/);
		assert.doesNotMatch(liveDiff, /\+v1/);

		// Apply MUST reject while exit is unconfirmed.
		await assert.rejects(manager.apply(revJob), /exit is unconfirmed/i);
		assert.equal(await readFile(join(repoDir, "ver.txt"), "utf8"), "v0\n");

		// Once exit-code confirms Run 2 has exited, apply settles active workspace and lands V2 (never V1!).
		await writeFile(join(revJob.dir, "exit-code"), "0", "utf8");
		const applyMsg = await manager.apply(revJob);
		assert.match(applyMsg, /Applied 1 file\(s\)/);
		assert.equal(await readFile(join(repoDir, "ver.txt"), "utf8"), "v2\n");
	} finally {
		await manager.shutdown();
	}
});

test("fork: true composes orthogonally with workspace: worktree and aligns session header cwd", async () => {
	const repoDir = await makeTempDir("herald-fork-wt-");
	await initGitRepo(repoDir, { "app.txt": "base\n" });
	await writeFile(join(repoDir, "app.txt"), "base-dirty\n", "utf8");

	let capturedSessionFile: string | undefined;
	let capturedAgentCwd: string | undefined;
	const execute: Executor = async (launch: CoreLaunch) => {
		capturedSessionFile = launch.sessionFile;
		capturedAgentCwd = launch.agent.cwd;
		assert.equal(launch.forked, true);
		assert.equal(launch.isolated, true);
		await writeFile(join(launch.agent.cwd, "app.txt"), "base-dirty\nforked-edit\n", "utf8");
		return details(launch);
	};

	const { manager, ctx } = await createManagerInRepo(repoDir, execute);
	try {
		(ctx.sessionManager as SessionManager).appendMessage({
			role: "user",
			content: "Discuss architecture before forking into worktree",
			timestamp: Date.now(),
		});

		const batch = await manager.dispatch(
			[{ name: "fork-wt", fork: true, workspace: "worktree", task: "Apply forked plan" }],
			false,
			ctx,
		);
		assert.equal(batch.tasks[0]?.status, "completed");
		assert.equal(batch.tasks[0]?.forkedFrom, "parent");
		assert.ok(capturedSessionFile);
		assert.ok(capturedAgentCwd && capturedAgentCwd !== repoDir);

		const headerLine = (await readFile(capturedSessionFile!, "utf8")).split("\n", 1)[0]!;
		const header = JSON.parse(headerLine) as { type: string; id: string; cwd: string };
		assert.equal(header.type, "session");
		assert.equal(header.id, batch.tasks[0]?.agentId);
		assert.equal(header.cwd, capturedAgentCwd);

		const job = manager.lookup("fork-wt");
		const applied = await manager.apply(job);
		assert.match(applied, /Applied 1 file\(s\)/);
		assert.equal(await readFile(join(repoDir, "app.txt"), "utf8"), "base-dirty\nforked-edit\n");
	} finally {
		await manager.shutdown();
	}
});

test("best-of-n candidates fans out across isolated worktrees sharing one workId, applies winner with discardOthers", async () => {
	const repoDir = await makeTempDir("herald-bestof-");
	await initGitRepo(repoDir, { "impl.txt": "base\n" });

	const execute: Executor = async (launch, signal, update) => {
		await writeFile(join(launch.agent.cwd, "impl.txt"), `impl-by-${launch.agent.name}\n`, "utf8");
		return writeSession(launch, signal, update);
	};

	const { manager, ctx } = await createManagerInRepo(repoDir, execute, 4);
	try {
		const batch = await manager.dispatch(
			[
				{
					name: "opt",
					task: "Solve impl",
					candidates: ["offline/mock", "offline/mock:off", { name: "opt-3-custom", model: "offline/mock" }],
				},
			],
			false,
			ctx,
		);
		assert.equal(batch.tasks.length, 3);
		const workIds = new Set(batch.tasks.map((t) => t.workId));
		assert.equal(workIds.size, 1);
		const sharedWorkId = batch.tasks[0]!.workId!;
		assert.match(sharedWorkId, /^bestof-/);
		for (const task of batch.tasks) {
			assert.equal(task.status, "completed");
			assert.equal(task.workspaceMode, "worktree");
			assert.equal(task.details?.worktree?.state, "ready");
		}

		const winner = manager.lookup(batch.tasks[0]!.name!);
		const loser1 = manager.lookup(batch.tasks[1]!.name!);
		const loser2 = manager.lookup("opt-3-custom");
		assert.equal(manager.siblingReadyWorktrees(winner).length, 2);

		const appliedMsg = await manager.apply(winner, { discardOthers: true });
		assert.match(appliedMsg, /Applied 1 file\(s\)/);
		assert.match(appliedMsg, /Discarded 2 sibling\(s\)/);
		assert.equal(await readFile(join(repoDir, "impl.txt"), "utf8"), `impl-by-${winner.entry.name}\n`);
		assert.equal(winner.entry.details?.worktree?.state, "applied");
		assert.equal(loser1.entry.details?.worktree?.state, "discarded");
		assert.equal(loser2.entry.details?.worktree?.state, "discarded");
		assert.equal(manager.siblingReadyWorktrees(winner).length, 0);
	} finally {
		await manager.shutdown();
	}
});

test("candidate cleanup respects separate competitions, ordinary work, and resumed runs after restore", async () => {
	const repoDir = await makeTempDir("herald-competitions-");
	await initGitRepo(repoDir);
	const { manager, ctx, reopen } = await createManagerInRepo(repoDir, async (launch, signal, update) => {
		await writeFile(join(launch.agent.cwd, "README.md"), launch.agent.name);
		return writeSession(launch, signal, update);
	});
	const work = { task: "solve", workId: "shared" };
	const competition = { ...work, candidates: ["offline/mock", "offline/mock"] };
	try {
		await manager.dispatch(
			[
				{ ...competition, name: "a", candidates: [...competition.candidates, "offline/mock"] },
				{ ...competition, name: "b" },
			],
			false,
			ctx,
		);
		const legacy = manager.lookup("a-3-mock");
		await writeFile(join(legacy.dir, "state.json"), JSON.stringify({ ...legacy.entry, candidateGroupId: undefined }));
		const first = manager.lookup("a-1-mock");
		const group = first.entry.candidateGroupId;
		const forged = { ...work, name: "ordinary", workspace: "worktree" as const, candidateGroupId: group };
		await manager.dispatch([forged, { resume: "a-1-mock", task: "revise" }], false, ctx);
		const restored = await reopen();
		try {
			const winner = restored.lookup("a-1-mock");
			const sibling = restored.lookup("a-2-mock");
			const ordinary = restored.lookup("ordinary");
			assert.deepEqual(
				restored.siblingReadyWorktrees(winner).map((job) => job.id),
				[sibling.id],
			);
			assert.deepEqual(restored.siblingReadyWorktrees(restored.lookup(legacy.id)), []);
			assert.ok(group);
			assert.equal(winner.entry.candidateGroupId, group);
			assert.equal(sibling.entry.candidateGroupId, group);
			assert.notEqual(restored.lookup("b-1-mock").entry.candidateGroupId, group);
			assert.equal(ordinary.entry.candidateGroupId, undefined);
			assert.deepEqual(restored.siblingReadyWorktrees(ordinary), []);
			assert.deepEqual(restored.siblingReadyWorktrees(restored.lookup(first.id)), []);
			await restored.apply(winner, { discardOthers: true });
			const workView = await restored.work("shared");
			assert.ok(workView.includes(`Recorded application target: ${repoDir}`));
			assert.match(workView, /Worktree discarded.*prior partial writes unknown/);
			assert.match(workView, /Patch ready/);
			assert.doesNotMatch(workView, /Integrated work: review passed/);
			assert.equal(sibling.entry.details?.worktree?.state, "discarded");
			for (const job of [
				ordinary,
				restored.lookup(legacy.id),
				restored.lookup("b-1-mock"),
				restored.lookup("b-2-mock"),
			]) {
				assert.equal(job.entry.details?.worktree?.state, "ready");
			}

			await manager.dispatch([{ resume: "b-2-mock", task: "advance on another branch" }], false, ctx);
			assert.equal(manager.lookup("b-2-mock").entry.status, "completed");
			assert.match(await restored.discardSiblings(restored.lookup("b-1-mock")), /No sibling/);
			assert.match(await restored.discardSiblings(restored.lookup("b-2-mock")), /No sibling/);
			await assert.rejects(restored.apply(restored.lookup("b-2-mock"), { discardOthers: true }), /latest ready run/);
			assert.match(await manager.diff(manager.lookup("b-2-mock")), /b-2-mock/);
		} finally {
			await restored.shutdown();
		}
	} finally {
		await manager.shutdown();
	}
});

test("handoff rejects read-only scope and cannot be resumed through dispatch", async () => {
	const repoDir = await makeTempDir("herald-handoff-admission-");
	const { manager, ctx } = await createManagerInRepo(repoDir, writeSession);
	try {
		const batch = await manager.dispatch(
			[
				{ handoff: true, task: "inspect", scope: { access: "read" } },
				{ handoff: true, task: "edit", name: "detached" },
			],
			false,
			ctx,
		);
		assert.equal(batch.tasks[0]?.failureKind, "rejected");
		assert.match(batch.tasks[0]?.error ?? "", /read-only/i);
		assert.equal(batch.tasks[1]?.status, "completed");
		const resume = await manager.dispatch([{ resume: "detached", task: "continue" }], false, ctx);
		assert.equal(resume.tasks[0]?.failureKind, "rejected");
		assert.match(resume.tasks[0]?.error ?? "", /handoff/i);
	} finally {
		await manager.shutdown();
	}
});

test("failed or interrupted handoff cannot settle an active workspace without terminal evidence", async () => {
	const repoDir = await makeTempDir("herald-handoff-recovery-");
	await initGitRepo(repoDir);
	const { manager, ctx, stateRoot, reopen } = await createManagerInRepo(repoDir, async () => {
		throw new Error("lost launch response");
	});
	try {
		await manager.dispatch([{ handoff: true, name: "lost", task: "edit", workspace: "worktree" }], false, ctx);
		const job = manager.lookup("lost");
		const agentDir = join(stateRoot, ctx.sessionManager.getSessionId(), "agents", job.entry.agentId!);
		assert.equal((await readWorkspaceRecord(agentDir))?.state, "active");
		await writeFile(join(job.dir, "state.json"), JSON.stringify({ ...job.entry, status: "queued" }));
		const restored = await reopen();
		try {
			const lost = restored.lookup("lost");
			assert.equal(lost.entry.failureKind, "exit-unconfirmed");
			assert.equal((await readWorkspaceRecord(agentDir))?.state, "active");
			await assert.rejects(restored.discard(lost), /handoff.*terminal/i);
			await writeFile(join(job.dir, "exit-code"), "0\n");
			await restored.discard(lost);
			assert.equal((await readWorkspaceRecord(agentDir))?.state, "discarded");
		} finally {
			await restored.shutdown();
		}
	} finally {
		await manager.shutdown();
	}
});

test("handoff keeps workspace active and blocks snapshots and disposal until terminal exit", async () => {
	const repoDir = await makeTempDir("herald-handoff-wt-");
	await initGitRepo(repoDir, { "notes.txt": "initial\n" });

	let wsCwd: string | undefined;
	const execute: Executor = async (launch, signal, update) => {
		assert.equal(launch.handoff, true);
		assert.equal(launch.forked, true);
		wsCwd = launch.agent.cwd;
		return writeSession(launch, signal, update);
	};

	const { manager, ctx } = await createManagerInRepo(repoDir, execute);
	try {
		(ctx.sessionManager as SessionManager).appendMessage({
			role: "user",
			content: "Context to hand off",
			timestamp: Date.now(),
		});

		const batch = await manager.dispatch(
			[{ name: "ho-wt", handoff: true, fork: true, workspace: "worktree", task: "Continue interactively" }],
			true,
			ctx,
		);
		const job = manager.lookup("ho-wt");
		await manager.wait([job], "all");
		assert.equal(batch.tasks[0]?.handoff, true);
		assert.equal(job.consumed, true);
		assert.equal(manager.pending().length, 0);
		assert.equal(job.entry.details?.worktree?.state, "active");
		assert.ok(wsCwd);

		// User edits files in the handed-off interactive session's worktree
		await writeFile(join(wsCwd!, "notes.txt"), "initial\nhandoff-edit\n", "utf8");
		await assert.rejects(manager.apply(job), /handoff.*terminal/i);
		await assert.rejects(manager.discard(job), /handoff.*terminal/i);
		await assert.rejects(manager.diff(job), /handoff.*terminal/i);
		await assert.rejects(manager.openDiffInEditor(job), /handoff.*terminal/i);
		assert.equal(await readFile(join(repoDir, "notes.txt"), "utf8"), "initial\n");
		await writeFile(join(job.dir, "exit-code"), "0\n");
		const liveDiff = await manager.diff(job);
		assert.match(liveDiff, /\+handoff-edit/);

		const emacsCalls: Array<readonly string[]> = [];
		const opened = await manager.openDiffInEditor(job, {
			env: { HC_TERMINAL_ID: "t0", HC_EMACS_BIN: "/fake/hc-emacs" },
			exec: async (_bin, args) => {
				emacsCalls.push(args);
				return { exitCode: 0, stdout: "{}", stderr: "" };
			},
		});
		assert.equal(opened.opened, true);
		assert.match(opened.summary, /patch-file/);
		assert.equal(emacsCalls.length, 2);
		assert.equal(emacsCalls[1]?.[1], "open");

		const applyMsg = await manager.apply(job);
		assert.match(applyMsg, /Applied 1 file\(s\)/);
		assert.equal(await readFile(join(repoDir, "notes.txt"), "utf8"), "initial\nhandoff-edit\n");
	} finally {
		await manager.shutdown();
	}
});

async function prepareUmbrella(root: string, agentId: string, scopePaths?: string[]) {
	const baseDir = join(root, "state");
	const agentDir = join(baseDir, "agents", agentId);
	const runDir = join(baseDir, "runs", agentId);
	const record = await prepareAgentWorkspace({
		agentId,
		baseDir,
		agentDir,
		runDir,
		cwd: join(root, "umbrella"),
		config: { backend: "git" },
		scopePaths,
	});
	return { agentDir, runDir, record };
}

test("multi-repo deep loose files (docs/modules/auth/notes.md) settle, diff, and apply without silent loss", async () => {
	const root = await makeTempDir("herald-loose-deep-");
	const umbrella = join(root, "umbrella");

	await mkdir(umbrella, { recursive: true });
	await initGitRepo(join(umbrella, "pkg-a"), { "a.txt": "a0\n" });

	const { agentDir, runDir, record } = await prepareUmbrella(root, "deep");

	await mkdir(join(record.wsRoot, "docs", "modules", "auth"), { recursive: true });
	await writeFile(join(record.wsRoot, "docs", "modules", "auth", "notes.md"), "# Auth Notes\n", "utf8");

	const report = await settleAgentWorkspace(agentDir, runDir);
	assert.equal(report?.state, "ready");
	assert.deepEqual(
		report?.changedFiles.map((f) => ({ path: f.path, status: f.status })),
		[{ path: "docs/modules/auth/notes.md", status: "added" }],
	);
	assert.ok(await lstat(join(record.wsRoot, "docs", "modules", "auth", "notes.md")));

	const applied = await applyAgentWorkspace(agentDir);
	assert.equal(applied.state, "applied");
	assert.equal(await readFile(join(umbrella, "docs", "modules", "auth", "notes.md"), "utf8"), "# Auth Notes\n");
});

test("multi-repo loose-file scan caps (count, size, depth) fail safely and preserve workspace instead of settling empty", async () => {
	const root = await makeTempDir("herald-loose-caps-");
	const umbrella = join(root, "umbrella");
	await mkdir(umbrella, { recursive: true });
	await initGitRepo(join(umbrella, "pkg-a"), { "a.txt": "a0\n" });

	const count = await prepareUmbrella(root, "cap-count");
	await mkdir(join(count.record.wsRoot, "bulk"), { recursive: true });
	for (let i = 0; i < 201; i++) {
		await writeFile(join(count.record.wsRoot, "bulk", `f-${String(i).padStart(3, "0")}.txt`), `n=${i}\n`, "utf8");
	}
	await assert.rejects(settleAgentWorkspace(count.agentDir, count.runDir), /loose.*200|maximum.*200|incomplete/i);
	assert.equal((await readWorkspaceRecord(count.agentDir))?.state, "active");
	assert.equal(await readFile(join(count.record.wsRoot, "bulk", "f-200.txt"), "utf8"), "n=200\n");
	await discardAgentWorkspace(count.agentDir);

	const size = await prepareUmbrella(root, "cap-size");
	const oversizedPath = join(size.record.wsRoot, "oversized.bin");
	await writeFile(oversizedPath, Buffer.alloc(16 * 1024 * 1024 + 1, 0x61));
	await assert.rejects(settleAgentWorkspace(size.agentDir, size.runDir), /oversized\.bin|size|incomplete/i);
	assert.equal((await readWorkspaceRecord(size.agentDir))?.state, "active");
	assert.equal((await lstat(oversizedPath)).size, 16 * 1024 * 1024 + 1);
	await discardAgentWorkspace(size.agentDir);

	const depth = await prepareUmbrella(root, "cap-depth");
	const deepSegments = Array.from({ length: 18 }, (_, i) => `d${i + 1}`);
	const deepDir = join(depth.record.wsRoot, ...deepSegments);
	await mkdir(deepDir, { recursive: true });
	const deepFile = join(deepDir, "deep.md");
	await writeFile(deepFile, "very deep\n", "utf8");
	await assert.rejects(settleAgentWorkspace(depth.agentDir, depth.runDir), /depth|incomplete/i);
	assert.equal((await readWorkspaceRecord(depth.agentDir))?.state, "active");
	assert.equal(await readFile(deepFile, "utf8"), "very deep\n");
	await discardAgentWorkspace(depth.agentDir);
});

test("multi-repo selected-repo isolation excludes all discovered repo roots from loose scans", async () => {
	const root = await makeTempDir("herald-repo-isolation-");
	const umbrella = join(root, "umbrella");

	await mkdir(join(umbrella, "nested"), { recursive: true });
	await writeFile(join(umbrella, "AGENTS.md"), "# Rules\n", "utf8");
	await writeFile(join(umbrella, "nested", "shared.md"), "# Shared\n", "utf8");
	await initGitRepo(join(umbrella, "pkg-a"), { "a.txt": "a0\n" });
	await initGitRepo(join(umbrella, "pkg-b"), { "b.txt": "b0\n" });
	await initGitRepo(join(umbrella, "pkg-c"), { "c.txt": "c0\n" });
	await initGitRepo(join(umbrella, "nested", "pkg-d"), { "d.txt": "d0\n" });

	const { agentDir, runDir, record } = await prepareUmbrella(root, "iso", ["pkg-a"]);

	await assert.rejects(lstat(join(record.wsRoot, "pkg-b")));
	await assert.rejects(lstat(join(record.wsRoot, "pkg-c")));
	await assert.rejects(lstat(join(record.wsRoot, "nested", "pkg-d")));
	assert.deepEqual(record.looseFiles.map((f) => f.relPath).sort(), ["AGENTS.md", "nested/shared.md"]);

	await mkdir(join(record.wsRoot, "pkg-c"), { recursive: true });
	await writeFile(join(record.wsRoot, "pkg-c", "c.txt"), "sneaky\n", "utf8");
	await writeFile(join(record.wsRoot, "pkg-a", "a.txt"), "a1\n", "utf8");

	const report = await settleAgentWorkspace(agentDir, runDir);
	assert.equal(report?.state, "ready");
	assert.deepEqual(
		report?.changedFiles.map((f) => f.path),
		["pkg-a/a.txt"],
	);

	await applyAgentWorkspace(agentDir);
	assert.equal(await readFile(join(umbrella, "pkg-a", "a.txt"), "utf8"), "a1\n");
	assert.equal(await readFile(join(umbrella, "pkg-c", "c.txt"), "utf8"), "c0\n");
});

test("applyAgentWorkspace uses frozen reviewed loose bytes and fails safely on legacy or corrupted loose metadata", async () => {
	const root = await makeTempDir("herald-loose-frozen-");
	const umbrella = join(root, "umbrella");

	await mkdir(umbrella, { recursive: true });
	await writeFile(join(umbrella, "notes.md"), "base-notes\n", "utf8");
	await writeFile(join(umbrella, "unchanged.md"), "keep-me\n", "utf8");
	await writeFile(join(umbrella, "unchanged-del.md"), "also-keep\n", "utf8");
	await writeFile(join(umbrella, "remove-me.md"), "delete-me\n", "utf8");
	await initGitRepo(join(umbrella, "pkg-a"), { "a.txt": "a0\n" });

	const { agentDir, runDir, record } = await prepareUmbrella(root, "frozen");

	await writeFile(join(record.wsRoot, "pkg-a", "a.txt"), "a-reviewed\n", "utf8");
	await writeFile(join(record.wsRoot, "notes.md"), "reviewed-notes\n", "utf8");
	await writeFile(join(record.wsRoot, "added.md"), "reviewed-added\n", "utf8");
	await writeFile(join(record.wsRoot, "added-del.md"), "reviewed-added-del\n", "utf8");
	await rm(join(record.wsRoot, "remove-me.md"));

	const report = await settleAgentWorkspace(agentDir, runDir);
	assert.equal(report?.state, "ready");

	await writeFile(join(record.wsRoot, "notes.md"), "UNREVIEWED-notes-v2\n", "utf8");
	await writeFile(join(record.wsRoot, "added.md"), "UNREVIEWED-added-v2\n", "utf8");
	await rm(join(record.wsRoot, "added-del.md"));
	await writeFile(join(record.wsRoot, "remove-me.md"), "UNREVIEWED-resurrected\n", "utf8");
	await writeFile(join(record.wsRoot, "unchanged.md"), "UNREVIEWED-unchanged-edit\n", "utf8");
	await rm(join(record.wsRoot, "unchanged-del.md"));
	await writeFile(join(record.wsRoot, "sneaky-after.md"), "UNREVIEWED-new\n", "utf8");

	const fullDiff = await readAgentWorkspaceDiff(agentDir);
	assert.match(fullDiff, /\+reviewed-notes/);
	assert.doesNotMatch(fullDiff, /UNREVIEWED/);
	const notesDiff = await readAgentWorkspaceDiff(agentDir, { paths: ["notes.md", "added.md"] });
	assert.match(notesDiff, /\+reviewed-notes/);
	assert.match(notesDiff, /\+reviewed-added/);
	assert.doesNotMatch(notesDiff, /UNREVIEWED/);

	const applied = await applyAgentWorkspace(agentDir);
	assert.equal(applied.state, "applied");
	assert.equal(await readFile(join(umbrella, "pkg-a", "a.txt"), "utf8"), "a-reviewed\n");
	assert.equal(await readFile(join(umbrella, "notes.md"), "utf8"), "reviewed-notes\n");
	assert.equal(await readFile(join(umbrella, "added.md"), "utf8"), "reviewed-added\n");
	assert.equal(await readFile(join(umbrella, "added-del.md"), "utf8"), "reviewed-added-del\n");
	await assert.rejects(lstat(join(umbrella, "remove-me.md")));
	assert.equal(await readFile(join(umbrella, "unchanged.md"), "utf8"), "keep-me\n");
	assert.equal(await readFile(join(umbrella, "unchanged-del.md"), "utf8"), "also-keep\n");
	await assert.rejects(lstat(join(umbrella, "sneaky-after.md")));

	await writeFile(join(umbrella, "pkg-a", "a.txt"), "a-clean\n", "utf8");
	await writeFile(join(umbrella, "notes.md"), "notes-clean\n", "utf8");
	const legacy = await prepareUmbrella(root, "legacy");
	await writeFile(join(legacy.record.wsRoot, "pkg-a", "a.txt"), "a-legacy-worker\n", "utf8");
	await writeFile(join(legacy.record.wsRoot, "notes.md"), "notes-legacy-worker\n", "utf8");
	await settleAgentWorkspace(legacy.agentDir, legacy.runDir);

	const wsJsonPath = join(legacy.agentDir, "workspace.json");
	const rawRecord = JSON.parse(await readFile(wsJsonPath, "utf8")) as Record<string, unknown>;
	delete rawRecord.settledLooseChanges;
	await writeFile(wsJsonPath, JSON.stringify(rawRecord), "utf8");

	assert.match(await readAgentWorkspaceDiff(legacy.agentDir, { paths: ["pkg-a"] }), /a-legacy-worker/);
	await assert.rejects(applyAgentWorkspace(legacy.agentDir), /legacy|frozen|loose/i);
	assert.equal(await readFile(join(umbrella, "pkg-a", "a.txt"), "utf8"), "a-clean\n");
	assert.equal(await readFile(join(umbrella, "notes.md"), "utf8"), "notes-clean\n");
	await discardAgentWorkspace(legacy.agentDir);

	const corrupt = await prepareUmbrella(root, "corrupt");
	await writeFile(join(corrupt.record.wsRoot, "pkg-a", "a.txt"), "a-corrupt-worker\n", "utf8");
	await writeFile(join(corrupt.record.wsRoot, "notes.md"), "notes-corrupt-worker\n", "utf8");
	await settleAgentWorkspace(corrupt.agentDir, corrupt.runDir);
	const settledRec = await readWorkspaceRecord(corrupt.agentDir);
	const blobPath = settledRec?.settledLooseChanges?.find((c) => c.relPath === "notes.md")?.snapshotPath;
	assert.ok(blobPath);
	await writeFile(blobPath!, "TAMPERED-BLOB\n", "utf8");

	await assert.rejects(applyAgentWorkspace(corrupt.agentDir), /missing or corrupted/i);
	assert.equal(await readFile(join(umbrella, "pkg-a", "a.txt"), "utf8"), "a-clean\n");
	assert.equal(await readFile(join(umbrella, "notes.md"), "utf8"), "notes-clean\n");
	await discardAgentWorkspace(corrupt.agentDir);
});

test("readAgentWorkspaceDiff with paths filter includes matching loose-file patches in active, ready, and applied states", async () => {
	const root = await makeTempDir("herald-loose-diff-paths-");
	const umbrella = join(root, "umbrella");

	await mkdir(umbrella, { recursive: true });
	await writeFile(join(umbrella, "AGENTS.md"), "# Base\n", "utf8");
	await initGitRepo(join(umbrella, "pkg-a"), { "a.txt": "a0\n" });

	const { agentDir, runDir, record } = await prepareUmbrella(root, "paths");

	await writeFile(join(record.wsRoot, "pkg-a", "a.txt"), "a1-member\n", "utf8");
	await writeFile(join(record.wsRoot, "AGENTS.md"), "# Base\nagents-edit\n", "utf8");
	await mkdir(join(record.wsRoot, "docs", "modules", "auth"), { recursive: true });
	await writeFile(join(record.wsRoot, "docs", "modules", "auth", "notes.md"), "deep-auth-notes\n", "utf8");
	await mkdir(join(record.wsRoot, "other"), { recursive: true });
	await writeFile(join(record.wsRoot, "other", "info.md"), "other-info\n", "utf8");

	const activeDocsDiff = await readAgentWorkspaceDiff(agentDir, { paths: ["docs"] });
	assert.match(activeDocsDiff, /diff --git a\/docs\/modules\/auth\/notes\.md b\/docs\/modules\/auth\/notes\.md/);
	assert.match(activeDocsDiff, /\+deep-auth-notes/);
	assert.doesNotMatch(activeDocsDiff, /a1-member/);
	assert.doesNotMatch(activeDocsDiff, /agents-edit/);
	assert.doesNotMatch(activeDocsDiff, /other-info/);

	await settleAgentWorkspace(agentDir, runDir);

	const exactDiff = await readAgentWorkspaceDiff(agentDir, { paths: ["docs/modules/auth/notes.md"] });
	assert.match(exactDiff, /\+deep-auth-notes/);
	assert.doesNotMatch(exactDiff, /a1-member/);
	assert.doesNotMatch(exactDiff, /agents-edit/);

	const dirDiff = await readAgentWorkspaceDiff(agentDir, { paths: ["docs/"] });
	assert.match(dirDiff, /\+deep-auth-notes/);
	assert.doesNotMatch(dirDiff, /other-info/);

	const partialPrefixDiff = await readAgentWorkspaceDiff(agentDir, { paths: ["doc"] });
	assert.doesNotMatch(partialPrefixDiff, /\+deep-auth-notes/);

	const mixedDiff = await readAgentWorkspaceDiff(agentDir, { paths: ["pkg-a/a.txt", "AGENTS.md"] });
	assert.match(mixedDiff, /\+a1-member/);
	assert.match(mixedDiff, /\+agents-edit/);
	assert.doesNotMatch(mixedDiff, /\+deep-auth-notes/);
	assert.doesNotMatch(mixedDiff, /\+other-info/);

	await applyAgentWorkspace(agentDir);
	const appliedDiff = await readAgentWorkspaceDiff(agentDir, { paths: ["docs/modules/auth/notes.md"] });
	assert.match(appliedDiff, /\+deep-auth-notes/);
	assert.doesNotMatch(appliedDiff, /a1-member/);
});

test("worktree operations are bound to the selected run, even after switching branches", async () => {
	const repo = await makeTempDir("herald-owner-");
	await initGitRepo(repo);
	const { manager, ctx } = await createManagerInRepo(repo, async (launch, signal, update) => {
		await writeFile(join(launch.agent.cwd, "sample"), launch.task);
		return writeSession(launch, signal, update);
	});
	try {
		await manager.dispatch([{ name: "writer", task: "first", workspace: "worktree" }], false, ctx);
		const first = manager.lookup("writer");
		const session = ctx.sessionManager as SessionManager;
		const anchor = session.getLeafId()!;
		await manager.dispatch([{ resume: "writer", task: "second" }], false, ctx);
		const second = manager.lookup("writer");
		const tip = session.getLeafId()!;
		await assert.rejects(manager.diff(first), /latest run/);
		session.branch(anchor);
		await manager.selectBranch(ctx);
		assert.equal(manager.lookup("writer").id, first.id);
		await assert.rejects(manager.apply(first), /latest run/);
		await assert.rejects(manager.discard(first), /latest run/);
		await assert.rejects(
			manager.openDiffInEditor(first, {
				exec: async () => {
					throw new Error("unexpected editor");
				},
			}),
			/latest run/,
		);
		await assert.rejects(readFile(join(repo, "sample")), { code: "ENOENT" });
		session.branch(tip);
		await manager.selectBranch(ctx);
		assert.match(await manager.diff(second), /\+second/);
		await manager.apply(second);
		assert.equal(await readFile(join(repo, "sample"), "utf8"), "second");
	} finally {
		await manager.shutdown();
	}
});

test("archived and applied Git patches ignore local diff display settings", async () => {
	const repo = await makeTempDir("herald-prefix-");
	await initGitRepo(repo, { "src/existing.ts": "before\n" });
	git(repo, ["config", "diff.noprefix", "true"]);
	git(repo, ["config", "diff.external", "false"]);
	const { manager, ctx } = await createManagerInRepo(repo, async (launch, signal, update) => {
		await writeFile(join(launch.agent.cwd, "src/added.ts"), "after\n");
		return writeSession(launch, signal, update);
	});
	try {
		await manager.dispatch([{ name: "writer", task: "edit", workspace: "worktree" }], false, ctx);
		const job = manager.lookup("writer");
		assert.equal(job.entry.details?.worktree?.state, "ready", job.entry.error ?? "expected a settled patch");
		for (const paths of [undefined, ["src/added.ts"]]) {
			assert.match(await manager.diff(job, paths), /diff --git a\/src\/added.ts b\/src\/added.ts/);
		}
		await manager.apply(job);
		assert.equal(await readFile(join(repo, "src/added.ts"), "utf8"), "after\n");
		await assert.rejects(readFile(join(repo, "added.ts")), { code: "ENOENT" });
	} finally {
		await manager.shutdown();
	}
});

test("a failed loose-file scan is reported to the parent and preserves work for recovery", async () => {
	const root = await makeTempDir("herald-incomplete-");
	await initGitRepo(join(root, "service"));
	const { manager, ctx, reopen } = await createManagerInRepo(root, async (launch, signal, update) => {
		const folder = join(launch.agent.cwd, ...Array.from({ length: 20 }, () => "nested"));
		await mkdir(folder, { recursive: true });
		await writeFile(join(folder, "draft"), "keep");
		return writeSession(launch, signal, update);
	});
	try {
		const batch = await manager.dispatch([{ name: "worker", task: "draft", workspace: "worktree" }], false, ctx);
		const job = batch.tasks[0]!;
		assert.equal(job.status, "failed");
		assert.equal(job.failureKind, "runtime");
		assert.match(job.error ?? "", /incomplete loose-file scan/i);
		assert.equal(job.details?.outcome, undefined);
		assert.equal(await readFile(join(job.details!.cwd, "nested/".repeat(20), "draft"), "utf8"), "keep");
		const { dir } = manager.lookup("worker");
		const interrupted = { ...job, status: "running", error: undefined, failureKind: undefined };
		const result = { version: 1, status: "completed", outcome: "done", output: "done", finishedAt: Date.now() };
		await writeFile(join(dir, "state.json"), JSON.stringify(interrupted));
		await writeFile(join(dir, "result.json"), JSON.stringify(result));
		await writeFile(join(dir, "exit-code"), "0");
		const restored = await reopen();
		try {
			const recovered = restored.lookup("worker").entry;
			assert.equal(recovered.status, "failed");
			assert.equal(recovered.failureKind, "recovery");
			assert.match(recovered.error ?? "", /incomplete loose-file scan/i);
			assert.equal(recovered.details?.outcome, undefined);
		} finally {
			await restored.shutdown();
		}
		await manager.discard(manager.lookup("worker"));
	} finally {
		await manager.shutdown();
	}
});

test("settling an empty handoff records the empty workspace even after reopening", async () => {
	const repo = await makeTempDir("herald-empty-handoff-");
	await initGitRepo(repo);
	const { manager, ctx, reopen } = await createManagerInRepo(repo, writeSession);
	try {
		await manager.dispatch([{ name: "editor", task: "inspect", handoff: true, workspace: "worktree" }], false, ctx);
		const job = manager.lookup("editor");
		await writeFile(join(job.dir, "exit-code"), "0");
		assert.match(await manager.apply(job), /no changes/i);
		const restored = await reopen();
		try {
			assert.equal(restored.lookup("editor").entry.details?.worktree?.state, "empty");
		} finally {
			await restored.shutdown();
		}
	} finally {
		await manager.shutdown();
	}
});

test("origin changes during a run do not change the reviewed loose-file base", async () => {
	const root = await makeTempDir("herald-loose-base-");
	const umbrella = join(root, "umbrella");
	await initGitRepo(join(umbrella, "pkg-a"));
	const file = join(umbrella, "notes.md");
	await writeFile(file, "base\n");
	const { agentDir, runDir, record } = await prepareUmbrella(root, "notes");
	await writeFile(join(record.wsRoot, "notes.md"), "worker\n");
	await writeFile(file, "parent\n");
	assert.match(await readAgentWorkspaceDiff(agentDir), /-base\n\+worker/);
	const report = await settleAgentWorkspace(agentDir, runDir);
	assert.equal(report?.state, "ready");
	assert.match(await readAgentWorkspaceDiff(agentDir, { paths: ["notes.md"] }), /-base\n\+worker/);
	await assert.rejects(applyAgentWorkspace(agentDir), /conflicts in: notes.md/);
	assert.equal(await readFile(file, "utf8"), "parent\n");
	await writeFile(file, "worker\n");
	assert.equal((await applyAgentWorkspace(agentDir)).state, "applied");
});

test("incomplete origin scans fail before a worker sees a partial loose-file copy", async () => {
	const root = await makeTempDir("herald-partial-umbrella-");
	const umbrella = join(root, "umbrella");
	await initGitRepo(join(umbrella, "pkg-a"));
	const dir = join(umbrella, "sub/".repeat(20));
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "input"), "unchanged");
	await assert.rejects(prepareUmbrella(root, "partial"), /incomplete loose-file scan/i);
	assert.equal(await readFile(join(dir, "input"), "utf8"), "unchanged");
});

test("manager can start an independent candidate from a checkpoint, restore the source and reject changed bases", async () => {
	const cwd = await makeTempDir("herald-checkpoint-manager-");
	await initGitRepo(cwd, { "app.txt": "base\n" });
	const { manager, ctx } = await createManagerInRepo(
		cwd,
		async (launch, signal, update) => {
			const file = join(launch.agent.cwd, "app.txt");
			if (launch.agent.name === "candidate") assert.equal(await readFile(file, "utf8"), "v1\n");
			await writeFile(file, `${launch.task}\n`);
			return {
				...(await writeSession(launch, signal, update)),
				postEditCheck: { edited: true, verified: true, revision: "previous" },
			};
		},
		2,
	);
	try {
		await manager.dispatch([{ name: "source", workspace: "worktree", task: "v1" }], false, ctx);
		await manager.checkpoint(manager.lookup("source"), "save", "stable");
		await manager.dispatch([{ resume: "source", task: "v2" }], false, ctx);
		const source = manager.lookup("source");
		const fromCheckpoint = { agent: "source", name: "stable" };
		const batch = await manager.dispatch(
			[{ name: "candidate", workspace: "worktree", task: "v3", fromCheckpoint }],
			false,
			ctx,
		);
		assert.equal(batch.tasks[0].status, "completed", batch.tasks[0].error ?? "candidate failed");
		assert.match(await manager.apply(manager.lookup("candidate"), { dryRun: true }), /\+v3/);
		assert.match(await manager.diff(source), /\+v2/);
		await manager.checkpoint(source, "restore", "stable");
		assert.equal(source.entry.details?.postEditCheck, undefined);
		assert.match(await manager.diff(source), /\+v1/);
		assert.equal(await readFile(join(cwd, "app.txt"), "utf8"), "base\n");
		await writeFile(join(cwd, "app.txt"), "drift\n");
		const rejected = await manager.dispatch(
			[{ name: "drift", workspace: "worktree", task: "v4", fromCheckpoint }],
			false,
			ctx,
		);
		assert.match(rejected.tasks[0].error ?? "", /base changed/i);
		assert.equal(await readFile(join(cwd, "app.txt"), "utf8"), "drift\n");
	} finally {
		await manager.shutdown();
	}
}, 15000);
