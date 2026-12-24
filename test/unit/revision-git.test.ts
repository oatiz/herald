import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packRevision, unpackRevision } from "../../src/revision-git.ts";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture(format = "sha1") {
	const root = await mkdtemp(join(tmpdir(), "herald-revision-"));
	roots.push(root);
	const cwd = join(root, "producer");
	await mkdir(cwd);
	function git(args: string[], input?: string) {
		return execFileSync("git", args, {
			cwd,
			input,
			stdio: "pipe",
			encoding: "utf8",
			env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
		}).trim();
	}
	git(["init", "-q", "--template=", `--object-format=${format}`]);
	git(["config", "user.name", "Test"]);
	git(["config", "user.email", "test@example.com"]);
	function commit() {
		git(["commit", "--allow-empty", "-qm", "fixture"]);
		return git(["rev-parse", "HEAD"]);
	}
	return { cwd, git, commit, fresh: () => mkdtemp(join(root, "read-")) };
}

for (const format of ["sha1", "sha256"]) {
	test(`${format}: two trees survive producer removal without history, filters or Git metadata`, async () => {
		const { cwd, git, commit, fresh } = await fixture(format);
		const text = join(cwd, "note");
		await writeFile(join(cwd, ".gitattributes"), "note ident text eol=crlf\n");
		await writeFile(text, "$Id$\nbefore\n");
		await writeFile(join(cwd, "deleted"), "old\n");
		git(["add", "-A"]);
		const base = commit();
		await writeFile(text, "intermediate only\n");
		git(["add", "note"]);
		commit();
		await writeFile(text, "$Id$\nafter\n");
		await rm(join(cwd, "deleted"));
		await mkdir(join(cwd, "bin"));
		const binary = Buffer.from([0, 255, 10, 13, 0]);
		const path = "bin/a file\twith\nnewlines";
		await writeFile(join(cwd, path), binary);
		await chmod(join(cwd, path), 0o755);
		git(["add", "-A"]);
		const result = commit();
		await writeFile(text, "staged only\n");
		git(["add", "note"]);
		await writeFile(text, "not committed\n");
		const index = await readFile(join(cwd, ".git/index"));
		const refs = git(["show-ref"]);
		const archive = await packRevision(cwd, base, result);
		assert.equal(archive.base, git(["rev-parse", `${base}^{tree}`]));
		assert.equal(archive.result, git(["rev-parse", `${result}^{tree}`]));
		const reachable = git(["rev-list", "--objects", "--no-object-names", archive.base, archive.result]);
		assert.equal(archive.pack.readUInt32BE(8), new Set(reachable.split("\n")).size);
		assert.deepEqual(await readFile(join(cwd, ".git/index")), index);
		assert.equal(git(["show-ref"]), refs);
		assert.equal(await readFile(text, "utf8"), "not committed\n");
		await rm(cwd, { recursive: true });

		assert.equal(await unpackRevision(archive, await fresh(), "check"), "");
		const before = await unpackRevision(archive, await fresh(), "base");
		assert.deepEqual((await readdir(before)).sort(), [".gitattributes", "deleted", "note"]);
		assert.equal(await readFile(join(before, "note"), "utf8"), "$Id$\nbefore\n");
		assert.equal((await lstat(join(before, "note"))).mode & 0o777, 0o644);
		const root = await fresh();
		const after = await unpackRevision(archive, root, "result");
		assert.equal(after, join(root, "tree"));
		assert.deepEqual((await readdir(after)).sort(), [".gitattributes", "bin", "note"]);
		assert.equal(await readFile(join(after, "note"), "utf8"), "$Id$\nafter\n");
		assert.deepEqual(await readFile(join(after, path)), binary);
		assert.equal((await lstat(join(after, path))).mode & 0o777, 0o755);
		const diff = await unpackRevision(archive, await fresh(), "diff");
		assert.match(diff, /-before\n\+after/);
		assert.match(diff, /deleted file mode 100644/);
		assert.match(diff, /new file mode 100755/);
		assert.match(diff, /Binary files/);
		assert.doesNotMatch(diff, /intermediate|staged|not committed/);
	});
}

test("empty trees round-trip, and a damaged pack fails in isolation", async () => {
	const { cwd, commit, fresh } = await fixture();
	const empty = commit();
	const archive = await packRevision(cwd, empty, empty);
	assert.equal(await unpackRevision(archive, await fresh(), "diff"), "");
	assert.deepEqual(await readdir(await unpackRevision(archive, await fresh(), "base")), []);
	await assert.rejects(unpackRevision({ ...archive, pack: archive.pack.subarray(0, -1) }, await fresh(), "check"));
});

test("reconstruction rejects nonempty destinations and commit IDs instead of trees", async () => {
	const { cwd, commit, fresh } = await fixture();
	const id = commit();
	const archive = await packRevision(cwd, id, id);
	const occupied = await fresh();
	await writeFile(join(occupied, "notes"), "keep");
	await assert.rejects(unpackRevision(archive, occupied, "base"), /empty directory/);
	assert.equal(await readFile(join(occupied, "notes"), "utf8"), "keep");
	const pack = execFileSync("git", ["pack-objects", "--stdout", "--revs"], { cwd, input: `${id}\n` });
	await assert.rejects(unpackRevision({ base: id, result: id, pack }, await fresh(), "check"), /trees/);
});

test("a large net diff is visibly truncated", async () => {
	const { cwd, git, commit, fresh } = await fixture();
	const empty = commit();
	await writeFile(join(cwd, "large"), "x".repeat(5 * 1024 * 1024));
	git(["add", "large"]);
	const archive = await packRevision(cwd, empty, commit());
	const diff = await unpackRevision(archive, await fresh(), "diff");
	assert.ok(diff.startsWith("diff --git a/large b/large"));
	assert.ok(diff.endsWith("[Revision diff truncated at 4 MiB.]\n"));
});

test("preflight refuses secrets at either endpoint, symlinks and gitlinks", async () => {
	const { cwd, git, commit } = await fixture();
	const clean = commit();
	await writeFile(join(cwd, ".env.local"), "private");
	git(["add", ".env.local"]);
	const sensitive = commit();
	await assert.rejects(packRevision(cwd, clean, sensitive), /secret/);
	await assert.rejects(packRevision(cwd, sensitive, clean), /secret/);
	git(["rm", "-q", ".env.local"]);
	await symlink("missing", join(cwd, "link"));
	git(["add", "link"]);
	await assert.rejects(packRevision(cwd, clean, commit()), /links/);
	git(["rm", "-q", "link"]);
	git(["update-index", "--add", "--cacheinfo", `160000,${clean},submodule`]);
	await assert.rejects(packRevision(cwd, clean, commit()), /submodules/);
});

test("preflight counts each path even for identical blobs", async () => {
	const { cwd, git, commit } = await fixture();
	const clean = commit();
	for (const [count, size] of [
		[33, 1024 * 1024],
		[2049, 0],
	]) {
		const oid = git(["hash-object", "-w", "--stdin"], "a".repeat(size));
		git(
			["update-index", "--index-info"],
			Array.from({ length: count }, (_, i) => `100644 ${oid}\tfile${i}\n`).join(""),
		);
		await assert.rejects(packRevision(cwd, clean, commit()), /2048 files or 32 MiB/);
	}
});
