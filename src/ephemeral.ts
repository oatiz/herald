import { lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ignoreNotFound, isPlainRecord, readJson, tryUnlink, writeJsonAtomic } from "./io.ts";
import {
	execGit,
	mountCheckoutExtras,
	readSnap,
	reconstructCheckoutFromSnap,
	runCheckoutSetup,
	runGitBuffer,
} from "./snap-store.ts";
import { isSnapId, type SnapId, type WorktreeConfig } from "./types.ts";
import {
	createBaseSnapshotCache,
	discardAgentWorkspace,
	discoverWorkspaceTargets,
	prepareAgentWorkspace,
	primeWorkspaceSnapshots,
	releaseUnusedBaseSnapshots,
	withRepoLock,
} from "./worktree.ts";

export interface EphemeralLinkedWorktree {
	originRepoRoot: string;
	checkoutRepoPath: string;
}

export interface EphemeralWorkspaceRecord {
	version: 1;
	ephemeral: true;
	runId: string;
	originCwd: string;
	originRoot: string;
	checkoutDir: string;
	workerCwd: string;
	source: { kind: "dirty-main" } | { kind: "snap"; snapId: SnapId } | { kind: "git-ref"; baseGitRef: string };
	state: "creating" | "active" | "cleaned";
	createdAt: number;
	cleanedAt?: number;
	agentDir?: string;
	symlinkedPaths: string[];
	linkedWorktrees: EphemeralLinkedWorktree[];
}

export interface CreateEphemeralWorkspaceOptions {
	sessionDir: string;
	runId: string;
	originCwd: string;
	snapId?: SnapId;
	baseGitRef?: string;
	worktreeConfig?: WorktreeConfig;
	signal?: AbortSignal;
}

const EPHEMERAL_MARKER_FILE = "ephemeral.json";
const SAFE_RUN_ID_RE = /^[a-zA-Z0-9._-]+$/;

function validateRunId(runId: string): void {
	if (!runId || !SAFE_RUN_ID_RE.test(runId) || runId === "." || runId === "..") {
		throw new Error(`Invalid ephemeral runId: ${JSON.stringify(runId)}.`);
	}
}

export function ephemeralRunDir(sessionDir: string, runId: string): string {
	validateRunId(runId);
	return join(sessionDir, "runs", runId);
}

export function ephemeralMarkerPath(runDir: string): string {
	return join(runDir, EPHEMERAL_MARKER_FILE);
}

function isValidEphemeralRecord(value: unknown): value is EphemeralWorkspaceRecord {
	if (!isPlainRecord(value)) return false;
	if (value.version !== 1 || value.ephemeral !== true) return false;
	if (typeof value.runId !== "string" || typeof value.originCwd !== "string" || typeof value.originRoot !== "string") {
		return false;
	}
	if (typeof value.checkoutDir !== "string" || typeof value.workerCwd !== "string") return false;
	if (value.state !== "creating" && value.state !== "active" && value.state !== "cleaned") return false;
	if (!Array.isArray(value.symlinkedPaths) || !Array.isArray(value.linkedWorktrees)) return false;
	return true;
}

export async function readEphemeralWorkspace(runDir: string): Promise<EphemeralWorkspaceRecord | undefined> {
	const raw = await readJson<unknown>(ephemeralMarkerPath(runDir));
	return isValidEphemeralRecord(raw) ? raw : undefined;
}

async function saveEphemeralRecord(runDir: string, record: EphemeralWorkspaceRecord): Promise<void> {
	await mkdir(runDir, { recursive: true, mode: 0o700 });
	await writeJsonAtomic(ephemeralMarkerPath(runDir), record);
}

/**
 * Materializes a disposable verification checkout under `<sessionDir>/runs/<runId>`.
 * Persists `<runDir>/ephemeral.json` BEFORE creating any checkout or worktree registration so crash recovery
 * can always locate and remove the disposable checkout safely without mutating Main.
 */
