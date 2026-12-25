import { afterEach, describe, test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EmacsExecRunner } from "../../src/emacs.ts";
import { GrantJournal } from "../../src/grant.ts";
import { captureSnapFromDirectory } from "../../src/snap-store.ts";
import { SpaceService } from "../../src/space-service.ts";
import type { BatchEntry, SnapId } from "../../src/types.ts";
import type { CheckExecutor } from "../../src/verification.ts";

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

async function initGitRepo(repoDir: string, files: Record<string, string>) {
	await mkdir(repoDir, { recursive: true });
	git(repoDir, ["init", "-q", "-b", "main"]);
	for (const [rel, content] of Object.entries(files)) {
		const full = join(repoDir, rel);
		await mkdir(join(full, ".."), { recursive: true });
		await writeFile(full, content, "utf8");
	}
	git(repoDir, ["add", "-A"]);
	git(repoDir, ["commit", "-q", "-m", "initial"]);
}

async function captureWorkerEdit(options: {
	root: string;
	repo: string;
	sessionDir: string;
	name: string;
	group?: string;
	keepWorktreeAt?: string;
	edit: (wtDir: string) => Promise<void>;
}) {
	const wt = options.keepWorktreeAt ?? join(options.root, `wt-${options.name}`);
	await mkdir(join(wt, ".."), { recursive: true });
	git(options.repo, ["worktree", "add", "--detach", wt, "HEAD"]);
	try {
		await options.edit(wt);
		return await captureSnapFromDirectory({
			sessionDir: options.sessionDir,
			parentSessionId: "sess-space",
			originRoot: options.repo,
			workingDir: wt,
			runId: `run-${options.name}`,
			agentId: `agent-${options.name}`,
			group: options.group,
		});
	} finally {
		if (!options.keepWorktreeAt) {
			git(options.repo, ["worktree", "remove", "--force", wt]);
		}
	}
}

function makeWriteEntry(options: {
	name: string;
	snapId: SnapId;
	workId?: string;
	originCwd: string;
	checks?: string[];
	groupTopology?: "partition" | "race";
	candidateGroupId?: string;
}): BatchEntry {
	return {
		task: `implement ${options.name}`,
		status: "completed",
		authority: "write",
		runId: `run-${options.name}`,
		agentId: `agent-${options.name}`,
		name: options.name,
		workId: options.workId,
		originCwd: options.originCwd,
		snapId: options.snapId,
		checks: options.checks,
		groupTopology: options.groupTopology,
		candidateGroupId: options.candidateGroupId,
		details: {
			status: "completed",
			task: `implement ${options.name}`,
			cwd: options.originCwd,
			runId: `run-${options.name}`,
			socket: "/tmp/sock",
			attachCommand: "hc",
			provider: "anthropic",
			model: "claude-opus-5-5",
			thinking: "medium",
			outcome: "done",
			snapId: options.snapId,
		},
	};
}

function makeReviewEntry(options: {
	runId: string;
	agentId: string;
	snapId: SnapId;
	verdict: "pass" | "changes-requested" | "inconclusive";
	workId?: string;
	blocking?: string;
	withProof?: boolean;
}): BatchEntry {
	const revHash = "a".repeat(64);
	const includeProof = options.withProof ?? true;
	return {
		task: "review snapshot",
		status: "completed",
		authority: "read",
		purpose: "review",
		scope: { access: "read" },
		runId: options.runId,
		agentId: options.agentId,
		name: options.agentId,
		workId: options.workId,
		base: options.snapId,
		...(includeProof
			? {
					reviewProof: {
						ref: options.snapId,
						runId: options.runId,
						revision: revHash,
						indexRevision: revHash,
					},
				}
			: {}),
		details: {
			status: "completed",
			task: "review snapshot",
			cwd: "/tmp/repo",
			runId: options.runId,
			socket: "/tmp/sock",
			attachCommand: "hc",
			provider: "openai-codex",
			model: "gpt-6.3-astra",
			thinking: "high",
			outcome: "done",
			...(includeProof ? { reviewRevision: revHash } : {}),
			handback: {
				outcome: "done",
				summary: `review ${options.verdict}`,
				review: {
					verdict: options.verdict,
					reviewedRevision: options.snapId,
					...(options.blocking ? { findings: [{ blocking: true, description: options.blocking }] } : {}),
				},
			},
		},
	};
}

