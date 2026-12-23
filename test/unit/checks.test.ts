import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CheckTracker, sourceRevision } from "../../src/checks.ts";

const dirs: string[] = [];

afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
	return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], {
		cwd,
		encoding: "utf8",
	});
}

async function repo() {
	const dir = await mkdtemp(join(tmpdir(), "herald-checks-"));
	dirs.push(dir);
	const root = join(dir, "repo");
	git(dir, "init", "-q", root);
	await writeFile(join(root, "file"), "base");
	git(root, "add", "file");
	git(root, "commit", "-qm", "base");
	return { dir, root };
}

test("staging and committing verified bytes keep the check valid, but same-size edits do not", async () => {
	const { root } = await repo();
	const file = join(root, "file");
	await writeFile(file, "edit");
	const tracker = new CheckTracker(["test"]);
	await tracker.start("1", { command: "test" }, root);
	tracker.end("1", "bash", { details: { exitCode: 0 } }, false);
	git(root, "add", "file");
	assert.equal((await tracker.finish(root))?.verified, true);
	git(root, "commit", "-qm", "edit");
	assert.equal((await tracker.finish(root))?.verified, true);
	await writeFile(file, "next");
	assert.equal((await tracker.finish(root))?.verified, false);
});

test("a dirty snapshot worktree and the applied checkout have the same revision", async () => {
	const { dir, root } = await repo();
	const snapshot = join(dir, "snapshot");
	git(root, "worktree", "add", "-q", "--detach", snapshot);
	for (const cwd of [root, snapshot]) await writeFile(join(cwd, "file"), "dirty base");
	git(snapshot, "add", "-A");
	git(snapshot, "commit", "-qm", "snapshot");
	for (const cwd of [root, snapshot]) await writeFile(join(cwd, "a new\nfile"), "applied");
	const expected = await sourceRevision(snapshot);
	assert.ok(expected);
	const index = join(root, ".git/index");
	const before = await readFile(index);
	const objects = git(root, "count-objects");
	assert.equal(await sourceRevision(root), expected);
	assert.deepEqual(await readFile(index), before);
	assert.equal(git(root, "count-objects"), objects);
	await writeFile(join(root, "a new\nfile"), "changed");
	const changed = await sourceRevision(root);
	assert.ok(changed);
	assert.notEqual(changed, expected);
	git(root, "add", "-A");
	assert.equal(await sourceRevision(root), changed);
});

test("deletions change the revision only when the file disappears", async () => {
	const { root } = await repo();
	const base = await sourceRevision(root);
	assert.equal(base, "03742f41c2c30be5730d6decf3babc4568b9c627d974b9af49b7b90a3f5bca63");
	await rm(join(root, "file"));
	const deleted = await sourceRevision(root);
	assert.ok(deleted);
	assert.notEqual(deleted, base);
	git(root, "add", "-u");
	assert.equal(await sourceRevision(root), deleted);
	await writeFile(join(root, "file"), "base");
	assert.equal(await sourceRevision(root), base);
});

test("unsupported roots, oversized files and gitlinks cannot verify a check", async () => {
	const { dir, root } = await repo();
	const plain = join(dir, "plain");
	await mkdir(plain);
	assert.equal(await sourceRevision(plain), undefined);
	assert.ok(await sourceRevision(dir));
	await truncate(join(root, "file"), 32 * 1024 * 1024 + 1);
	assert.equal(await sourceRevision(root), undefined);
	await writeFile(join(root, "file"), "base");
	git(root, "clone", "-q", "--local", root, "sub");
	git(root, "update-index", "--add", "--cacheinfo", `160000,${git(root, "rev-parse", "HEAD").trim()},sub`);
	await writeFile(join(root, "sub/file"), "dirty");
	assert.equal(await sourceRevision(root), undefined);
});
