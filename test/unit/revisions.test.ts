import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rename, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectRevision, sourceRevision } from "../../src/checks.ts";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function workspace(...repos: string[]) {
	const cwd = await mkdtemp(join(tmpdir(), "herald-revision-"));
	dirs.push(cwd);
	for (const repo of repos) execFileSync("git", ["init", "-q", repo], { cwd });
	return cwd;
}

async function revision(cwd: string) {
	const value = await sourceRevision(cwd);
	assert.ok(value);
	return value;
}

test("verification supports a Git listing over 1 MiB, 2,048 files and 32 MiB combined", async () => {
	const cwd = await workspace(".");
	for (const file of ["a", "b"]) {
		await writeFile(join(cwd, file), "");
		await truncate(join(cwd, file), 17 * 1024 * 1024);
	}
	const large = await revision(cwd);
	const longPathPrefix = join(cwd, "a".repeat(180), "b".repeat(180), "c".repeat(180));
	await mkdir(longPathPrefix, { recursive: true });
	for (let i = 0; i < 2050; i++) await writeFile(join(longPathPrefix, `file-${i}`), "");
	const many = await revision(cwd);
	assert.notEqual(many, large);
	await rm(join(longPathPrefix, "file-2049"));
	assert.notEqual(await revision(cwd), many);
});

test("umbrella evidence covers child roots, loose files and executable bits, but not ignored output", async () => {
	const cwd = await workspace("z", "a");
	await writeFile(join(cwd, "z/.gitignore"), "output\n");
	await writeFile(join(cwd, "z/file"), "a");
	await writeFile(join(cwd, "a/file"), "b");
	await mkdir(join(cwd, "notes"));
	await writeFile(join(cwd, "notes/todo"), "todo");
	const base = await revision(cwd);
	await writeFile(join(cwd, "z/output"), "ignored");
	await mkdir(join(cwd, "node_modules"));
	await writeFile(join(cwd, "node_modules/artifact"), "ignored");
	assert.equal(await revision(cwd), base);
	await chmod(join(cwd, "z/file"), 0o755);
	const executable = await revision(cwd);
	assert.notEqual(executable, base);
	await rm(join(cwd, "notes/todo"));
	const deleted = await revision(cwd);
	assert.notEqual(deleted, executable);
	await writeFile(join(cwd, "a/file"), "c");
	const changed = await revision(cwd);
	assert.notEqual(changed, deleted);
	await rename(join(cwd, "z"), join(cwd, "y"));
	assert.notEqual(await revision(cwd), changed);
});

async function partial(cwd: string, paths: string[]) {
	const result = await inspectRevision(cwd, paths);
	assert.equal(result.partial, true);
	assert.ok(result.revision, result.reason ?? "Expected a scoped revision");
	return result.revision;
}

test("scopes are literal, cwd-relative and distinct from full proof even when they cover every file", async () => {
	const cwd = await workspace(".");
	const dir = join(cwd, "src");
	await mkdir(dir);
	await writeFile(join(dir, "a[1]"), "one");
	await writeFile(join(dir, "a1"), "two");
	const fullResult = await inspectRevision(cwd);
	assert.equal(fullResult.partial, false);
	assert.ok(fullResult.revision);
	assert.ok(fullResult.indexRevision);
	const full = fullResult.revision;
	assert.equal(await sourceRevision(cwd), full);
	assert.deepEqual(await inspectRevision(dir), fullResult);
	assert.notEqual(await partial(cwd, ["."]), full);
	const all = await partial(dir, ["a[1]", "a1"]);
	assert.notEqual(all, full);
	assert.equal(await partial(cwd, ["src/a1", "src/a[1]"]), all);
	const single = await partial(dir, ["a[1]"]);
	await writeFile(join(dir, "a1"), "edited");
	assert.equal(await partial(dir, ["a[1]"]), single);
	assert.notEqual(await partial(dir, ["a[1]", "a1"]), all);
});

test("an explicit umbrella scope can exclude oversized files but never silently drops a requested path", async () => {
	const cwd = await workspace("a", "b");
	await writeFile(join(cwd, "a/file"), "one");
	await writeFile(join(cwd, "b/large"), "");
	await truncate(join(cwd, "b/large"), 32 * 1024 * 1024 + 1);
	await writeFile(join(cwd, "notes"), "notes");
	const result = await inspectRevision(cwd);
	assert.equal(result.partial, false);
	assert.equal(result.revision, undefined);
	assert.equal(result.indexRevision, undefined);
	assert.ok(result.reason);
	const base = await partial(cwd, ["a", "notes"]);
	await writeFile(join(cwd, "notes"), "changed");
	assert.notEqual(await partial(cwd, ["a", "notes"]), base);
	await rm(join(cwd, "notes"));
	const missing = await inspectRevision(cwd, ["a", "notes"]);
	assert.equal(missing.revision, undefined);
	assert.equal(missing.indexRevision, undefined);
	assert.ok(missing.reason);
});

