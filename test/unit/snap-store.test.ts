import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	cleanupEphemeralWorkspace,
	cleanupStaleEphemeralWorkspaces,
	createEphemeralWorkspace,
	readEphemeralWorkspace,
} from "../../src/ephemeral.ts";
import {
	captureSnapFromDirectory,
	captureSnapFromWorkspace,
	combineSnaps,
	diffSnap,
	exportSnap,
	HotWorktreeCache,
	listSnaps,
	observeOriginStamp,
	readSnap,
	reconstructCheckoutFromSnap,
} from "../../src/snap-store.ts";
import { SNAP_REF } from "../../src/types.ts";
import { prepareAgentWorkspace, settleAgentWorkspace } from "../../src/worktree.ts";

const cleanupDirs: string[] = [];

afterEach(async () => {
	for (const dir of cleanupDirs.splice(0)) {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
});

async function makeTempRoot(prefix: string): Promise<string> {
	const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
	cleanupDirs.push(dir);
	return dir;
}

function gitEnv() {
	return {
		...process.env,
		LC_ALL: "C",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_AUTHOR_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.com",
		GIT_COMMITTER_NAME: "Test",
		GIT_COMMITTER_EMAIL: "test@example.com",
	};
}

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, env: gitEnv(), encoding: "utf8" });
}

function jj(cwd: string, args: string[]): string {
	return execFileSync("jj", args, {
		cwd,
		env: { ...process.env, NO_COLOR: "1" },
		encoding: "utf8",
	});
}

async function initGitRepo(repoDir: string, files: Record<string, string | Buffer> = { "README.md": "hello\n" }) {
	await mkdir(repoDir, { recursive: true });
	git(repoDir, ["init", "-q", "-b", "main"]);
	for (const [rel, content] of Object.entries(files)) {
		const full = join(repoDir, rel);
		await mkdir(join(full, ".."), { recursive: true });
		await writeFile(full, content);
	}
	git(repoDir, ["add", "-A"]);
	git(repoDir, ["commit", "-q", "-m", "initial"]);
}

