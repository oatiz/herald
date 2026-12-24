import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { chmod, cp, link, lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectRevision } from "../../src/checks.ts";
import { checkoutRevision, packRevision } from "../../src/revision-git.ts";
import { inspectChanges, observeTarget, planWriteback } from "../../src/writeback-git.ts";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
	return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
		cwd,
		stdio: "pipe",
		encoding: "utf8",
		env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
	}).trim();
}

async function fixture(format = "sha1") {
	const root = await mkdtemp(join(tmpdir(), "herald-writeback-"));
	roots.push(root);
	const fresh = () => mkdtemp(join(root, "scratch-"));
	const cwd = await fresh();
	const producer = await fresh();
	const init = (dir: string) => git(dir, "init", "-q", "--template=", "-b", "main", `--object-format=${format}`);
	const commit = () => {
		git(producer, "add", "-fA");
		git(producer, "commit", "--allow-empty", "-qm", "fixture");
		return git(producer, "rev-parse", "HEAD");
	};
	init(cwd);
	await writeFile(join(cwd, "note"), "committed\n");
	await writeFile(join(cwd, "tool"), "run\n");
	await writeFile(join(cwd, "removed"), "old\n");
	await writeFile(join(cwd, ".gitignore"), "ignored\n");
	await writeFile(join(cwd, ".gitattributes"), "note filter=custom -diff\n");
	git(cwd, "add", "-A");
	git(cwd, "commit", "-qm", "start");
	await writeFile(join(cwd, "note"), "staged\n");
	git(cwd, "add", "note");
	await writeFile(join(cwd, "note"), "base\r\n");
	await writeFile(join(cwd, "untracked"), "local\n");
	await cp(cwd, producer, { recursive: true, filter: (path) => path !== join(cwd, ".git") });
	init(producer);
	const base = commit();
	const pack = () => packRevision(producer, base, commit());
	const plan = async () => planWriteback(await pack(), cwd, await fresh());
	return { cwd, producer, fresh, pack, plan };
}

for (const format of ["sha1", "sha256"]) {
	test(`${format}: preview is read-only and write preserves raw bytes, HEAD and the dirty index`, async () => {
		const { cwd, producer, fresh, pack } = await fixture(format);
		const binary = Buffer.from([0, 255, 13, 10]);
		const path = "bin/a file\twith\nnewlines";
		await mkdir(join(producer, "bin"));
		await writeFile(join(producer, path), binary, { mode: 0o755 });
		await chmod(join(producer, "tool"), 0o755);
		await writeFile(join(producer, "note"), "result\r\n");
		await rm(join(producer, "removed"));
		const archive = await pack();
		await rm(producer, { recursive: true });
		git(cwd, "config", "filter.custom.clean", "touch FILTER_RAN; cat");
		git(cwd, "config", "core.autocrlf", "true");
		await mkdir(join(cwd, ".git/hooks"));
		await writeFile(join(cwd, ".git/hooks/post-index-change"), "#!/bin/sh\ntouch HOOK_RAN\n", { mode: 0o755 });
		const metadata = async () => ({
			index: await readFile(join(cwd, ".git/index")),
			refs: git(cwd, "show-ref"),
			objects: git(cwd, "cat-file", "--batch-all-objects", "--batch-check"),
		});
		const original = await metadata();
		const start = await inspectRevision(cwd);
		const { target, expected, changes, diff, write } = await planWriteback(archive, cwd, await fresh());
		assert.deepEqual(JSON.parse(JSON.stringify(target)), await observeTarget(cwd));
		assert.equal(target.source, start.revision);
		assert.equal(target.index, start.indexRevision);
		assert.equal(target.head, git(cwd, "rev-parse", "HEAD"));
		assert.equal(target.branch, "refs/heads/main");
		assert.equal(expected, (await inspectRevision(await checkoutRevision(archive, await fresh()))).revision);
		assert.match(diff, /-base\r\n\+result\r\n/);
		assert.match(diff, /GIT binary patch/);
		assert.match(diff, /old mode 100644\nnew mode 100755/);
		assert.match(diff, /deleted file mode 100644/);
		assert.deepEqual(changes.map((item) => item.path).sort(), [path, "note", "removed", "tool"]);
		assert.equal(changes.find((item) => item.path === path)?.before, null);
		assert.equal(changes.find((item) => item.path === "removed")?.after, null);
		assert.ok(changes.every(({ before, after }) => before !== after));
		const states = async () => (await inspectChanges(cwd, changes)).map((item) => item.state);
		assert.deepEqual(await states(), Array(4).fill("before"));
		await assert.rejects(
			write(() => {
				throw new Error("revoked");
			}),
			/revoked/,
		);
		assert.deepEqual(await metadata(), original);
		assert.deepEqual(await inspectRevision(cwd), start);
		await assert.rejects(lstat(join(cwd, "bin")), { code: "ENOENT" });
		let guarded = 0;
		await write(() => {
			guarded++;
		});
		assert.equal(guarded, 1);
		assert.deepEqual(await states(), Array(4).fill("after"));
		assert.deepEqual(await metadata(), original);
		assert.equal((await observeTarget(cwd)).source, expected);
		assert.deepEqual(await readFile(join(cwd, path)), binary);
		assert.equal((await lstat(join(cwd, path))).mode & 0o100, 0o100);
		assert.equal(await readFile(join(cwd, "note"), "utf8"), "result\r\n");
		assert.equal(await readFile(join(cwd, "untracked"), "utf8"), "local\n");
		for (const name of ["removed", "FILTER_RAN", "HOOK_RAN"])
			await assert.rejects(lstat(join(cwd, name)), { code: "ENOENT" });
	});
}