test("cached evidence detects same-size rewrites with restored mtime, replacements and deletions", async () => {
	const cwd = await workspace("repo");
	const file = join(cwd, "repo/file");
	const time = new Date("2020-01-01");
	await writeFile(file, "one");
	await utimes(file, time, time);
	const original = await revision(cwd);
	assert.equal(await revision(cwd), original);
	await writeFile(file, "two");
	await utimes(file, time, time);
	const rewritten = await revision(cwd);
	assert.notEqual(rewritten, original);
	await writeFile(join(cwd, "replacement"), "one");
	await utimes(join(cwd, "replacement"), time, time);
	await rename(join(cwd, "replacement"), file);
	assert.equal(await revision(cwd), original);
	await rm(file);
	assert.notEqual(await revision(cwd), original);
	await rename(join(cwd, "repo"), join(cwd, "other"));
	const empty = await revision(cwd);
	await rename(join(cwd, "other"), join(cwd, "repo"));
	assert.notEqual(await revision(cwd), empty);
});

test("unsafe, missing and ignored selections fail closed, including symlink traversal", async () => {
	const cwd = await workspace(".");
	const other = await workspace(".");
	await writeFile(join(other, "outside"), "outside");
	await symlink(other, join(cwd, "link"));
	await writeFile(join(cwd, ".gitignore"), "ignored\n");
	await writeFile(join(cwd, "ignored"), "ignored");
	const before = await revision(cwd);
	await writeFile(join(other, "outside"), "changed");
	assert.equal(await revision(cwd), before);
	for (const paths of [
		[],
		[""],
		["../outside"],
		[".git/index"],
		["a/../b"],
		[other],
		["link"],
		["link/outside"],
		["ignored"],
		[".gitignore", "missing"],
	]) {
		const result = await inspectRevision(cwd, paths);
		assert.equal(result.partial, true);
		assert.equal(result.revision, undefined, JSON.stringify(paths));
		assert.equal(result.indexRevision, undefined, JSON.stringify(paths));
		assert.ok(result.reason);
	}
});

test("aggregate byte limits refuse a full proof before reading an oversized checkout", async () => {
	const cwd = await workspace(".");
	for (let i = 0; i < 33; i++) {
		const file = join(cwd, `large-${i}`);
		await writeFile(file, "");
		await truncate(file, 32 * 1024 * 1024);
	}
	const result = await inspectRevision(cwd);
	assert.equal(result.partial, false);
	assert.equal(result.revision, undefined);
	assert.equal(result.indexRevision, undefined);
	assert.ok(result.reason);
	await writeFile(join(cwd, "small"), "ok");
	assert.ok(await partial(cwd, ["small"]));
});

test("a broken child checkout invalidates the whole umbrella", async () => {
	const cwd = await workspace("a");
	await mkdir(join(cwd, "b"));
	await writeFile(join(cwd, "b/.git"), "gitdir: missing\n");
	const result = await inspectRevision(cwd);
	assert.equal(result.revision, undefined);
	assert.equal(result.indexRevision, undefined);
	assert.ok(result.reason);
	assert.equal(result.partial, false);
});

test("staging changes the index observation, not the source snapshot", async () => {
	const cwd = await workspace(".");
	const file = join(cwd, "source");
	const empty = await inspectRevision(cwd);
	assert.ok(empty.indexRevision);
	await writeFile(file, "v1");
	const initial = await inspectRevision(cwd);
	assert.equal(initial.indexRevision, empty.indexRevision);
	execFileSync("git", ["add", "source"], { cwd });
	const staged = await inspectRevision(cwd);
	assert.ok(staged.indexRevision);
	assert.notEqual(staged.indexRevision, initial.indexRevision);
	assert.equal(staged.revision, initial.revision);
	await writeFile(file, "v2");
	const edited = await inspectRevision(cwd);
	assert.equal(edited.indexRevision, staged.indexRevision);
	assert.notEqual(edited.revision, staged.revision);
	execFileSync("git", ["add", "source"], { cwd });
	const restaged = await inspectRevision(cwd);
	assert.notEqual(restaged.indexRevision, edited.indexRevision);
	assert.equal(restaged.revision, edited.revision);
	await rm(file);
	const removed = await inspectRevision(cwd);
	assert.equal(removed.indexRevision, restaged.indexRevision);
	execFileSync("git", ["add", "-u"], { cwd });
	assert.deepEqual(await inspectRevision(cwd), empty);
});

test("index observations separate repositories and respect the selected paths", async () => {
	const cwd = await workspace("a", "b");
	for (const name of ["a", "b"]) await writeFile(join(cwd, name, "source"), "same");
	const full = await inspectRevision(cwd);
	const a = await inspectRevision(cwd, ["a"]);
	const b = await inspectRevision(cwd, ["b"]);
	execFileSync("git", ["add", "source"], { cwd: join(cwd, "a") });
	const after = await inspectRevision(cwd);
	assert.equal(after.revision, full.revision);
	assert.notEqual(after.indexRevision, full.indexRevision);
	assert.notEqual((await inspectRevision(cwd, ["a"])).indexRevision, a.indexRevision);
	assert.deepEqual(await inspectRevision(cwd, ["b"]), b);
});
