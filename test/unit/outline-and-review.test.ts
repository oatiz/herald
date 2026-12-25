import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { captureReviewSnapshotInfo } from "../../src/core.ts";
import { buildTargetFilesOutline, extractSourceOutline } from "../../src/outline.ts";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		stdio: "pipe",
		encoding: "utf8",
		env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
	}).trim();
}

test("extractSourceOutline and buildTargetFilesOutline extract line-numbered signatures across TS, Rust, Python, and Elisp", async () => {
	const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "herald-outline-")));
	try {
		await mkdir(path.join(root, "src"), { recursive: true });
		await writeFile(
			path.join(root, "src/sample.ts"),
			[
				"// header comment",
				"export interface OrderPage {",
				"  items: string[];",
				"}",
				"",
				"export async function fetchOrders(cursor?: string): Promise<OrderPage> {",
				"  return { items: [] };",
				"}",
			].join("\n"),
		);
		await writeFile(
			path.join(root, "src/engine.rs"),
			[
				"pub struct Engine {",
				"  cap: usize,",
				"}",
				"",
				"pub async fn run_engine(cap: usize) -> bool {",
				"  true",
				"}",
			].join("\n"),
		);

		const elispOutline = extractSourceOutline(
			"hc.el",
			";; comment\n(defun hc-open-split (id)\n  (interactive)\n  id)\n",
		);
		assert.ok(elispOutline);
		assert.match(elispOutline, /L2: \(defun hc-open-split \(id\)/);

		const pyOutline = extractSourceOutline(
			"worker.py",
			"class Runner:\n    pass\n\ndef execute_job(x: int) -> int:\n    return x\n",
		);
		assert.ok(pyOutline);
		assert.match(pyOutline, /L1: class Runner:/);
		assert.match(pyOutline, /L4: def execute_job/);

		const block = await buildTargetFilesOutline(root, [
			"src/sample.ts",
			"src/engine.rs",
			"../outside.ts",
			"missing.ts",
		]);
		assert.ok(block);
		assert.match(block, /src\/sample\.ts \(8 lines\)/);
		assert.match(block, /L2: export interface OrderPage/);
		assert.match(block, /L6: export async function fetchOrders/);
		assert.match(block, /src\/engine\.rs \(7 lines\)/);
		assert.match(block, /L1: pub struct Engine/);
		assert.match(block, /L5: pub async fn run_engine/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("captureReviewSnapshotInfo captures incremental diff since previousReviewHead and provides bounded inlineDiff", async () => {
	const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "herald-inc-review-")));
	const runDir1 = path.join(root, ".run1");
	const runDir2 = path.join(root, ".run2");
	try {
		const repo = path.join(root, "repo");
		await mkdir(repo);
		await mkdir(runDir1);
		await mkdir(runDir2);

		git(repo, "init", "-q");
		await writeFile(path.join(repo, "a.ts"), "export const a = 1;\n");
		await writeFile(path.join(repo, "b.ts"), "export const b = 1;\n");
		git(repo, "add", "-A");
		git(repo, "-c", "user.name=T", "-c", "user.email=t@e.co", "commit", "-qm", "base");
		git(repo, "branch", "-M", "main");
		git(repo, "checkout", "-qb", "feat");

		await writeFile(path.join(repo, "a.ts"), "export const a = 2;\n");
		git(repo, "add", "-A");
		git(repo, "-c", "user.name=T", "-c", "user.email=t@e.co", "commit", "-qm", "round 1");
		const round1Head = git(repo, "rev-parse", "HEAD");

		const snap1 = await captureReviewSnapshotInfo(repo, runDir1);
		assert.ok(snap1);
		assert.equal(snap1.snapshotHead, round1Head);
		assert.ok(snap1.inlineDiff);
		assert.match(snap1.inlineDiff, /\+export const a = 2;/);

		await writeFile(path.join(repo, "b.ts"), "export const b = 99;\n");
		git(repo, "add", "-A");
		git(repo, "-c", "user.name=T", "-c", "user.email=t@e.co", "commit", "-qm", "round 2 fix");

		const snap2 = await captureReviewSnapshotInfo(repo, runDir2, undefined, undefined, round1Head);
		assert.ok(snap2);
		assert.ok(snap2.inlineDiff);
		assert.match(snap2.inlineDiff, /Incremental diff since last reviewed commit/);
		assert.match(snap2.inlineDiff, /\+export const b = 99;/);
		assert.doesNotMatch(snap2.inlineDiff, /\+export const a = 2;/);

		const fullFile = await readFile(snap2.diffPath, "utf8");
		assert.match(fullFile, /## Incremental Diff Since Last Review/);
		assert.match(fullFile, /\+export const a = 2;/);
		assert.match(fullFile, /\+export const b = 99;/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
