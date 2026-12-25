import { isUtf8 } from "node:buffer";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
	copyFile,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	errorMessage,
	isRegularFileWithinSize,
	isWithinDirectory,
	pathExists,
	readJson,
	readOptional,
	tryUnlink,
	writeJsonAtomic,
} from "./io.ts";
import { isSafeRepoPath } from "./safe-path.ts";
import type { WorkspaceFileChange, WorkspaceLifecycleState, WorkspaceReport, WorktreeConfig } from "./types.ts";

// ---------------------------------------------------------------------------
// Constants & persisted schema types
// ---------------------------------------------------------------------------

const WORKSPACE_RECORD_VERSION = 1;
const WORKSPACE_RECORD_FILE = "workspace.json";

const DEFAULT_COPY_FILES = [
	".env",
	".env.local",
	".env.development.local",
	".env.test.local",
	"mise.local.toml",
	".dev.vars",
] as const;
const DEFAULT_AUTO_SYMLINK_DIRS = ["node_modules", ".venv"] as const;

const MAX_COPY_FILE_BYTES = 16 * 1024 * 1024;
const MAX_LOOSE_FILES = 200;
const MAX_LOOSE_DEPTH = 16;
const MAX_SCAN_DEPTH = 3;
const MAX_SCAN_ENTRIES = 4096;
const DEFAULT_MAX_AUTO_REPOS = 8;
const DEFAULT_SETUP_TIMEOUT_SEC = 120;
const DEFAULT_CMD_TIMEOUT_MS = 60_000;

const MIN_GIT_VERSION: readonly [number, number] = [2, 42];
const MIN_JJ_VERSION: readonly [number, number] = [0, 46];

const SKIP_SCAN_DIRS = new Set([".git", ".jj", "node_modules", "target", "dist"]);
const GIT_MID_OPERATION_MARKERS = [
	"MERGE_HEAD",
	"REBASE_HEAD",
	"CHERRY_PICK_HEAD",
	"REVERT_HEAD",
	"BISECT_LOG",
] as const;

export interface WorkspaceMemberRecord {
	relPath: string;
	slug: string;
	originRepoRoot: string;
	backend: "jj" | "git";
	wsRepoPath: string;
	workspaceName?: string;
	baseCommitId: string;
	baseChangeId?: string;
	baseRefName?: string;
	resultCommitId?: string;
	resultRefName?: string;
	resultRefNames?: string[];
	changedFiles?: WorkspaceFileChange[];
	additions?: number;
	deletions?: number;
}

export interface SettledLooseChange {
	relPath: string;
	status: "added" | "modified" | "deleted";
	baseSha256?: string;
	resultSha256?: string;
	snapshotPath?: string;
	patchBytes: number;
}

export interface AgentWorkspaceRecord {
	version: 1;
	agentId: string;
	kind: "single-repo" | "multi-repo";
	originRoot: string;
	subpath: string;
	wsRoot: string;
	workerCwd: string;
	state: WorkspaceLifecycleState;
	symlinkedPaths: string[];
	looseFiles: Array<{ relPath: string; baseSha256: string }>;
	excludedRepoRelPaths?: string[];
	settledLooseChanges?: SettledLooseChange[];
	autoInitializedJj?: string[];
	latestPatchPath?: string;
	latestReport?: WorkspaceReport;
	members: WorkspaceMemberRecord[];
}

export interface DiscoveredRepoTarget {
	relPath: string;
	slug: string;
	originRepoRoot: string;
	hasJj: boolean;
}

export interface DiscoveredWorkspaceTargets {
	kind: "single-repo" | "multi-repo";
	originRoot: string;
	subpath: string;
	members: DiscoveredRepoTarget[];
	discoveredRepoRelPaths?: string[];
}

export interface BaseSnapshotEntry {
	backend: "jj" | "git";
	baseCommitId: string;
	baseChangeId?: string;
	autoInitializedJj: boolean;
	consumed?: boolean;
}

export type BaseSnapshotCache = Map<string, Promise<BaseSnapshotEntry>>;

export interface PrepareWorkspaceOptions {
	seed?: (record: AgentWorkspaceRecord) => Promise<void>;
	agentId: string;
	baseDir: string;
	agentDir: string;
	runDir?: string;
	cwd: string;
	config?: WorktreeConfig;
	scopePaths?: readonly string[];
	baseSnapshotCache?: BaseSnapshotCache;
	signal?: AbortSignal;
}

// ---------------------------------------------------------------------------
// Environment & per-repo locking
// ---------------------------------------------------------------------------

export function childWorktreeEnv(): Record<string, string> {
	return {
		GIT_EDITOR: "false",
		JJ_EDITOR: "false",
		GIT_TERMINAL_PROMPT: "0",
	};
}

export function createBaseSnapshotCache(): BaseSnapshotCache {
	return new Map();
}

const repoLocks = new Map<string, Promise<unknown>>();

export function withRepoLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
	const key = resolve(repoRoot);
	const previous = repoLocks.get(key) ?? Promise.resolve();
	const next = previous.catch(() => {}).then(fn);
	const settled = next
		.then(
			() => {},
			() => {},
		)
		.finally(() => {
			if (repoLocks.get(key) === settled) repoLocks.delete(key);
		});
	repoLocks.set(key, settled);
	return next;
}

function withRepoLocks<T>(repoRoots: readonly string[], fn: () => Promise<T>): Promise<T> {
	const sortedUnique = [...new Set(repoRoots.map((root) => resolve(root)))].sort((a, b) => a.localeCompare(b));
	const runAt = (index: number): Promise<T> => {
		const root = sortedUnique[index];
		if (!root) return fn();
		return withRepoLock(root, () => runAt(index + 1));
	};
	return runAt(0);
}

// ---------------------------------------------------------------------------
// Subprocess & tool version helpers
// ---------------------------------------------------------------------------

interface CommandOptions {
	cwd?: string;
	env?: Record<string, string>;
	input?: string | Buffer;
	timeoutMs?: number;
	signal?: AbortSignal;
}

interface BufferCommandResult {
	exitCode: number;
	stdout: Buffer;
	stderr: string;
	timedOut: boolean;
	aborted: boolean;
	notFound: boolean;
}

interface CommandResult {
	exitCode: number;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	aborted: boolean;
	notFound: boolean;
}

function runCommandBuffer(
	command: string,
	args: readonly string[],
	options: CommandOptions = {},
): Promise<BufferCommandResult> {
	if (options.signal?.aborted) {
		return Promise.resolve({
			exitCode: 130,
			stdout: Buffer.alloc(0),
			stderr: "Command aborted",
			timedOut: false,
			aborted: true,
			notFound: false,
		});
	}

	return new Promise<BufferCommandResult>((resolveResult) => {
		const child = spawn(command, args, {
			cwd: options.cwd,
			env: { ...process.env, ...childWorktreeEnv(), ...options.env },
			stdio: ["pipe", "pipe", "pipe"],
		});

		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let timedOut = false;
		let aborted = false;
		let settled = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;

		const terminate = () => {
			try {
				child.kill("SIGTERM");
			} catch {
				// Process may already have exited.
			}
			killTimer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// Ignore already exited process.
				}
			}, 3000);
			killTimer.unref?.();
		};

		const timeoutMs = options.timeoutMs ?? DEFAULT_CMD_TIMEOUT_MS;
		const timeoutTimer =
			timeoutMs > 0
				? setTimeout(() => {
						timedOut = true;
						terminate();
					}, timeoutMs)
				: undefined;
		timeoutTimer?.unref?.();

		const onAbort = () => {
			aborted = true;
			terminate();
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });

		const cleanup = () => {
			if (timeoutTimer) clearTimeout(timeoutTimer);
			if (killTimer) clearTimeout(killTimer);
			options.signal?.removeEventListener("abort", onAbort);
		};

		child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

		child.on("error", (error: NodeJS.ErrnoException) => {
			if (settled) return;
			settled = true;
			cleanup();
			resolveResult({
				exitCode: error.code === "ENOENT" ? 127 : 1,
				stdout: Buffer.concat(stdoutChunks),
				stderr: errorMessage(error),
				timedOut,
				aborted,
				notFound: error.code === "ENOENT",
			});
		});

		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			cleanup();
			resolveResult({
				exitCode: code ?? (timedOut ? 124 : aborted ? 130 : 1),
				stdout: Buffer.concat(stdoutChunks),
				stderr: Buffer.concat(stderrChunks).toString("utf8"),
				timedOut,
				aborted,
				notFound: false,
			});
		});

		if (options.input !== undefined) {
			child.stdin.end(options.input);
		} else {
			child.stdin.end();
		}
	});
}

async function runCommand(
	command: string,
	args: readonly string[],
	options: CommandOptions = {},
): Promise<CommandResult> {
	const raw = await runCommandBuffer(command, args, options);
	return {
		...raw,
		stdout: raw.stdout.toString("utf8"),
	};
}

function formatCommandError(
	command: string,
	args: readonly string[],
	result: { exitCode: number; stderr: string; timedOut: boolean; aborted: boolean },
	stdoutFallback: string,
	timeoutMs?: number,
): Error {
	const detail = (result.stderr || stdoutFallback).trim();
	const reason = result.timedOut
		? `timed out after ${timeoutMs ?? DEFAULT_CMD_TIMEOUT_MS}ms`
		: result.aborted
			? "aborted"
			: `exited with code ${result.exitCode}`;
	return new Error(`${command} ${args.join(" ")} ${reason}${detail ? `: ${detail}` : ""}`);
}

async function execCommandBuffer(
	command: string,
	args: readonly string[],
	options: CommandOptions = {},
): Promise<BufferCommandResult> {
	const result = await runCommandBuffer(command, args, options);
	if (result.exitCode !== 0) {
		throw formatCommandError(command, args, result, result.stdout.toString("utf8"), options.timeoutMs);
	}
	return result;
}

async function execCommand(
	command: string,
	args: readonly string[],
	options: CommandOptions = {},
): Promise<CommandResult> {
	const result = await runCommand(command, args, options);
	if (result.exitCode !== 0) {
		throw formatCommandError(command, args, result, result.stdout, options.timeoutMs);
	}
	return result;
}

interface ToolCapabilities {
	gitVersion?: readonly [number, number];
	jjVersion?: readonly [number, number];
	gitOk: boolean;
	jjOk: boolean;
}

let cachedCapabilities: Promise<ToolCapabilities> | undefined;

function parseMajorMinor(output: string): readonly [number, number] | undefined {
	const match = /(\d+)\.(\d+)/.exec(output);
	if (!match?.[1] || !match[2]) return undefined;
	return [Number(match[1]), Number(match[2])];
}

function versionAtLeast(actual: readonly [number, number] | undefined, min: readonly [number, number]): boolean {
	if (!actual) return false;
	return actual[0] > min[0] || (actual[0] === min[0] && actual[1] >= min[1]);
}

function getToolCapabilities(): Promise<ToolCapabilities> {
	if (!cachedCapabilities) {
		cachedCapabilities = Promise.all([
			runCommand("git", ["--version"], { timeoutMs: 10_000 }),
			runCommand("jj", ["--version"], { timeoutMs: 10_000 }),
		]).then(([gitRes, jjRes]) => {
			const gitVersion = gitRes.exitCode === 0 ? parseMajorMinor(gitRes.stdout) : undefined;
			const jjVersion = jjRes.exitCode === 0 ? parseMajorMinor(jjRes.stdout) : undefined;
			return {
				gitVersion,
				jjVersion,
				gitOk: versionAtLeast(gitVersion, MIN_GIT_VERSION),
				jjOk: versionAtLeast(jjVersion, MIN_JJ_VERSION),
			};
		});
	}
	return cachedCapabilities;
}