test(
	"captureSnapFromDirectory handles >3,000-file repo without 2,048-file cap, pins refs, diffs, and exports",
	async () => {
		const root = await makeTempRoot("herald-snap-large-");
		const repo = join(root, "repo");
		const sessionDir = join(root, "session");
		await mkdir(repo, { recursive: true });
		git(repo, ["init", "-q", "-b", "main"]);

		// Create 3,100 files across subdirectories (> 3,000)
		const totalFiles = 3100;
		const subdirs = 26;
		for (let d = 0; d < subdirs; d++) {
			await mkdir(join(repo, `dir-${String(d).padStart(2, "0")}`), { recursive: true });
		}
		const batch: Promise<void>[] = [];
		for (let i = 0; i < totalFiles; i++) {
			const d = String(i % subdirs).padStart(2, "0");
			batch.push(writeFile(join(repo, `dir-${d}`, `file-${i}.txt`), `content ${i}\n`));
			if (batch.length >= 100) {
				await Promise.all(batch.splice(0));
			}
		}
		await Promise.all(batch);
		git(repo, ["add", "-A"]);
		git(repo, ["commit", "-q", "-m", "initial 3100 files"]);

		// Modify 2 files, delete 1, add 1 executable and 1 binary file
		await writeFile(join(repo, "dir-00", "file-0.txt"), "content 0\nupdated line\n");
		await writeFile(join(repo, "dir-01", "file-1.txt"), "replaced\n");
		await rm(join(repo, "dir-02", "file-2.txt"));
		await writeFile(join(repo, "run.sh"), "#!/bin/sh\necho ok\n");
		await chmod(join(repo, "run.sh"), 0o755);
		await writeFile(join(repo, "blob.bin"), Buffer.from([0, 1, 2, 255, 42]));

		const manifest = await captureSnapFromDirectory({
			sessionDir,
			parentSessionId: "sess-1",
			originRoot: repo,
			runId: "run-large",
			agentId: "agent-large",
			group: "perf",
		});

		assert.match(manifest.snapId, SNAP_REF);
		assert.equal(manifest.empty, false);
		assert.equal(manifest.members.length, 1);
		const member = manifest.members[0]!;
		assert.equal(member.vcs, "git");
		assert.ok(member.pinnedBaseRef?.startsWith("refs/herald/snaps/"));
		assert.ok(member.pinnedResultRef?.startsWith("refs/herald/snaps/"));

		// Verify manifest permissions (0o600 file inside 0o700 dir)
		const hex = manifest.snapId.slice(2);
		const dirStat = await lstat(join(sessionDir, "snaps"));
		const fileStat = await lstat(join(sessionDir, "snaps", `${hex}.json`));
		assert.equal(dirStat.mode & 0o777, 0o700);
		assert.equal(fileStat.mode & 0o777, 0o600);

		// Verify refs exist in backing git repo
		const pinnedBase = git(repo, ["rev-parse", `${member.pinnedBaseRef}^{tree}`]).trim();
		const pinnedResult = git(repo, ["rev-parse", `${member.pinnedResultRef}^{tree}`]).trim();
		assert.equal(pinnedBase, member.baseTreeOid);
		assert.equal(pinnedResult, member.resultTreeOid);

		// Verify changed files list
		const paths = member.changedFiles.map((f) => `${f.status}:${f.path}`).sort();
		assert.deepEqual(paths, [
			"added:blob.bin",
			"added:run.sh",
			"deleted:dir-02/file-2.txt",
			"modified:dir-00/file-0.txt",
			"modified:dir-01/file-1.txt",
		]);

		// Verify readSnap, listSnaps, diffSnap (full + filtered + step)
		const reloaded = await readSnap(sessionDir, manifest.snapId);
		assert.deepEqual(reloaded, manifest);
		const listed = await listSnaps(sessionDir, { group: "perf" });
		assert.equal(listed.length, 1);
		assert.equal(listed[0]?.snapId, manifest.snapId);

		const filteredDiff = await diffSnap(sessionDir, manifest.snapId, { paths: ["dir-00/file-0.txt"] });
		assert.equal(filteredDiff.changedFiles.length, 1);
		assert.ok(filteredDiff.diff.includes("+updated line"));

		// Capture child snap with parentSnapId and check --step diff
		await writeFile(join(repo, "dir-03", "file-3.txt"), "step 2 edit\n");
		const childManifest = await captureSnapFromDirectory({
			sessionDir,
			parentSessionId: "sess-1",
			originRoot: repo,
			runId: "run-large-2",
			agentId: "agent-large",
			parentSnapId: manifest.snapId,
		});
		const stepDiff = await diffSnap(sessionDir, childManifest.snapId, { step: true });
		assert.equal(stepDiff.step, true);
		assert.equal(stepDiff.fromSnapId, manifest.snapId);
		assert.deepEqual(
			stepDiff.changedFiles.map((f) => f.path),
			["dir-03/file-3.txt"],
		);

		// Verify exportSnap materializes all 2,600+ files and preserves executable mode & binary content
		const exportDir = join(root, "exported");
		await exportSnap(sessionDir, manifest.snapId, exportDir, "result");
		const runShStat = await lstat(join(exportDir, "run.sh"));
		assert.equal(Boolean(runShStat.mode & 0o100), true);
		assert.deepEqual(await readFile(join(exportDir, "blob.bin")), Buffer.from([0, 1, 2, 255, 42]));
		assert.equal(await readFile(join(exportDir, "dir-00", "file-0.txt"), "utf8"), "content 0\nupdated line\n");
		assert.equal(await readFile(join(exportDir, "dir-25", "file-2599.txt"), "utf8"), "content 2599\n");
	},
	{ timeout: 30_000 },
);

