import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	captureRevision,
	checkoutRevision,
	packRevision,
	revisionStepDiff,
	unpackRevision,
} from "../../src/revision-git.ts";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
	return execFileSync("git", args, {
		cwd,
		stdio: "pipe",
		encoding: "utf8",
		env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
	}).trim();
}

async function fixture(format = "sha1") {
	const root = await mkdtemp(join(tmpdir(), "herald-derive-"));
	roots.push(root);
	const fresh = () => mkdtemp(join(root, "scratch-"));
	const producer = await fresh();
	git(producer, "init", "-q", "--template=", `--object-format=${format}`);
	const commit = () => {
		git(producer, "add", "-Af");
		git(producer, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "fixture");
		return git(producer, "rev-parse", "HEAD");
	};
	await writeFile(join(producer, ".gitignore"), "*.out\n");
	await writeFile(join(producer, ".gitattributes"), "note text eol=lf ident filter=custom\n");
	await writeFile(join(producer, "note"), "$Id$\nbase\n");
	await writeFile(join(producer, "tracked.out"), "tracked\n");
	await writeFile(join(producer, "tool"), "run\n");
	const base = commit();
	await writeFile(join(producer, "note"), "$Id$\nfirst\n");
	await writeFile(join(producer, "first-only"), "temporary\n");
	const parent = await packRevision(producer, base, commit());
	await rm(producer, { recursive: true });
	const cwd = await checkoutRevision(parent, await fresh());
	return { cwd, parent, fresh };
}

for (const format of ["sha1", "sha256"]) {
	test(`${format}: freeze working bytes without HEAD and compare either pair after deleting both sources`, async () => {
		const { cwd, parent, fresh } = await fixture(format);
		const note = join(cwd, "note");
		await writeFile(note, "staged only\n");
		await writeFile(join(cwd, "added.out"), "forced\n");
		git(cwd, "add", "-f", "note", "added.out");
		git(cwd, "config", "filter.custom.clean", "false");
		git(cwd, "config", "filter.custom.required", "true");
		const index = await readFile(join(cwd, ".git/index"));
		const bytes = "$Id$\r\nsecond\r\n";
		await writeFile(note, bytes);
		await writeFile(join(cwd, "tracked.out"), "changed\n");
		await writeFile(join(cwd, "ignored.out"), "artifact\n");
		await rm(join(cwd, "first-only"));
		await chmod(join(cwd, "tool"), 0o755);
		await mkdir(join(cwd, "dir"));
		const path = "dir/space and\ttab\nline";
		const binary = Buffer.from([0, 255, 13, 10]);
		await writeFile(join(cwd, path), binary);

		const scratch = await fresh();
		const child = await captureRevision(parent, cwd, scratch);
		assert.equal(child.base, parent.base);
		assert.notEqual(child.result, parent.result);
		assert.deepEqual(await readFile(join(cwd, ".git/index")), index);
		assert.throws(() => git(cwd, "rev-parse", "--verify", "HEAD"));
		assert.equal(git(cwd, "for-each-ref"), "");
		assert.equal(await readFile(note, "utf8"), bytes);
		await rm(cwd, { recursive: true });
		await rm(scratch, { recursive: true });

		assert.equal(await unpackRevision(child, await fresh(), "check"), "");
		const dest = await checkoutRevision(child, await fresh());
		const ids = git(dest, "rev-list", "--objects", "--no-object-names", child.base, child.result);
		assert.equal(child.pack.readUInt32BE(8), new Set(ids.split("\n")).size);
		assert.equal(await readFile(join(dest, "note"), "utf8"), bytes);
		assert.equal(await readFile(join(dest, "tracked.out"), "utf8"), "changed\n");
		assert.equal(await readFile(join(dest, "added.out"), "utf8"), "forced\n");
		assert.deepEqual(await readFile(join(dest, path)), binary);
		assert.equal((await lstat(join(dest, "tool"))).mode & 0o777, 0o755);
		for (const file of ["first-only", "ignored.out"]) await assert.rejects(lstat(join(dest, file)), { code: "ENOENT" });
		const net = await unpackRevision(child, await fresh(), "diff");
		assert.match(net, /-base\n/);
		assert.doesNotMatch(net, /first-only|staged only/);
		const step = await revisionStepDiff(parent, child, await fresh());
		assert.match(step, /-first\n/);
		assert.match(step, /\+second\r\n/);
		assert.match(step, /deleted file mode 100644/);
		assert.match(step, /old mode 100644\nnew mode 100755/);
		assert.doesNotMatch(step, /-base|staged only|ignored.out/);
	});
}