export async function createEphemeralWorkspace(
	options: CreateEphemeralWorkspaceOptions,
): Promise<EphemeralWorkspaceRecord> {
	const { sessionDir, runId, snapId, baseGitRef, worktreeConfig, signal } = options;
	validateRunId(runId);
	if (snapId !== undefined && baseGitRef !== undefined) {
		throw new Error("createEphemeralWorkspace accepts either snapId or baseGitRef, not both.");
	}
	if (snapId !== undefined && !isSnapId(snapId)) {
		throw new Error(`Invalid SnapId: ${snapId}`);
	}

	const realOriginCwd = await realpath(options.originCwd);
	const runDir = ephemeralRunDir(sessionDir, runId);
	const checkoutDir = join(runDir, "ephemeral-checkout");
	await mkdir(runDir, { recursive: true, mode: 0o700 });

	// Mode 1: Reconstruct from an existing SnapId
	if (snapId !== undefined) {
		const manifest = await readSnap(sessionDir, snapId);
		if (!manifest) {
			throw new Error(`Snapshot ${snapId} not found.`);
		}

		const record: EphemeralWorkspaceRecord = {
			version: 1,
			ephemeral: true,
			runId,
			originCwd: realOriginCwd,
			originRoot: manifest.originRoot,
			checkoutDir,
			workerCwd: checkoutDir,
			source: { kind: "snap", snapId },
			state: "creating",
			createdAt: Date.now(),
			symlinkedPaths: [],
			linkedWorktrees: [],
		};
		// Persist intent marker BEFORE creating checkout
		await saveEphemeralRecord(runDir, record);

		try {
			const reconstructed = await reconstructCheckoutFromSnap({
				sessionDir,
				snapId,
				checkoutDir,
				worktreeConfig,
				signal,
			});
			record.symlinkedPaths = [...reconstructed.symlinkedPaths];
			record.linkedWorktrees = reconstructed.members
				.filter((m) => m.worktreeLinked)
				.map((m) => ({ originRepoRoot: m.originRepoRoot, checkoutRepoPath: m.checkoutRepoPath }));
			record.state = "active";
			await saveEphemeralRecord(runDir, record);
			return record;
		} catch (error) {
			await cleanupEphemeralWorkspace(runDir, { signal: undefined }).catch(() => {});
			throw error;
		}
	}

	// Mode 2: Checkout from an explicit baseGitRef
	if (baseGitRef !== undefined) {
		const targets = await discoverWorkspaceTargets(realOriginCwd, worktreeConfig);
		const workerCwd = targets.subpath ? join(checkoutDir, targets.subpath) : checkoutDir;
		const record: EphemeralWorkspaceRecord = {
			version: 1,
			ephemeral: true,
			runId,
			originCwd: realOriginCwd,
			originRoot: targets.originRoot,
			checkoutDir,
			workerCwd,
			source: { kind: "git-ref", baseGitRef },
			state: "creating",
			createdAt: Date.now(),
			symlinkedPaths: [],
			linkedWorktrees: [],
		};
		// Persist intent marker BEFORE creating checkout
		await saveEphemeralRecord(runDir, record);

		try {
			if (targets.kind === "multi-repo") {
				await mkdir(checkoutDir, { recursive: true, mode: 0o700 });
			}
			for (const member of targets.members) {
				const originRepoRoot = await realpath(member.originRepoRoot);
				const checkoutRepoPath = targets.kind === "single-repo" ? checkoutDir : join(checkoutDir, member.relPath);
				const resolvedCommit = (
					await execGit(["-C", originRepoRoot, "rev-parse", "--verify", `${baseGitRef}^{commit}`], { signal })
				).trim();

				const commonDirRaw = (
					await execGit(["-C", originRepoRoot, "rev-parse", "--git-common-dir"], { signal })
				).trim();
				const gitCommonDir = await realpath(
					commonDirRaw.startsWith("/") ? commonDirRaw : join(originRepoRoot, commonDirRaw),
				);

				await withRepoLock(originRepoRoot, async () => {
					await mkdir(dirname(checkoutRepoPath), { recursive: true });
					await execGit(["-C", originRepoRoot, "worktree", "add", "--detach", checkoutRepoPath, resolvedCommit], {
						signal,
					});
				});

				record.linkedWorktrees.push({ originRepoRoot, checkoutRepoPath });
				await saveEphemeralRecord(runDir, record);

				const links = await mountCheckoutExtras({
					originRepoRoot,
					checkoutRepoPath,
					gitCommonDir,
					worktreeConfig,
					signal,
				});
				if (links.length > 0) {
					record.symlinkedPaths.push(...links);
					await saveEphemeralRecord(runDir, record);
				}
			}

			await runCheckoutSetup(workerCwd, worktreeConfig, signal);
			record.state = "active";
			await saveEphemeralRecord(runDir, record);
			return record;
		} catch (error) {
			await cleanupEphemeralWorkspace(runDir, { signal: undefined }).catch(() => {});
			throw error;
		}
	}

	// Mode 3: Default — seed from Main's dirty working tree via worktree.ts primitives
	const targets = await discoverWorkspaceTargets(realOriginCwd, worktreeConfig);
	const agentId = `ephemeral-${runId}`;
	const agentDir = join(runDir, "ephemeral-agent");
	const wsRoot = join(runDir, "workspaces", agentId);
	const workerCwd = targets.subpath ? join(wsRoot, targets.subpath) : wsRoot;

	const record: EphemeralWorkspaceRecord = {
		version: 1,
		ephemeral: true,
		runId,
		originCwd: realOriginCwd,
		originRoot: targets.originRoot,
		checkoutDir: wsRoot,
		workerCwd,
		source: { kind: "dirty-main" },
		state: "creating",
		createdAt: Date.now(),
		agentDir,
		symlinkedPaths: [],
		linkedWorktrees: [],
	};
	// Persist intent marker BEFORE creating checkout
	await saveEphemeralRecord(runDir, record);

	const cache = createBaseSnapshotCache();
	try {
		await primeWorkspaceSnapshots(targets, worktreeConfig, cache, signal);
		const wsRecord = await prepareAgentWorkspace({
			agentId,
			baseDir: runDir,
			agentDir,
			runDir,
			cwd: realOriginCwd,
			config: worktreeConfig,
			baseSnapshotCache: cache,
			signal,
		});
		record.checkoutDir = wsRecord.wsRoot;
		record.workerCwd = wsRecord.workerCwd;
		record.symlinkedPaths = [...wsRecord.symlinkedPaths];
		record.state = "active";
		await saveEphemeralRecord(runDir, record);
		return record;
	} catch (error) {
		await cleanupEphemeralWorkspace(runDir, { signal: undefined }).catch(() => {});
		throw error;
	} finally {
		await releaseUnusedBaseSnapshots(cache).catch(() => {});
	}
}