test("tracked symlinks survive capture, export, and cold reconstruction", async () => {
	const root = await makeTempRoot("herald-snap-symlink-");
	const repo = join(root, "repo");
	const sessionDir = join(root, "session");
	await initGitRepo(repo, { "target.txt": "hello symlink\n", "other.txt": "other\n" });
	await symlink("target.txt", join(repo, "link.txt"));
	git(repo, ["add", "-A"]);
	git(repo, ["commit", "-q", "-m", "add tracked symlink"]);

	// Modify symlink target and add a second tracked symlink
	await rm(join(repo, "link.txt"));
	await symlink("other.txt", join(repo, "link.txt"));
	await symlink("target.txt", join(repo, "link2.txt"));

	const manifest = await captureSnapFromDirectory({
		sessionDir,
		parentSessionId: "sess-sym",
		originRoot: repo,
		runId: "run-sym",
		agentId: "agent-sym",
	});
	assert.equal(manifest.empty, false);
	assert.deepEqual(manifest.members[0]?.changedFiles.map((f) => f.path).sort(), ["link.txt", "link2.txt"]);

	// Export result & verify symlinks
	const exported = join(root, "exported");
	await exportSnap(sessionDir, manifest.snapId, exported, "result");
	const stat1 = await lstat(join(exported, "link.txt"));
	const stat2 = await lstat(join(exported, "link2.txt"));
	assert.equal(stat1.isSymbolicLink(), true);
	assert.equal(stat2.isSymbolicLink(), true);
	assert.equal(await readlink(join(exported, "link.txt")), "other.txt");
	assert.equal(await readlink(join(exported, "link2.txt")), "target.txt");

	// Cold reconstruction preserves tracked symlinks
	const reconstructedDir = join(root, "reconstructed");
	await reconstructCheckoutFromSnap({
		sessionDir,
		snapId: manifest.snapId,
		checkoutDir: reconstructedDir,
	});
	assert.equal((await lstat(join(reconstructedDir, "link.txt"))).isSymbolicLink(), true);
	assert.equal(await readlink(join(reconstructedDir, "link.txt")), "other.txt");
});

test("colocated jj repo capture pins backing Git refs and observes stamp without mutating .git/index", async () => {
	const root = await makeTempRoot("herald-snap-jj-");
	const repo = join(root, "jj-repo");
	const sessionDir = join(root, "session");
	await mkdir(repo, { recursive: true });
	jj(repo, ["git", "init", "--colocate", repo]);
	await writeFile(join(repo, "app.ts"), "export const v = 1;\n");
	jj(repo, ["--config", "user.name=Test", "--config", "user.email=test@example.com", "commit", "-m", "base"]);

	// Sample .git/index before observing stamp
	const indexPath = join(repo, ".git", "index");
	const indexBefore = await readFile(indexPath);
	const stamp = await observeOriginStamp(repo);
	const indexAfter = await readFile(indexPath);
	assert.equal(stamp.vcs, "colocated-jj");
	assert.ok(stamp.jjOpId && stamp.jjOpId.length > 0);
	assert.ok(stamp.jjChangeId && stamp.jjChangeId.length > 0);
	assert.ok(stamp.jjCommitId && stamp.jjCommitId.length > 0);
	assert.ok(stamp.gitCommonDir);
	assert.deepEqual(indexBefore, indexAfter, "observeOriginStamp must never mutate .git/index in colocated jj");

	// Prepare, edit, settle, and capture from AgentWorkspaceRecord
	const agentDir = join(sessionDir, "agents", "jj-a1");
	const runDir = join(sessionDir, "runs", "jj-r1");
	const ws = await prepareAgentWorkspace({
		agentId: "jj-a1",
		baseDir: sessionDir,
		agentDir,
		runDir,
		cwd: repo,
		config: { backend: "jj" },
	});
	await writeFile(join(ws.workerCwd, "app.ts"), "export const v = 2;\n");
	await settleAgentWorkspace(agentDir, runDir, { runId: "jj-r1" });

	const manifest = await captureSnapFromWorkspace({
		sessionDir,
		parentSessionId: "sess-jj",
		agentDir,
		runId: "jj-r1",
	});
	assert.equal(manifest.empty, false);
	assert.equal(manifest.members[0]?.vcs, "colocated-jj");
	assert.ok(manifest.members[0]?.originStamp.jjOpId);

	const diff = await diffSnap(sessionDir, manifest.snapId);
	assert.ok(diff.diff.includes("+export const v = 2;"));

	const exported = join(root, "jj-export");
	await exportSnap(sessionDir, manifest.snapId, exported, "result");
	assert.equal(await readFile(join(exported, "app.ts"), "utf8"), "export const v = 2;\n");
});

test("empty unchanged run still produces valid SnapManifestV1 for cold resume", async () => {
	const root = await makeTempRoot("herald-snap-empty-");
	const repo = join(root, "repo");
	const sessionDir = join(root, "session");
	await initGitRepo(repo, { "index.ts": "export const x = 42;\n" });

	const manifest = await captureSnapFromDirectory({
		sessionDir,
		parentSessionId: "sess-empty",
		originRoot: repo,
		runId: "run-empty",
		agentId: "agent-empty",
	});
	assert.equal(manifest.empty, true);
	assert.equal(manifest.members[0]?.baseTreeOid, manifest.members[0]?.resultTreeOid);
	assert.equal(manifest.members[0]?.changedFiles.length, 0);

	const checkoutDir = join(root, "resume-checkout");
	await reconstructCheckoutFromSnap({ sessionDir, snapId: manifest.snapId, checkoutDir });
	assert.equal(await readFile(join(checkoutDir, "index.ts"), "utf8"), "export const x = 42;\n");
});

