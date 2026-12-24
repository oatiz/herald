import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectRevision } from "../../src/checks.ts";
import {
	checkoutRevision,
	composeManyPacks,
	composePacks,
	packRevision,
	unpackRevision,
} from "../../src/revision-git.ts";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function git(cwd: string, args: string[], input?: string) {
	return execFileSync("git", args, {
		cwd,
		input,
		stdio: "pipe",
		encoding: "utf8",
		env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
	}).trim();
}

async function fixture(format = "sha1") {
	const root = await mkdtemp(join(tmpdir(), "herald-compose-"));
	roots.push(root);
	const cwd = join(root, "producer");
	await mkdir(cwd);
	git(cwd, ["init", "-q", "--template=", `--object-format=${format}`]);
	git(cwd, ["config", "user.name", "Test"]);
	git(cwd, ["config", "user.email", "test@example.com"]);
	function snapshot(files: Record<string, string>) {
		git(cwd, ["read-tree", "--empty"]);
		for (const [path, data] of Object.entries(files)) {
			const oid = git(cwd, ["hash-object", "-w", "--stdin"], data);
			const mode = path.startsWith("bin/") ? "100755" : "100644";
			git(cwd, ["update-index", "--add", "--cacheinfo", mode, oid, path]);
		}
		return git(cwd, ["commit-tree", git(cwd, ["write-tree"]), "-m", "fixture"]);
	}
	return { cwd, snapshot, fresh: () => mkdtemp(join(root, "scratch-")) };
}

for (const format of ["sha1", "sha256"]) {
	test(`${format}: independent edits survive removal of producer and merge repository`, async () => {
		const { cwd, snapshot, fresh } = await fixture(format);
		const files = { ".gitattributes": "bin/tool ident text eol=crlf\n", ".gitignore": "ignored\n" };
		const base = snapshot({ ...files, note: "before\n" });
		const script = "$Id$\nraw\n";
		const left = await packRevision(cwd, base, snapshot({ ...files, note: "after\n" }));
		const right = await packRevision(cwd, base, snapshot({ ...files, note: "before\n", "bin/tool": script }));
		await rm(cwd, { recursive: true });
		const scratch = await fresh();
		const merged = await composePacks(left, right, scratch);
		assert.equal(merged.kind, "merged");
		assert.equal(merged.archive.base, left.base);
		await rm(scratch, { recursive: true });
		assert.equal(await unpackRevision(merged.archive, await fresh(), "check"), "");

		const checkout = await checkoutRevision(merged.archive, await fresh());
		assert.ok((await lstat(join(checkout, ".git"))).isDirectory());
		assert.throws(() => git(checkout, ["rev-parse", "--verify", "HEAD"]));
		await assert.rejects(lstat(join(checkout, ".git/objects/info/alternates")), { code: "ENOENT" });
		assert.equal(git(checkout, ["write-tree"]), merged.archive.result);
		assert.equal(await readFile(join(checkout, "note"), "utf8"), "after\n");
		assert.equal(await readFile(join(checkout, "bin/tool"), "utf8"), script);
		assert.equal((await lstat(join(checkout, "bin/tool"))).mode & 0o777, 0o755);
		const original = await inspectRevision(checkout);
		assert.ok(original.revision && original.indexRevision, original.reason ?? "Missing checkout fingerprint");
		await writeFile(join(checkout, "ignored"), "build output");
		assert.deepEqual(await inspectRevision(checkout), original);
		await writeFile(join(checkout, "extra"), "new");
		const changed = await inspectRevision(checkout);
		assert.ok(changed.revision, changed.reason ?? "Missing edited fingerprint");
		assert.notEqual(changed.revision, original.revision);
		assert.equal(changed.indexRevision, original.indexRevision);
	});
}

test("three-way merge combines distant edits and packs only the two final endpoints", async () => {
	const { cwd, snapshot, fresh } = await fixture();
	const base = snapshot({ note: "a\nb\nc\nd\ne\n" });
	const left = await packRevision(cwd, base, snapshot({ note: "A\nb\nc\nd\ne\n" }));
	const right = await packRevision(cwd, base, snapshot({ note: "a\nb\nc\nd\nE\n" }));
	const merged = await composePacks(left, right, await fresh());
	assert.equal(merged.kind, "merged");
	assert.equal(merged.archive.pack.readUInt32BE(8), 4); // Two trees, two blobs.
	const dest = await unpackRevision(merged.archive, await fresh(), "result");
	assert.equal(await readFile(join(dest, "note"), "utf8"), "A\nb\nc\nd\nE\n");
});

test("overlapping edits return only exact conflicted paths and no archive", async () => {
	const { cwd, snapshot, fresh } = await fixture();
	const path = "dir/space and\ttab\nline";
	const base = snapshot({ [path]: "base\n" });
	const left = await packRevision(cwd, base, snapshot({ [path]: "left\n", clean: "added\n" }));
	const right = await packRevision(cwd, base, snapshot({ [path]: "right\n" }));
	assert.deepEqual(await composePacks(left, right, await fresh()), { kind: "conflict", paths: [path] });
});

