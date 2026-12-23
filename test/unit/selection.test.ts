import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applyAgentWorkspace,
	childWorktreeEnv,
	prepareAgentWorkspace,
	readAgentWorkspaceDiff,
	readWorkspaceRecord,
	settleAgentWorkspace,
} from "../../src/worktree.ts";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const text = "start\n1\n2\n3\n4\n5\n6\n7\n8\n9\nend\n";
const edited = text.replace("start", "first").replace("end", "last");

async function workspace({ umbrella = false, backend = "git" }: { umbrella?: boolean; backend?: "git" | "jj" } = {}) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "herald-selection-")));
	roots.push(root);
	const baseDir = join(root, "state");
	const agentDir = join(baseDir, "agents", "pick");
	const runDir = join(agentDir, "runs", "run");
	const cwd = join(root, "main");
	const repo = umbrella ? join(cwd, "pkg") : cwd;
	await mkdir(repo, { recursive: true });
	if (umbrella) await writeFile(join(cwd, "notes"), "before\n");
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: repo, env: { ...process.env, ...childWorktreeEnv() } });
	git("init", "-q");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");
	await writeFile(join(repo, "doc"), text);
	await writeFile(join(repo, "other"), "base\n");
	await writeFile(join(repo, "binary"), Buffer.from([0, 3]));
	git("add", "-A");
	git("commit", "-qm", "initial");
	const jj = (...args: string[]) =>
		execFileSync("jj", args, { cwd: repo, encoding: "utf8", env: { ...process.env, ...childWorktreeEnv() } });
	if (backend === "jj")
		jj("git", "init", "--colocate", "--config", 'user.name="Test"', "--config", 'user.email="test@example.com"');
	const record = await prepareAgentWorkspace({
		agentId: "pick",
		baseDir,
		agentDir,
		runDir,
		cwd,
		config: { backend },
	});
	const worker = record.members[0]!.wsRepoPath;
	return {
		agentDir,
		cwd,
		repo,
		git,
		jj,
		worker,
		wsRoot: record.wsRoot,
		settle: () => settleAgentWorkspace(agentDir, runDir),
	};
}

test("dry-run previews the merged net patch without writing files, the index or workspace state", async () => {
	const { agentDir, repo, git, worker, settle } = await workspace();
	await writeFile(join(worker, "doc"), edited);
	await writeFile(join(worker, "other"), "common\n");
	await settle();
	await writeFile(join(worker, "doc"), "unreviewed\n");
	await writeFile(join(repo, "other"), "common\n");
	git("add", "other");
	const main = text.replace("start", "first");
	await writeFile(join(repo, "doc"), main);
	const index = await readFile(join(repo, ".git/index"));
	const before = await readWorkspaceRecord(agentDir);
	const report = await applyAgentWorkspace(agentDir, { dryRun: true });
	assert.equal(await readFile(join(repo, "doc"), "utf8"), main);
	assert.deepEqual(await readFile(join(repo, ".git/index")), index);
	assert.deepEqual(await readWorkspaceRecord(agentDir), before);
	assert.equal(await readFile(join(worker, "doc"), "utf8"), "unreviewed\n");
	assert.equal(report.state, "ready");
	assert.deepEqual(report.changedFiles, [{ path: "doc", status: "modified", additions: 1, deletions: 1 }]);
	assert.match(report.previewDiff ?? "", /\+last/);
	assert.doesNotMatch(report.previewDiff ?? "", /\+first|common|unreviewed/);
});

