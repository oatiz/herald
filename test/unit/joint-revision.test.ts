import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	inspectCandidate,
	prepareRetention,
	type RetentionPlan,
	type RunOwner,
	retainPrepared,
	revisionIndex,
} from "../../src/revision.ts";
import { fixture, writeSession } from "../fixtures/manager.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const noop = () => {};

async function setupRepo() {
	const f = await fixture(
		async (launch, signal, update) => {
			const [file, content] = launch.task.split("=");
			await writeFile(join(launch.agent.cwd, file), content);
			return writeSession(launch, signal, update);
		},
		2,
		{},
		{},
		true,
	);
	const repo = join(f.cwd, "repo");
	await mkdir(repo);
	f.ctx.cwd = repo;
	f.config.worktree = { backend: "git" };
	git(repo, "init", "-q");
	git(repo, "config", "user.name", "Joint revision test");
	git(repo, "config", "user.email", "joint@example.invalid");
	git(repo, "config", "core.autocrlf", "false");
	await writeFile(join(repo, "a.txt"), "base-a\n");
	await writeFile(join(repo, "b.txt"), "base-b\n");
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "initial");
	const sessionDir = join(f.cwd, f.session.getSessionId());
	const revisionsDir = join(sessionDir, "revisions");
	const parentId = f.session.getSessionId();

	const runAgent = async (name: string, task: string, resume?: string) => {
		const batch = await f.manager.dispatch(
			resume ? [{ task, resume }] : [{ name, workId: "joint", task, workspace: "worktree" }],
			false,
			f.ctx,
		);
		assert.equal(batch.tasks[0].status, "completed", batch.tasks[0].error ?? task);
		const job = f.manager.lookup(name);
		const agentId = job.entry.agentId!;
		const owner: RunOwner = {
			parentId,
			origin: repo,
			runId: job.id,
			agentId,
		};
		return { job, owner, worktree: job.entry.details!.worktree!.path };
	};

	return { ...f, repo, sessionDir, revisionsDir, parentId, runAgent };
}

test("prepareRetention is read-only, validates worktree and existing archive, and does not create revisions dir", async () => {
	const f = await setupRepo();
	try {
		const left = await f.runAgent("left", "a.txt=left-v1\n");

		const plan = await prepareRetention(f.sessionDir, left.owner, noop);
		assert.match(plan.ref, /^v:[a-f0-9]{24}$/);
		assert.equal(plan.saved, false);
		assert.deepEqual(plan.owner, left.owner);
		assert.equal(plan.cwd, left.worktree);
		assert.ok(plan.base.length >= 40 && plan.result.length >= 40 && plan.base !== plan.result);
		await assert.rejects(lstat(f.revisionsDir), { code: "ENOENT" });

		await assert.rejects(
			prepareRetention(f.sessionDir, left.owner, () => {
				throw new Error("stale branch");
			}),
			/stale branch/,
		);
		await assert.rejects(lstat(f.revisionsDir), { code: "ENOENT" });

		await retainPrepared(f.sessionDir, plan, noop);
		const savedPlan = await prepareRetention(f.sessionDir, left.owner, noop);
		assert.equal(savedPlan.saved, true);
		assert.equal(savedPlan.ref, plan.ref);
		assert.equal(savedPlan.base, plan.base);
		assert.equal(savedPlan.result, plan.result);

		await writeFile(join(left.worktree, "a.txt"), "drifted\n");
		await assert.rejects(prepareRetention(f.sessionDir, left.owner, noop), /differs|changed/i);

		await writeFile(join(left.worktree, "a.txt"), "left-v1\n");
		const revFile = join(f.revisionsDir, (await readdir(f.revisionsDir)).find((name) => name.endsWith(".rev"))!);
		const data = await readFile(revFile);
		data[data.length - 1] ^= 1;
		await rm(revFile);
		await assert.rejects(retainPrepared(f.sessionDir, savedPlan, noop), /disappeared/i);
		await assert.rejects(lstat(revFile), { code: "ENOENT" });
		await writeFile(revFile, data, { mode: 0o600 });
		await assert.rejects(prepareRetention(f.sessionDir, left.owner, noop), /damaged/i);
	} finally {
		await f.cleanup();
	}
}, 20000);

test("retainPrepared re-verifies exact inputs, reuses valid archives without overwrite, and rejects drift or tampered plans", async () => {
	const f = await setupRepo();
	try {
		const left = await f.runAgent("left", "a.txt=left-v1\n");
		const plan = await prepareRetention(f.sessionDir, left.owner, noop);

		await assert.rejects(
			retainPrepared(f.sessionDir, plan, () => {
				throw new Error("branch changed");
			}),
			/branch changed/,
		);
		await assert.rejects(lstat(f.revisionsDir), { code: "ENOENT" });

		const tampered: RetentionPlan = { ...plan, ref: "v:000000000000000000000000" };
		await assert.rejects(retainPrepared(f.sessionDir, tampered, noop), /mismatch|identity/i);
		await assert.rejects(lstat(f.revisionsDir), { code: "ENOENT" });

		await retainPrepared(f.sessionDir, plan, noop);
		await inspectCandidate(f.sessionDir, left.owner, plan.ref);
		const revFile = join(f.revisionsDir, (await readdir(f.revisionsDir)).find((name) => name.endsWith(".rev"))!);
		const beforeStat = await lstat(revFile, { bigint: true });

		await retainPrepared(f.sessionDir, { ...plan, saved: true }, noop);
		const afterStat = await lstat(revFile, { bigint: true });
		assert.equal(afterStat.ino, beforeStat.ino);
		assert.equal(afterStat.ctimeNs, beforeStat.ctimeNs);

		const corrupted = await readFile(revFile);
		corrupted[corrupted.length - 1] ^= 1;
		await rm(revFile);
		await writeFile(revFile, corrupted, { mode: 0o600 });
		await assert.rejects(retainPrepared(f.sessionDir, plan, noop), /damaged/i);
		assert.deepEqual(await readFile(revFile), corrupted);

		const right = await f.runAgent("right", "b.txt=right-v1\n");
		const rightPlan = await prepareRetention(f.sessionDir, right.owner, noop);
		await writeFile(join(right.worktree, "b.txt"), "unsettled-drift\n");
		await assert.rejects(retainPrepared(f.sessionDir, rightPlan, noop), /differs|changed/i);
		await writeFile(join(right.worktree, "b.txt"), "right-v1\n");
		await f.runAgent("right", "b.txt=right-v2\n", "right");
		await assert.rejects(retainPrepared(f.sessionDir, rightPlan, noop), /exact settled|changed|differs/i);
		const entries = await revisionIndex(f.sessionDir, f.repo);
		assert.equal(
			entries.some((entry) => entry.ref === rightPlan.ref),
			false,
		);
	} finally {
		await f.cleanup();
	}
}, 20000);
