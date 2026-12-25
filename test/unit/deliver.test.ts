import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	checkLegacyV1LedgerBlockers,
	DeliveryEngine,
	executeDelivery,
	listDeliveryOperations,
	observeOriginStamp,
	planDelivery,
	reconcileDelivery,
} from "../../src/deliver.ts";
import { captureSnapFromDirectory } from "../../src/snap-store.ts";
import { DELIVER_OP_REF, type DeliverOpId } from "../../src/types.ts";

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

async function initGitRepo(repoDir: string, files: Record<string, string | Buffer>) {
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

async function captureWorkerEdit(options: {
	root: string;
	repo: string;
	sessionDir: string;
	name: string;
	edit: (wtDir: string) => Promise<void>;
}) {
	const wt = join(options.root, `wt-${options.name}`);
	git(options.repo, ["worktree", "add", "--detach", wt, "HEAD"]);
	try {
		await options.edit(wt);
		return await captureSnapFromDirectory({
			sessionDir: options.sessionDir,
			parentSessionId: "sess-deliver",
			originRoot: options.repo,
			workingDir: wt,
			runId: `run-${options.name}`,
			agentId: `agent-${options.name}`,
		});
	} finally {
		git(options.repo, ["worktree", "remove", "--force", wt]);
	}
}

test("sequential A-then-B 3-way merge delivery succeeds without invalidating B and preserves .git/index", async () => {
	const root = await makeTempRoot("herald-deliver-ab-");
	const repo = join(root, "repo");
	const sessionDir = join(root, "sessions", "s1");
	const ledgerDir = join(root, "sessions", ".writebacks");
	await initGitRepo(repo, {
		"a.ts": "export const a = 0;\n",
		"b.ts": "export const b = 0;\n",
		"shared.ts": `${Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n")}\n`,
	});

	// Worker A edits a.ts and line 1 of shared.ts
	const snapA = await captureWorkerEdit({
		root,
		repo,
		sessionDir,
		name: "worker-a",
		edit: async (wt) => {
			await writeFile(join(wt, "a.ts"), "export const a = 1;\n");
			const lines = (await readFile(join(wt, "shared.ts"), "utf8")).split("\n");
			lines[0] = "line 1 from A";
			await writeFile(join(wt, "shared.ts"), lines.join("\n"));
		},
	});

	// Worker B edits b.ts and line 20 of shared.ts from the SAME original base
	const snapB = await captureWorkerEdit({
		root,
		repo,
		sessionDir,
		name: "worker-b",
		edit: async (wt) => {
			await writeFile(join(wt, "b.ts"), "export const b = 2;\n");
			const lines = (await readFile(join(wt, "shared.ts"), "utf8")).split("\n");
			lines[19] = "line 20 from B";
			await writeFile(join(wt, "shared.ts"), lines.join("\n"));
		},
	});

	// Snapshot .git/index bytes before any delivery
	const indexBytesBefore = await readFile(join(repo, ".git", "index"));

	// Deliver Worker A first
	const resA = await executeDelivery({
		ledgerDir,
		sessionDir,
		snapId: snapA.snapId,
		mode: "merge",
		confirm: async (plan) => {
			assert.match(plan.opId, DELIVER_OP_REF);
			assert.equal(plan.mode, "merge");
			assert.equal(plan.partialSelection, false);
			return true;
		},
	});
	assert.equal(resA.ok, true);
	assert.equal(resA.phase, "applied");
	assert.equal(await readFile(join(repo, "a.ts"), "utf8"), "export const a = 1;\n");

	// Deliver Worker B AFTER Worker A has already mutated Main (3-way merge!)
	const resB = await executeDelivery({
		ledgerDir,
		sessionDir,
		snapId: snapB.snapId,
		mode: "merge",
		confirm: async () => true,
	});
	assert.equal(resB.ok, true);
	assert.equal(resB.phase, "applied");

	// Verify both A and B edits (including both non-overlapping edits in shared.ts) are present
	assert.equal(await readFile(join(repo, "a.ts"), "utf8"), "export const a = 1;\n");
	assert.equal(await readFile(join(repo, "b.ts"), "utf8"), "export const b = 2;\n");
	const sharedLines = (await readFile(join(repo, "shared.ts"), "utf8")).split("\n");
	assert.equal(sharedLines[0], "line 1 from A");
	assert.equal(sharedLines[19], "line 20 from B");

	// .git/index MUST remain byte-for-byte identical
	const indexBytesAfter = await readFile(join(repo, ".git", "index"));
	assert.deepEqual(indexBytesAfter, indexBytesBefore);

	// Conflicting edit on same line rejects cleanly in merge mode
	const snapConflict = await captureWorkerEdit({
		root,
		repo,
		sessionDir,
		name: "worker-conflict",
		edit: async (wt) => {
			await writeFile(join(wt, "a.ts"), "export const a = 999;\n");
		},
	});
	await assert.rejects(
		() => planDelivery({ sessionDir, snapId: snapConflict.snapId, mode: "merge" }),
		/conflicts in: a\.ts/,
	);
});

test("exact mode rejects drifted Main and executeDelivery rejects post-confirm drift", async () => {
	const root = await makeTempRoot("herald-deliver-exact-");
	const repo = join(root, "repo");
	const sessionDir = join(root, "sessions", "s1");
	const ledgerDir = join(root, "sessions", ".writebacks");
	await initGitRepo(repo, { "a.ts": "export const a = 0;\n", "b.ts": "export const b = 0;\n" });

	const snap = await captureWorkerEdit({
		root,
		repo,
		sessionDir,
		name: "exact-worker",
		edit: async (wt) => {
			await writeFile(join(wt, "a.ts"), "export const a = 10;\n");
		},
	});

	// Post-confirm drift: Main changes WHILE confirm() is waiting -> must fail before arming or writing!
	await assert.rejects(
		() =>
			executeDelivery({
				ledgerDir,
				sessionDir,
				snapId: snap.snapId,
				mode: "exact",
				confirm: async () => {
					await writeFile(join(repo, "b.ts"), "export const b = 99;\n");
					return true;
				},
			}),
		/drifted after delivery plan was approved/,
	);
	assert.equal(await readFile(join(repo, "a.ts"), "utf8"), "export const a = 0;\n");
	// No armed op left behind because drift was caught BEFORE arming
	assert.equal((await listDeliveryOperations({ ledgerDir })).length, 0);

	// Now planDelivery in exact mode fails immediately because Main drifted from baseTreeOid
	await assert.rejects(
		() => planDelivery({ sessionDir, snapId: snap.snapId, mode: "exact" }),
		/drifted from snapshot base/,
	);
});

test("partial paths and single-file UTF-8 hunk selection delivers only chosen hunk and marks partialSelection", async () => {
	const root = await makeTempRoot("herald-deliver-hunks-");
	const repo = join(root, "repo");
	const sessionDir = join(root, "sessions", "s1");
	const ledgerDir = join(root, "sessions", ".writebacks");

	const baseLines = Array.from({ length: 30 }, (_, i) => `row-${i + 1}`);
	await initGitRepo(repo, {
		"multi.txt": `${baseLines.join("\n")}\n`,
		"other.txt": "other-base\n",
	});

	const snap = await captureWorkerEdit({
		root,
		repo,
		sessionDir,
		name: "hunks",
		edit: async (wt) => {
			const edited = [...baseLines];
			edited[1] = "row-2-hunk1";
			edited[27] = "row-28-hunk2";
			await writeFile(join(wt, "multi.txt"), `${edited.join("\n")}\n`);
			await writeFile(join(wt, "other.txt"), "other-changed\n");
		},
	});

	const res = await executeDelivery({
		ledgerDir,
		sessionDir,
		snapId: snap.snapId,
		mode: "merge",
		paths: ["multi.txt"],
		hunks: [2],
		confirm: async (plan) => {
			assert.equal(plan.partialSelection, true);
			assert.deepEqual(plan.selectedPaths, ["multi.txt"]);
			assert.deepEqual(plan.selectedHunks, [2]);
			return true;
		},
	});
	assert.equal(res.ok, true);

	const finalMulti = (await readFile(join(repo, "multi.txt"), "utf8")).split("\n");
	assert.equal(finalMulti[1], "row-2"); // hunk 1 NOT applied
	assert.equal(finalMulti[27], "row-28-hunk2"); // hunk 2 applied
	assert.equal(await readFile(join(repo, "other.txt"), "utf8"), "other-base\n"); // unselected file untouched
});

test("linked git worktree (.git file) delivery resolves distinct gitDir/gitCommonDir and preserves worktree index", async () => {
	const root = await makeTempRoot("herald-deliver-linked-");
	const mainRepo = join(root, "main-repo");
	const linkedWt = join(root, "linked-wt");
	const sessionDir = join(root, "sessions", "s1");
	const ledgerDir = join(root, "sessions", ".writebacks");

	await initGitRepo(mainRepo, { "feature.ts": "export const f = 'base';\n" });
	git(mainRepo, ["worktree", "add", "-b", "feat", linkedWt, "HEAD"]);

	assert.equal((await lstat(join(linkedWt, ".git"))).isFile(), true);
	const stamp = await observeOriginStamp(linkedWt);
	assert.equal(stamp.vcs, "git");
	assert.ok(stamp.gitDir && stamp.gitCommonDir);
	assert.notEqual(stamp.gitDir, stamp.gitCommonDir);

	const wtIndexBefore = await readFile(join(stamp.gitDir, "index"));
	const snap = await captureWorkerEdit({
		root,
		repo: linkedWt,
		sessionDir,
		name: "linked-worker",
		edit: async (wt) => {
			await writeFile(join(wt, "feature.ts"), "export const f = 'delivered-to-linked';\n");
		},
	});

	const engine = new DeliveryEngine(sessionDir, ledgerDir);
	const res = await engine.execute({
		snapId: snap.snapId,
		mode: "merge",
		confirm: async () => true,
	});
	assert.equal(res.ok, true);
	assert.equal(await readFile(join(linkedWt, "feature.ts"), "utf8"), "export const f = 'delivered-to-linked';\n");
	// Main repo untouched, linked worktree index untouched
	assert.equal(await readFile(join(mainRepo, "feature.ts"), "utf8"), "export const f = 'base';\n");
	assert.deepEqual(await readFile(join(stamp.gitDir, "index")), wtIndexBefore);
});

test("colocated jj delivery preserves .git/index and tracks jjOpId without invoking jj status", async () => {
	const root = await makeTempRoot("herald-deliver-jj-");
	const repo = join(root, "jj-repo");
	const sessionDir = join(root, "sessions", "s1");
	const ledgerDir = join(root, "sessions", ".writebacks");
	await mkdir(repo, { recursive: true });
	jj(repo, ["git", "init", "--colocate", repo]);
	await writeFile(join(repo, "mod.ts"), "export const x = 1;\n");
	jj(repo, ["--config", "user.name=Test", "--config", "user.email=test@example.com", "commit", "-m", "base"]);

	const indexBefore = await readFile(join(repo, ".git", "index"));
	const stamp = await observeOriginStamp(repo);
	assert.equal(stamp.vcs, "colocated-jj");
	assert.ok(stamp.jjOpId);

	const snap = await captureWorkerEdit({
		root,
		repo,
		sessionDir,
		name: "jj-worker",
		edit: async (wt) => {
			await writeFile(join(wt, "mod.ts"), "export const x = 42;\n");
		},
	});

	const res = await executeDelivery({
		ledgerDir,
		sessionDir,
		snapId: snap.snapId,
		confirm: async () => true,
	});
	assert.equal(res.ok, true);
	assert.equal(await readFile(join(repo, "mod.ts"), "utf8"), "export const x = 42;\n");
	assert.deepEqual(await readFile(join(repo, ".git", "index")), indexBefore);
});

test(">50 KiB large diff clips view safely to read-only file, escapes terminal/bidi sequences, and still delivers", async () => {
	const root = await makeTempRoot("herald-deliver-large-");
	const repo = join(root, "repo");
	const sessionDir = join(root, "sessions", "s1");
	const ledgerDir = join(root, "sessions", ".writebacks");
	await initGitRepo(repo, { "big.txt": "header\n" });

	// Build >60 KiB file containing an ANSI escape and a Unicode Bidi override (\u202e)
	const payloadLines = [
		"safe \x1b[31mred\x1b[0m and bidi \u202ereversed",
		...Array.from({ length: 1200 }, (_, i) => `line-${String(i).padStart(4, "0")}-${"x".repeat(52)}`),
	];
	const largeContent = `${payloadLines.join("\n")}\n`;
	assert.ok(Buffer.byteLength(largeContent, "utf8") > 60_000);

	const snap = await captureWorkerEdit({
		root,
		repo,
		sessionDir,
		name: "large-worker",
		edit: async (wt) => {
			await writeFile(join(wt, "big.txt"), largeContent);
		},
	});

	const plan = await planDelivery({ sessionDir, snapId: snap.snapId, mode: "merge" });
	assert.equal(plan.viewClipped, true);
	assert.ok(plan.fullDiffPath?.endsWith(".diff"));
	assert.ok(plan.summaryView.includes('"big.txt"'));
	assert.ok(plan.summaryView.includes("sha256:"));
	// Verify control/bidi characters are escaped (no raw ESC or U+202E in summaryView or diff file)
	assert.equal(plan.summaryView.includes("\x1b"), false);
	assert.equal(plan.summaryView.includes("\u202e"), false);
	assert.ok(plan.summaryView.includes("\\u{1b}"));
	assert.ok(plan.summaryView.includes("\\u{202e}"));

	// Verify read-only 0o400 full diff file on disk
	const fullDiffStat = await lstat(plan.fullDiffPath!);
	assert.equal(fullDiffStat.mode & 0o777, 0o400);
	const fullDiffText = await readFile(plan.fullDiffPath!, "utf8");
	assert.ok(Buffer.byteLength(fullDiffText, "utf8") > 60_000);
	assert.ok(fullDiffText.includes("line-1199-"));
	assert.equal(fullDiffText.includes("\u202e"), false);

	// Execute delivery succeeds despite >50 KiB diff
	const res = await executeDelivery({
		ledgerDir,
		sessionDir,
		snapId: snap.snapId,
		confirm: async (p) => {
			assert.equal(p.viewClipped, true);
			return true;
		},
	});
	assert.equal(res.ok, true);
	assert.equal(await readFile(join(repo, "big.txt"), "utf8"), largeContent);
});

test("simulated crash armed -> reconcile flow blocks until reconciled, and legacy v1 armed ledger blocks v2", async () => {
	const root = await makeTempRoot("herald-deliver-crash-");
	const repo = join(root, "repo");
	const sessionDir = join(root, "sessions", "s1");
	const ledgerDir = join(root, "sessions", ".writebacks");
	await initGitRepo(repo, { "app.ts": "export const v = 1;\n" });

	const snap = await captureWorkerEdit({
		root,
		repo,
		sessionDir,
		name: "crash-worker",
		edit: async (wt) => {
			await writeFile(join(wt, "app.ts"), "export const v = 2;\n");
		},
	});

	// Simulate crash right after `armed` is committed in deliveries-v2.sqlite
	let armedOpId: DeliverOpId | undefined;
	await assert.rejects(
		() =>
			executeDelivery({
				ledgerDir,
				sessionDir,
				snapId: snap.snapId,
				confirm: async () => true,
				onArmed: (opId) => {
					armedOpId = opId;
					throw new Error("SIMULATED_PROCESS_CRASH");
				},
			}),
		/SIMULATED_PROCESS_CRASH/,
	);
	assert.ok(armedOpId);

	// Operation is recorded in deliveries-v2.sqlite as `armed`
	const ops = await listDeliveryOperations({ ledgerDir, originRoot: repo });
	assert.equal(ops.length, 1);
	assert.equal(ops[0]?.opId, armedOpId);
	assert.equal(ops[0]?.phase, "armed");

	// A new delivery on the same originRoot is BLOCKED while unresolved
	await assert.rejects(
		() =>
			executeDelivery({
				ledgerDir,
				sessionDir,
				snapId: snap.snapId,
				confirm: async () => true,
			}),
		/unresolved/,
	);

	// Reconcile with acceptCurrent: false -> transitions to `uncertain` and keeps lock
	const inspectOnly = await reconcileDelivery(armedOpId!, { ledgerDir, acceptCurrent: false });
	assert.equal(inspectOnly.reconciled, false);
	assert.equal(inspectOnly.op.phase, "uncertain");
	assert.deepEqual(inspectOnly.observed, [{ path: "app.ts", state: "before" }]);

	await assert.rejects(
		() =>
			executeDelivery({
				ledgerDir,
				sessionDir,
				snapId: snap.snapId,
				confirm: async () => true,
			}),
		/unresolved/,
	);

	// Reconcile with acceptCurrent: true -> transitions to `reconciled` and unblocks delivery
	const reconciled = await reconcileDelivery(armedOpId!, { ledgerDir, acceptCurrent: true });
	assert.equal(reconciled.reconciled, true);
	assert.equal(reconciled.op.phase, "reconciled");

	// Delivery now succeeds cleanly
	const delivered = await executeDelivery({
		ledgerDir,
		sessionDir,
		snapId: snap.snapId,
		confirm: async () => true,
	});
	assert.equal(delivered.ok, true);
	assert.equal(await readFile(join(repo, "app.ts"), "utf8"), "export const v = 2;\n");

	// Verify read-only legacy v1 `ledger.sqlite` blocker check
	const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
	const legacyDbPath = join(ledgerDir, "ledger.sqlite");
	const legacyDb = new DatabaseSync(legacyDbPath);
	legacyDb.exec(`
		CREATE TABLE operations (
			id TEXT PRIMARY KEY,
			parent TEXT NOT NULL,
			origin TEXT NOT NULL,
			payload TEXT NOT NULL,
			seal TEXT NOT NULL,
			phase TEXT NOT NULL,
			updated INTEGER NOT NULL,
			pid INTEGER NOT NULL,
			stopped INTEGER NOT NULL DEFAULT 0,
			note TEXT NOT NULL DEFAULT ''
		) STRICT;
	`);
	legacyDb
		.prepare("INSERT INTO operations VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, '')")
		.run("p:0123456789abcdef01234567", "old-parent", repo, "{}", "seal", "armed", Date.now(), process.pid);
	legacyDb.close();

	assert.throws(
		() => checkLegacyV1LedgerBlockers(ledgerDir, repo),
		/Blocked by unresolved legacy v1 write-back operation p:0123456789abcdef01234567/,
	);
});

test("delivery supports tracked symlinks, executable modes, deletions, and user decline", async () => {
	const root = await makeTempRoot("herald-deliver-modes-");
	const repo = join(root, "repo");
	const sessionDir = join(root, "sessions", "s1");
	const ledgerDir = join(root, "sessions", ".writebacks");
	await initGitRepo(repo, {
		"keep.txt": "target\n",
		"remove-me.txt": "bye\n",
	});

	const snap = await captureWorkerEdit({
		root,
		repo,
		sessionDir,
		name: "modes-worker",
		edit: async (wt) => {
			await rm(join(wt, "remove-me.txt"));
			await writeFile(join(wt, "bin.sh"), "#!/bin/sh\necho hi\n");
			await chmod(join(wt, "bin.sh"), 0o755);
			await symlink("keep.txt", join(wt, "ptr.txt"));
		},
	});

	// Decline first -> Main stays untouched
	const declined = await executeDelivery({
		ledgerDir,
		sessionDir,
		snapId: snap.snapId,
		confirm: async () => false,
	});
	assert.equal(declined.ok, false);
	assert.equal(declined.declined, true);
	assert.equal(declined.phase, "declined");
	assert.equal(await readFile(join(repo, "remove-me.txt"), "utf8"), "bye\n");

	// Approve -> symlink, executable bit, and deletion are all delivered & verified
	const applied = await executeDelivery({
		ledgerDir,
		sessionDir,
		snapId: snap.snapId,
		confirm: async () => true,
	});
	assert.equal(applied.ok, true);
	assert.equal(await lstat(join(repo, "remove-me.txt")).catch(() => undefined), undefined);
	assert.equal(Boolean((await lstat(join(repo, "bin.sh"))).mode & 0o100), true);
	assert.equal((await lstat(join(repo, "ptr.txt"))).isSymbolicLink(), true);
	assert.equal(await readlink(join(repo, "ptr.txt")), "keep.txt");
});

test("medium diff (16..48 KiB, 200..1,900 lines) passes complete unclipped fullView without truncation gap", async () => {
	const root = await makeTempRoot("herald-deliver-medium-");
	const repo = join(root, "repo");
	const sessionDir = join(root, "sessions", "s1");
	const ledgerDir = join(root, "sessions", ".writebacks");
	await initGitRepo(repo, { "medium.txt": "header\n" });

	// ~24 KiB across 320 lines: > 16,000 bytes and > 200 lines, but <= 48,000 bytes and <= 1,900 lines
	const mediumLines = Array.from(
		{ length: 320 },
		(_, i) => `medium-row-${String(i).padStart(4, "0")}-${"z".repeat(60)}`,
	);
	const mediumBody = `${mediumLines.join("\n")}\n`;
	assert.ok(Buffer.byteLength(mediumBody, "utf8") > 16_000);
	assert.ok(Buffer.byteLength(mediumBody, "utf8") < 48_000);

	const snap = await captureWorkerEdit({
		root,
		repo,
		sessionDir,
		name: "medium-worker",
		edit: async (wt) => {
			await writeFile(join(wt, "medium.txt"), mediumBody, "utf8");
		},
	});

	const plan = await planDelivery({ sessionDir, snapId: snap.snapId });
	assert.equal(plan.viewClipped, false);
	assert.equal(plan.fullDiffPath, undefined);
	assert.ok(plan.fullView.includes("medium-row-0000-"));
	assert.ok(plan.fullView.includes("medium-row-0319-"), "last line of medium diff must not be truncated");
	assert.equal(plan.fullView.includes("... [clipped"), false);
	assert.equal(plan.summaryView, plan.fullView);

	let confirmedPlanFullView = "";
	const delivered = await executeDelivery({
		ledgerDir,
		sessionDir,
		snapId: snap.snapId,
		confirm: async (p) => {
			confirmedPlanFullView = p.fullView;
			return true;
		},
	});
	assert.equal(delivered.ok, true);
	assert.ok(confirmedPlanFullView.includes("medium-row-0319-"));
	assert.equal(await readFile(join(repo, "medium.txt"), "utf8"), mediumBody);
});