test("distinguishes unchanged, CRLF-only edits, and a return to the original base", async () => {
	const { cwd, parent, fresh } = await fixture();
	await writeFile(join(cwd, "ignored.out"), "ignored");
	const same = await captureRevision(parent, cwd, await fresh());
	assert.equal(same.result, parent.result);
	assert.equal(await revisionStepDiff(parent, same, await fresh()), "");
	const note = join(cwd, "note");
	await writeFile(note, "$Id$\r\nfirst\r\n");
	const crlf = await captureRevision(parent, cwd, await fresh());
	assert.notEqual(crlf.result, parent.result);
	const dest = await unpackRevision(crlf, await fresh(), "result");
	assert.equal(await readFile(join(dest, "note"), "utf8"), "$Id$\r\nfirst\r\n");
	await writeFile(note, "$Id$\nbase\n");
	await rm(join(cwd, "first-only"));
	const reverted = await captureRevision(parent, cwd, await fresh());
	assert.equal(reverted.base, parent.base);
	assert.equal(reverted.result, parent.base);
	assert.equal(await unpackRevision(reverted, await fresh(), "diff"), "");
	assert.match(await revisionStepDiff(parent, reverted, await fresh()), /-first\n\+base/);
	await assert.rejects(revisionStepDiff(parent, { ...reverted, result: parent.result }, await fresh()), /trees/);
	await assert.rejects(revisionStepDiff(parent, { ...parent, base: parent.result }, await fresh()), /same base/);
});

test("captures an empty result and enforces the file limit even for identical empty blobs", async () => {
	const { cwd, parent, fresh } = await fixture();
	for (const file of git(cwd, "ls-files").split("\n")) await rm(join(cwd, file));
	const empty = await captureRevision(parent, cwd, await fresh());
	const dest = await checkoutRevision(empty, await fresh());
	assert.equal(git(dest, "ls-files"), "");
	for (let i = 0; i < 2049; i++) await writeFile(join(dest, `file-${i}`), "");
	await assert.rejects(captureRevision(empty, dest, await fresh()), /2048 files/);
});

test("refuses secrets, unsafe names, links, nested repositories and oversized working files", async () => {
	const { cwd, parent, fresh } = await fixture();
	for (const name of [".env.local", "bad\\name", "symlink", "hardlink", "nested", "huge"]) {
		const path = join(cwd, name);
		if (name === "symlink") await symlink("note", path);
		else if (name === "hardlink") await link(join(cwd, "note"), path);
		else if (name === "nested") git(cwd, "init", "-q", "--template=", name);
		else {
			await writeFile(path, "new");
			if (name === "huge") await truncate(path, 32 * 1024 * 1024);
		}
		await assert.rejects(captureRevision(parent, cwd, await fresh()), /secret|Unsafe|regular files|32 MiB/);
		await rm(path, { recursive: true });
	}
});

test("a tracked file and a directory can trade places, but a nested checkout is not a plain directory", async () => {
	const { cwd, parent, fresh } = await fixture();
	await rm(join(cwd, "tool"));
	await mkdir(join(cwd, "tool"));
	await writeFile(join(cwd, "tool", "inner"), "nested");
	const child = await captureRevision(parent, cwd, await fresh());
	const checkout = await checkoutRevision(child, await fresh());
	assert.equal(await readFile(join(checkout, "tool/inner"), "utf8"), "nested");
	git(join(checkout, "tool"), "init", "--template=", "-q");
	await assert.rejects(captureRevision(child, checkout, await fresh()), /submodules/);
	await rm(join(checkout, "tool"), { recursive: true });
	await writeFile(join(checkout, "tool"), "back");
	const reverted = await captureRevision(child, checkout, await fresh());
	const dest = await unpackRevision(reverted, await fresh(), "result");
	assert.equal(await readFile(join(dest, "tool"), "utf8"), "back");
});

test("capture never creates a scratch repository inside the source or follows a checkout link", async () => {
	const { cwd, parent, fresh } = await fixture();
	const link = join(await fresh(), "checkout");
	await symlink(cwd, link);
	await assert.rejects(captureRevision(parent, link, await fresh()));
	const scratch = join(cwd, "temp");
	await mkdir(scratch);
	await assert.rejects(captureRevision(parent, cwd, scratch));
	await assert.rejects(lstat(join(scratch, "repo")), { code: "ENOENT" });
});