test("preflight reports conflicts, but picking another file skips them and leaves the remaining work ready", async () => {
	const { agentDir, repo, worker, settle } = await workspace();
	await writeFile(join(worker, "doc"), edited);
	await writeFile(join(worker, "other"), "worker\n");
	await settle();
	await writeFile(join(worker, "doc"), "unreviewed\n");
	await writeFile(join(repo, "other"), "conflict\n");
	const before = await readWorkspaceRecord(agentDir);
	await assert.rejects(applyAgentWorkspace(agentDir, { dryRun: true }), /conflicts in: other/);
	await assert.rejects(applyAgentWorkspace(agentDir, { paths: ["doc", "other"] }), /conflicts in: other/);
	assert.equal(await readFile(join(repo, "doc"), "utf8"), text);
	const picked = await applyAgentWorkspace(agentDir, { paths: ["doc"] });
	assert.equal(picked.state, "ready");
	assert.deepEqual(
		picked.changedFiles.map((f) => f.path),
		["doc"],
	);
	assert.equal(await readFile(join(repo, "doc"), "utf8"), edited);
	assert.equal(await readFile(join(repo, "other"), "utf8"), "conflict\n");
	await writeFile(join(repo, "other"), "base\n");
	const remaining = await applyAgentWorkspace(agentDir, { dryRun: true });
	assert.deepEqual(
		remaining.changedFiles.map((f) => f.path),
		["other"],
	);
	await applyAgentWorkspace(agentDir, { paths: ["other"] });
	assert.equal(await readFile(join(repo, "other"), "utf8"), "worker\n");
	assert.deepEqual(await readWorkspaceRecord(agentDir), before);
	assert.equal(await readFile(join(worker, "doc"), "utf8"), "unreviewed\n");
});

test("picks one numbered text hunk from the frozen result and merges concurrent main edits", async () => {
	const { agentDir, repo, worker, settle } = await workspace();
	await writeFile(join(worker, "doc"), edited.replace("first", "first\nextra"));
	await settle();
	await writeFile(join(worker, "doc"), "unreviewed\n");
	const main = text.replace("start", "main");
	await writeFile(join(repo, "doc"), main);
	const pick = { paths: ["doc"], hunks: [2] };
	const preview = await applyAgentWorkspace(agentDir, { ...pick, dryRun: true });
	assert.deepEqual([preview.additions, preview.deletions], [1, 1]);
	assert.match(preview.previewDiff ?? "", /\+last/);
	assert.doesNotMatch(preview.previewDiff ?? "", /first|extra|unreviewed/);
	assert.equal(await readFile(join(repo, "doc"), "utf8"), main);
	await applyAgentWorkspace(agentDir, pick);
	assert.equal(await readFile(join(repo, "doc"), "utf8"), main.replace("end", "last"));
	assert.equal((await readWorkspaceRecord(agentDir))?.state, "ready");
	assert.deepEqual((await applyAgentWorkspace(agentDir, pick)).changedFiles, []);
	await assert.rejects(applyAgentWorkspace(agentDir, { paths: ["doc"], hunks: [1] }), /conflicts in: doc/);
});

test("rejects unsafe or missing picks, unsupported hunks and partial renames before writing anything", async () => {
	const { agentDir, repo, worker, settle } = await workspace();
	await rename(join(worker, "other"), join(worker, "renamed"));
	await writeFile(join(worker, "doc"), edited);
	await writeFile(join(worker, "added"), "new\n");
	await writeFile(join(worker, "binary"), Buffer.from([0, 1, 2]));
	await settle();
	for (const options of [
		{ paths: [] },
		{ paths: ["doc", "absent"] },
		{ paths: ["."] },
		{ paths: ["../doc"] },
		{ paths: [":(glob)*"] },
		{ paths: ["other"] },
		{ paths: ["renamed"] },
		{ hunks: [1] },
		{ paths: ["doc", "added"], hunks: [1] },
		{ paths: ["added"], hunks: [1] },
		{ paths: ["binary"], hunks: [1] },
		...[[], [0], [-1], [1.5], [1, 1], [3]].map((hunks) => ({ paths: ["doc"], hunks })),
	])
		await assert.rejects(applyAgentWorkspace(agentDir, options));
	assert.equal(await readFile(join(repo, "doc"), "utf8"), text);
	assert.equal(await readFile(join(repo, "other"), "utf8"), "base\n");
	await applyAgentWorkspace(agentDir, { paths: ["other", "renamed"] });
	await assert.rejects(readFile(join(repo, "other")), { code: "ENOENT" });
	assert.equal(await readFile(join(repo, "renamed"), "utf8"), "base\n");
});