test("rejects drift in all source, index, branch, HEAD or repository identity before dispatch", async () => {
	const { cwd, producer, fresh, plan } = await fixture();
	await writeFile(join(producer, "note"), "new");
	const { write, target } = await plan();
	const stale = async () => {
		let called = false;
		await assert.rejects(
			write(() => {
				called = true;
			}),
		);
		assert.equal(called, false);
		assert.equal(await readFile(join(cwd, "note"), "utf8"), "base\r\n");
	};
	await writeFile(join(cwd, "untracked"), "unrelated edit");
	await assert.rejects(plan(), /base/i);
	await stale();
	await writeFile(join(cwd, "untracked"), "local\n");
	git(cwd, "add", "untracked");
	await stale();
	git(cwd, "reset", "-q", "--", "untracked");
	git(cwd, "branch", "other");
	git(cwd, "symbolic-ref", "HEAD", "refs/heads/other");
	await stale();
	git(cwd, "update-ref", "--no-deref", "HEAD", target.head);
	assert.equal((await observeTarget(cwd)).branch, "detached");
	await stale();
	git(cwd, "symbolic-ref", "HEAD", "refs/heads/main");
	git(cwd, "update-ref", "HEAD", git(cwd, "commit-tree", "HEAD^{tree}", "-m", "new head"));
	await stale();
	git(cwd, "update-ref", "HEAD", target.head);
	assert.deepEqual(await observeTarget(cwd), target);
	const copy = await fresh();
	await rename(cwd, join(copy, "old"));
	await cp(join(copy, "old"), cwd, { recursive: true });
	assert.notEqual((await observeTarget(cwd)).identity, target.identity);
	await stale();
});

test("rejects empty, truncated, incomplete or file/directory replacement plans", async () => {
	const { cwd, producer, fresh, pack, plan } = await fixture();
	await assert.rejects(plan(), /empty|no changes/i);
	await writeFile(join(producer, "large"), "x".repeat(5 * 1024 * 1024));
	await assert.rejects(plan(), /4 MiB|truncat/i);
	const archive = await pack();
	await assert.rejects(planWriteback({ ...archive, pack: archive.pack.subarray(0, -1) }, cwd, await fresh()));
	await rm(join(producer, "large"));
	await rm(join(producer, "note"));
	await mkdir(join(producer, "note"));
	await writeFile(join(producer, "note/child"), "replacement");
	await assert.rejects(plan());
});

test("ignored files and links are not writable additions, including after preview", async () => {
	const { cwd, producer, plan } = await fixture();
	await writeFile(join(producer, "ignored"), "new");
	await writeFile(join(cwd, "ignored"), "private");
	await assert.rejects(plan());
	await rm(join(cwd, "ignored"));
	await assert.rejects(plan());
	await rm(join(producer, "ignored"));
	await writeFile(join(producer, "added"), "new");
	const { write } = await plan();
	await mkdir(join(cwd, ".git/info"), { recursive: true });
	await writeFile(join(cwd, ".git/info/exclude"), "added\n");
	await writeFile(join(cwd, "added"), "keep");
	await assert.rejects(write(() => {}));
	assert.equal(await readFile(join(cwd, "added"), "utf8"), "keep");
	await rm(join(cwd, "added"));
	await symlink("untracked", join(cwd, "added"));
	await assert.rejects(plan());
});