describe("SpaceService", () => {
	test("diff caches <sessionDir>/snaps/<hex>.diff and opens in Emacs even after K=2 worktree eviction", async () => {
		const root = await makeTempRoot("herald-space-diff-");
		const repo = join(root, "repo");
		const sessionDir = join(root, "session");
		await initGitRepo(repo, { "a.txt": "base-a\n", "b.txt": "base-b\n", "c.txt": "base-c\n" });

		const wt1 = join(sessionDir, "agents", "agent-one", "wt");
		const wt2 = join(sessionDir, "agents", "agent-two", "wt");
		const wt3 = join(sessionDir, "agents", "agent-three", "wt");

		const snap1 = await captureWorkerEdit({
			root,
			repo,
			sessionDir,
			name: "one",
			group: "g-diff",
			keepWorktreeAt: wt1,
			edit: async (wt) => {
				await writeFile(join(wt, "a.txt"), "base-a\nfrom-one\n", "utf8");
			},
		});
		const snap2 = await captureWorkerEdit({
			root,
			repo,
			sessionDir,
			name: "two",
			group: "g-diff",
			keepWorktreeAt: wt2,
			edit: async (wt) => {
				await writeFile(join(wt, "b.txt"), "base-b\nfrom-two\n", "utf8");
			},
		});
		const snap3 = await captureWorkerEdit({
			root,
			repo,
			sessionDir,
			name: "three",
			group: "g-diff",
			keepWorktreeAt: wt3,
			edit: async (wt) => {
				await writeFile(join(wt, "c.txt"), "base-c\nfrom-three\n", "utf8");
			},
		});

		const evictedDirs: string[] = [];
		const service = new SpaceService({
			sessionDir,
			hotCacheCapacity: 2,
			discardWorktree: async (agentDir) => {
				evictedDirs.push(agentDir);
				const wtPath = join(agentDir, "wt");
				git(repo, ["worktree", "remove", "--force", wtPath]);
				await rm(agentDir, { recursive: true, force: true });
			},
		});

		await service.snapStore.hotCache.settleAndRegister({
			agentId: "agent-one",
			agentDir: join(sessionDir, "agents", "agent-one"),
			sessionDir,
			snapId: snap1.snapId,
		});
		await service.snapStore.hotCache.settleAndRegister({
			agentId: "agent-two",
			agentDir: join(sessionDir, "agents", "agent-two"),
			sessionDir,
			snapId: snap2.snapId,
		});
		const evicted = await service.snapStore.hotCache.settleAndRegister({
			agentId: "agent-three",
			agentDir: join(sessionDir, "agents", "agent-three"),
			sessionDir,
			snapId: snap3.snapId,
		});

		assert.deepEqual(evicted, ["agent-one"]);
		assert.equal(evictedDirs.length, 1);
		// Verify agent-one's hot worktree is genuinely gone on disk
		await assert.rejects(() => lstat(wt1));

		const emacsCalls: Array<{ args: readonly string[] }> = [];
		const fakeExec: EmacsExecRunner = async (_bin, args) => {
			emacsCalls.push({ args });
			return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
		};

		const entries = [makeWriteEntry({ name: "one", snapId: snap1.snapId, workId: "g-diff", originCwd: repo })];
		const diffRes = await service.diff({
			target: "agent:one",
			entries,
			openInEmacs: true,
			emacsOptions: { env: { HC_TERMINAL_ID: "term-42" }, exec: fakeExec },
		});

		assert.equal(diffRes.snapId, snap1.snapId);
		assert.match(diffRes.diff, /\+from-one/);
		assert.ok(diffRes.patchPath);
		assert.equal(diffRes.patchPath, join(sessionDir, "snaps", `${snap1.snapId.slice(2)}.diff`));
		const cachedPatch = await readFile(diffRes.patchPath, "utf8");
		assert.equal(cachedPatch, diffRes.diff);
		assert.deepEqual(diffRes.emacs, { opened: true, mode: "patch-file" });
		assert.ok(emacsCalls.some((c) => c.args.includes("open") && c.args.includes(diffRes.patchPath!)));

		// Clean remaining temp worktrees so git worktree state is tidy
		git(repo, ["worktree", "remove", "--force", wt2]);
		git(repo, ["worktree", "remove", "--force", wt3]);
	});

	test("combine 2-way & 3-way with isolated runChecks in EphemeralWorkspace (mounts symlinkDirs/copyFiles and cleans up)", async () => {
		const root = await makeTempRoot("herald-space-combine-");
		const repo = join(root, "repo");
		const sessionDir = join(root, "session");
		await initGitRepo(repo, {
			".gitignore": "node_modules/\n.env.local\n",
			"src/a.ts": "export const a = 1;\n",
			"src/b.ts": "export const b = 1;\n",
			"src/c.ts": "export const c = 1;\n",
		});

		// Seed gitignored node_modules & copyFile in Main
		await mkdir(join(repo, "node_modules", "fake-dep"), { recursive: true });
		await writeFile(join(repo, "node_modules", "fake-dep", "index.js"), "module.exports = 42;\n", "utf8");
		await writeFile(join(repo, ".env.local"), "LOCAL_FLAG=ok\n", "utf8");

		const snapA = await captureWorkerEdit({
			root,
			repo,
			sessionDir,
			name: "part-a",
			group: "feat-parts",
			edit: async (wt) => {
				await writeFile(join(wt, "src/a.ts"), "export const a = 10;\n", "utf8");
			},
		});
		const snapB = await captureWorkerEdit({
			root,
			repo,
			sessionDir,
			name: "part-b",
			group: "feat-parts",
			edit: async (wt) => {
				await writeFile(join(wt, "src/b.ts"), "export const b = 20;\n", "utf8");
			},
		});
		const snapC = await captureWorkerEdit({
			root,
			repo,
			sessionDir,
			name: "part-c",
			group: "feat-three",
			edit: async (wt) => {
				await writeFile(join(wt, "src/c.ts"), "export const c = 30;\n", "utf8");
			},
		});

		const service = new SpaceService({
			sessionDir,
			worktreeConfig: {
				copyFiles: [".env.local"],
				symlinkDirs: ["node_modules"],
			},
		});

		const entries2Way = [
			makeWriteEntry({
				name: "part-a",
				snapId: snapA.snapId,
				workId: "feat-parts",
				originCwd: repo,
				checks: ["check-combined"],
			}),
			makeWriteEntry({
				name: "part-b",
				snapId: snapB.snapId,
				workId: "feat-parts",
				originCwd: repo,
				checks: ["check-combined"],
			}),
		];

		let observedCwd = "";
		let sawSymlinkedNodeModules = false;
		let sawCopiedEnv = false;
		let sawBothEdits = false;
		const executeCheck: CheckExecutor = async (_cmd, cwd) => {
			observedCwd = cwd;
			const nmStat = await lstat(join(cwd, "node_modules"));
			sawSymlinkedNodeModules = nmStat.isSymbolicLink();
			const envText = await readFile(join(cwd, ".env.local"), "utf8");
			sawCopiedEnv = envText.includes("LOCAL_FLAG=ok");
			const aText = await readFile(join(cwd, "src/a.ts"), "utf8");
			const bText = await readFile(join(cwd, "src/b.ts"), "utf8");
			sawBothEdits = aText.includes("a = 10") && bText.includes("b = 20");
			return { code: 0, killed: false, stdout: "ok\n", stderr: "" };
		};

		// 2-way combine via single group target + runChecks: true
		const res2 = await service.combine({
			targets: "group:feat-parts",
			entries: entries2Way,
			runChecks: true,
			originCwd: repo,
			executeCheck,
		});

		assert.equal(res2.ok, true);
		assert.equal(sawSymlinkedNodeModules, true);
		assert.equal(sawCopiedEnv, true);
		assert.equal(sawBothEdits, true);
		assert.ok(res2.checkReceipt);
		assert.equal(res2.checkReceipt.passed, true);
		assert.deepEqual(res2.checkReceipt.commands, ["check-combined"]);
		assert.deepEqual(res2.checkReceipt.codes, [0]);

		// Ephemeral checkout MUST be cleaned up, and Main's node_modules MUST still exist intact
		await assert.rejects(() => lstat(observedCwd));
		const mainDep = await readFile(join(repo, "node_modules", "fake-dep", "index.js"), "utf8");
		assert.match(mainDep, /42/);

		// Durable check receipt persisted at <sessionDir>/snap-checks/<hex>.json
		const persistedReceipt = await service.readCheckReceipt(res2.snapId);
		assert.ok(persistedReceipt);
		assert.equal(persistedReceipt.passed, true);

		// 3-way combine via explicit targets + explicit runChecks command list
		let sawAllThree = false;
		const res3 = await service.combine({
			targets: [snapA.snapId, snapB.snapId, snapC.snapId],
			entries: entries2Way,
			groupId: "feat-three",
			runChecks: ["verify-three"],
			originCwd: repo,
			executeCheck: async (_cmd, cwd) => {
				const [a, b, c] = await Promise.all([
					readFile(join(cwd, "src/a.ts"), "utf8"),
					readFile(join(cwd, "src/b.ts"), "utf8"),
					readFile(join(cwd, "src/c.ts"), "utf8"),
				]);
				sawAllThree = a.includes("10") && b.includes("20") && c.includes("30");
				return { code: 0, killed: false, stdout: "3-way ok", stderr: "" };
			},
		});
		assert.equal(res3.ok, true);
		assert.equal(sawAllThree, true);
		assert.equal(res3.checkReceipt?.passed, true);
	});

	test("checkSnap stops on first non-zero exit, cleans up even on throw, and honors GrantJournal allowance", async () => {
		const root = await makeTempRoot("herald-space-check-");
		const repo = join(root, "repo");
		const sessionDir = join(root, "session");
		await initGitRepo(repo, { "app.ts": "export const x = 1;\n" });

		const snap = await captureWorkerEdit({
			root,
			repo,
			sessionDir,
			name: "chk",
			group: "g-chk",
			edit: async (wt) => {
				await writeFile(join(wt, "app.ts"), "export const x = 2;\n", "utf8");
			},
		});

		const service = new SpaceService({ sessionDir });
		const grantJournal = new GrantJournal(sessionDir);
		try {
			const grant = grantJournal.issue({
				parentId: "parent-1",
				origin: repo,
				workId: "g-chk",
				commands: ["cmd-1", "cmd-2"],
				maxChecks: 1,
				maxRepairs: 0,
				maxReviews: 0,
			});

			// First check succeeds via GrantJournal without confirm; stops on first non-zero exit
			const executed: string[] = [];
			const res = await service.checkSnap({
				snapId: snap.snapId,
				commands: ["cmd-1", "cmd-2"],
				originCwd: repo,
				grant: { journal: grantJournal, grantId: grant.id },
				executeCheck: async (cmd) => {
					executed.push(cmd);
					return { code: 2, killed: false, stdout: "", stderr: "TypeError: boom on line 4\n" };
				},
			});

			assert.deepEqual(executed, ["cmd-1"]);
			assert.equal(res.receipt.passed, false);
			assert.deepEqual(res.receipt.codes, [2, null]);
			assert.equal(res.receipt.stoppedAfterFailure, true);
			assert.match(res.receipt.diagnostic ?? "", /TypeError: boom/);
			await assert.rejects(() => lstat(res.checkoutDir));

			// Second check with same exhausted grant (maxChecks=1) fails closed when no confirm fallback is provided
			await assert.rejects(
				() =>
					service.checkSnap({
						snapId: snap.snapId,
						commands: ["cmd-1"],
						originCwd: repo,
						grant: { journal: grantJournal, grantId: grant.id },
						executeCheck: async () => ({ code: 0, killed: false, stdout: "", stderr: "" }),
					}),
				/Active grant does not allow/,
			);

			// Cleanup in finally runs even when executeCheck throws
			let thrownCwd = "";
			await assert.rejects(
				() =>
					service.checkSnap({
						snapId: snap.snapId,
						commands: ["cmd-throw"],
						originCwd: repo,
						confirm: async () => true,
						executeCheck: async (_cmd, cwd) => {
							thrownCwd = cwd;
							throw new Error("runner crashed");
						},
					}),
				/runner crashed/,
			);
			assert.ok(thrownCwd);
			await assert.rejects(() => lstat(thrownCwd));
		} finally {
			grantJournal.close();
		}
	});

	test("combine refuses auto-combining a competing race group", async () => {
		const root = await makeTempRoot("herald-space-race-");
		const repo = join(root, "repo");
		const sessionDir = join(root, "session");
		await initGitRepo(repo, { "main.ts": "export const v = 0;\n" });

		const snap1 = await captureWorkerEdit({
			root,
			repo,
			sessionDir,
			name: "seat-1",
			group: "race-impl",
			edit: async (wt) => {
				await writeFile(join(wt, "main.ts"), "export const v = 1;\n", "utf8");
			},
		});
		const snap2 = await captureWorkerEdit({
			root,
			repo,
			sessionDir,
			name: "seat-2",
			group: "race-impl",
			edit: async (wt) => {
				await writeFile(join(wt, "main.ts"), "export const v = 2;\n", "utf8");
			},
		});

		const service = new SpaceService({ sessionDir });
		const raceEntries = [
			makeWriteEntry({
				name: "seat-1",
				snapId: snap1.snapId,
				workId: "race-impl",
				originCwd: repo,
				groupTopology: "race",
			}),
			makeWriteEntry({
				name: "seat-2",
				snapId: snap2.snapId,
				workId: "race-impl",
				originCwd: repo,
				groupTopology: "race",
			}),
		];

		await assert.rejects(
			() => service.combine({ targets: "group:race-impl", entries: raceEntries }),
			/Group race-impl is a competing race; pick a winning SnapId or pass explicit SnapIds instead of auto-combining competitors/,
		);
		await assert.rejects(() => service.combine({ targets: "race-impl", entries: raceEntries }), /competing race/);
	});

	test("stage persists non-blocking group nomination and deliver enforces requireReview & discardSiblings", async () => {
		const root = await makeTempRoot("herald-space-deliver-");
		const repo = join(root, "repo");
		const sessionDir = join(root, "session");
		await initGitRepo(repo, { "feature.ts": "export const winner = 'none';\n" });

		const wt1 = join(sessionDir, "agents", "agent-seat-a", "wt");
		const wt2 = join(sessionDir, "agents", "agent-seat-b", "wt");

		const snapA = await captureWorkerEdit({
			root,
			repo,
			sessionDir,
			name: "seat-a",
			group: "race-feat",
			keepWorktreeAt: wt1,
			edit: async (wt) => {
				await writeFile(join(wt, "feature.ts"), "export const winner = 'seat-a';\n", "utf8");
			},
		});
		const snapB = await captureWorkerEdit({
			root,
			repo,
			sessionDir,
			name: "seat-b",
			group: "race-feat",
			keepWorktreeAt: wt2,
			edit: async (wt) => {
				await writeFile(join(wt, "feature.ts"), "export const winner = 'seat-b';\n", "utf8");
			},
		});

		const discardedAgentDirs: string[] = [];
		const service = new SpaceService({
			sessionDir,
			discardWorktree: async (agentDir) => {
				discardedAgentDirs.push(agentDir);
				const wtPath = join(agentDir, "wt");
				git(repo, ["worktree", "remove", "--force", wtPath]);
				await rm(agentDir, { recursive: true, force: true });
			},
		});

		service.snapStore.hotCache.register({
			agentId: "agent-seat-a",
			agentDir: join(sessionDir, "agents", "agent-seat-a"),
			sessionDir,
			snapId: snapA.snapId,
		});
		service.snapStore.hotCache.register({
			agentId: "agent-seat-b",
			agentDir: join(sessionDir, "agents", "agent-seat-b"),
			sessionDir,
			snapId: snapB.snapId,
		});

		const baseEntries: BatchEntry[] = [
			makeWriteEntry({
				name: "seat-a",
				snapId: snapA.snapId,
				workId: "race-feat",
				originCwd: repo,
				groupTopology: "race",
				candidateGroupId: "cg-race",
			}),
			makeWriteEntry({
				name: "seat-b",
				snapId: snapB.snapId,
				workId: "race-feat",
				originCwd: repo,
				groupTopology: "race",
				candidateGroupId: "cg-race",
			}),
		];

		// Non-blocking stage nomination persists to <sessionDir>/staged-groups.json
		const staged = await service.stage({ target: snapA.snapId, entries: baseEntries, groupId: "race-feat" });
		assert.equal(staged.snapId, snapA.snapId);
		assert.equal(staged.groupId, "race-feat");
		assert.equal(await service.getStagedSnapId("race-feat"), snapA.snapId);

		// requireReview blocks delivery with no review
		await assert.rejects(
			() =>
				service.deliver({
					target: "group:race-feat",
					entries: baseEntries,
					requireReview: true,
					confirm: async () => true,
				}),
			/requires an independent passing review/,
		);

		// requireReview blocks delivery when writer reviews its own snap
		const selfReviewEntries = [
			...baseEntries,
			makeReviewEntry({
				runId: "rev-self",
				agentId: "agent-seat-a",
				snapId: snapA.snapId,
				verdict: "pass",
				workId: "race-feat",
			}),
		];
		await assert.rejects(
			() =>
				service.deliver({
					target: "group:race-feat",
					entries: selfReviewEntries,
					requireReview: true,
					confirm: async () => true,
				}),
			/requires an independent passing review/,
		);

		// requireReview blocks delivery when changes-requested exists even with a later pass on the same SnapId
		const adversePlusPassEntries = [
			...baseEntries,
			makeReviewEntry({
				runId: "rev-adverse",
				agentId: "reviewer-1",
				snapId: snapA.snapId,
				verdict: "changes-requested",
				workId: "race-feat",
				blocking: "Missing error check",
			}),
			makeReviewEntry({
				runId: "rev-later-pass",
				agentId: "reviewer-2",
				snapId: snapA.snapId,
				verdict: "pass",
				workId: "race-feat",
			}),
		];
		await assert.rejects(
			() =>
				service.deliver({
					target: "group:race-feat",
					entries: adversePlusPassEntries,
					requireReview: true,
					confirm: async () => true,
				}),
			/unresolved changes-requested/,
		);

		// requireReview rejects synthetic base=snapId review that lacks cryptographic reviewProof
		const prooflessEntries = [
			...baseEntries,
			makeReviewEntry({
				runId: "rev-no-proof",
				agentId: "reviewer-1",
				snapId: snapA.snapId,
				verdict: "pass",
				workId: "race-feat",
				withProof: false,
			}),
		];
		await assert.rejects(
			() =>
				service.deliver({
					target: "group:race-feat",
					entries: prooflessEntries,
					requireReview: true,
					confirm: async () => true,
				}),
			/requires an independent passing review/,
		);

		// Independent pass allows delivery + discardSiblings removes competing seat-b checkout!
		const passingEntries = [
			...baseEntries,
			makeReviewEntry({
				runId: "rev-pass",
				agentId: "reviewer-1",
				snapId: snapA.snapId,
				verdict: "pass",
				workId: "race-feat",
			}),
		];
		const delivery = await service.deliver({
			target: "group:race-feat",
			entries: passingEntries,
			requireReview: true,
			discardSiblings: true,
			confirm: async () => true,
		});

		assert.equal(delivery.ok, true);
		assert.equal(delivery.phase, "applied");
		assert.equal(delivery.snapId, snapA.snapId);
		assert.equal(delivery.discardedSiblings.length, 1);
		assert.equal(delivery.discardedSiblings[0]?.agentId, "agent-seat-b");
		assert.equal(delivery.discardedSiblings[0]?.worktreeRemoved, true);
		assert.equal(discardedAgentDirs.length, 1);
		await assert.rejects(() => lstat(wt2));
		assert.equal(service.snapStore.hotCache.get("agent-seat-b"), undefined);

		// Winner file delivered to Main & staged nomination cleared
		const mainContent = await readFile(join(repo, "feature.ts"), "utf8");
		assert.match(mainContent, /seat-a/);
		assert.equal(await service.getStagedSnapId("race-feat"), undefined);

		// Cleanup remaining winner worktree
		git(repo, ["worktree", "remove", "--force", wt1]);
	});

	test("status, reconcile, export, discard, and checkMain work end-to-end", async () => {
		const root = await makeTempRoot("herald-space-ops-");
		const repo = join(root, "repo");
		const sessionDir = join(root, "session");
		await initGitRepo(repo, { "lib.ts": "export const v = 'base';\n" });

		const snap = await captureWorkerEdit({
			root,
			repo,
			sessionDir,
			name: "ops-worker",
			group: "g-ops",
			edit: async (wt) => {
				await writeFile(join(wt, "lib.ts"), "export const v = 'updated';\n", "utf8");
			},
		});

		const service = new SpaceService({ sessionDir });
		const entries = [
			makeWriteEntry({
				name: "ops-worker",
				snapId: snap.snapId,
				workId: "g-ops",
				originCwd: repo,
				checks: ["bun --version"],
			}),
		];

		// export materializes snapshot into destDir
		const exportDir = join(root, "exported");
		const exported = await service.export({ target: snap.snapId, entries, destDir: exportDir });
		assert.equal(exported.snapId, snap.snapId);
		assert.match(await readFile(join(exportDir, "lib.ts"), "utf8"), /updated/);

		// stage rejects unverified declared checks until postEditCheck or checkSnap passes
		await assert.rejects(
			() => service.stage({ target: snap.snapId, entries, groupId: "g-ops" }),
			/declared checks have not been verified yet/,
		);
		const verifiedEntries: BatchEntry[] = [
			{
				...entries[0]!,
				details: {
					...entries[0]!.details!,
					postEditCheck: { edited: true, verified: true, results: [{ command: "bun --version", exitCode: 0 }] },
				},
			},
		];
		// stage + discard clears staged nomination
		await service.stage({ target: snap.snapId, entries: verifiedEntries, groupId: "g-ops" });
		assert.equal(await service.getStagedSnapId("g-ops"), snap.snapId);
		const discarded = await service.discard({ target: "group:g-ops", entries });
		assert.equal(discarded.discarded, true);
		assert.equal(discarded.unstaged, true);
		assert.equal(await service.getStagedSnapId("g-ops"), undefined);

		// Simulate an interrupted armed delivery -> uncertain -> status surfaces it -> reconcile resolves it
		let armedOpId: `op:${string}` | undefined;
		await assert.rejects(
			() =>
				service.deliver({
					target: snap.snapId,
					entries,
					confirm: async () => true,
					onArmed: (opId) => {
						armedOpId = opId;
						throw new Error("simulated crash mid-write");
					},
				}),
			/simulated crash mid-write/,
		);
		assert.ok(armedOpId);

		const stBefore = await service.status({ originRoot: repo });
		assert.equal(stBefore.uncertainOps.length, 1);
		assert.equal(stBefore.uncertainOps[0]?.opId, armedOpId);

		const probed = await service.reconcile({
			opId: armedOpId,
			acceptCurrent: false,
			note: "inspected after simulated crash",
		});
		assert.equal(probed.reconciled, false);
		assert.equal(probed.op.phase, "uncertain");
		assert.deepEqual(probed.observed, [{ path: "lib.ts", state: "before" }]);

		const rec = await service.reconcile({
			opId: armedOpId,
			acceptCurrent: true,
			note: "accepted clean pre-delivery state",
		});
		assert.equal(rec.reconciled, true);
		assert.equal(rec.op.phase, "reconciled");

		const stAfter = await service.status({ originRoot: repo });
		assert.equal(stAfter.uncertainOps.length, 0);

		// Deliver cleanly now that uncertain op is reconciled, then run checkMain
		const applied = await service.deliver({
			target: snap.snapId,
			entries,
			confirm: async () => true,
		});
		assert.equal(applied.ok, true);
		assert.equal(applied.phase, "applied");

		const checkMainRes = await service.checkMain({
			groupId: "g-ops",
			entries,
			cwd: repo,
			confirm: async () => true,
			executeCheck: async () => ({ code: 0, killed: false, stdout: "1.0.0\n", stderr: "" }),
		});
		assert.equal(checkMainRes.result.passed, true);
		assert.equal(checkMainRes.result.state, "passed");
	});
});
