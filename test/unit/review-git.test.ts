import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { packRevision, prepareRevisionReview, unpackRevision } from "../../src/revision-git.ts";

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
	const root = await mkdtemp(join(tmpdir(), "herald-review-"));
	roots.push(root);
	const fresh = () => mkdtemp(join(root, "scratch-"));
	const producer = await fresh();
	git(producer, "init", "-q", "--template=", `--object-format=${format}`);
	const commit = () => {
		git(producer, "add", "-A");
		git(producer, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "fixture");
		return git(producer, "rev-parse", "HEAD");
	};
	await mkdir(join(producer, "dir"));
	await writeFile(join(producer, "dir/tool"), "tool\n", { mode: 0o755 });
	await writeFile(join(producer, "note"), "$Id$\r\nbase\r\n");
	await writeFile(join(producer, "removed"), "old\n");
	await writeFile(join(producer, "binary"), Buffer.from([0, 255, 13]));
	const base = commit();
	return { producer, commit, fresh, base };
}

for (const format of ["sha1", "sha256"]) {
	test(`${format}: review the net change from the pack alone, with raw endpoints and an exact result index`, async () => {
		const { producer, commit, fresh, base } = await fixture(format);
		await writeFile(join(producer, "note"), "intermediate only\n");
		commit();
		await writeFile(join(producer, ".gitattributes"), "note ident -diff filter=custom\n");
		await writeFile(join(producer, "note"), "$Id$\r\nresult\r\n");
		await writeFile(join(producer, "binary"), Buffer.from([0, 254, 10]));
		await chmod(join(producer, "dir/tool"), 0o644);
		await rm(join(producer, "removed"));
		const archive = await packRevision(producer, base, commit());
		await rm(producer, { recursive: true });

		const root = await fresh();
		const { cwd, verify } = await prepareRevisionReview(archive, root);
		const before = join(root, "base");
		assert.equal(cwd, resolve(root, "repo"));
		assert.equal(git(cwd, "write-tree"), archive.result);
		assert.throws(() => git(cwd, "rev-parse", "--verify", "HEAD"));
		await assert.rejects(lstat(join(before, ".git")), { code: "ENOENT" });
		assert.equal(await readFile(join(before, "note"), "utf8"), "$Id$\r\nbase\r\n");
		assert.equal(await readFile(join(cwd, "note"), "utf8"), "$Id$\r\nresult\r\n");
		assert.deepEqual(await readFile(join(before, "binary")), Buffer.from([0, 255, 13]));
		assert.deepEqual(await readFile(join(cwd, "binary")), Buffer.from([0, 254, 10]));
		assert.equal((await lstat(join(before, "dir/tool"))).mode & 0o777, 0o755);
		assert.equal((await lstat(join(cwd, "dir/tool"))).mode & 0o777, 0o644);
		assert.equal(await readFile(join(before, "removed"), "utf8"), "old\n");
		await assert.rejects(lstat(join(cwd, "removed")), { code: "ENOENT" });
		const diff = await readFile(join(root, "changes.diff"), "utf8");
		assert.match(diff, /-base\r\n\+result\r\n/);
		assert.doesNotMatch(diff, /intermediate/);
		assert.match(diff, /Binary files a\/binary and b\/binary differ/);
		assert.match(diff, /old mode 100755\nnew mode 100644/);
		assert.match(diff, /deleted file mode 100644/);
		await verify();
		await rm(join(cwd, ".git/objects"), { recursive: true });
		await writeFile(join(cwd, ".git/config"), "[invalid\n");
		await verify();
		await writeFile(join(before, "removed"), "new\n");
		await assert.rejects(verify());
	});
}

test("unchanged endpoints are independent, with an empty diff; damaged packs fail before review", async () => {
	const { producer, base, fresh } = await fixture();
	const archive = await packRevision(producer, base, base);
	const root = await fresh();
	const { cwd, verify } = await prepareRevisionReview(archive, root);
	assert.equal((await lstat(join(root, "changes.diff"))).size, 0);
	await writeFile(join(cwd, "note"), "result only");
	assert.equal(await readFile(join(root, "base/note"), "utf8"), "$Id$\r\nbase\r\n");
	await verify();
	await assert.rejects(prepareRevisionReview({ ...archive, pack: archive.pack.subarray(0, -1) }, await fresh()));
});

test("reject a truncated review instead of publishing a preview", async () => {
	const { producer, base, commit, fresh } = await fixture();
	await writeFile(join(producer, "large"), "x".repeat(4 * 1024 * 1024));
	const archive = await packRevision(producer, base, commit());
	assert.match(await unpackRevision(archive, await fresh(), "diff"), /truncated at 4 MiB/);
	const root = await fresh();
	await assert.rejects(prepareRevisionReview(archive, root), /4 MiB/);
	await assert.rejects(lstat(join(root, "changes.diff")), { code: "ENOENT" });
});

test("a link to the original review root is not the original directory", async () => {
	const { producer, base, fresh } = await fixture();
	const root = await fresh();
	const { verify } = await prepareRevisionReview(await packRevision(producer, base, base), root);
	await rename(root, `${root}-old`);
	await symlink(`${root}-old`, root);
	await assert.rejects(verify());
});

test("reject additions, deletions, mode changes, links and same-byte replacements in review materials", async () => {
	const { producer, base, fresh } = await fixture();
	const archive = await packRevision(producer, base, base);
	const mutations: Record<string, (path: string) => Promise<unknown>> = {
		"base/dir/extra": mkdir,
		"base/removed": rm,
		"base/dir/tool": (file) => chmod(file, 0o644),
		"base/note": (file) => link(file, join(producer, "other")),
		"base/dir": async (dir) => {
			await rename(dir, `${dir}-old`);
			await symlink(`${dir}-old`, dir);
		},
		"changes.diff": (file) => writeFile(file, "fake"),
	};
	for (const [path, mutate] of Object.entries(mutations)) {
		const root = await fresh();
		const { verify } = await prepareRevisionReview(archive, root);
		await mutate(join(root, path));
		await assert.rejects(verify(), path);
	}
	for (const path of ["base/dir/tool", "changes.diff"]) {
		const root = await fresh();
		const { verify } = await prepareRevisionReview(archive, root);
		const file = join(root, path);
		const copy = join(producer, "replacement");
		await writeFile(copy, await readFile(file), { mode: (await lstat(file)).mode & 0o777 });
		await rename(copy, file);
		await assert.rejects(verify(), path);
	}
});