test("umbrella selection previews and applies only net frozen changes across repositories and loose files", async () => {
	const { agentDir, cwd, repo, wsRoot, worker, settle } = await workspace({ umbrella: true });
	await writeFile(join(worker, "doc"), edited);
	await writeFile(join(wsRoot, "notes"), "reviewed\n");
	await settle();
	await writeFile(join(wsRoot, "notes"), "unreviewed\n");
	await assert.rejects(applyAgentWorkspace(agentDir, { paths: ["notes"], hunks: [1] }));
	const preview = await applyAgentWorkspace(agentDir, { paths: ["pkg/doc", "notes"], dryRun: true });
	assert.match(preview.previewDiff ?? "", /diff --git a\/pkg\/doc b\/pkg\/doc/);
	assert.match(preview.previewDiff ?? "", /\+reviewed/);
	assert.equal(await readFile(join(cwd, "notes"), "utf8"), "before\n");
	await applyAgentWorkspace(agentDir, { paths: ["notes"] });
	assert.equal(await readFile(join(cwd, "notes"), "utf8"), "reviewed\n");
	assert.equal(await readFile(join(repo, "doc"), "utf8"), text);
	const remaining = await applyAgentWorkspace(agentDir, { dryRun: true });
	assert.deepEqual(
		remaining.changedFiles.map((f) => f.path),
		["pkg/doc"],
	);
	assert.doesNotMatch(remaining.previewDiff ?? "", /notes/);
	await applyAgentWorkspace(agentDir, { paths: ["pkg/doc"] });
	assert.equal(await readFile(join(repo, "doc"), "utf8"), edited);
	const final = await applyAgentWorkspace(agentDir);
	assert.equal(final.state, "applied");
	assert.deepEqual(final.changedFiles, []);
	assert.match(await readAgentWorkspaceDiff(agentDir), /2 files changed[\s\S]+\+reviewed/);
});

test("jj dry-run includes unsnapshotted edits without moving @ or writing the colocated index", async () => {
	const { agentDir, repo, jj, worker, settle } = await workspace({ backend: "jj" });
	await writeFile(join(worker, "doc"), edited);
	await settle();
	const main = text.replace("start", "first");
	await writeFile(join(repo, "doc"), main);
	const operation = () => jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id");
	const before = operation();
	const index = await readFile(join(repo, ".git/index"));
	const report = await applyAgentWorkspace(agentDir, { dryRun: true });
	assert.match(report.previewDiff ?? "", /\+last/);
	assert.doesNotMatch(report.previewDiff ?? "", /\+first/);
	assert.equal(await readFile(join(repo, "doc"), "utf8"), main);
	assert.deepEqual(await readFile(join(repo, ".git/index")), index);
	assert.equal(operation(), before);
	await applyAgentWorkspace(agentDir, { paths: ["doc"], hunks: [2] });
	assert.equal(await readFile(join(repo, "doc"), "utf8"), edited);
});

test("selection treats bracketed route names as literal paths", async () => {
	const { agentDir, repo, worker, settle } = await workspace();
	for (const part of ["[id]", "i"]) {
		await mkdir(join(worker, "app", part), { recursive: true });
		await writeFile(join(worker, "app", part, "page.tsx"), part);
	}
	await settle();
	const path = "app/[id]/page.tsx";
	await applyAgentWorkspace(agentDir, { paths: [path] });
	assert.equal(await readFile(join(repo, path), "utf8"), "[id]");
	await assert.rejects(readFile(join(repo, "app/i/page.tsx")), { code: "ENOENT" });
});