test("plain :loose non-Git folder capture, diff, export, and combineSnaps work via git-cas pack", async () => {
	const root = await makeTempRoot("herald-snap-loose-");
	const originDir = join(root, "origin");
	const workA = join(root, "workA");
	const workB = join(root, "workB");
	const sessionDir = join(root, "session");
	await mkdir(originDir, { recursive: true });
	await mkdir(workA, { recursive: true });
	await mkdir(workB, { recursive: true });
	await writeFile(join(originDir, "a.txt"), "base-a\n");
	await writeFile(join(originDir, "b.txt"), "base-b\n");

	await writeFile(join(workA, "a.txt"), "edited-a\n");
	await writeFile(join(workA, "b.txt"), "base-b\n");

	await writeFile(join(workB, "a.txt"), "base-a\n");
	await writeFile(join(workB, "b.txt"), "edited-b\n");

	const snapA = await captureSnapFromDirectory({
		sessionDir,
		parentSessionId: "sess-loose",
		originRoot: originDir,
		baseDir: originDir,
		workingDir: workA,
		runId: "r-a",
		agentId: "a",
	});
	const snapB = await captureSnapFromDirectory({
		sessionDir,
		parentSessionId: "sess-loose",
		originRoot: originDir,
		baseDir: originDir,
		workingDir: workB,
		runId: "r-b",
		agentId: "b",
	});

	assert.equal(snapA.members[0]?.vcs, "loose");
	assert.ok(snapA.members[0]?.deltaPackFile?.endsWith("-loose.pack"));

	const combined = await combineSnaps({ sessionDir, snapIds: [snapA.snapId, snapB.snapId] });
	assert.equal(combined.ok, true);
	if (combined.ok) {
		const outDir = join(root, "loose-combined");
		await exportSnap(sessionDir, combined.manifest.snapId, outDir, "result");
		assert.equal(await readFile(join(outDir, "a.txt"), "utf8"), "edited-a\n");
		assert.equal(await readFile(join(outDir, "b.txt"), "utf8"), "edited-b\n");
	}
});