test("result ignore rules cannot hide untracked source with Main's existing index", async () => {
	const { producer, plan } = await fixture();
	await writeFile(join(producer, ".gitignore"), "untracked\n");
	await assert.rejects(plan(), /ignored/i);
});

test("writable open can change ctime alone without invalidating the verified file", async () => {
	const { cwd, producer, plan } = await fixture();
	const file = join(cwd, "note");
	await writeFile(join(producer, "note"), "result\n");
	await writeFile(join(producer, "tool"), "next");
	const { write } = await plan();
	const before = lstatSync(file, { bigint: true });
	await write(() => {
		// The macOS provenance update is environment-dependent. Restore the mode to leave only a new ctime.
		chmodSync(file, 0o700);
		chmodSync(file, Number(before.mode & 0o777n));
		const after = lstatSync(file, { bigint: true });
		assert.notEqual(after.ctimeNs, before.ctimeNs);
		assert.equal(after.mtimeNs, before.mtimeNs);
	});
	assert.equal(await readFile(file, "utf8"), "result\n");
	assert.equal(await readFile(join(cwd, "tool"), "utf8"), "next");
});

test("a changed later destination stops the whole preflight before the first content write", async () => {
	const { cwd, producer, plan } = await fixture();
	await writeFile(join(producer, "note"), "new");
	await writeFile(join(producer, "tool"), "next");
	const { write } = await plan();
	await assert.rejects(
		write(() => writeFileSync(join(cwd, "tool"), "bad\n")),
		/changed/,
	);
	assert.equal(await readFile(join(cwd, "note"), "utf8"), "base\r\n");
	assert.equal(await readFile(join(cwd, "tool"), "utf8"), "bad\n");
});

test("metadata tolerance never permits a replaced inode, execution-bit change or same-size edit", async () => {
	const { cwd, producer, plan } = await fixture();
	const file = join(cwd, "note");
	await writeFile(join(producer, "note"), "overwritten");
	const { write } = await plan();
	await assert.rejects(
		write(() => {
			renameSync(file, join(cwd, "ignored"));
			writeFileSync(file, "base\r\n");
		}),
		/changed/,
	);
	assert.equal(await readFile(file, "utf8"), "base\r\n");
	await assert.rejects(
		write(() => chmodSync(file, 0o755)),
		/changed/,
	);
	await chmod(file, 0o644);
	await assert.rejects(
		write(() => writeFileSync(file, "edit\r\n")),
		/changed/,
	);
	assert.equal(await readFile(file, "utf8"), "edit\r\n");
});

test("writes only pinned bytes, rechecks each path and leaves a partial write in place on failure", async () => {
	const { cwd, producer, plan } = await fixture();
	await writeFile(join(producer, "note"), "new");
	await writeFile(join(producer, "tool"), "next");
	const { changes, write } = await plan();
	const facts = JSON.parse(JSON.stringify(changes));
	changes[0].path = "untracked";
	await assert.rejects(
		write(
			() => {},
			() => {
				if (readFileSync(join(cwd, "note"), "utf8") === "new") writeFileSync(join(cwd, "tool"), "editor");
			},
		),
		/changed/,
	);
	assert.equal(await readFile(join(cwd, "tool"), "utf8"), "editor");
	assert.equal(await readFile(join(cwd, "untracked"), "utf8"), "local\n");
	assert.deepEqual(await inspectChanges(cwd, facts), [
		{ path: "note", state: "after" },
		{ path: "tool", state: "other" },
	]);
});

test("post-check reports independent drift without restoring the old files", async () => {
	const { cwd, producer, plan } = await fixture();
	const bytes = Buffer.from([0xfe, 0xfd, 0x0a]);
	await writeFile(join(producer, "note"), bytes);
	const { diff, write } = await plan();
	assert.match(diff, /GIT binary patch/);
	await assert.rejects(
		write(() => writeFileSync(join(cwd, "untracked"), "editor")),
		/expected/,
	);
	assert.deepEqual(await readFile(join(cwd, "note")), bytes);
	assert.equal(await readFile(join(cwd, "untracked"), "utf8"), "editor");
});