test("composition rejects different bases and cannot borrow missing endpoints from the other input", async () => {
	const { cwd, snapshot, fresh } = await fixture();
	const base = snapshot({});
	const tip = snapshot({ a: "1" });
	const left = await packRevision(cwd, base, tip);
	const reverse = await packRevision(cwd, tip, base);
	await assert.rejects(composePacks(left, reverse, await fresh()), /same base/);
	const empty = await packRevision(cwd, base, base);
	await assert.rejects(composePacks(left, { ...empty, result: left.result }, await fresh()), /trees/);
	assert.deepEqual(await composePacks(empty, empty, await fresh()), { kind: "unchanged" });
});

test("a merge cannot exceed the snapshot cap even when each input fits", async () => {
	const { cwd, snapshot, fresh } = await fixture();
	const base = snapshot({});
	const oid = git(cwd, ["hash-object", "-w", "--stdin"], "same bytes");
	const side = async (prefix: string) => {
		git(cwd, ["read-tree", "--empty"]);
		const names = Array.from({ length: 1025 }, (_, i) => `100644 ${oid}\t${prefix}-${i}\n`);
		git(cwd, ["update-index", "--index-info"], names.join(""));
		const commit = git(cwd, ["commit-tree", git(cwd, ["write-tree"]), "-m", prefix]);
		return packRevision(cwd, base, commit);
	};
	await assert.rejects(composePacks(await side("left"), await side("right"), await fresh()), /2048 files/);
});

test("composeManyPacks merges 3 and 4 independent packs cleanly across separate and shared files", async () => {
	const { cwd, snapshot, fresh } = await fixture();
	const base = snapshot({ shared: "1\n2\n3\n4\n5\n6\n7\n8\n9\n", a: "0", b: "0", c: "0" });
	const p1 = await packRevision(cwd, base, snapshot({ shared: "A\n2\n3\n4\n5\n6\n7\n8\n9\n", a: "1", b: "0", c: "0" }));
	const p2 = await packRevision(cwd, base, snapshot({ shared: "1\n2\n3\n4\nB\n6\n7\n8\n9\n", a: "0", b: "2", c: "0" }));
	const p3 = await packRevision(cwd, base, snapshot({ shared: "1\n2\n3\n4\n5\n6\n7\n8\nC\n", a: "0", b: "0", c: "3" }));
	const p4 = await packRevision(
		cwd,
		base,
		snapshot({ shared: "1\n2\n3\n4\n5\n6\n7\n8\n9\n", a: "0", b: "0", c: "0", d: "4" }),
	);

	const merged3 = await composeManyPacks([p1, p2, p3], await fresh());
	assert.equal(merged3.kind, "merged");
	assert.equal(merged3.archive.base, p1.base);
	const dest3 = await unpackRevision(merged3.archive, await fresh(), "result");
	assert.equal(await readFile(join(dest3, "shared"), "utf8"), "A\n2\n3\n4\nB\n6\n7\n8\nC\n");
	assert.equal(await readFile(join(dest3, "a"), "utf8"), "1");
	assert.equal(await readFile(join(dest3, "b"), "utf8"), "2");
	assert.equal(await readFile(join(dest3, "c"), "utf8"), "3");

	const merged4 = await composeManyPacks([p1, p2, p3, p4], await fresh());
	assert.equal(merged4.kind, "merged");
	const dest4 = await unpackRevision(merged4.archive, await fresh(), "result");
	assert.equal(await readFile(join(dest4, "shared"), "utf8"), "A\n2\n3\n4\nB\n6\n7\n8\nC\n");
	assert.equal(await readFile(join(dest4, "d"), "utf8"), "4");

	await assert.rejects(composeManyPacks([p1], await fresh()), /2 to 16/);
	await assert.rejects(
		composeManyPacks(
			Array.from({ length: 17 }, () => p1),
			await fresh(),
		),
		/2 to 16/,
	);
});

test("composeManyPacks reports conflict on the 3rd pack and verifies the 3rd pack standalone", async () => {
	const { cwd, snapshot, fresh } = await fixture();
	const base = snapshot({ api: "base\n", web: "base\n" });
	const p1 = await packRevision(cwd, base, snapshot({ api: "v1\n", web: "base\n" }));
	const p2 = await packRevision(cwd, base, snapshot({ api: "base\n", web: "v2\n" }));
	const p3Conflict = await packRevision(cwd, base, snapshot({ api: "v3\n", web: "base\n" }));
	assert.deepEqual(await composeManyPacks([p1, p2, p3Conflict], await fresh()), {
		kind: "conflict",
		paths: ["api"],
	});

	const empty = await packRevision(cwd, base, base);
	await assert.rejects(composeManyPacks([p1, p2, { ...empty, result: p1.result }], await fresh()), /trees/);
});