test(
	"K=2 HotWorktreeCache protects pinned/handoff/unconfirmed/unverified checkouts, evicts safely, and cold-reconstructs with node_modules symlink",
	async () => {
		const root = await makeTempRoot("herald-snap-hotcache-");
		const repo = join(root, "repo");
		const sessionDir = join(root, "session");
		await initGitRepo(repo, {
			".gitignore": "node_modules/\n.env.local\n.setup-marker\n",
			"index.ts": "export const val = 0;\n",
		});
		// Create real Main node_modules and .env.local
		await mkdir(join(repo, "node_modules", "dep-pkg"), { recursive: true });
		await writeFile(join(repo, "node_modules", "dep-pkg", "index.js"), "module.exports = { ok: true };\n");
		await writeFile(join(repo, ".env.local"), "API_MODE=test\n");

		const wtConfig = { backend: "git" as const, symlinkDirs: ["node_modules"], copyFiles: [".env.local"] };
		const makeAgent = async (agentId: string, val: number) => {
			const agentDir = join(sessionDir, "agents", agentId);
			const runDir = join(sessionDir, "runs", `run-${agentId}`);
			const ws = await prepareAgentWorkspace({
				agentId,
				baseDir: sessionDir,
				agentDir,
				runDir,
				cwd: repo,
				config: wtConfig,
			});
			await writeFile(join(ws.workerCwd, "index.ts"), `export const val = ${val};\n`);
			await settleAgentWorkspace(agentDir, runDir, { runId: `run-${agentId}` });
			const snap = await captureSnapFromWorkspace({
				sessionDir,
				parentSessionId: "sess-lru",
				agentDir,
				runId: `run-${agentId}`,
			});
			return { agentId, agentDir, wsRoot: ws.wsRoot, snapId: snap.snapId };
		};

		const a1 = await makeAgent("a1", 1);
		const a2 = await makeAgent("a2", 2);
		const a3 = await makeAgent("a3", 3);
		const a4 = await makeAgent("a4", 4);
		const aHandoff = await makeAgent("a-handoff", 5);

		const cache = new HotWorktreeCache({ capacity: 2 });
		// Pin a1 so it cannot be evicted even though it is oldest
		cache.pin(a1.agentId);
		assert.deepEqual(
			await cache.settleAndRegister({ agentId: a1.agentId, agentDir: a1.agentDir, sessionDir, snapId: a1.snapId }),
			[],
		);
		assert.deepEqual(
			await cache.settleAndRegister({ agentId: a2.agentId, agentDir: a2.agentDir, sessionDir, snapId: a2.snapId }),
			[],
		);
		// Protected handoff checkout must NEVER be evicted
		assert.deepEqual(
			await cache.settleAndRegister({
				agentId: aHandoff.agentId,
				agentDir: aHandoff.agentDir,
				sessionDir,
				snapId: aHandoff.snapId,
				outliveParent: true,
			}),
			[],
		);
		// Protected unconfirmed & failed captures must NEVER be evicted
		cache.register({ agentId: "unconfirmed-1", agentDir: "/tmp/unused-1", sessionDir, unconfirmed: true });
		cache.register({ agentId: "failed-1", agentDir: "/tmp/unused-2", sessionDir, captureFailed: true });

		// Second eligible checkout (a3) still fits within K=2 eligible budget
		assert.deepEqual(
			await cache.settleAndRegister({ agentId: a3.agentId, agentDir: a3.agentDir, sessionDir, snapId: a3.snapId }),
			[],
		);

		// Third eligible checkout (a4) exceeds K=2 eligible budget -> evicts LRU eligible (a2) ONLY!
		const evicted = await cache.settleAndRegister({
			agentId: a4.agentId,
			agentDir: a4.agentDir,
			sessionDir,
			snapId: a4.snapId,
		});
		assert.deepEqual(evicted, [a2.agentId]);

		// Main node_modules MUST remain 100% intact after a2 eviction!
		assert.equal(
			await readFile(join(repo, "node_modules", "dep-pkg", "index.js"), "utf8"),
			"module.exports = { ok: true };\n",
		);
		assert.equal(await lstat(a2.wsRoot).catch(() => undefined), undefined);
		assert.ok(await lstat(a1.wsRoot));
		assert.ok(await lstat(aHandoff.wsRoot));

		// Cold reconstruct evicted a2 checkout with node_modules symlink, copyFiles, and setup!
		const coldDir = join(sessionDir, "workspaces", "a2-cold");
		const reconstructed = await reconstructCheckoutFromSnap({
			sessionDir,
			snapId: a2.snapId,
			checkoutDir: coldDir,
			worktreeConfig: {
				...wtConfig,
				setup: "echo ready > .setup-marker",
			},
		});
		assert.equal(await readFile(join(coldDir, "index.ts"), "utf8"), "export const val = 2;\n");
		assert.equal(await readFile(join(coldDir, ".env.local"), "utf8"), "API_MODE=test\n");
		assert.equal((await readFile(join(coldDir, ".setup-marker"), "utf8")).trim(), "ready");
		assert.equal((await lstat(join(coldDir, "node_modules"))).isSymbolicLink(), true);
		assert.equal(
			await readFile(join(coldDir, "node_modules", "dep-pkg", "index.js"), "utf8"),
			"module.exports = { ok: true };\n",
		);
		assert.equal(reconstructed.symlinkedPaths.length, 1);

		// Clean up reconstructed worktree safely (unlink symlink first)
		await rm(join(coldDir, "node_modules"));
		git(repo, ["worktree", "remove", "--force", coldDir]);
		assert.equal(
			await readFile(join(repo, "node_modules", "dep-pkg", "index.js"), "utf8"),
			"module.exports = { ok: true };\n",
		);
	},
	{ timeout: 30_000 },
);