test("refuses incomplete operations, unsupported entries, secrets and unsafe scratch placement", async () => {
	const { cwd, producer, pack } = await fixture();
	await writeFile(join(producer, "note"), "new");
	const scratch = await mkdtemp(join(cwd, "inside-"));
	await assert.rejects(planWriteback(await pack(), cwd, scratch));
	await assert.rejects(lstat(join(scratch, "repo")), { code: "ENOENT" });
	await writeFile(join(cwd, ".git/MERGE_HEAD"), `${git(cwd, "rev-parse", "HEAD")}\n`);
	await assert.rejects(observeTarget(cwd), /MERGE_HEAD/);
	await rm(join(cwd, ".git/MERGE_HEAD"));
	for (const name of [".env.local", "hardlink", "softlink"]) {
		const file = join(cwd, name);
		if (name === "hardlink") await link(join(cwd, "tool"), file);
		else if (name === "softlink") await symlink("tool", file);
		else await writeFile(file, "private");
		await assert.rejects(observeTarget(cwd));
		await rm(file);
	}
	git(cwd, "update-index", "--assume-unchanged", "tool");
	await assert.rejects(observeTarget(cwd));
	git(cwd, "update-index", "--no-assume-unchanged", "tool");
	git(cwd, "update-index", "--skip-worktree", "tool");
	await assert.rejects(observeTarget(cwd));
});

test("classifies mixed files independently, never follows a leaf or parent link", async () => {
	const { cwd, producer, plan } = await fixture();
	await mkdir(join(producer, "dir"));
	await writeFile(join(producer, "dir/new"), "new");
	await writeFile(join(producer, "note"), "new");
	await rm(join(producer, "removed"));
	await chmod(join(producer, "tool"), 0o755);
	const { changes } = await plan();
	await symlink(join(producer, "dir"), join(cwd, "dir"));
	await rm(join(cwd, "note"));
	await symlink(join(producer, "note"), join(cwd, "note"));
	await rm(join(cwd, "removed"));
	await writeFile(join(cwd, ".git/MERGE_HEAD"), "invalid");
	const states = await inspectChanges(cwd, JSON.parse(JSON.stringify(changes)));
	assert.deepEqual(Object.fromEntries(states.map(({ path, state }) => [path, state])), {
		"dir/new": "other",
		note: "other",
		removed: "after",
		tool: "before",
	});
});

test("ignore rules cannot expose existing or newly arrived private files, even before dispatch", async () => {
	const { cwd, producer, plan } = await fixture();
	await writeFile(join(producer, ".gitignore"), "other\n");
	const selected = await plan();
	await writeFile(join(cwd, "ignored"), "local only");
	let issued = false;
	await assert.rejects(
		selected.write(() => {
			issued = true;
		}),
		/ignor/i,
	);
	assert.equal(issued, false);
	await assert.rejects(plan(), /ignor/i);
	assert.equal(await readFile(join(cwd, ".gitignore"), "utf8"), "ignored\n");
	assert.equal(await readFile(join(cwd, "ignored"), "utf8"), "local only");
});

test("a changed file keeps its private permissions, while git excludes and BISECT_START stop planning", async () => {
	const { cwd, producer, plan } = await fixture();
	await chmod(join(cwd, "note"), 0o600);
	await writeFile(join(producer, "note"), "result");
	await writeFile(join(producer, "child"), "new");
	await writeFile(join(cwd, ".git/BISECT_START"), "main");
	await assert.rejects(plan());
	await rm(join(cwd, ".git/BISECT_START"));
	const selected = await plan();
	await mkdir(join(cwd, ".git/info"), { recursive: true });
	await writeFile(join(cwd, ".git/info/exclude"), "child\n");
	await assert.rejects(
		selected.write(() => assert.fail("should refuse newly excluded path")),
		/ignor/i,
	);
	await rm(join(cwd, ".git/info/exclude"));
	await (await plan()).write(() => {});
	assert.equal((await lstat(join(cwd, "note"))).mode & 0o777, 0o600);
});
