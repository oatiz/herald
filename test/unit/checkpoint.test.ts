import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkpoint } from "../../src/checkpoint.ts";
import {
	markAgentWorkspaceActive,
	prepareAgentWorkspace,
	readWorkspaceRecord,
	settleAgentWorkspace,
} from "../../src/worktree.ts";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture(backend: "git" | "jj" = "git") {
	const root = await realpath(await mkdtemp(join(tmpdir(), "herald-checkpoint-")));
	roots.push(root);
	const cwd = join(root, "repo");
	const baseDir = join(root, "state");
	const agentDir = join(baseDir, "agents", "writer");
	await mkdir(cwd);
	const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
	git("init", "-q");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");
	await writeFile(join(cwd, ".gitignore"), ".env\ncache/\n");
	await writeFile(join(cwd, "tracked"), "base\n");
	git("add", "-A");
	git("commit", "-qm", "fixture");
	if (backend === "jj") execFileSync("jj", ["git", "init", "--colocate"], { cwd });
	await writeFile(join(cwd, "tracked"), "staged\n");
	git("add", "tracked");
	await writeFile(join(cwd, "tracked"), "main dirty\n");
	const { wsRoot: ws } = await prepareAgentWorkspace({
		agentId: "writer",
		agentDir,
		baseDir,
		cwd,
		config: { backend },
	});
	await writeFile(join(ws, "tracked"), "first\n");
	await writeFile(join(ws, ".env"), "private");
	await mkdir(join(ws, "src"));
	await writeFile(join(ws, "src", "new file"), Buffer.from([0, 255]), { mode: 0o755 });
	const settle = async (id: string) =>
		assert.equal((await settleAgentWorkspace(agentDir, join(agentDir, "runs", id)))?.state, "ready");
	await settle("first");
	return { cwd, ws, agentDir, settle };
}

for (const backend of ["git", "jj"] as const) {
	test(`${backend}: checkpoints restore settled bytes, preserve dirty work and fork independently`, async () => {
		const { cwd, ws, agentDir, settle } = await fixture(backend);
		const mainIndex = await readFile(join(cwd, ".git", "index"));
		const wsIndex = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-path", "index"], {
			cwd: ws,
			encoding: "utf8",
		}).trim();
		const index = await readFile(wsIndex);
		await checkpoint(agentDir, "save", "v1");
		assert.match(await checkpoint(agentDir, "list"), /v1/);
		assert.deepEqual(await readFile(wsIndex), index);
		await markAgentWorkspaceActive(agentDir);
		await writeFile(join(ws, "tracked"), "second\n");
		await rm(join(ws, "src", "new file"));
		await writeFile(join(ws, "later"), "keep\n");
		await settle("second");
		const secondIndex = await readFile(wsIndex);
		await assert.rejects(checkpoint(agentDir, "save", "v1"), /already exists/);
		const diff = await checkpoint(agentDir, "diff", "v1");
		assert.match(diff, /-first\n\+second/);
		assert.match(diff, /later/);
		assert.doesNotMatch(diff, /private/);
		const fork = (await checkpoint(agentDir, "fork", "v1")).split("\n").at(-1) as string;
		assert.equal((await lstat(fork)).mode & 0o777, 0o700);
		for (const path of [".git", ".jj", ".env", "later"])
			await assert.rejects(lstat(join(fork, path)), { code: "ENOENT" });
		assert.equal(await readFile(join(fork, "tracked"), "utf8"), "first\n");
		await writeFile(join(fork, "tracked"), "fork edit\n");
		assert.equal(await readFile(join(ws, "tracked"), "utf8"), "second\n");
		const restored = await checkpoint(agentDir, "restore", "v1");
		assert.equal((await readWorkspaceRecord(agentDir))?.state, "active");
		assert.equal((await readWorkspaceRecord(agentDir))?.latestReport, undefined);
		assert.equal(await readFile(join(ws, "tracked"), "utf8"), "first\n");
		assert.deepEqual(await readFile(join(ws, "src", "new file")), Buffer.from([0, 255]));
		assert.ok((await lstat(join(ws, "src", "new file"))).mode & 0o100);
		await assert.rejects(lstat(join(ws, "later")), { code: "ENOENT" });
		assert.equal(await readFile(join(ws, ".env"), "utf8"), "private");
		assert.deepEqual(await readFile(wsIndex), secondIndex);
		assert.deepEqual(await readFile(join(cwd, ".git", "index")), mainIndex);
		assert.equal(await readFile(join(cwd, "tracked"), "utf8"), "main dirty\n");
		await settle("restored");
		const recovery = restored.match(/recovery-[\w-]+/)?.[0];
		assert.ok(recovery);
		assert.ok((await checkpoint(agentDir, "list")).includes(recovery));
		await checkpoint(agentDir, "restore", recovery);
		assert.equal(await readFile(join(ws, "later"), "utf8"), "keep\n");
		assert.equal(await readFile(join(ws, "tracked"), "utf8"), "second\n");
	});
}