test("3-way combineSnaps passes on disjoint edits, is idempotent, and detects conflicts", async () => {
	const root = await makeTempRoot("herald-snap-combine-");
	const repo = join(root, "repo");
	const sessionDir = join(root, "session");
	await initGitRepo(repo, {
		"a.ts": "export const a = 0;\n",
		"b.ts": "export const b = 0;\n",
		"c.ts": "export const c = 0;\n",
	});

	const makeSnap = async (name: string, file: string, content: string) => {
		const wt = join(root, `wt-${name}`);
		git(repo, ["worktree", "add", "--detach", wt, "HEAD"]);
		await writeFile(join(wt, file), content);
		const snap = await captureSnapFromDirectory({
			sessionDir,
			parentSessionId: "sess-comb",
			originRoot: repo,
			workingDir: wt,
			runId: `run-${name}`,
			agentId: `agent-${name}`,
			group: "g1",
		});
		git(repo, ["worktree", "remove", "--force", wt]);
		return snap;
	};

	const sA = await makeSnap("a", "a.ts", "export const a = 1;\n");
	const sB = await makeSnap("b", "b.ts", "export const b = 2;\n");
	const sC = await makeSnap("c", "c.ts", "export const c = 3;\n");
	const sConflict = await makeSnap("conflict", "a.ts", "export const a = 999;\n");

	const res1 = await combineSnaps({ sessionDir, snapIds: [sA.snapId, sB.snapId, sC.snapId] });
	assert.equal(res1.ok, true);
	if (res1.ok) {
		assert.equal(res1.existing, false);
		assert.equal(res1.manifest.provenance.kind, "combined");
		assert.deepEqual(res1.manifest.members[0]?.changedFiles.map((f) => f.path).sort(), ["a.ts", "b.ts", "c.ts"]);
		const out = join(root, "combined-out");
		await exportSnap(sessionDir, res1.manifest.snapId, out, "result");
		assert.equal(await readFile(join(out, "a.ts"), "utf8"), "export const a = 1;\n");
		assert.equal(await readFile(join(out, "b.ts"), "utf8"), "export const b = 2;\n");
		assert.equal(await readFile(join(out, "c.ts"), "utf8"), "export const c = 3;\n");

		// Second identical combine returns existing: true
		const res2 = await combineSnaps({ sessionDir, snapIds: [sA.snapId, sB.snapId, sC.snapId] });
		assert.equal(res2.ok, true);
		if (res2.ok) {
			assert.equal(res2.existing, true);
			assert.equal(res2.manifest.snapId, res1.manifest.snapId);
		}
	}

	// Conflicting 2-way combine reports conflict path cleanly
	const conflictRes = await combineSnaps({ sessionDir, snapIds: [sA.snapId, sConflict.snapId] });
	assert.equal(conflictRes.ok, false);
	if (!conflictRes.ok) {
		assert.deepEqual(conflictRes.conflicts, ["a.ts"]);
	}
});

test("500-file repo snap capture median latency <= 100ms", async () => {
	const root = await makeTempRoot("herald-snap-bench-");
	const repo = join(root, "repo");
	const sessionDir = join(root, "session");
	await mkdir(repo, { recursive: true });
	git(repo, ["init", "-q", "-b", "main"]);

	for (let d = 0; d < 10; d++) {
		await mkdir(join(repo, `pkg-${d}`), { recursive: true });
	}
	await Promise.all(
		Array.from({ length: 500 }, (_, i) =>
			writeFile(join(repo, `pkg-${i % 10}`, `mod-${i}.ts`), `export const m${i} = ${i};\n`),
		),
	);
	git(repo, ["add", "-A"]);
	git(repo, ["commit", "-q", "-m", "500 files"]);

	await writeFile(join(repo, "pkg-0", "mod-0.ts"), "export const m0 = 1000;\n");
	await writeFile(join(repo, "pkg-1", "mod-1.ts"), "export const m1 = 1001;\n");

	// Warmup
	await captureSnapFromDirectory({
		sessionDir,
		parentSessionId: "bench",
		originRoot: repo,
		runId: "warmup",
		agentId: "bench",
	});

	const samples: number[] = [];
	for (let i = 0; i < 5; i++) {
		await writeFile(join(repo, "pkg-0", "mod-0.ts"), `export const m0 = ${2000 + i};\n`);
		const start = performance.now();
		await captureSnapFromDirectory({
			sessionDir,
			parentSessionId: "bench",
			originRoot: repo,
			runId: `run-${i}`,
			agentId: "bench",
		});
		samples.push(performance.now() - start);
	}
	samples.sort((a, b) => a - b);
	const median = samples[Math.floor(samples.length / 2)]!;
	// Verify all directly written loose Git objects and pinned refs pass git fsck --full
	git(repo, ["fsck", "--full"]);
	assert.ok(
		median <= 100,
		`Expected 500-file snap capture median <= 100ms, got ${median.toFixed(1)}ms (${samples.map((s) => s.toFixed(1)).join(", ")})`,
	);
});