// ---------------------------------------------------------------------------
// Filesystem & hashing helpers
// ---------------------------------------------------------------------------

let tempIndexSeq = 0;

function workspaceRecordPath(agentDir: string): string {
	return join(agentDir, WORKSPACE_RECORD_FILE);
}

export function readWorkspaceRecord(agentDir: string): Promise<AgentWorkspaceRecord | undefined> {
	return readJson<AgentWorkspaceRecord>(workspaceRecordPath(agentDir));
}

export async function saveWorkspaceRecord(agentDir: string, record: AgentWorkspaceRecord): Promise<void> {
	await mkdir(agentDir, { recursive: true });
	await writeJsonAtomic(workspaceRecordPath(agentDir), record);
}

async function copyFileFiclone(src: string, dest: string): Promise<void> {
	await mkdir(dirname(dest), { recursive: true });
	try {
		await copyFile(src, dest, fsConstants.COPYFILE_FICLONE);
	} catch {
		await copyFile(src, dest);
	}
}

function sha256Buffer(data: Buffer): string {
	return createHash("sha256").update(data).digest("hex");
}

async function sha256File(filePath: string): Promise<string | undefined> {
	try {
		const data = await readFile(filePath);
		return sha256Buffer(data);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

type RegularLooseFileRead =
	{ kind: "missing" } | { kind: "file"; bytes: Buffer; sha256: string } | { kind: "invalid"; reason: string };

async function readRegularLooseFile(filePath: string, maxBytes: number): Promise<RegularLooseFileRead> {
	let info: Awaited<ReturnType<typeof lstat>>;
	try {
		info = await lstat(filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
		return { kind: "invalid", reason: `cannot inspect file: ${errorMessage(error)}` };
	}
	if (info.isSymbolicLink()) return { kind: "invalid", reason: "is a symbolic link" };
	if (!info.isFile()) return { kind: "invalid", reason: "is not a regular file" };
	if (info.size > maxBytes) {
		return { kind: "invalid", reason: `exceeds maximum loose file size (${info.size} > ${maxBytes} bytes)` };
	}
	try {
		const bytes = await readFile(filePath);
		if (bytes.length > maxBytes) {
			return { kind: "invalid", reason: `exceeds maximum loose file size (${bytes.length} > ${maxBytes} bytes)` };
		}
		return { kind: "file", bytes, sha256: sha256Buffer(bytes) };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
		return { kind: "invalid", reason: `cannot read file: ${errorMessage(error)}` };
	}
}

type OriginLooseFileState = { kind: "missing" } | { kind: "file"; sha256: string } | { kind: "non-regular" };

async function inspectOriginLooseFile(filePath: string): Promise<OriginLooseFileState> {
	let info: Awaited<ReturnType<typeof lstat>>;
	try {
		info = await lstat(filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
		throw error;
	}
	if (info.isSymbolicLink() || !info.isFile()) return { kind: "non-regular" };
	const hash = await sha256File(filePath);
	return hash === undefined ? { kind: "missing" } : { kind: "file", sha256: hash };
}

async function pathEntryExists(targetPath: string): Promise<boolean> {
	try {
		await lstat(targetPath);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

function toPosixPath(value: string): string {
	return sep === "/" ? value : value.split(sep).join("/");
}

function makeUniqueSlug(relPath: string, used: Set<string>): string {
	const base =
		relPath === "."
			? "root"
			: relPath
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, "-")
					.replace(/^-+|-+$/g, "")
					.slice(0, 32) || "repo";
	let candidate = base;
	let suffix = 2;
	while (used.has(candidate)) {
		candidate = `${base}-${suffix++}`;
	}
	used.add(candidate);
	return candidate;
}

function makeJjWorkspaceName(agentId: string, kind: "single-repo" | "multi-repo", slug: string): string {
	const cleanId = agentId
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	const idPart =
		cleanId.length <= 24
			? cleanId || "agent"
			: `${cleanId.slice(0, 8)}-${createHash("sha256").update(agentId).digest("hex").slice(0, 6)}`;
	return kind === "single-repo" ? `h-${idPart}` : `h-${idPart}-${slug}`;
}

function isAllowedLooseDotfile(name: string): boolean {
	return name === ".editorconfig" || name === ".npmrc" || name.startsWith(".prettierrc");
}

// ---------------------------------------------------------------------------
// Layout discovery
// ---------------------------------------------------------------------------

async function findEnclosingRepoRoot(realCwd: string): Promise<{ repoRoot: string; hasJj: boolean } | undefined> {
	let current = realCwd;
	while (true) {
		const hasJj = await pathExists(join(current, ".jj"), { directory: true });
		if (hasJj) {
			// Keep the enclosing jj workspace root itself (including secondary workspaces) so
			// subpath never escapes wsRoot and snapshots/applies target this workspace's @.
			return { repoRoot: await realpath(current), hasJj: true };
		}
		if (await pathEntryExists(join(current, ".git"))) {
			return { repoRoot: await realpath(current), hasJj: false };
		}
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

function normalizeScopePath(raw: string, originRoot: string): string {
	let normalized = raw.trim();
	if (isAbsolute(normalized)) {
		const rel = relative(originRoot, normalized);
		normalized = rel;
	}
	normalized = toPosixPath(normalized).replace(/^\.\//, "").replace(/\/+$/, "");
	return normalized;
}

function scopeOverlapsChild(scopePath: string, childRelPath: string): boolean {
	if (scopePath === "" || scopePath === ".") return true;
	return (
		scopePath === childRelPath || scopePath.startsWith(`${childRelPath}/`) || childRelPath.startsWith(`${scopePath}/`)
	);
}

export async function discoverWorkspaceTargets(
	cwd: string,
	config?: WorktreeConfig,
	scopePaths?: readonly string[],
): Promise<DiscoveredWorkspaceTargets> {
	const realCwd = await realpath(cwd);
	const enclosing = await findEnclosingRepoRoot(realCwd);

	if (enclosing) {
		const subpath = relative(enclosing.repoRoot, realCwd);
		return {
			kind: "single-repo",
			originRoot: enclosing.repoRoot,
			subpath: subpath === "." ? "" : subpath,
			members: [
				{
					relPath: ".",
					slug: "root",
					originRepoRoot: enclosing.repoRoot,
					hasJj: enclosing.hasJj,
				},
			],
		};
	}

	// Downward bounded scan from realCwd for child repositories.
	const discovered: Array<{ relPath: string; originRepoRoot: string; hasJj: boolean }> = [];
	const queue: Array<{ dir: string; depth: number }> = [{ dir: realCwd, depth: 0 }];
	let scannedEntries = 0;

	while (queue.length > 0 && scannedEntries < MAX_SCAN_ENTRIES) {
		const current = queue.shift();
		if (!current || current.depth >= MAX_SCAN_DEPTH) continue;

		let entries: Array<{ name: string; isDirectory: () => boolean; isSymbolicLink: () => boolean }>;
		try {
			entries = await readdir(current.dir, { withFileTypes: true });
		} catch {
			continue;
		}

		for (const entry of entries) {
			scannedEntries++;
			if (scannedEntries > MAX_SCAN_ENTRIES) break;
			if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
			if (SKIP_SCAN_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;

			const childDir = join(current.dir, entry.name);
			const hasJj = await pathExists(join(childDir, ".jj"), { directory: true });
			const hasGit = !hasJj && (await pathEntryExists(join(childDir, ".git")));

			if (hasJj || hasGit) {
				const originRepoRoot = await realpath(childDir);
				discovered.push({
					relPath: toPosixPath(relative(realCwd, childDir)),
					originRepoRoot,
					hasJj,
				});
				// Do not recurse into a discovered repository.
				continue;
			}

			if (current.depth + 1 < MAX_SCAN_DEPTH) {
				queue.push({ dir: childDir, depth: current.depth + 1 });
			}
		}
	}

	if (discovered.length === 0) {
		throw new Error(
			"Worktree isolation requires a Git or Jujutsu repository (or a parent folder containing child repositories).",
		);
	}

	discovered.sort((a, b) => a.relPath.localeCompare(b.relPath));

	let selected = discovered;
	if (scopePaths && scopePaths.length > 0) {
		const normalizedScopes = scopePaths.map((sp) => normalizeScopePath(sp, realCwd));
		selected = discovered.filter((repo) =>
			normalizedScopes.some((scopePath) => scopeOverlapsChild(scopePath, repo.relPath)),
		);
		if (selected.length === 0) {
			throw new Error(
				`No child repositories matched scope paths. Discovered repositories: ${discovered.map((r) => r.relPath).join(", ")}.`,
			);
		}
	} else {
		const maxAutoRepos = config?.maxAutoRepos ?? DEFAULT_MAX_AUTO_REPOS;
		if (selected.length > maxAutoRepos) {
			throw new Error(
				`Found ${selected.length} child repositories under ${realCwd} (limit: ${maxAutoRepos}). Narrow scope.paths or set cwd to a specific repository.`,
			);
		}
	}

	const usedSlugs = new Set<string>();
	return {
		kind: "multi-repo",
		originRoot: realCwd,
		subpath: "",
		members: selected.map((repo) => ({
			...repo,
			slug: makeUniqueSlug(repo.relPath, usedSlugs),
		})),
		discoveredRepoRelPaths: discovered.map((repo) => repo.relPath),
	};
}

// ---------------------------------------------------------------------------
// Git & Jujutsu preflight + backend selection
// ---------------------------------------------------------------------------

async function resolveGitDir(repoRoot: string, signal?: AbortSignal): Promise<string> {
	const result = await execCommand("git", ["-C", repoRoot, "rev-parse", "--git-dir"], { signal });
	const raw = result.stdout.trim();
	return isAbsolute(raw) ? raw : resolve(repoRoot, raw);
}

async function resolveBackingGitDir(repoRoot: string, backend: "jj" | "git", signal?: AbortSignal): Promise<string> {
	if (backend === "jj") {
		const result = await execCommand("jj", ["-R", repoRoot, "--ignore-working-copy", "git", "root"], {
			cwd: repoRoot,
			signal,
		});
		const raw = result.stdout.trim();
		return isAbsolute(raw) ? raw : resolve(repoRoot, raw);
	}
	return resolveGitDir(repoRoot, signal);
}

async function assertNoMidOperationGitState(repoRoot: string, signal?: AbortSignal): Promise<void> {
	if (!(await pathEntryExists(join(repoRoot, ".git")))) {
		return;
	}
	const gitDir = await resolveGitDir(repoRoot, signal);
	const activeMarkers: string[] = [];
	for (const marker of GIT_MID_OPERATION_MARKERS) {
		if (await pathEntryExists(join(gitDir, marker))) {
			activeMarkers.push(marker);
		}
	}
	if (activeMarkers.length > 0) {
		throw new Error(
			`Repository ${repoRoot} has an in-progress Git operation (${activeMarkers.join(", ")}). Finish or abort it before using worktree isolation.`,
		);
	}
}

async function assertRepoHasBaseCommit(
	repoRoot: string,
	hasJjDir: boolean,
	caps: ToolCapabilities,
	requested: WorktreeConfig["backend"],
	signal?: AbortSignal,
): Promise<void> {
	if (hasJjDir && caps.jjOk && requested !== "git") {
		const res = await runCommand("jj", ["-R", repoRoot, "log", "--no-graph", "-r", "@", "-T", "commit_id"], {
			cwd: repoRoot,
			signal,
		});
		if (res.exitCode !== 0 || !res.stdout.trim()) {
			throw new Error(`Jujutsu workspace ${repoRoot} has no valid working-copy commit (@).`);
		}
		return;
	}

	const result = await runCommand("git", ["-C", repoRoot, "rev-parse", "--verify", "HEAD"], { signal });
	if (result.exitCode !== 0) {
		throw new Error(
			`Repository ${repoRoot} has no commits yet (unborn HEAD). Create an initial commit before using worktree isolation.`,
		);
	}
}

async function jjAuthorArgs(repoRoot: string, signal?: AbortSignal): Promise<string[]> {
	const [nameRes, emailRes] = await Promise.all([
		runCommand("jj", ["-R", repoRoot, "config", "get", "user.name"], { cwd: repoRoot, signal }),
		runCommand("jj", ["-R", repoRoot, "config", "get", "user.email"], { cwd: repoRoot, signal }),
	]);
	if (nameRes.exitCode === 0 && nameRes.stdout.trim() && emailRes.exitCode === 0 && emailRes.stdout.trim()) {
		return [];
	}

	const [gitNameRes, gitEmailRes] = await Promise.all([
		runCommand("git", ["-C", repoRoot, "config", "user.name"], { signal }),
		runCommand("git", ["-C", repoRoot, "config", "user.email"], { signal }),
	]);
	const name = gitNameRes.exitCode === 0 && gitNameRes.stdout.trim() ? gitNameRes.stdout.trim() : "Herald";
	const email =
		gitEmailRes.exitCode === 0 && gitEmailRes.stdout.trim() ? gitEmailRes.stdout.trim() : "herald@localhost";

	return ["--config", `user.name=${JSON.stringify(name)}`, "--config", `user.email=${JSON.stringify(email)}`];
}

function jjAutoTrackArgs(excludeRelPaths: readonly string[]): string[] {
	if (excludeRelPaths.length === 0) return [];
	const expr = excludeRelPaths.map((rel) => `root:${JSON.stringify(rel)}`).join(" | ");
	return ["--config", `snapshot.auto-track=${JSON.stringify(`~(${expr})`)}`];
}

async function preflightMemberRepo(
	repoRoot: string,
	config?: WorktreeConfig,
	signal?: AbortSignal,
): Promise<{ caps: ToolCapabilities; hasJjDir: boolean; requested: "auto" | "jj" | "git" }> {
	const caps = await getToolCapabilities();
	if (!caps.gitOk) {
		throw new Error(`Git >= ${MIN_GIT_VERSION[0]}.${MIN_GIT_VERSION[1]} is required for worktree isolation.`);
	}

	const requested = config?.backend ?? "auto";
	const hasJjDir = await pathExists(join(repoRoot, ".jj"), { directory: true });

	await assertRepoHasBaseCommit(repoRoot, hasJjDir, caps, requested, signal);
	await assertNoMidOperationGitState(repoRoot, signal);

	if (requested === "jj") {
		if (!caps.jjOk) {
			throw new Error(
				`Jujutsu (jj >= ${MIN_JJ_VERSION[0]}.${MIN_JJ_VERSION[1]}) is required when worktree.backend is "jj".`,
			);
		}
		if (!hasJjDir && config?.autoInitJj === false) {
			throw new Error(`Repository ${repoRoot} is not initialized for Jujutsu and worktree.autoInitJj is false.`);
		}
	}

	return { caps, hasJjDir, requested };
}

/** Side-effect-free admission preflight validating tool versions, HEAD, mid-operation state, and jj policy. */
export async function validateWorkspacePreflight(
	targets: DiscoveredWorkspaceTargets,
	config?: WorktreeConfig,
	signal?: AbortSignal,
): Promise<void> {
	for (const target of targets.members) {
		await preflightMemberRepo(target.originRepoRoot, config, signal);
	}
}

async function selectMemberBackend(
	repoRoot: string,
	config?: WorktreeConfig,
	signal?: AbortSignal,
): Promise<{ backend: "jj" | "git"; autoInitializedJj: boolean }> {
	const { caps, hasJjDir, requested } = await preflightMemberRepo(repoRoot, config, signal);

	if (requested === "git") {
		return { backend: "git", autoInitializedJj: false };
	}

	if (hasJjDir) {
		if (caps.jjOk) {
			return { backend: "jj", autoInitializedJj: false };
		}
		return { backend: "git", autoInitializedJj: false };
	}

	if (requested === "auto") {
		return { backend: "git", autoInitializedJj: false };
	}

	// requested === "jj" and no .jj directory yet -> 5-gate autoInitJj preflight.
	// Gate 1: Linked Git worktree (.git is a file).
	const gitEntry = await lstat(join(repoRoot, ".git")).catch(() => undefined);
	if (gitEntry?.isFile()) {
		return { backend: "git", autoInitializedJj: false };
	}

	// Gate 2: Submodules or Git LFS.
	if (await pathEntryExists(join(repoRoot, ".gitmodules"))) {
		return { backend: "git", autoInitializedJj: false };
	}
	const gitAttributes = await readOptional(join(repoRoot, ".gitattributes"));
	if (gitAttributes?.includes("filter=lfs")) {
		return { backend: "git", autoInitializedJj: false };
	}

	// Gate 3 (mid-operation Git state) already verified above.
	// Gate 4 & Gate 5: Colocated init under per-repo lock.
	return withRepoLock(repoRoot, async () => {
		if (await pathExists(join(repoRoot, ".jj"), { directory: true })) {
			return { backend: "jj", autoInitializedJj: false };
		}
		const authorArgs = await jjAuthorArgs(repoRoot, signal);
		await execCommand("jj", ["git", "init", "--colocate", ...authorArgs], { cwd: repoRoot, signal });
		await writeFile(join(repoRoot, ".jj", "herald-auto-init"), "", "utf8");
		return { backend: "jj", autoInitializedJj: true };
	});
}

// ---------------------------------------------------------------------------
// Base snapshot capture (git & jj)
// ---------------------------------------------------------------------------

async function captureGitWorkingTreeOid(
	repoRoot: string,
	signal?: AbortSignal,
	excludeRelPaths?: readonly string[],
): Promise<string> {
	const indexPathRes = await execCommand("git", ["-C", repoRoot, "rev-parse", "--git-path", "index"], { signal });
	const rawIndexPath = indexPathRes.stdout.trim();
	const realIndexPath = isAbsolute(rawIndexPath) ? rawIndexPath : resolve(repoRoot, rawIndexPath);
	const tmpIndexPath = join(tmpdir(), `herald-git-index-${process.pid}-${++tempIndexSeq}`);

	try {
		if (await pathExists(realIndexPath)) {
			await copyFile(realIndexPath, tmpIndexPath);
			// Backdate to 1s post-epoch (non-zero so Git's `istate->timestamp.sec` check stays active) to force racy-git re-hashing of same-size same-second edits.
			await utimes(tmpIndexPath, 1, 1);
		}
		await execCommand("git", ["-C", repoRoot, "add", "-A"], {
			env: { GIT_INDEX_FILE: tmpIndexPath },
			signal,
		});
		if (excludeRelPaths && excludeRelPaths.length > 0) {
			await runCommand("git", ["-C", repoRoot, "rm", "--cached", "--ignore-unmatch", "-q", "--", ...excludeRelPaths], {
				env: { GIT_INDEX_FILE: tmpIndexPath },
				signal,
			});
		}
		const treeRes = await execCommand("git", ["-C", repoRoot, "write-tree"], {
			env: { GIT_INDEX_FILE: tmpIndexPath },
			signal,
		});
		return treeRes.stdout.trim();
	} finally {
		await tryUnlink(tmpIndexPath);
	}
}

async function ensureGitObjectExists(
	repoRoot: string,
	gitDir: string,
	commitId: string,
	signal?: AbortSignal,
): Promise<void> {
	const check = await runCommand("git", ["--git-dir", gitDir, "cat-file", "-t", commitId], { signal });
	if (check.exitCode === 0) return;
	await runCommand("jj", ["-R", repoRoot, "git", "export"], { cwd: repoRoot, signal });
}

async function captureBaseSnapshotUnlocked(
	repoRoot: string,
	backend: "jj" | "git",
	autoInitializedJj: boolean,
	signal?: AbortSignal,
): Promise<BaseSnapshotEntry> {
	if (backend === "jj") {
		const authorArgs = await jjAuthorArgs(repoRoot, signal);
		await execCommand("jj", ["-R", repoRoot, ...authorArgs, "status", "--no-pager"], {
			cwd: repoRoot,
			signal,
		});
		const dupRes = await execCommand("jj", ["-R", repoRoot, ...authorArgs, "duplicate", "@"], {
			cwd: repoRoot,
			signal,
		});
		const combined = `${dupRes.stderr}\n${dupRes.stdout}`;
		const match = /Duplicated\s+\S+\s+as\s+(\S+)\s+(\S+)/.exec(combined);
		if (!match?.[1]) {
			throw new Error(`Failed to parse duplicated revision from jj duplicate output: ${combined.trim()}`);
		}
		const shortChangeId = match[1];
		const [commitRes, changeRes, gitDir] = await Promise.all([
			execCommand("jj", ["-R", repoRoot, "log", "--no-graph", "-r", shortChangeId, "-T", "commit_id"], {
				cwd: repoRoot,
				signal,
			}),
			execCommand("jj", ["-R", repoRoot, "log", "--no-graph", "-r", shortChangeId, "-T", "change_id"], {
				cwd: repoRoot,
				signal,
			}),
			resolveBackingGitDir(repoRoot, "jj", signal),
		]);
		const baseCommitId = commitRes.stdout.trim();
		const baseChangeId = changeRes.stdout.trim();
		await ensureGitObjectExists(repoRoot, gitDir, baseCommitId, signal);
		return { backend: "jj", baseCommitId, baseChangeId, autoInitializedJj };
	}

	const baseTree = await captureGitWorkingTreeOid(repoRoot, signal);
	const commitRes = await execCommand(
		"git",
		["-C", repoRoot, "commit-tree", baseTree, "-p", "HEAD", "-m", "herald-base"],
		{ signal },
	);
	return {
		backend: "git",
		baseCommitId: commitRes.stdout.trim(),
		autoInitializedJj: false,
	};
}

function getOrCreateBaseSnapshot(
	repoRoot: string,
	config: WorktreeConfig | undefined,
	cache: BaseSnapshotCache | undefined,
	signal?: AbortSignal,
): Promise<BaseSnapshotEntry> {
	const key = resolve(repoRoot);
	const existing = cache?.get(key);
	if (existing) return existing;

	const promise = (async () => {
		const { backend, autoInitializedJj } = await selectMemberBackend(repoRoot, config, signal);
		return withRepoLock(repoRoot, () => captureBaseSnapshotUnlocked(repoRoot, backend, autoInitializedJj, signal));
	})();

	cache?.set(key, promise);
	return promise;
}

export async function primeWorkspaceSnapshots(
	targets: DiscoveredWorkspaceTargets,
	config: WorktreeConfig | undefined,
	cache: BaseSnapshotCache,
	signal?: AbortSignal,
): Promise<string[]> {
	const autoInitialized = new Set<string>();
	for (const target of targets.members) {
		const snapshot = await getOrCreateBaseSnapshot(target.originRepoRoot, config, cache, signal);
		if (snapshot.autoInitializedJj) {
			autoInitialized.add(target.originRepoRoot);
		}
	}
	return [...autoInitialized];
}

/** Abandon any jj base snapshots primed for a batch that were never consumed by prepareAgentWorkspace. */
export async function releaseUnusedBaseSnapshots(cache: BaseSnapshotCache): Promise<void> {
	for (const [repoRoot, promise] of cache.entries()) {
		const snapshot = await promise.catch(() => undefined);
		if (!snapshot || snapshot.consumed || snapshot.backend !== "jj") continue;
		await withRepoLock(repoRoot, async () => {
			const authorArgs = await jjAuthorArgs(repoRoot);
			const children = await runCommand(
				"jj",
				["-R", repoRoot, "log", "--no-graph", "-r", `children(${snapshot.baseCommitId})`, "-T", "commit_id"],
				{ cwd: repoRoot },
			);
			if (children.exitCode === 0 && !children.stdout.trim()) {
				await runCommand("jj", ["-R", repoRoot, ...authorArgs, "abandon", snapshot.baseCommitId], { cwd: repoRoot });
			}
		}).catch(() => {});
	}
}

// ---------------------------------------------------------------------------
// Umbrella loose files & copyFiles / symlinkDirs helpers
// ---------------------------------------------------------------------------

async function scanLooseFiles(rootDir: string, excluded: Set<string>, discoverRepos = false): Promise<string[]> {
	const files: string[] = [];
	const queue = [{ dir: rootDir, depth: 0 }];
	const incomplete = (reason: string) => new Error(`Incomplete loose-file scan at ${rootDir}: ${reason}`);

	for (const { dir, depth } of queue) {
		const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
			throw incomplete(errorMessage(error));
		});
		for (const entry of entries) {
			const fullPath = join(dir, entry.name);
			const relPath = toPosixPath(relative(rootDir, fullPath));
			if (entry.isDirectory()) {
				if (excluded.has(relPath) || SKIP_SCAN_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
				if (
					discoverRepos &&
					((await pathEntryExists(join(fullPath, ".git"))) || (await pathEntryExists(join(fullPath, ".jj"))))
				) {
					excluded.add(relPath);
					continue;
				}
				if (depth >= MAX_LOOSE_DEPTH) throw incomplete(`${relPath} exceeds the maximum depth of ${MAX_LOOSE_DEPTH}.`);
				queue.push({ dir: fullPath, depth: depth + 1 });
				continue;
			}
			if (!entry.isFile() || (entry.name.startsWith(".") && !isAllowedLooseDotfile(entry.name))) continue;
			if (files.length >= MAX_LOOSE_FILES) throw incomplete(`More than ${MAX_LOOSE_FILES} loose files.`);
			if (!(await isRegularFileWithinSize(fullPath, MAX_COPY_FILE_BYTES))) {
				throw incomplete(`${relPath} is missing, unreadable or exceeds ${MAX_COPY_FILE_BYTES} bytes.`);
			}
			files.push(relPath);
		}
	}
	return files.sort();
}

async function writeLooseBlob(runDir: string, sha256: string, bytes: Buffer): Promise<string> {
	const blobDir = join(runDir, "loose-blobs");
	await mkdir(blobDir, { recursive: true });
	const blobPath = join(blobDir, sha256);
	const existing = await readRegularLooseFile(blobPath, MAX_COPY_FILE_BYTES);
	if (existing.kind === "file" && existing.sha256 === sha256) {
		return blobPath;
	}
	const tempPath = `${blobPath}.${process.pid}.${++tempIndexSeq}.tmp`;
	try {
		await writeFile(tempPath, bytes, { mode: 0o600 });
		await rename(tempPath, blobPath);
	} catch (error) {
		await tryUnlink(tempPath);
		throw error;
	}
	return blobPath;
}

async function copyUmbrellaLooseFiles(
	agentDir: string,
	record: AgentWorkspaceRecord,
	excluded: Set<string>,
): Promise<void> {
	const files = await scanLooseFiles(record.originRoot, excluded, true);
	record.excludedRepoRelPaths = [...excluded];
	for (const relPath of files) {
		const base = join(agentDir, "loose-base", relPath);
		await copyFileFiclone(join(record.originRoot, relPath), base);
		const baseSha256 = await sha256File(base);
		if (!baseSha256) throw new Error(`Missing loose-file snapshot: ${relPath}`);
		await copyFileFiclone(base, join(record.wsRoot, relPath));
		record.looseFiles.push({ relPath, baseSha256 });
	}
}

async function applyMemberCopyFiles(
	originRepoRoot: string,
	wsRepoPath: string,
	config?: WorktreeConfig,
): Promise<void> {
	const files = config?.copyFiles ?? DEFAULT_COPY_FILES;
	for (const rel of files) {
		const src = resolve(originRepoRoot, rel);
		const dest = resolve(wsRepoPath, rel);
		if (!isWithinDirectory(originRepoRoot, src) || !isWithinDirectory(wsRepoPath, dest)) {
			throw new Error(`copyFiles path "${rel}" escapes repository root.`);
		}
		if (!(await isRegularFileWithinSize(src, MAX_COPY_FILE_BYTES))) continue;
		if (await pathEntryExists(dest)) continue;
		await copyFileFiclone(src, dest);
	}
}

async function applyMemberSymlinkDirs(
	originRepoRoot: string,
	wsRepoPath: string,
	backend: "jj" | "git",
	config: WorktreeConfig | undefined,
	symlinkedPaths: string[],
	signal?: AbortSignal,
): Promise<boolean> {
	const explicitDirs = config?.symlinkDirs;
	const implicit = explicitDirs === undefined;
	const dirs: readonly string[] = explicitDirs ?? DEFAULT_AUTO_SYMLINK_DIRS;
	if (dirs.length === 0) return false;

	let addedAny = false;
	let gitDir: string | undefined;

	for (const rel of dirs) {
		const src = resolve(originRepoRoot, rel);
		const dest = resolve(wsRepoPath, rel);
		if (!isWithinDirectory(originRepoRoot, src) || !isWithinDirectory(wsRepoPath, dest)) {
			throw new Error(`symlinkDirs path "${rel}" escapes repository root.`);
		}

		// Skip directories that do not exist yet in originRepoRoot instead of failing prepare.
		const srcInfo = await lstat(src).catch(() => undefined);
		if (!srcInfo?.isDirectory()) continue;

		// Verify the directory is ignored by Git (using trailing slash so directory-only rules match).
		gitDir ??= await resolveBackingGitDir(originRepoRoot, backend, signal);
		const relPosix = toPosixPath(rel).replace(/\/+$/, "");
		const ignoreCheck = await runCommand(
			"git",
			["--git-dir", gitDir, "--work-tree", originRepoRoot, "check-ignore", "-q", "--", `${relPosix}/`],
			{ signal },
		);
		if (ignoreCheck.exitCode !== 0) {
			if (implicit) continue;
			throw new Error(
				`symlinkDirs entry "${rel}" in ${originRepoRoot} is not ignored by Git. Add it to .gitignore before symlinking.`,
			);
		}

		if (await pathEntryExists(dest)) continue;

		await mkdir(dirname(dest), { recursive: true });
		await symlink(src, dest, "dir");
		symlinkedPaths.push(dest);
		addedAny = true;
	}

	return addedAny;
}

// ---------------------------------------------------------------------------
// Prepare workspace
// ---------------------------------------------------------------------------

export async function prepareAgentWorkspace(options: PrepareWorkspaceOptions): Promise<AgentWorkspaceRecord> {
	const { agentId, baseDir, agentDir, runDir, cwd, config, scopePaths, baseSnapshotCache, signal } = options;
	const targets = await discoverWorkspaceTargets(cwd, config, scopePaths);

	const wsRoot = join(baseDir, "workspaces", agentId);
	const workerCwd = targets.subpath ? join(wsRoot, targets.subpath) : wsRoot;

	await mkdir(agentDir, { recursive: true });
	await mkdir(dirname(wsRoot), { recursive: true });
	await rm(wsRoot, { recursive: true, force: true }).catch(() => {});

	const record: AgentWorkspaceRecord = {
		version: WORKSPACE_RECORD_VERSION,
		agentId,
		kind: targets.kind,
		originRoot: targets.originRoot,
		subpath: targets.subpath,
		wsRoot,
		workerCwd,
		state: "creating",
		symlinkedPaths: [],
		looseFiles: [],
		members: [],
	};
	await saveWorkspaceRecord(agentDir, record);

	try {
		if (targets.kind === "multi-repo") {
			await mkdir(wsRoot, { recursive: true });
			const excludedRepoSet = new Set(targets.discoveredRepoRelPaths ?? targets.members.map((m) => m.relPath));
			await copyUmbrellaLooseFiles(agentDir, record, excludedRepoSet);
			await saveWorkspaceRecord(agentDir, record);
		}

		const autoInitRepos: string[] = [];

		for (const target of targets.members) {
			const snapshot = await getOrCreateBaseSnapshot(target.originRepoRoot, config, baseSnapshotCache, signal);
			snapshot.consumed = true;
			if (snapshot.autoInitializedJj) {
				autoInitRepos.push(target.originRepoRoot);
			}

			const wsRepoPath = targets.kind === "single-repo" ? wsRoot : join(wsRoot, target.relPath);
			const baseRefName = `refs/herald/bases/${agentId}-${target.slug}`;
			const workspaceName =
				snapshot.backend === "jj" ? makeJjWorkspaceName(agentId, targets.kind, target.slug) : undefined;

			await mkdir(dirname(wsRepoPath), { recursive: true });

			await withRepoLock(target.originRepoRoot, async () => {
				const gitDir = await resolveBackingGitDir(target.originRepoRoot, snapshot.backend, signal);
				if (snapshot.backend === "jj") {
					const authorArgs = await jjAuthorArgs(target.originRepoRoot, signal);
					const isColocated = await pathEntryExists(join(target.originRepoRoot, ".git"));
					await execCommand(
						"jj",
						[
							"-R",
							target.originRepoRoot,
							...authorArgs,
							"workspace",
							"add",
							...(isColocated ? ["--colocate"] : []),
							"--name",
							workspaceName ?? `h-${agentId.slice(0, 8)}`,
							"-r",
							snapshot.baseCommitId,
							wsRepoPath,
						],
						{ cwd: target.originRepoRoot, signal },
					);
				} else {
					await execCommand(
						"git",
						["-C", target.originRepoRoot, "worktree", "add", "--detach", wsRepoPath, snapshot.baseCommitId],
						{ signal },
					);
				}
				await execCommand("git", ["--git-dir", gitDir, "update-ref", baseRefName, snapshot.baseCommitId], {
					signal,
				});
			});

			record.members.push({
				relPath: target.relPath,
				slug: target.slug,
				originRepoRoot: target.originRepoRoot,
				backend: snapshot.backend,
				wsRepoPath,
				...(workspaceName !== undefined && { workspaceName }),
				baseCommitId: snapshot.baseCommitId,
				...(snapshot.baseChangeId !== undefined && { baseChangeId: snapshot.baseChangeId }),
				baseRefName,
			});
			// Persist incrementally so a failure on a later member or setup still cleans up this checkout.
			await saveWorkspaceRecord(agentDir, record);

			await applyMemberCopyFiles(target.originRepoRoot, wsRepoPath, config);
			const addedSymlinks = await applyMemberSymlinkDirs(
				target.originRepoRoot,
				wsRepoPath,
				snapshot.backend,
				config,
				record.symlinkedPaths,
				signal,
			);
			if (addedSymlinks) {
				await saveWorkspaceRecord(agentDir, record);
			}
		}

		if (autoInitRepos.length > 0) {
			record.autoInitializedJj = autoInitRepos;
		}
		await saveWorkspaceRecord(agentDir, record);

		await options.seed?.(record);
		if (config?.setup) {
			const logDir = runDir ?? agentDir;
			await mkdir(logDir, { recursive: true });
			const setupLogPath = join(logDir, "setup.log");
			const shell = process.platform === "win32" ? "cmd" : "sh";
			const shellArgs = process.platform === "win32" ? ["/c", config.setup] : ["-c", config.setup];
			const setupTimeoutMs = (config.setupTimeoutSec ?? DEFAULT_SETUP_TIMEOUT_SEC) * 1000;
			const setupRes = await runCommand(shell, shellArgs, {
				cwd: workerCwd,
				timeoutMs: setupTimeoutMs,
				signal,
			});
			const combinedLog = `${setupRes.stdout}${setupRes.stderr}`;
			await writeFile(setupLogPath, combinedLog, "utf8");

			if (setupRes.exitCode !== 0 || setupRes.timedOut || setupRes.aborted) {
				const tail = combinedLog.trim().split(/\r?\n/).slice(-20).join("\n");
				const reason = setupRes.timedOut
					? `timed out after ${config.setupTimeoutSec ?? DEFAULT_SETUP_TIMEOUT_SEC}s`
					: setupRes.aborted
						? "aborted"
						: `exited with code ${setupRes.exitCode}`;
				throw new Error(`Worktree setup command ${reason}.${tail ? `\n${tail}` : ""}`);
			}
		}

		record.state = "active";
		await saveWorkspaceRecord(agentDir, record);
		return record;
	} catch (error) {
		await saveWorkspaceRecord(agentDir, record).catch(() => {});
		await discardAgentWorkspace(agentDir).catch(() => {});
		throw error;
	}
}

// ---------------------------------------------------------------------------
// Diff parsing & lossless patch helpers
// ---------------------------------------------------------------------------

function mapGitStatusCode(code: string): WorkspaceFileChange["status"] {
	const lead = code.charAt(0).toUpperCase();
	if (lead === "A") return "added";
	if (lead === "D") return "deleted";
	if (lead === "R") return "renamed";
	return "modified";
}

function parseNumstatZ(output: string): Map<string, { additions: number; deletions: number }> {
	const result = new Map<string, { additions: number; deletions: number }>();
	if (!output) return result;

	const tokens = output.split("\0");
	let i = 0;
	while (i < tokens.length) {
		const token = tokens[i];
		if (!token) {
			i++;
			continue;
		}
		const tab1 = token.indexOf("\t");
		const tab2 = tab1 >= 0 ? token.indexOf("\t", tab1 + 1) : -1;
		if (tab1 < 0 || tab2 < 0) {
			i++;
			continue;
		}

		const addStr = token.slice(0, tab1);
		const delStr = token.slice(tab1 + 1, tab2);
		const pathPart = token.slice(tab2 + 1);
		const additions = addStr === "-" ? 0 : Number.parseInt(addStr, 10) || 0;
		const deletions = delStr === "-" ? 0 : Number.parseInt(delStr, 10) || 0;

		if (pathPart === "") {
			// Rename/copy format: "<add>\t<del>\t\0<oldPath>\0<newPath>\0"
			const newPath = tokens[i + 2];
			if (newPath) result.set(newPath, { additions, deletions });
			i += 3;
		} else {
			result.set(pathPart, { additions, deletions });
			i += 1;
		}
	}
	return result;
}

function parseNameStatusZ(output: string) {
	const result: Array<{ path: string; oldPath?: string; status: WorkspaceFileChange["status"] }> = [];
	if (!output) return result;

	const tokens = output.split("\0");
	let i = 0;
	while (i < tokens.length) {
		const code = tokens[i];
		if (!code) {
			i++;
			continue;
		}
		const lead = code.charAt(0).toUpperCase();
		if (lead === "R" || lead === "C") {
			const newPath = tokens[i + 2];
			if (newPath)
				result.push({
					path: newPath,
					oldPath: lead === "R" ? tokens[i + 1] : undefined,
					status: mapGitStatusCode(code),
				});
			i += 3;
		} else {
			const filePath = tokens[i + 1];
			if (filePath) result.push({ path: filePath, status: mapGitStatusCode(code) });
			i += 2;
		}
	}
	return result;
}

/**
 * Rewrite only the header lines of a `git diff --no-index` buffer so loose-file diffs
 * always use relative `a/<relPath>` / `b/<relPath>` paths while preserving raw body bytes.
 */
function normalizeLoosePatchBuffer(raw: Buffer, relPath: string, status: "added" | "modified" | "deleted"): Buffer {
	if (raw.length === 0) return raw;
	const markers = ["\n@@ ", "\nGIT binary patch", "\nBinary files "];
	let splitOffset = raw.length;
	for (const marker of markers) {
		const idx = raw.indexOf(marker);
		if (idx >= 0 && idx < splitOffset) splitOffset = idx;
	}

	const headerText = raw.subarray(0, splitOffset).toString("utf8");
	const rewrittenHeader = headerText
		.split("\n")
		.map((line) => {
			if (line.startsWith("diff --git ")) return `diff --git a/${relPath} b/${relPath}`;
			if (line.startsWith("--- ")) return status === "added" ? "--- /dev/null" : `--- a/${relPath}`;
			if (line.startsWith("+++ ")) return status === "deleted" ? "+++ /dev/null" : `+++ b/${relPath}`;
			return line;
		})
		.join("\n");

	return Buffer.concat([Buffer.from(rewrittenHeader, "utf8"), raw.subarray(splitOffset)]);
}

const DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--find-renames"];

function patchArgs(prefix = ""): string[] {
	return [...DIFF_FLAGS, "--binary", "--full-index", `--src-prefix=a/${prefix}`, `--dst-prefix=b/${prefix}`];
}

async function computeMemberDiff(
	gitDir: string,
	baseCommitId: string,
	resultCommitId: string,
	prefix: string,
	signal?: AbortSignal,
	selectedPaths?: ReadonlySet<string>,
): Promise<{
	changedFiles: WorkspaceFileChange[];
	additions: number;
	deletions: number;
	patch: Buffer;
}> {
	const [numstatRes, nameStatusRes, patchRes] = await Promise.all([
		execCommand("git", ["--git-dir", gitDir, "diff", ...DIFF_FLAGS, "--numstat", "-z", baseCommitId, resultCommitId], {
			signal,
		}),
		execCommand(
			"git",
			["--git-dir", gitDir, "diff", ...DIFF_FLAGS, "--name-status", "-z", baseCommitId, resultCommitId],
			{ signal },
		),
		execCommandBuffer("git", ["--git-dir", gitDir, "diff", ...patchArgs(prefix), baseCommitId, resultCommitId], {
			signal,
		}),
	]);

	const stats = parseNumstatZ(numstatRes.stdout);
	const statuses = parseNameStatusZ(nameStatusRes.stdout);

	let totalAdditions = 0;
	let totalDeletions = 0;
	const changedFiles: WorkspaceFileChange[] = [];

	for (const entry of statuses) {
		if (
			selectedPaths &&
			(!selectedPaths.has(prefix + entry.path) || (entry.oldPath && !selectedPaths.has(prefix + entry.oldPath)))
		) {
			throw new Error(`Merge would change an unselected path: ${prefix}${entry.oldPath ?? entry.path}.`);
		}
		const counts = stats.get(entry.path) ?? { additions: 0, deletions: 0 };
		totalAdditions += counts.additions;
		totalDeletions += counts.deletions;
		changedFiles.push({
			path: prefix ? `${prefix}${entry.path}` : entry.path,
			status: entry.status,
			additions: counts.additions,
			deletions: counts.deletions,
		});
	}

	return {
		changedFiles,
		additions: totalAdditions,
		deletions: totalDeletions,
		patch: patchRes.stdout,
	};
}

function summarizeBackend(members: readonly WorkspaceMemberRecord[]): "jj" | "git" | "mixed" {
	let hasJj = false;
	let hasGit = false;
	for (const member of members) {
		if (member.backend === "jj") hasJj = true;
		else hasGit = true;
	}
	if (hasJj && hasGit) return "mixed";
	return hasJj ? "jj" : "git";
}

// ---------------------------------------------------------------------------
// Settlement
// ---------------------------------------------------------------------------

function memberSymlinkRelPaths(member: WorkspaceMemberRecord, symlinkedPaths: readonly string[]): string[] {
	const result: string[] = [];
	for (const linkPath of symlinkedPaths) {
		if (isWithinDirectory(member.wsRepoPath, linkPath) && linkPath !== member.wsRepoPath) {
			result.push(toPosixPath(relative(member.wsRepoPath, linkPath)));
		}
	}
	return result;
}

async function snapshotMemberResult(
	member: WorkspaceMemberRecord,
	runId: string,
	symlinkedPaths: readonly string[],
	signal?: AbortSignal,
): Promise<{ resultCommitId: string; resultRefName: string; gitDir: string }> {
	const resultRefName = `refs/herald/results/${runId}-${member.slug}`;
	return withRepoLock(member.originRepoRoot, async () => {
		const gitDir = await resolveBackingGitDir(member.originRepoRoot, member.backend, signal);
		const excludeRelPaths = memberSymlinkRelPaths(member, symlinkedPaths);
		let resultCommitId: string;

		if (member.backend === "jj") {
			const authorArgs = await jjAuthorArgs(member.originRepoRoot, signal);
			const autoTrackArgs = jjAutoTrackArgs(excludeRelPaths);
			if (excludeRelPaths.length > 0) {
				// Untrack any symlinkDirs entry in case the worker ran plain `jj status`.
				await runCommand(
					"jj",
					[
						"-R",
						member.wsRepoPath,
						...authorArgs,
						...autoTrackArgs,
						"file",
						"untrack",
						...excludeRelPaths.map((rel) => `root:${JSON.stringify(rel)}`),
					],
					{ cwd: member.wsRepoPath, signal },
				);
			}
			await execCommand("jj", ["-R", member.wsRepoPath, ...authorArgs, ...autoTrackArgs, "status", "--no-pager"], {
				cwd: member.wsRepoPath,
				signal,
			});
			const revRes = await execCommand(
				"jj",
				["-R", member.originRepoRoot, "log", "--no-graph", "-r", `${member.workspaceName}@`, "-T", "commit_id"],
				{ cwd: member.originRepoRoot, signal },
			);
			resultCommitId = revRes.stdout.trim();
			await ensureGitObjectExists(member.originRepoRoot, gitDir, resultCommitId, signal);
		} else {
			const resultTree = await captureGitWorkingTreeOid(member.wsRepoPath, signal, excludeRelPaths);
			const commitRes = await execCommand(
				"git",
				["--git-dir", gitDir, "commit-tree", resultTree, "-p", member.baseCommitId, "-m", "herald-result"],
				{ signal },
			);
			resultCommitId = commitRes.stdout.trim();
		}

		await execCommand("git", ["--git-dir", gitDir, "update-ref", resultRefName, resultCommitId], { signal });
		return { resultCommitId, resultRefName, gitDir };
	});
}

/**
 * Mark a resumed "ready" workspace back to "active" before launching a new run so stale
 * results from the previous run cannot be mistaken for the new run's state on crash or unconfirmed exit.
 */
export async function markAgentWorkspaceActive(agentDir: string): Promise<void> {
	const record = await readWorkspaceRecord(agentDir);
	if (!record || (record.state !== "ready" && record.state !== "active")) return;
	record.state = "active";
	record.latestReport = undefined;
	record.latestPatchPath = undefined;
	record.settledLooseChanges = undefined;
	for (const member of record.members) {
		member.resultCommitId = undefined;
		member.changedFiles = undefined;
		member.additions = undefined;
		member.deletions = undefined;
	}
	await saveWorkspaceRecord(agentDir, record);
}

async function looseFileDiff(
	before: string,
	after: string,
	relPath: string,
	status: SettledLooseChange["status"],
	signal?: AbortSignal,
) {
	const diff = async (flags: string[]) => {
		const args = ["diff", "--no-index", ...flags, "--", before, after];
		const result = await runCommandBuffer("git", args, { signal });
		if (result.exitCode !== 1 || !result.stdout.length)
			throw formatCommandError("git", args, result, "Expected a loose-file diff");
		return result.stdout;
	};
	const [raw, stats] = await Promise.all([diff(patchArgs()), diff([...DIFF_FLAGS, "--numstat"])]);
	const [added, deleted] = stats.toString().split("\t");
	const patch = normalizeLoosePatchBuffer(raw, relPath, status);
	return { file: { path: relPath, status, additions: Number(added) || 0, deletions: Number(deleted) || 0 }, patch };
}

async function looseDiff(
	agentDir: string,
	record: AgentWorkspaceRecord,
	signal?: AbortSignal,
	filters?: readonly string[],
	runDir?: string,
) {
	const excluded = new Set(record.excludedRepoRelPaths ?? record.members.map((member) => member.relPath));
	const files = await scanLooseFiles(record.wsRoot, excluded);

	const base = new Map(record.looseFiles.map((file) => [file.relPath, file.baseSha256]));
	const changes: Array<{ file: WorkspaceFileChange; patch: Buffer; snapshot: SettledLooseChange }> = [];
	for (const relPath of new Set([...base.keys(), ...files])) {
		if (filters && !matchesFilterPaths(relPath, filters)) continue;
		const wsFile = join(record.wsRoot, relPath);
		const current = await readRegularLooseFile(wsFile, MAX_COPY_FILE_BYTES);
		if (current.kind === "invalid") throw new Error(`Cannot snapshot ${relPath}: ${current.reason}.`);
		const baseSha256 = base.get(relPath);
		const resultSha256 = current.kind === "file" ? current.sha256 : undefined;
		if (baseSha256 === resultSha256) continue;

		const status = current.kind === "missing" ? "deleted" : baseSha256 ? "modified" : "added";
		let before = "/dev/null";
		if (baseSha256) {
			before = join(agentDir, "loose-base", relPath);
			if (!(await pathExists(before))) before = join(record.originRoot, relPath);
			if ((await sha256File(before)) !== baseSha256)
				throw new Error(`Missing or changed original snapshot for ${relPath}.`);
		}
		const snapshotPath =
			runDir && current.kind === "file" ? await writeLooseBlob(runDir, current.sha256, current.bytes) : undefined;
		const after = current.kind === "missing" ? "/dev/null" : (snapshotPath ?? wsFile);
		const { file, patch } = await looseFileDiff(before, after, relPath, status, signal);
		changes.push({
			file,
			patch,
			snapshot: { relPath, status, baseSha256, resultSha256, snapshotPath, patchBytes: patch.length },
		});
	}
	return changes;
}

export async function settleAgentWorkspace(
	agentDir: string,
	runDir: string,
	options?: { runId?: string; signal?: AbortSignal },
): Promise<WorkspaceReport | undefined> {
	const record = await readWorkspaceRecord(agentDir);
	if (!record) return undefined;
	if (record.state === "applied" || record.state === "discarded" || record.state === "empty") {
		return record.latestReport;
	}

	const runId = options?.runId ?? basename(runDir);
	const signal = options?.signal;
	const loose = record.kind === "multi-repo" ? await looseDiff(agentDir, record, signal, undefined, runDir) : [];
	const allChangedFiles: WorkspaceFileChange[] = [];
	let totalAdditions = 0;
	let totalDeletions = 0;
	const patchChunks: Buffer[] = [];

	for (const member of record.members) {
		if (!(await pathExists(member.wsRepoPath, { directory: true }))) continue;

		const { resultCommitId, resultRefName, gitDir } = await snapshotMemberResult(
			member,
			runId,
			record.symlinkedPaths,
			signal,
		);
		member.resultCommitId = resultCommitId;
		member.resultRefName = resultRefName;
		const refs = new Set(member.resultRefNames ?? []);
		refs.add(resultRefName);
		member.resultRefNames = [...refs];

		const prefix = record.kind === "multi-repo" ? `${member.relPath}/` : "";
		const diff = await computeMemberDiff(gitDir, member.baseCommitId, resultCommitId, prefix, signal);
		member.changedFiles = diff.changedFiles;
		member.additions = diff.additions;
		member.deletions = diff.deletions;

		allChangedFiles.push(...diff.changedFiles);
		totalAdditions += diff.additions;
		totalDeletions += diff.deletions;
		if (diff.patch.length > 0) patchChunks.push(diff.patch);
	}

	if (record.kind === "multi-repo") {
		record.settledLooseChanges = loose.map((change) => change.snapshot);
		for (const { file, patch } of loose) {
			allChangedFiles.push(file);
			totalAdditions += file.additions;
			totalDeletions += file.deletions;
			patchChunks.push(patch);
		}
	}

	const backend = summarizeBackend(record.members);

	if (allChangedFiles.length === 0) {
		await disposeCheckouts(agentDir, record, signal);
		const report: WorkspaceReport = {
			kind: record.kind,
			backend,
			state: "empty",
			path: record.wsRoot,
			changedFiles: [],
			additions: 0,
			deletions: 0,
			...(record.autoInitializedJj?.length ? { autoInitializedJj: record.autoInitializedJj } : {}),
		};
		record.state = "empty";
		record.latestReport = report;
		await saveWorkspaceRecord(agentDir, record);
		return report;
	}

	await mkdir(runDir, { recursive: true });
	const patchPath = join(runDir, "changes.patch");
	await writeFile(patchPath, Buffer.concat(patchChunks));

	const report: WorkspaceReport = {
		kind: record.kind,
		backend,
		state: "ready",
		path: record.wsRoot,
		changedFiles: allChangedFiles,
		additions: totalAdditions,
		deletions: totalDeletions,
		patchPath,
		...(record.autoInitializedJj?.length ? { autoInitializedJj: record.autoInitializedJj } : {}),
	};
	record.state = "ready";
	record.latestPatchPath = patchPath;
	record.latestReport = report;
	await saveWorkspaceRecord(agentDir, record);
	return report;
}

// ---------------------------------------------------------------------------
// Read diff
// ---------------------------------------------------------------------------

function formatDiffHeader(report?: WorkspaceReport): string {
	if (!report) return "";
	const fileCount = report.changedFiles.length;
	const lines = [
		`# Workspace (${report.kind}, ${report.backend}, ${report.state}): ${fileCount} file${fileCount === 1 ? "" : "s"} changed, +${report.additions} -${report.deletions}`,
	];
	for (const change of report.changedFiles) {
		lines.push(
			`#   ${change.status[0]?.toUpperCase() ?? "M"} ${change.path} (+${change.additions} -${change.deletions})`,
		);
	}
	return `${lines.join("\n")}\n\n`;
}

function normalizeFilterPath(raw: string): string {
	const trimmed = toPosixPath(raw).trim();
	if (trimmed === "." || trimmed === "./") return ".";
	return trimmed.replace(/^\.\//, "").replace(/\/+$/, "");
}

function matchesFilterPaths(relPath: string, filterPaths: readonly string[]): boolean {
	return filterPaths.some((req) => req === "." || relPath === req || relPath.startsWith(`${req}/`));
}

function archivedLoosePatches(patch: Buffer, record: AgentWorkspaceRecord, filters: readonly string[]): string[] {
	const changes = record.settledLooseChanges;
	if (!changes) {
		const needsLooseDiff = record.latestReport?.changedFiles.some(
			({ path }) =>
				matchesFilterPaths(path, filters) && !record.members.some((member) => path.startsWith(`${member.relPath}/`)),
		);
		if (needsLooseDiff) throw new Error("No frozen loose-file index. Inspect the full archived patch.");
		return [];
	}
	const chunks: string[] = [];
	let offset = patch.length;
	for (const change of changes.toReversed()) {
		const end = offset;
		offset -= change.patchBytes;
		if (!Number.isSafeInteger(offset) || offset < 0 || offset >= end)
			throw new Error("Invalid loose-file patch index.");
		if (matchesFilterPaths(change.relPath, filters)) chunks.push(patch.toString("utf8", offset, end));
	}
	return chunks.reverse();
}

export async function readAgentWorkspaceDiff(
	agentDir: string,
	options?: { paths?: string[]; signal?: AbortSignal },
): Promise<string> {
	const record = await readWorkspaceRecord(agentDir);
	if (!record) {
		throw new Error("No workspace record found for this agent.");
	}

	const signal = options?.signal;
	const requestedPaths = options?.paths?.map((p) => normalizeFilterPath(p)).filter(Boolean);

	if (requestedPaths && requestedPaths.length > 0) {
		const chunks: string[] = [];
		for (const member of record.members) {
			const memberPaths =
				record.kind === "single-repo"
					? requestedPaths
					: requestedPaths
							.filter((p) => p === "." || p === member.relPath || p.startsWith(`${member.relPath}/`))
							.map((p) => (p === "." || p === member.relPath ? "." : p.slice(member.relPath.length + 1)));
			if (memberPaths.length === 0) continue;

			const gitDir = await resolveBackingGitDir(member.originRepoRoot, member.backend, signal);
			let targetOid = member.resultCommitId;
			if (!targetOid && record.state === "active" && (await pathExists(member.wsRepoPath, { directory: true }))) {
				const excludeRelPaths = memberSymlinkRelPaths(member, record.symlinkedPaths);
				if (member.backend === "jj") {
					const authorArgs = await jjAuthorArgs(member.originRepoRoot, signal);
					const autoTrackArgs = jjAutoTrackArgs(excludeRelPaths);
					await execCommand("jj", ["-R", member.wsRepoPath, ...authorArgs, ...autoTrackArgs, "status", "--no-pager"], {
						cwd: member.wsRepoPath,
						signal,
					});
					const revRes = await execCommand(
						"jj",
						["-R", member.originRepoRoot, "log", "--no-graph", "-r", `${member.workspaceName}@`, "-T", "commit_id"],
						{ cwd: member.originRepoRoot, signal },
					);
					targetOid = revRes.stdout.trim();
					await ensureGitObjectExists(member.originRepoRoot, gitDir, targetOid, signal);
				} else {
					targetOid = await captureGitWorkingTreeOid(member.wsRepoPath, signal, excludeRelPaths);
				}
			}
			if (!targetOid) continue;
			const prefix = record.kind === "multi-repo" ? `${member.relPath}/` : "";
			const diffRes = await runCommand(
				"git",
				["--git-dir", gitDir, "diff", ...patchArgs(prefix), member.baseCommitId, targetOid, "--", ...memberPaths],
				{ signal },
			);
			if (diffRes.exitCode === 0 && diffRes.stdout) {
				chunks.push(diffRes.stdout);
			}
		}
		if (record.kind === "multi-repo") {
			if (record.state !== "active" && record.latestPatchPath) {
				chunks.push(...archivedLoosePatches(await readFile(record.latestPatchPath), record, requestedPaths));
			} else if (record.state === "active") {
				for (const { patch } of await looseDiff(agentDir, record, signal, requestedPaths))
					chunks.push(patch.toString());
			}
		}
		return `${formatDiffHeader(record.latestReport)}${chunks.join("")}`;
	}

	if (record.state !== "active" && record.latestPatchPath) {
		const archived = await readOptional(record.latestPatchPath);
		if (archived !== undefined) {
			return `${formatDiffHeader(record.latestReport)}${archived}`;
		}
	}

	if (record.state === "active") {
		const chunks: string[] = [];
		for (const member of record.members) {
			if (!(await pathExists(member.wsRepoPath, { directory: true }))) continue;
			const gitDir = await resolveBackingGitDir(member.originRepoRoot, member.backend, signal);
			const excludeRelPaths = memberSymlinkRelPaths(member, record.symlinkedPaths);
			let targetOid: string;
			if (member.backend === "jj") {
				const authorArgs = await jjAuthorArgs(member.originRepoRoot, signal);
				const autoTrackArgs = jjAutoTrackArgs(excludeRelPaths);
				await execCommand("jj", ["-R", member.wsRepoPath, ...authorArgs, ...autoTrackArgs, "status", "--no-pager"], {
					cwd: member.wsRepoPath,
					signal,
				});
				const revRes = await execCommand(
					"jj",
					["-R", member.originRepoRoot, "log", "--no-graph", "-r", `${member.workspaceName}@`, "-T", "commit_id"],
					{ cwd: member.originRepoRoot, signal },
				);
				targetOid = revRes.stdout.trim();
				await ensureGitObjectExists(member.originRepoRoot, gitDir, targetOid, signal);
			} else {
				targetOid = await captureGitWorkingTreeOid(member.wsRepoPath, signal, excludeRelPaths);
			}
			const prefix = record.kind === "multi-repo" ? `${member.relPath}/` : "";
			const diffRes = await runCommand(
				"git",
				["--git-dir", gitDir, "diff", ...patchArgs(prefix), member.baseCommitId, targetOid],
				{ signal },
			);
			if (diffRes.exitCode === 0 && diffRes.stdout) {
				chunks.push(diffRes.stdout);
			}
		}
		if (record.kind === "multi-repo") {
			for (const { patch } of await looseDiff(agentDir, record, signal)) chunks.push(patch.toString());
		}
		return chunks.join("");
	}

	return formatDiffHeader(record.latestReport);
}

// ---------------------------------------------------------------------------
// Two-phase atomic apply
// ---------------------------------------------------------------------------

function parseMergeTreeConflicts(stdout: string): string[] {
	const lines = stdout.split(/\r?\n/);
	const conflicts: string[] = [];
	// Line 0 is the resulting tree OID; lines until the first empty line are conflicting paths.
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i]?.trim() ?? "";
		if (!line) break;
		conflicts.push(line);
	}
	return conflicts;
}

interface ApplyOptions {
	beforeWrite?: (origin: string, files: readonly WorkspaceFileChange[]) => void;
	keepWorkspace?: boolean;
	signal?: AbortSignal;
	dryRun?: boolean;
	paths?: string[];
	hunks?: number[];
}

function applySelection({ paths, hunks, dryRun }: ApplyOptions) {
	if (dryRun !== undefined && typeof dryRun !== "boolean") throw new Error("dryRun must be a boolean.");
	if (paths === undefined && hunks === undefined) return;
	if (!Array.isArray(paths) || !paths.length || new Set(paths).size !== paths.length) {
		throw new Error("Select one or more distinct changed file paths.");
	}
	for (const path of paths) {
		if (!isSafeRepoPath(path) || !path.trim() || /[\r\n]/.test(path)) {
			throw new Error(`Unsafe file selection: ${path}. Use exact workspace-relative paths.`);
		}
	}
	if (
		hunks !== undefined &&
		(paths.length !== 1 ||
			!Array.isArray(hunks) ||
			!hunks.length ||
			new Set(hunks).size !== hunks.length ||
			hunks.some((n) => !Number.isSafeInteger(n) || n < 1))
	) {
		throw new Error("Select distinct 1-based hunk numbers for exactly one file.");
	}
	return { paths: new Set(paths), missing: new Set(paths), hunks: hunks && new Set(hunks) };
}

function selectTextHunks(patch: Buffer, hunks: Set<number>): string {
	const [header, ...parts] = patch.toString().split(/(?<=\n)(?=@@ )/);
	if (
		!isUtf8(patch) ||
		patch.includes(0) ||
		!/^index [a-f0-9]+\.\.[a-f0-9]+ 100(?:644|755)$/m.test(header) ||
		!parts.length ||
		patch.includes("\ndiff --git ")
	) {
		throw new Error("Hunk selection requires one modified regular UTF-8 text file without mode changes.");
	}
	for (const n of hunks) if (n > parts.length) throw new Error(`Hunk ${n} not found in the frozen patch.`);
	let skipped = 0;
	let selected = header;
	for (const [i, part] of parts.entries()) {
		const headerMatch = /^(@@ -\d+(?:,(\d+))? \+)(\d+)(?:,(\d+))? @@/.exec(part);
		if (!headerMatch) throw new Error("Unsupported hunk header.");
		const [, prefix, oldCount = "1", start, newCount = "1"] = headerMatch;
		// Git uses the new-side line number to locate context. Undo line shifts from skipped hunks.
		if (hunks.has(i + 1)) selected += prefix + (Number(start) - skipped) + part.slice(prefix.length + start.length);
		else skipped += Number(newCount) - Number(oldCount);
	}
	return selected;
}

async function temporaryCommit(gitDir: string, tree: string, parent: string, signal?: AbortSignal) {
	// Git 2.42..2.44 merge-tree needs a commit, not a tree. A jj store need not have Git identity configured.
	const result = await execCommand(
		"git",
		[
			"--git-dir",
			gitDir,
			"-c",
			"user.name=Herald",
			"-c",
			"user.email=herald@localhost",
			"commit-tree",
			tree,
			"-p",
			parent,
			"-m",
			"herald-preflight",
		],
		{ signal },
	);
	return result.stdout.trim();
}

async function selectedResultCommit(
	member: WorkspaceMemberRecord & { resultCommitId: string },
	gitDir: string,
	prefix: string,
	selection: NonNullable<ReturnType<typeof applySelection>>,
	signal?: AbortSignal,
) {
	const git = ["--git-dir", gitDir, "--literal-pathspecs"];
	const revisions = [member.baseCommitId, member.resultCommitId];
	const { stdout } = await execCommand("git", [...git, "diff", ...DIFF_FLAGS, "--name-status", "-z", ...revisions], {
		signal,
	});
	const paths: string[] = [];
	for (const { path, oldPath } of parseNameStatusZ(stdout)) {
		const picked = selection.paths.has(prefix + path);
		if (oldPath && picked !== selection.paths.has(prefix + oldPath)) {
			throw new Error(`Select both paths of the rename: ${prefix}${oldPath} and ${prefix}${path}.`);
		}
		if (!picked) continue;
		paths.push(path);
		if (oldPath) paths.push(oldPath);
	}
	if (!paths.length) return;
	for (const path of paths) selection.missing.delete(prefix + path);
	const patch = await execCommandBuffer("git", [...git, "diff", ...patchArgs(), ...revisions, "--", ...paths], {
		signal,
	});
	const input = selection.hunks ? selectTextHunks(patch.stdout, selection.hunks) : patch.stdout;
	return indexedCommit(gitDir, member.baseCommitId, ["apply", "--cached", "-p1", "--whitespace=nowarn"], {
		input,
		signal,
	});
}

async function indexedCommit(gitDir: string, base: string, args: string[], options: CommandOptions) {
	const { signal } = options;
	const git = ["--git-dir", gitDir];
	const temp = await mkdtemp(join(tmpdir(), "herald-pick-"));
	const env = { GIT_INDEX_FILE: join(temp, "index") };
	try {
		await execCommand("git", [...git, "read-tree", base], { env, signal });
		await execCommand("git", [...git, ...args], { ...options, env });
		const tree = await execCommand("git", [...git, "write-tree"], { env, signal });
		return await temporaryCommit(gitDir, tree.stdout.trim(), base, signal);
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}

export async function applyAgentWorkspace(
	agentDir: string,
	options: ApplyOptions = {},
): Promise<WorkspaceReport & { previewDiff?: string }> {
	const selection = applySelection(options);
	const { signal, dryRun } = options;
	const record = await readWorkspaceRecord(agentDir);
	if (!record) {
		throw new Error("No workspace record found for this agent.");
	}
	if (record.state !== "ready") {
		throw new Error(`Cannot apply workspace in state "${record.state}". Expected "ready".`);
	}

	const dirtyMembers = record.members.filter((member): member is WorkspaceMemberRecord & { resultCommitId: string } =>
		Boolean(member.resultCommitId && member.changedFiles && member.changedFiles.length > 0),
	);

	// Serialize BOTH Phase 1 (preflight) and Phase 2 (apply) across all target repos in sorted order
	// to eliminate TOCTOU races between concurrent applies.
	const lockRoots = [
		...dirtyMembers.map((member) => member.originRepoRoot),
		...(record.kind === "multi-repo" ? [record.originRoot] : []),
	];

	const netFiles: WorkspaceFileChange[] = [];
	const preview: Buffer[] = [];
	await withRepoLocks(lockRoots, async () => {
		// Phase 1: Zero-side-effect preflight across ALL dirty members and loose files.
		const conflicts: string[] = [];
		const memberPlans: Array<{
			member: WorkspaceMemberRecord & { resultCommitId: string };
			patch: Buffer;
		}> = [];

		for (const member of dirtyMembers) {
			const prefix = record.kind === "multi-repo" ? `${member.relPath}/` : "";
			if (selection && ![...selection.paths].some((path) => path.startsWith(prefix))) continue;
			const gitDir = await resolveBackingGitDir(member.originRepoRoot, member.backend, signal);
			const resultCommit = selection
				? await selectedResultCommit(member, gitDir, prefix, selection, signal)
				: member.resultCommitId;
			if (!resultCommit) continue;
			await assertNoMidOperationGitState(member.originRepoRoot, signal);
			let currentMainCommit: string;
			if (member.backend === "jj") {
				// `jj status` snapshots @ and can export the colocated Git index even on dry-run.
				const atRes = await execCommand(
					"jj",
					["-R", member.originRepoRoot, "--ignore-working-copy", "log", "--no-graph", "-r", "@", "-T", "commit_id"],
					{ cwd: member.originRepoRoot, signal },
				);
				currentMainCommit = await indexedCommit(
					gitDir,
					atRes.stdout.trim(),
					["--work-tree", member.originRepoRoot, "add", "-A", "--", ".", ":(exclude).jj"],
					{ cwd: member.originRepoRoot, signal },
				);
			} else {
				const currentMainTree = await captureGitWorkingTreeOid(member.originRepoRoot, signal);
				currentMainCommit = await temporaryCommit(gitDir, currentMainTree, member.baseCommitId, signal);
			}

			const mergeRes = await runCommand(
				"git",
				[
					"--git-dir",
					gitDir,
					"merge-tree",
					"--write-tree",
					"--name-only",
					`--merge-base=${member.baseCommitId}`,
					currentMainCommit,
					resultCommit,
				],
				{ signal },
			);

			if (mergeRes.exitCode !== 0) {
				const rawConflicts = parseMergeTreeConflicts(mergeRes.stdout);
				if (rawConflicts.length > 0) {
					for (const conflictPath of rawConflicts) {
						conflicts.push(`${prefix}${conflictPath}`);
					}
				} else {
					conflicts.push(member.relPath === "." ? "(unknown conflict)" : member.relPath);
				}
				continue;
			}

			const mergedTree = mergeRes.stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
			if (!mergedTree) {
				throw new Error(`git merge-tree returned empty tree OID for ${member.originRepoRoot}.`);
			}

			const diff = await computeMemberDiff(gitDir, currentMainCommit, mergedTree, prefix, signal, selection?.paths);
			if (!diff.patch.length) continue;
			netFiles.push(...diff.changedFiles);
			if (dryRun) preview.push(diff.patch);
			const patch = prefix
				? (
						await execCommandBuffer(
							"git",
							["--git-dir", gitDir, "diff", ...patchArgs(), currentMainCommit, mergedTree],
							{ signal },
						)
					).stdout
				: diff.patch;
			const checkRes = await runCommand("git", ["apply", "-p1", "--check", "--whitespace=nowarn"], {
				cwd: member.originRepoRoot,
				input: patch,
				signal,
			});
			if (checkRes.exitCode !== 0) {
				const detail = (checkRes.stderr || checkRes.stdout).trim() || "git apply --check failed";
				conflicts.push(prefix ? `${member.relPath}: ${detail}` : detail);
				continue;
			}
			memberPlans.push({ member, patch });
		}

		const loosePlans: Array<
			| { change: SettledLooseChange; action: "write"; originFile: string; content: Buffer }
			| { change: SettledLooseChange; action: "delete"; originFile: string }
		> = [];
		if (record.kind === "multi-repo") {
			if (!Array.isArray(record.settledLooseChanges)) {
				throw new Error(
					"No frozen loose files in this legacy workspace. Resume the agent and review the new patch, or copy out your work before discarding it.",
				);
			}

			const originRoot = resolve(record.originRoot);
			for (const change of record.settledLooseChanges) {
				if (selection && !selection.paths.has(change.relPath)) continue;
				if (selection?.hunks) throw new Error("Hunk selection is not supported for loose files.");
				selection?.missing.delete(change.relPath);
				const originFile = resolve(originRoot, change.relPath);
				if (!isWithinDirectory(originRoot, originFile) || originFile === originRoot) {
					throw new Error(`Settled loose file path "${change.relPath}" escapes workspace root.`);
				}

				for (let parent = dirname(originFile); parent !== originRoot; parent = dirname(parent)) {
					if ((await pathEntryExists(parent)) && !(await lstat(parent)).isDirectory()) {
						throw new Error(`Unsafe loose-file parent for ${change.relPath}.`);
					}
				}
				const originState = await inspectOriginLooseFile(originFile);
				if (originState.kind === "non-regular") {
					conflicts.push(change.relPath);
					continue;
				}
				const currentMainHash = originState.kind === "file" ? originState.sha256 : undefined;

				if (change.status === "deleted") {
					if (!change.baseSha256) {
						throw new Error(`Invalid frozen loose-file metadata for deleted path "${change.relPath}".`);
					}
					if (currentMainHash === undefined) continue;
					if (currentMainHash !== change.baseSha256) {
						conflicts.push(change.relPath);
						continue;
					}
					loosePlans.push({ change, action: "delete", originFile });
					continue;
				}

				if (!change.resultSha256 || !change.snapshotPath || (change.status === "modified" && !change.baseSha256)) {
					throw new Error(`Invalid frozen loose-file metadata for "${change.relPath}".`);
				}

				const snapshot = await readRegularLooseFile(change.snapshotPath, MAX_COPY_FILE_BYTES);
				if (snapshot.kind !== "file" || snapshot.sha256 !== change.resultSha256) {
					throw new Error(
						`Frozen loose-file snapshot for "${change.relPath}" is missing or corrupted. Refusing to apply.`,
					);
				}

				if (currentMainHash === change.resultSha256) continue;
				if (currentMainHash !== (change.status === "modified" ? change.baseSha256 : undefined)) {
					conflicts.push(change.relPath);
					continue;
				}

				loosePlans.push({ change, action: "write", originFile, content: snapshot.bytes });
			}
		}

		if (selection?.missing.size) throw new Error(`No frozen change for: ${[...selection.missing].join(", ")}.`);
		if (conflicts.length > 0) {
			throw new Error(`Cannot apply workspace cleanly due to conflicts in: ${conflicts.join(", ")}`);
		}

		for (const { change, originFile } of loosePlans) {
			const { file, patch } = await looseFileDiff(
				change.status === "added" ? "/dev/null" : originFile,
				change.snapshotPath ?? "/dev/null",
				change.relPath,
				change.status,
				signal,
			);
			netFiles.push(file);
			if (dryRun) preview.push(patch);
		}
		if (dryRun) return;

		if (netFiles.length) options.beforeWrite?.(record.originRoot, netFiles);

		// Phase 2: Commit merged changes to originRoot using pre-checked raw Buffer patches.
		for (const plan of memberPlans) {
			await execCommand("git", ["apply", "-p1", "--whitespace=nowarn"], {
				cwd: plan.member.originRepoRoot,
				input: plan.patch,
				signal,
			});
			if (plan.member.backend === "jj") {
				const authorArgs = await jjAuthorArgs(plan.member.originRepoRoot, signal);
				await execCommand("jj", ["-R", plan.member.originRepoRoot, ...authorArgs, "status", "--no-pager"], {
					cwd: plan.member.originRepoRoot,
					signal,
				});
			}
		}

		for (const loosePlan of loosePlans) {
			if (loosePlan.action === "delete") {
				await tryUnlink(loosePlan.originFile);
			} else {
				await mkdir(dirname(loosePlan.originFile), { recursive: true });
				await writeFile(loosePlan.originFile, loosePlan.content);
			}
		}
	});

	const netChanges: WorkspaceReport = {
		kind: record.kind,
		backend: summarizeBackend(record.members),
		state: dryRun || selection ? "ready" : "applied",
		path: record.wsRoot,
		changedFiles: netFiles,
		additions: netFiles.reduce((sum, file) => sum + file.additions, 0),
		deletions: netFiles.reduce((sum, file) => sum + file.deletions, 0),
		...(record.autoInitializedJj?.length ? { autoInitializedJj: record.autoInitializedJj } : {}),
	};

	if (dryRun) return { ...netChanges, previewDiff: Buffer.concat(preview).toString() };
	if (selection) return netChanges;
	if (!options.keepWorkspace) await disposeCheckouts(agentDir, record, signal);
	if (record.latestPatchPath) netChanges.patchPath = record.latestPatchPath;
	record.state = "applied";
	record.latestReport = { ...(record.latestReport ?? netChanges), state: "applied" };
	await saveWorkspaceRecord(agentDir, record);
	return netChanges;
}

// ---------------------------------------------------------------------------
// Symlink-safe discard & checkout disposal
// ---------------------------------------------------------------------------

async function disposeCheckouts(agentDir: string, record: AgentWorkspaceRecord, signal?: AbortSignal): Promise<void> {
	// Always unlink recorded symlinks first so recursive removal never follows or deletes targets.
	for (const linkPath of record.symlinkedPaths) {
		const info = await lstat(linkPath).catch(() => undefined);
		if (info?.isSymbolicLink()) {
			await tryUnlink(linkPath);
		}
	}

	for (const member of record.members) {
		await withRepoLock(member.originRepoRoot, async () => {
			const gitDir = await resolveBackingGitDir(member.originRepoRoot, member.backend, signal).catch(() => undefined);

			if (member.backend === "jj") {
				const authorArgs = await jjAuthorArgs(member.originRepoRoot, signal);
				// Capture the workspace's live @ commit BEFORE forgetting it so active/cancelled runs leave no stray commits.
				let liveWorkspaceCommitId: string | undefined;
				if (member.workspaceName) {
					const liveRes = await runCommand(
						"jj",
						["-R", member.originRepoRoot, "log", "--no-graph", "-r", `${member.workspaceName}@`, "-T", "commit_id"],
						{ cwd: member.originRepoRoot, signal },
					);
					if (liveRes.exitCode === 0 && liveRes.stdout.trim()) {
						liveWorkspaceCommitId = liveRes.stdout.trim();
					}
					await runCommand(
						"jj",
						["-R", member.originRepoRoot, ...authorArgs, "workspace", "forget", member.workspaceName],
						{ cwd: member.originRepoRoot, signal },
					);
				}
				await rm(member.wsRepoPath, { recursive: true, force: true }).catch(() => {});
				if (await pathEntryExists(join(member.originRepoRoot, ".git"))) {
					await runCommand("git", ["-C", member.originRepoRoot, "worktree", "prune"], { signal });
				}

				// Best-effort abandon disposable workspace commits without disturbing sibling agents sharing baseCommitId.
				const toAbandon = new Set<string>();
				if (liveWorkspaceCommitId && liveWorkspaceCommitId !== member.baseCommitId) {
					toAbandon.add(liveWorkspaceCommitId);
				}
				if (member.resultCommitId && member.resultCommitId !== member.baseCommitId) {
					toAbandon.add(member.resultCommitId);
				}
				for (const commitId of toAbandon) {
					await runCommand("jj", ["-R", member.originRepoRoot, ...authorArgs, "abandon", commitId], {
						cwd: member.originRepoRoot,
						signal,
					});
				}
				const remainingChildren = await runCommand(
					"jj",
					[
						"-R",
						member.originRepoRoot,
						"log",
						"--no-graph",
						"-r",
						`children(${member.baseCommitId})`,
						"-T",
						"commit_id",
					],
					{ cwd: member.originRepoRoot, signal },
				);
				if (remainingChildren.exitCode === 0 && !remainingChildren.stdout.trim()) {
					await runCommand("jj", ["-R", member.originRepoRoot, ...authorArgs, "abandon", member.baseCommitId], {
						cwd: member.originRepoRoot,
						signal,
					});
				}
			} else {
				const removeRes = await runCommand(
					"git",
					["-C", member.originRepoRoot, "worktree", "remove", "--force", member.wsRepoPath],
					{ signal },
				);
				if (removeRes.exitCode !== 0) {
					await rm(member.wsRepoPath, { recursive: true, force: true }).catch(() => {});
					await runCommand("git", ["-C", member.originRepoRoot, "worktree", "prune"], { signal });
				}
			}

			if (gitDir) {
				const refsToDelete = new Set<string>();
				if (member.baseRefName) refsToDelete.add(member.baseRefName);
				if (member.resultRefName) refsToDelete.add(member.resultRefName);
				for (const ref of member.resultRefNames ?? []) refsToDelete.add(ref);
				for (const ref of refsToDelete) {
					await runCommand("git", ["--git-dir", gitDir, "update-ref", "-d", ref], { signal });
				}
			}
		});
	}

	if (record.kind === "multi-repo") await rm(join(agentDir, "loose-base"), { recursive: true, force: true });
	await rm(record.wsRoot, { recursive: true, force: true }).catch(() => {});
}

export async function discardAgentWorkspace(agentDir: string, options?: { signal?: AbortSignal }): Promise<void> {
	const record = await readWorkspaceRecord(agentDir);
	if (!record) return;

	await disposeCheckouts(agentDir, record, options?.signal);

	record.state = "discarded";
	if (record.latestReport) {
		record.latestReport = { ...record.latestReport, state: "discarded" };
	}
	await saveWorkspaceRecord(agentDir, record);
}