/**
 * Idempotent cleanup for an ephemeral checkout.
 * 1. Safely unlinks every recorded symlink via lstat (NEVER follows symlinks into Main's node_modules).
 * 2. Removes linked Git worktrees and/or jj workspaces cleanly.
 * 3. Removes the disposable checkout directory and marks `ephemeral.json` as cleaned.
 */
export async function cleanupEphemeralWorkspace(runDir: string, options?: { signal?: AbortSignal }): Promise<boolean> {
	const record = await readEphemeralWorkspace(runDir);
	if (!record) return false;
	const signal = options?.signal;

	// Step 1: Always lstat-unlink all recorded symlinks BEFORE any recursive deletion!
	for (const linkPath of record.symlinkedPaths) {
		const info = await ignoreNotFound(lstat(linkPath), undefined);
		if (info?.isSymbolicLink()) {
			await tryUnlink(linkPath);
		}
	}

	// Step 2: If backed by worktree.ts AgentWorkspaceRecord, delegate disposal (unlinks symlinks, forgets jj, removes git worktrees).
	if (record.agentDir) {
		await discardAgentWorkspace(record.agentDir, { signal }).catch(() => {});
	}

	// Step 3: Remove any directly-created linked git worktrees.
	for (const wt of record.linkedWorktrees) {
		await withRepoLock(wt.originRepoRoot, async () => {
			const res = await runGitBuffer(["-C", wt.originRepoRoot, "worktree", "remove", "--force", wt.checkoutRepoPath], {
				signal,
			});
			if (res.exitCode !== 0) {
				await rm(wt.checkoutRepoPath, { recursive: true, force: true }).catch(() => {});
				await runGitBuffer(["-C", wt.originRepoRoot, "worktree", "prune"], { signal }).catch(() => {});
			}
		}).catch(() => {});
	}

	// Step 4: Remove the disposable checkout root (safe because symlinks are already unlinked).
	await rm(record.checkoutDir, { recursive: true, force: true }).catch(() => {});
	if (record.agentDir) {
		await rm(join(runDir, "workspaces"), { recursive: true, force: true }).catch(() => {});
	}

	// Step 5: Mark cleaned idempotently.
	if (record.state !== "cleaned") {
		record.state = "cleaned";
		record.cleanedAt = Date.now();
		await saveEphemeralRecord(runDir, record);
	}
	return true;
}

/**
 * Crash-recovery sweep: scans `<sessionDir>/runs/*` for any uncleaned `ephemeral.json` markers
 * and disposes their checkouts safely.
 */
export async function cleanupStaleEphemeralWorkspaces(
	sessionDir: string,
	options?: { signal?: AbortSignal },
): Promise<string[]> {
	const runsRoot = join(sessionDir, "runs");
	const entries = await ignoreNotFound(readdir(runsRoot, { withFileTypes: true }), []);
	const cleaned: string[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const runDir = join(runsRoot, entry.name);
		const record = await readEphemeralWorkspace(runDir);
		if (!record || record.state === "cleaned") continue;
		await cleanupEphemeralWorkspace(runDir, options);
		cleaned.push(record.runId);
	}
	return cleaned;
}

// ---------------------------------------------------------------------------
// Ergonomic EphemeralWorkspace facade bound to a sessionDir
// ---------------------------------------------------------------------------

export class EphemeralWorkspace {
	constructor(readonly sessionDir: string) {}

	create(options: Omit<CreateEphemeralWorkspaceOptions, "sessionDir">): Promise<EphemeralWorkspaceRecord> {
		return createEphemeralWorkspace({ ...options, sessionDir: this.sessionDir });
	}

	read(runId: string): Promise<EphemeralWorkspaceRecord | undefined> {
		return readEphemeralWorkspace(ephemeralRunDir(this.sessionDir, runId));
	}

	cleanup(runId: string, options?: { signal?: AbortSignal }): Promise<boolean> {
		return cleanupEphemeralWorkspace(ephemeralRunDir(this.sessionDir, runId), options);
	}

	cleanupStale(options?: { signal?: AbortSignal }): Promise<string[]> {
		return cleanupStaleEphemeralWorkspaces(this.sessionDir, options);
	}
}