test("EphemeralWorkspace seeds from dirty Main, SnapId, and baseGitRef with safe symlink cleanup and crash recovery", async () => {
	const root = await makeTempRoot("herald-ephemeral-");
	const repo = join(root, "repo");
	const sessionDir = join(root, "session");
	await initGitRepo(repo, {
		".gitignore": "node_modules/\n",
		"calc.ts": "export const add = (a: number, b: number) => a + b;\n",
	});
	const baseHead = git(repo, ["rev-parse", "HEAD"]).trim();
	await mkdir(join(repo, "node_modules", "helper"), { recursive: true });
	await writeFile(join(repo, "node_modules", "helper", "index.js"), "module.exports = 7;\n");

	// Make Main dirty (uncommitted change)
	await writeFile(join(repo, "calc.ts"), "export const add = (a: number, b: number) => a + b + 1;\n");

	const wtConfig = { backend: "git" as const, symlinkDirs: ["node_modules"] };

	// Mode 1: Dirty Main seeding
	const dirtyEph = await createEphemeralWorkspace({
		sessionDir,
		runId: "eph-dirty",
		originCwd: repo,
		worktreeConfig: wtConfig,
	});
	assert.equal(dirtyEph.ephemeral, true);
	assert.equal(dirtyEph.state, "active");
	assert.equal(
		await readFile(join(dirtyEph.workerCwd, "calc.ts"), "utf8"),
		"export const add = (a: number, b: number) => a + b + 1;\n",
	);
	assert.equal((await lstat(join(dirtyEph.workerCwd, "node_modules"))).isSymbolicLink(), true);
	// Mutate inside ephemeral checkout — Main must NOT be affected
	await writeFile(join(dirtyEph.workerCwd, "scratch.tmp"), "throwaway\n");

	const dirtyRunDir = join(sessionDir, "runs", "eph-dirty");
	assert.equal(await cleanupEphemeralWorkspace(dirtyRunDir), true);
	// Idempotent second cleanup
	assert.equal(await cleanupEphemeralWorkspace(dirtyRunDir), true);
	assert.equal((await readEphemeralWorkspace(dirtyRunDir))?.state, "cleaned");
	assert.equal(await lstat(dirtyEph.checkoutDir).catch(() => undefined), undefined);
	// Main node_modules and files are 100% untouched
	assert.equal(await readFile(join(repo, "node_modules", "helper", "index.js"), "utf8"), "module.exports = 7;\n");
	assert.equal(await lstat(join(repo, "scratch.tmp")).catch(() => undefined), undefined);

	// Mode 2: baseGitRef seeding (sees clean committed baseHead, not dirty Main)
	const refEph = await createEphemeralWorkspace({
		sessionDir,
		runId: "eph-ref",
		originCwd: repo,
		baseGitRef: baseHead,
		worktreeConfig: wtConfig,
	});
	assert.equal(
		await readFile(join(refEph.workerCwd, "calc.ts"), "utf8"),
		"export const add = (a: number, b: number) => a + b;\n",
	);
	assert.equal((await lstat(join(refEph.workerCwd, "node_modules"))).isSymbolicLink(), true);

	// Mode 3: snapId seeding
	const snap = await captureSnapFromDirectory({
		sessionDir,
		parentSessionId: "sess-eph",
		originRoot: repo,
		runId: "r-seed",
		agentId: "a-seed",
	});
	const snapEph = await createEphemeralWorkspace({
		sessionDir,
		runId: "eph-snap",
		originCwd: repo,
		snapId: snap.snapId,
		worktreeConfig: wtConfig,
	});
	assert.equal(
		await readFile(join(snapEph.workerCwd, "calc.ts"), "utf8"),
		"export const add = (a: number, b: number) => a + b + 1;\n",
	);

	// Crash recovery sweep cleans both uncleaned ephemeral checkouts safely
	const swept = await cleanupStaleEphemeralWorkspaces(sessionDir);
	assert.deepEqual(swept.sort(), ["eph-ref", "eph-snap"]);
	assert.equal(await readFile(join(repo, "node_modules", "helper", "index.js"), "utf8"), "module.exports = 7;\n");
});