test("invalid names, active workspaces, drift and symlink collisions cannot overwrite work", async () => {
	const { agentDir, ws, cwd } = await fixture();
	for (const name of [undefined, "", ".", "..", "../escape", "bad/name", "bad\\name", "-opt", "a".repeat(65)]) {
		await assert.rejects(checkpoint(agentDir, "save", name));
	}
	await checkpoint(agentDir, "save", "good");
	await writeFile(join(ws, "tracked"), "drift\n");
	await assert.rejects(checkpoint(agentDir, "restore", "good"));
	assert.equal(await readFile(join(ws, "tracked"), "utf8"), "drift\n");
	await writeFile(join(ws, "tracked"), "first\n");
	await writeFile(join(ws, "extra"), "not settled\n");
	assert.match(await checkpoint(agentDir, "diff", "good"), /\+not settled/);
	await assert.rejects(checkpoint(agentDir, "restore", "good"));
	assert.equal(await readFile(join(ws, "extra"), "utf8"), "not settled\n");
	await rm(join(ws, "extra"));
	await rm(join(ws, "src"), { recursive: true });
	await symlink(cwd, join(ws, "src"));
	await assert.rejects(checkpoint(agentDir, "restore", "good"));
	await assert.rejects(lstat(join(cwd, "new file")), { code: "ENOENT" });
	await markAgentWorkspaceActive(agentDir);
	await assert.rejects(checkpoint(agentDir, "restore", "good"), /ready/);
});

test("restore refuses newly ignored destinations before changing other files", async () => {
	const { agentDir, ws, cwd, settle } = await fixture();
	await checkpoint(agentDir, "save", "good");
	await rm(join(ws, "src", "new file"));
	await writeFile(join(ws, "tracked"), "second\n");
	await settle("changed");
	await writeFile(join(cwd, ".git", "info", "exclude"), "src/\n");
	await assert.rejects(checkpoint(agentDir, "restore", "good"));
	assert.equal(await readFile(join(ws, "tracked"), "utf8"), "second\n");
	assert.equal((await readWorkspaceRecord(agentDir))?.state, "ready");
	await writeFile(join(ws, "src", "new file"), "ignored");
	await assert.rejects(checkpoint(agentDir, "restore", "good"));
	assert.equal(await readFile(join(ws, "src", "new file"), "utf8"), "ignored");
});

test("refuses to copy unignored secrets or restore over staged drift", async () => {
	const { agentDir, ws, settle } = await fixture();
	await checkpoint(agentDir, "save", "good");
	await writeFile(join(ws, ".env.local"), "sensitive");
	await settle("secret");
	await assert.rejects(checkpoint(agentDir, "save", "secret"), /secret/);
	await assert.rejects(checkpoint(agentDir, "diff", "good"), /secret/);
	await rm(join(ws, ".env.local"));
	await writeFile(join(ws, "tracked"), "second\n");
	await settle("changed");
	execFileSync("git", ["add", "tracked"], { cwd: ws });
	await assert.rejects(checkpoint(agentDir, "restore", "good"));
	assert.equal(await readFile(join(ws, "tracked"), "utf8"), "second\n");
	assert.equal(execFileSync("git", ["show", ":tracked"], { cwd: ws, encoding: "utf8" }), "second\n");
});

test("missing, redirected, and damaged checkpoints cannot replace the ready checkout", async () => {
	const { agentDir, ws, cwd } = await fixture();
	const store = join(agentDir, "checkpoints");
	await symlink(cwd, store);
	await assert.rejects(checkpoint(agentDir, "save", "bad"), /private/);
	await rm(store);
	await assert.rejects(checkpoint(agentDir, "restore", "missing"), /No checkpoint/);
	await checkpoint(agentDir, "save", "good");
	const saved = join(store, "good.snapshot");
	const data = await readFile(saved);
	assert.equal((await lstat(saved)).mode & 0o777, 0o400);
	await rm(saved);
	await writeFile(saved, data.subarray(0, data.length - 1));
	await assert.rejects(checkpoint(agentDir, "restore", "good"), /Damaged/);
	assert.equal((await readWorkspaceRecord(agentDir))?.state, "ready");
	assert.equal(await readFile(join(ws, "tracked"), "utf8"), "first\n");
});
