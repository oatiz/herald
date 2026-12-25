import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CheckTracker, sourceRevision, splitSafeAndClauses } from "../../src/checks.ts";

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

test("splitSafeAndClauses splits pure quote-aware && chains and rejects unsafe shell operators", () => {
	assert.deepEqual(splitSafeAndClauses("bun test"), ["bun test"]);
	assert.deepEqual(splitSafeAndClauses("bun test && bun run check"), ["bun test", "bun run check"]);
	assert.deepEqual(splitSafeAndClauses('bun test -t "a; b | c && d" && bun run check'), [
		'bun test -t "a; b | c && d"',
		"bun run check",
	]);
	assert.deepEqual(splitSafeAndClauses("bun test -t 'a || b; c' && bun run check"), [
		"bun test -t 'a || b; c'",
		"bun run check",
	]);
	assert.deepEqual(splitSafeAndClauses('bun test -t "a\\"&&b" && bun run check'), [
		'bun test -t "a\\"&&b"',
		"bun run check",
	]);
	assert.deepEqual(splitSafeAndClauses("bun test foo\\;bar && bun run check"), ["bun test foo\\;bar", "bun run check"]);
	assert.deepEqual(splitSafeAndClauses('bun test -t "a # b {c}" && bun run check'), [
		'bun test -t "a # b {c}"',
		"bun run check",
	]);

	for (const unsafe of [
		"",
		"   ",
		"&& bun test",
		"bun test &&",
		"bun test || true",
		"bun test; true",
		"bun test | cat",
		"bun test & echo hi",
		"bun test &&& bun run check",
		"bun test && (bun run check)",
		"bun test && `echo hi`",
		"bun test && $(echo hi)",
		"bun test > out.log",
		"bun test < in.txt",
		"bun test\nbun run check",
		"bun test\rbun run check",
		'bun test && "unclosed',
		"bun test && 'unclosed",
		"true # && bun test",
		"bun test && echo ok # comment",
		"{ bun test; } && bun run check",
		"{ bun test } && bun run check",
	]) {
		assert.equal(splitSafeAndClauses(unsafe), undefined, `expected undefined for: ${JSON.stringify(unsafe)}`);
	}
});

test("CheckTracker verifies pure && chains, short-circuits failures, and returns non-mutating inspect snapshots", async () => {
	const { root } = await repo();
	const tracker = new CheckTracker(["bun test", "bun run check"]);
	tracker.end("e1", "edit", {}, false);

	await tracker.start("c-unsafe", { command: "bun test && bun run check || true" }, root);
	tracker.end("c-unsafe", "bash", { details: { exitCode: 0 } }, false);
	assert.equal((await tracker.inspect(root))?.verified, false);

	await tracker.start("c-fail-single", { command: "bun test" }, root);
	tracker.end("c-fail-single", "bash", { details: { exitCode: 2 } }, true);
	const singleFailed = await tracker.inspect(root);
	assert.equal(singleFailed?.verified, false);
	assert.equal(singleFailed?.results?.[0]?.exitCode, 2);
	assert.ok(singleFailed?.results?.[0]?.revision);

	await tracker.start("c-fail", { command: "bun run check && bun test" }, root);
	tracker.end("c-fail", "bash", { details: { exitCode: 2 } }, true);
	const failedSnapshot = await tracker.inspect(root);
	assert.equal(failedSnapshot?.verified, false);
	assert.equal(failedSnapshot?.results?.[0]?.exitCode, undefined);
	assert.equal(failedSnapshot?.results?.[0]?.revision, undefined);
	assert.equal(failedSnapshot?.results?.[1]?.exitCode, undefined);
	assert.equal(failedSnapshot?.results?.[1]?.revision, undefined);

	await tracker.start("c-pass", { command: "bun run check && bun test" }, root);
	tracker.end("c-pass", "bash", { details: { exitCode: 0 } }, false);
	const snap = await tracker.inspect(root);
	assert.equal(snap?.verified, true);
	assert.deepEqual(
		snap?.results?.map((r) => [r.command, r.exitCode]),
		[
			["bun test", 0],
			["bun run check", 0],
		],
	);
	if (snap?.results?.[0]) snap.results[0].exitCode = 99;
	assert.equal((await tracker.finish(root))?.verified, true);
});

test("CheckTracker rejects commented, undeclared, and shell-state-mutating && chains while allowing exact declared checks", async () => {
	const { root } = await repo();
	const tracker = new CheckTracker(["bun test", "bun run check"]);
	tracker.end("e1", "edit", {}, false);

	for (const [id, command] of [
		["c-comment", "true # && bun test"],
		["c-cd", "cd sub && bun test"],
		["c-undeclared-prefix", "true && bun test"],
		["c-undeclared-suffix", "bun test && bun run check && true"],
	] as const) {
		await tracker.start(id, { command }, root);
		tracker.end(id, "bash", { details: { exitCode: 0 } }, false);
		const snap = await tracker.inspect(root);
		assert.equal(snap?.verified, false, command);
		assert.equal(snap?.results?.[0]?.exitCode, undefined, command);
		assert.equal(snap?.results?.[1]?.exitCode, undefined, command);
	}

	const stateTracker = new CheckTracker(["cd sub", "bun test"]);
	stateTracker.end("e2", "edit", {}, false);
	await stateTracker.start("c-state-chain", { command: "cd sub && bun test" }, root);
	stateTracker.end("c-state-chain", "bash", { details: { exitCode: 0 } }, false);
	assert.equal((await stateTracker.inspect(root))?.verified, false);

	const exitTracker = new CheckTracker(["exit 0", "declare -x FOO=1", "bun test"]);
	exitTracker.end("e-exit", "edit", {}, false);
	for (const [id, command] of [
		["c-exit", "exit 0 && bun test"],
		["c-declare", "declare -x FOO=1 && bun test"],
	] as const) {
		await exitTracker.start(id, { command }, root);
		exitTracker.end(id, "bash", { details: { exitCode: 0 } }, false);
		assert.equal((await exitTracker.inspect(root))?.verified, false, command);
	}

	const dupTracker = new CheckTracker(["bun test"]);
	dupTracker.end("e-dup", "edit", {}, false);
	await dupTracker.start("c-dup-fail", { command: "bun test && bun test" }, root);
	dupTracker.end("c-dup-fail", "bash", { details: { exitCode: 1 } }, true);
	const dupSnap = await dupTracker.inspect(root);
	assert.equal(dupSnap?.results?.[0]?.exitCode, undefined);
	assert.equal(dupSnap?.results?.[0]?.revision, undefined);

	const exactTracker = new CheckTracker(["cd sub && bun test", "bun test # note"]);
	exactTracker.end("e3", "edit", {}, false);
	await exactTracker.start("c-exact-1", { command: "cd sub && bun test" }, root);
	exactTracker.end("c-exact-1", "bash", { details: { exitCode: 0 } }, false);
	await exactTracker.start("c-exact-2", { command: "bun test # note" }, root);
	exactTracker.end("c-exact-2", "bash", { details: { exitCode: 0 } }, false);
	assert.equal((await exactTracker.inspect(root))?.verified, true);
});
