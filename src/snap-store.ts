import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmod,
	copyFile,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import {
	algoForOid,
	buildPackFromFiles,
	buildTreesFromFiles,
	type CasObject,
	type HashAlgo,
	hashGitObject,
	materializeMemoryTree,
	OID,
	parseRevisionPack,
	type TreeEntry,
} from "./git-cas.ts";
import {
	errorMessage,
	ignoreNotFound,
	isPlainRecord,
	isRegularFileWithinSize,
	isWithinDirectory,
	pathExists,
	readJson,
	tryUnlink,
	writeJsonAtomic,
} from "./io.ts";
import { isSafeRepoPath, validateSnapshotPath } from "./safe-path.ts";
import {
	isSnapId,
	type SnapId,
	type SnapManifestV1,
	type SnapMemberRecord,
	type TargetStamp,
	type WorkspaceFileChange,
	type WorktreeConfig,
} from "./types.ts";
import { discardAgentWorkspace, readWorkspaceRecord, withRepoLock } from "./worktree.ts";

export { sourceRevision } from "./checks.ts";

const execFileAsync = promisify(execFile);

const MAX_GIT_BUFFER = 64 * 1024 * 1024;
const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const DEFAULT_SETUP_TIMEOUT_SEC = 120;
const MAX_COPY_FILE_BYTES = 10 * 1024 * 1024;
const DEFAULT_COPY_FILES = [
	".env",
	".env.local",
	".env.development.local",
	".env.test.local",
	".npmrc",
	".dev.vars",
	"mise.local.toml",
] as const;
const LOOSE_SKIP_DIRS = new Set([".git", ".jj", "node_modules"]);
const IO_BATCH_SIZE = 32;

let tempSeq = 0;

// ---------------------------------------------------------------------------
// Subprocess helpers (shared with ephemeral.ts & deliver.ts)
// ---------------------------------------------------------------------------

export interface GitCommandOptions {
	cwd?: string;
	env?: Record<string, string | undefined>;
	input?: Buffer | string;
	signal?: AbortSignal;
	timeoutMs?: number;
	maxBuffer?: number;
}

export interface GitCommandResult {
	exitCode: number;
	stdout: Buffer;
	stderr: Buffer;
}

export function sanitizedGitEnv(extra?: Record<string, string | undefined>): Record<string, string> {
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "",
		LC_ALL: "C",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_ATTR_NOSYSTEM: "1",
		GIT_ALLOW_PROTOCOL: "",
		GIT_NO_LAZY_FETCH: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_EDITOR: "false",
	};
	if (process.env.HOME) env.HOME = process.env.HOME;
	if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
	if (extra) {
		for (const [k, v] of Object.entries(extra)) {
			if (v === undefined) delete env[k];
			else env[k] = v;
		}
	}
	return env;
}

export async function runGitBuffer(
	args: readonly string[],
	options: GitCommandOptions = {},
): Promise<GitCommandResult> {
	const fullArgs = [
		"--no-optional-locks",
		"--no-replace-objects",
		"-c",
		"core.fsmonitor=false",
		"-c",
		"core.hooksPath=/dev/null",
		...args,
	];
	try {
		const childPromise = execFileAsync("git", fullArgs, {
			cwd: options.cwd,
			env: sanitizedGitEnv(options.env),
			encoding: "buffer",
			maxBuffer: options.maxBuffer ?? MAX_GIT_BUFFER,
			timeout: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
			signal: options.signal,
			killSignal: "SIGKILL",
		});
		if (options.input !== undefined) {
			childPromise.child.stdin?.on("error", () => {});
			childPromise.child.stdin?.end(options.input);
		} else {
			childPromise.child.stdin?.end();
		}
		const { stdout, stderr } = await childPromise;
		return { exitCode: 0, stdout, stderr };
	} catch (error) {
		const err = error as NodeJS.ErrnoException & {
			code?: number | string;
			stdout?: Buffer | string;
			stderr?: Buffer | string;
		};
		if (err.name === "AbortError") throw error;
		if (typeof err.code === "number") {
			return {
				exitCode: err.code,
				stdout: Buffer.isBuffer(err.stdout) ? err.stdout : Buffer.from(err.stdout ?? ""),
				stderr: Buffer.isBuffer(err.stderr) ? err.stderr : Buffer.from(err.stderr ?? ""),
			};
		}
		throw error;
	}
}

export async function execGitBuffer(args: readonly string[], options: GitCommandOptions = {}): Promise<Buffer> {
	const res = await runGitBuffer(args, options);
	if (res.exitCode !== 0) {
		const detail = res.stderr.toString("utf8").trim() || res.stdout.toString("utf8").trim();
		throw new Error(`git ${args.slice(0, 4).join(" ")} failed (exit ${res.exitCode}): ${detail || "unknown error"}`);
	}
	return res.stdout;
}

export async function execGit(args: readonly string[], options: GitCommandOptions = {}): Promise<string> {
	return (await execGitBuffer(args, options)).toString("utf8");
}

export async function runJj(
	args: readonly string[],
	options: { cwd?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	try {
		const { stdout, stderr } = await execFileAsync("jj", [...args], {
			cwd: options.cwd,
			env: {
				...process.env,
				JJ_EDITOR: "false",
				NO_COLOR: "1",
			},
			encoding: "utf8",
			maxBuffer: MAX_GIT_BUFFER,
			timeout: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
			signal: options.signal,
			killSignal: "SIGKILL",
		});
		return { exitCode: 0, stdout, stderr };
	} catch (error) {
		const err = error as NodeJS.ErrnoException & {
			code?: number | string;
			stdout?: string;
			stderr?: string;
		};
		if (err.name === "AbortError") throw error;
		if (typeof err.code === "number") {
			return {
				exitCode: err.code,
				stdout: err.stdout ?? "",
				stderr: err.stderr ?? "",
			};
		}
		throw error;
	}
}

function toPosix(relPath: string): string {
	return sep === "/" ? relPath : relPath.split(sep).join("/");
}

async function pathEntryExists(targetPath: string): Promise<boolean> {
	return (await ignoreNotFound(lstat(targetPath), undefined)) !== undefined;
}

async function sha256FileOptional(filePath: string): Promise<string | undefined> {
	const buf = await ignoreNotFound(readFile(filePath), undefined);
	if (!buf) return undefined;
	return createHash("sha256").update(buf).digest("hex");
}

async function writeBufferAtomic(filePath: string, data: Buffer, mode = 0o600): Promise<void> {
	const tempPath = `${filePath}.${process.pid}.${++tempSeq}.tmp`;
	try {
		await writeFile(tempPath, data, { mode });
		await chmod(tempPath, mode);
		await rename(tempPath, filePath);
	} catch (error) {
		await tryUnlink(tempPath);
		throw error;
	}
}

// ---------------------------------------------------------------------------
// VCS detection & read-only origin stamp observation
// ---------------------------------------------------------------------------

export async function detectVcsKind(repoRoot: string): Promise<TargetStamp["vcs"]> {
	const [jjStat, gitStat] = await Promise.all([
		ignoreNotFound(lstat(join(repoRoot, ".jj")), undefined),
		ignoreNotFound(lstat(join(repoRoot, ".git")), undefined),
	]);
	const hasJj = Boolean(jjStat?.isDirectory());
	const hasGit = Boolean(gitStat && (gitStat.isDirectory() || gitStat.isFile()));
	if (hasJj && hasGit) return "colocated-jj";
	if (hasJj) return "jj";
	if (hasGit) return "git";
	return "loose";
}

async function resolveGitDirs(
	repoRoot: string,
	signal?: AbortSignal,
): Promise<{
	gitDir: string;
	gitCommonDir: string;
	hashAlgo: HashAlgo;
	head?: string;
	branch: string;
}> {
	// Fast zero-spawn path: inspect .git, commondir, HEAD, ref file, and config directly.
	const dotGit = join(repoRoot, ".git");
	const dotStat = await ignoreNotFound(lstat(dotGit), undefined);
	let gitDir: string | undefined;
	let gitCommonDir: string | undefined;
	if (dotStat?.isDirectory()) {
		gitDir = await realpath(dotGit);
		gitCommonDir = gitDir;
	} else if (dotStat?.isFile()) {
		const pointer = (await readFile(dotGit, "utf8")).trim();
		if (pointer.startsWith("gitdir:")) {
			const rawDir = pointer.slice("gitdir:".length).trim();
			gitDir = await realpath(resolve(repoRoot, rawDir));
			const commonRaw = await ignoreNotFound(readFile(join(gitDir, "commondir"), "utf8"), undefined);
			gitCommonDir = commonRaw ? await realpath(resolve(gitDir, commonRaw.trim())) : gitDir;
		}
	}

	if (gitDir && gitCommonDir) {
		const [headRaw, configRaw] = await Promise.all([
			ignoreNotFound(readFile(join(gitDir, "HEAD"), "utf8"), undefined),
			ignoreNotFound(readFile(join(gitCommonDir, "config"), "utf8"), ""),
		]);
		if (headRaw !== undefined) {
			const hashAlgo: HashAlgo = /objectformat\s*=\s*sha256/i.test(configRaw) ? "sha256" : "sha1";
			const trimmedHead = headRaw.trim();
			if (OID.test(trimmedHead)) {
				return { gitDir, gitCommonDir, hashAlgo, head: trimmedHead, branch: "detached" };
			}
			if (trimmedHead.startsWith("ref:")) {
				const refName = trimmedHead.slice("ref:".length).trim();
				const looseRef = await ignoreNotFound(readFile(join(gitCommonDir, refName), "utf8"), undefined);
				if (looseRef && OID.test(looseRef.trim())) {
					return { gitDir, gitCommonDir, hashAlgo, head: looseRef.trim(), branch: refName };
				}
				// Check packed-refs before falling back to git rev-parse
				const packed = await ignoreNotFound(readFile(join(gitCommonDir, "packed-refs"), "utf8"), undefined);
				if (packed) {
					for (const line of packed.split("\n")) {
						if (!line || line.startsWith("#") || line.startsWith("^")) continue;
						const space = line.indexOf(" ");
						if (space > 0 && line.slice(space + 1).trim() === refName) {
							const oid = line.slice(0, space).trim();
							if (OID.test(oid)) {
								return { gitDir, gitCommonDir, hashAlgo, head: oid, branch: refName };
							}
						}
					}
				}
				// Unborn branch or exotic ref: confirm via single rev-parse
				const checkHead = await runGitBuffer(
					["--git-dir", gitDir, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
					{
						signal,
					},
				);
				const resolvedHead =
					checkHead.exitCode === 0 ? checkHead.stdout.toString("utf8").trim() || undefined : undefined;
				return { gitDir, gitCommonDir, hashAlgo, head: resolvedHead, branch: resolvedHead ? refName : "unborn" };
			}
		}
	}

	const res = await runGitBuffer(
		["-C", repoRoot, "rev-parse", "--git-dir", "--git-common-dir", "--show-object-format"],
		{ signal },
	);
	if (res.exitCode !== 0) {
		throw new Error(`Not a valid Git repository: ${repoRoot}`);
	}
	const lines = res.stdout.toString("utf8").trim().split("\n");
	const rawGitDir = lines[0]?.trim();
	const rawCommonDir = lines[1]?.trim();
	const rawAlgo = lines[2]?.trim();
	if (!rawGitDir || !rawCommonDir) {
		throw new Error(`Unable to resolve Git directories for ${repoRoot}`);
	}
	const [resolvedGitDir, resolvedCommonDir] = await Promise.all([
		realpath(resolve(repoRoot, rawGitDir)),
		realpath(resolve(repoRoot, rawCommonDir)),
	]);
	const hashAlgo: HashAlgo = rawAlgo === "sha256" ? "sha256" : "sha1";

	const [headRes, symRes] = await Promise.all([
		runGitBuffer(["--git-dir", resolvedGitDir, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { signal }),
		runGitBuffer(["--git-dir", resolvedGitDir, "symbolic-ref", "--quiet", "HEAD"], { signal }),
	]);
	const head = headRes.exitCode === 0 ? headRes.stdout.toString("utf8").trim() || undefined : undefined;
	const sym = symRes.exitCode === 0 ? symRes.stdout.toString("utf8").trim() : undefined;
	const branch = sym ? sym : head ? "detached" : "unborn";

	return { gitDir: resolvedGitDir, gitCommonDir: resolvedCommonDir, hashAlgo, head, branch };
}

/**
 * Compute a canonical SHA-256 source digest directly from a Git tree OID.
 * Supports >3,000 files, tracked symlinks (120000), submodules (160000), and executable modes (100755)
 * with zero 2,048-file limit and zero object writes.
 */
export async function computeGitTreeDigest(
	gitCommonDir: string,
	treeOid: string,
	signal?: AbortSignal,
): Promise<string> {
	const out = await execGitBuffer(["--git-dir", gitCommonDir, "ls-tree", "-r", "-z", treeOid], { signal });
	const entries: Array<{ path: string; mode: string; oid: string }> = [];
	if (out.length > 0) {
		for (const row of out.toString("utf8").split("\0")) {
			if (!row) continue;
			const tab = row.indexOf("\t");
			if (tab < 0) continue;
			const header = row.slice(0, tab).split(" ");
			const mode = header[0];
			const oid = header[2];
			const relPath = row.slice(tab + 1);
			if (!mode || !oid) continue;
			entries.push({ path: relPath, mode, oid });
		}
	}
	return hashCanonicalTreeEntries(entries);
}

function hashCanonicalTreeEntries(entries: Array<{ path: string; mode: string; oid: string }>): string {
	entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const hash = createHash("sha256");
	for (const entry of entries) {
		hash.update(`${entry.mode} ${entry.oid}\t${entry.path}\0`);
	}
	return hash.digest("hex");
}

/**
 * Compute the exact same canonical SHA-256 source digest for a live Git working tree
 * strictly read-only (never mutates .git/index or .git/objects).
 */
async function computeWorkingTreeDigest(
	repoRoot: string,
	gitDir: string,
	gitCommonDir: string,
	head: string | undefined,
	algo: HashAlgo,
	signal?: AbortSignal,
): Promise<string> {
	const [lsTreeBuf, statusRes] = await Promise.all([
		head
			? execGitBuffer(["--git-dir", gitCommonDir, "ls-tree", "-r", "-z", `${head}^{tree}`], { signal })
			: Promise.resolve(Buffer.alloc(0)),
		execGitBuffer(
			[
				"--git-dir",
				gitDir,
				"--work-tree",
				repoRoot,
				"status",
				"--porcelain=v1",
				"-z",
				"--untracked-files=all",
				"--no-renames",
			],
			{ cwd: repoRoot, signal },
		),
	]);

	const map = new Map<string, { mode: string; oid: string }>();
	if (lsTreeBuf.length > 0) {
		for (const row of lsTreeBuf.toString("utf8").split("\0")) {
			if (!row) continue;
			const tab = row.indexOf("\t");
			if (tab < 0) continue;
			const parts = row.slice(0, tab).split(" ");
			const mode = parts[0];
			const oid = parts[2];
			const relPath = row.slice(tab + 1);
			if (mode && oid) map.set(relPath, { mode, oid });
		}
	}

	const dirtyStatus = new Map<string, { stagedDelete: boolean; untracked: boolean; worktreeDelete: boolean }>();
	if (statusRes.length > 0) {
		for (const row of statusRes.toString("utf8").split("\0")) {
			if (row.length < 4) continue;
			const x = row[0];
			const y = row[1];
			const relPath = row.slice(3);
			if (!relPath) continue;
			const prev = dirtyStatus.get(relPath) ?? { stagedDelete: false, untracked: false, worktreeDelete: false };
			if (x === "?" && y === "?") prev.untracked = true;
			if (x === "D") prev.stagedDelete = true;
			if (y === "D") prev.worktreeDelete = true;
			dirtyStatus.set(relPath, prev);
		}
	}

	const pathsToRead: string[] = [];
	for (const [relPath, flags] of dirtyStatus) {
		if (flags.worktreeDelete || (flags.stagedDelete && !flags.untracked)) {
			map.delete(relPath);
		} else {
			pathsToRead.push(relPath);
		}
	}

	for (let i = 0; i < pathsToRead.length; i += IO_BATCH_SIZE) {
		const batch = pathsToRead.slice(i, i + IO_BATCH_SIZE);
		const inspected = await Promise.all(
			batch.map(async (relPath) => {
				const full = join(repoRoot, relPath);
				const stat = await ignoreNotFound(lstat(full), undefined);
				if (!stat) return { relPath, entry: undefined };
				if (stat.isSymbolicLink()) {
					const target = await readlink(full, { encoding: "buffer" });
					return {
						relPath,
						entry: { mode: "120000", oid: hashGitObject(algo, "blob", target) },
					};
				}
				if (stat.isFile()) {
					const data = await readFile(full);
					const mode = stat.mode & 0o100 ? "100755" : "100644";
					return {
						relPath,
						entry: { mode, oid: hashGitObject(algo, "blob", data) },
					};
				}
				if (stat.isDirectory()) {
					// Possible gitlink / submodule
					const subHead = await runGitBuffer(["-C", full, "rev-parse", "--verify", "--quiet", "HEAD"], { signal });
					if (subHead.exitCode === 0) {
						const oid = subHead.stdout.toString("utf8").trim();
						if (OID.test(oid)) return { relPath, entry: { mode: "160000", oid } };
					}
				}
				return { relPath, entry: undefined };
			}),
		);
		for (const { relPath, entry } of inspected) {
			if (entry) map.set(relPath, entry);
			else map.delete(relPath);
		}
	}

	const entries = [...map.entries()].map(([path, { mode, oid }]) => ({ path, mode, oid }));
	return hashCanonicalTreeEntries(entries);
}

interface ScannedLooseFile {
	path: string;
	mode: number;
	oid: string;
	data: Buffer;
}

async function scanLooseDirectory(
	rootDir: string,
	algo: HashAlgo = "sha1",
	excludePaths?: readonly string[],
): Promise<ScannedLooseFile[]> {
	const excludeSet = new Set((excludePaths ?? []).map((p) => toPosix(p).replace(/^\/+|\/+$/g, "")));
	const results: ScannedLooseFile[] = [];
	const queue: string[] = [""];

	while (queue.length > 0) {
		const relDir = queue.shift();
		if (relDir === undefined) break;
		const absDir = relDir ? join(rootDir, relDir) : rootDir;
		const entries = await ignoreNotFound(readdir(absDir, { withFileTypes: true }), []);
		for (const entry of entries) {
			const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
			if (LOOSE_SKIP_DIRS.has(entry.name) || excludeSet.has(relPath)) continue;
			const fullPath = join(absDir, entry.name);
			const info = await ignoreNotFound(lstat(fullPath), undefined);
			if (!info) continue;
			if (info.isDirectory()) {
				queue.push(relPath);
				continue;
			}
			if (!info.isFile()) continue;
			validateSnapshotPath(relPath);
			const data = await readFile(fullPath);
			const mode = info.mode & 0o100 ? 0o755 : 0o644;
			const oid = hashGitObject(algo, "blob", data);
			results.push({ path: relPath, mode, oid, data });
		}
	}
	results.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return results;
}

export async function computeLooseDirectoryDigest(
	rootDir: string,
	algo: HashAlgo = "sha1",
	excludePaths?: readonly string[],
): Promise<string> {
	const files = await scanLooseDirectory(rootDir, algo, excludePaths);
	const entries = files.map((f) => ({
		path: f.path,
		mode: f.mode === 0o755 ? "100755" : "100644",
		oid: f.oid,
	}));
	return hashCanonicalTreeEntries(entries);
}

export function computeCasTreeDigest(entries: readonly TreeEntry[]): string {
	const list = entries
		.filter((e) => e.mode !== 0)
		.map((e) => ({
			path: e.path,
			mode: e.mode === 0o755 ? "100755" : "100644",
			oid: e.oid,
		}));
	return hashCanonicalTreeEntries(list);
}

/**
 * Observe the current state of an origin repository or plain directory without mutating it.
 * - Supports standard Git repos, linked Git worktrees (.git file), colocated jj (never invokes `jj status`),
 *   non-colocated jj, and plain `:loose` folders.
 */
export async function observeOriginStamp(repoRoot: string, options?: { signal?: AbortSignal }): Promise<TargetStamp> {
	const signal = options?.signal;
	const root = await realpath(repoRoot);
	const vcs = await detectVcsKind(root);

	if (vcs === "git" || vcs === "colocated-jj") {
		const { gitDir, gitCommonDir, hashAlgo, head, branch } = await resolveGitDirs(root, signal);
		const [indexHash, sourceDigest, jjMeta] = await Promise.all([
			sha256FileOptional(join(gitDir, "index")),
			computeWorkingTreeDigest(root, gitDir, gitCommonDir, head, hashAlgo, signal),
			vcs === "colocated-jj" ? readJjStampReadOnly(root, signal) : Promise.resolve(undefined),
		]);
		return {
			vcs,
			...(head !== undefined && { head }),
			branch,
			gitCommonDir,
			gitDir,
			...(indexHash !== undefined && { indexHash }),
			sourceDigest,
			...(jjMeta?.jjChangeId !== undefined && { jjChangeId: jjMeta.jjChangeId }),
			...(jjMeta?.jjCommitId !== undefined && { jjCommitId: jjMeta.jjCommitId }),
			...(jjMeta?.jjOpId !== undefined && { jjOpId: jjMeta.jjOpId }),
		};
	}

	if (vcs === "jj") {
		const [jjMeta, sourceDigest] = await Promise.all([
			readJjStampReadOnly(root, signal),
			computeLooseDirectoryDigest(root, "sha1"),
		]);
		const internalGit = join(root, ".jj", "repo", "store", "git");
		const gitCommonDir = (await pathExists(internalGit, { directory: true })) ? await realpath(internalGit) : undefined;
		return {
			vcs: "jj",
			...(gitCommonDir !== undefined && { gitCommonDir }),
			sourceDigest,
			...(jjMeta?.jjChangeId !== undefined && { jjChangeId: jjMeta.jjChangeId }),
			...(jjMeta?.jjCommitId !== undefined && { jjCommitId: jjMeta.jjCommitId }),
			...(jjMeta?.jjOpId !== undefined && { jjOpId: jjMeta.jjOpId }),
		};
	}

	const sourceDigest = await computeLooseDirectoryDigest(root, "sha1");
	return {
		vcs: "loose",
		sourceDigest,
	};
}

async function readJjStampReadOnly(
	repoRoot: string,
	signal?: AbortSignal,
): Promise<{ jjOpId?: string; jjChangeId?: string; jjCommitId?: string }> {
	// Always pass --ignore-working-copy so jj NEVER auto-snapshots or mutates .git/index.
	const [opRes, logRes] = await Promise.all([
		runJj(
			["-R", repoRoot, "--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "--no-pager", "-T", "self.id()"],
			{
				cwd: repoRoot,
				signal,
			},
		),
		runJj(
			[
				"-R",
				repoRoot,
				"--ignore-working-copy",
				"log",
				"--no-graph",
				"-r",
				"@",
				"--no-pager",
				"-T",
				'change_id ++ "\\n" ++ commit_id',
			],
			{ cwd: repoRoot, signal },
		),
	]);
	const jjOpId = opRes.exitCode === 0 ? opRes.stdout.trim() || undefined : undefined;
	let jjChangeId: string | undefined;
	let jjCommitId: string | undefined;
	if (logRes.exitCode === 0) {
		const lines = logRes.stdout.trim().split("\n");
		jjChangeId = lines[0]?.trim() || undefined;
		jjCommitId = lines[1]?.trim() || undefined;
	}
	return { jjOpId, jjChangeId, jjCommitId };
}

// ---------------------------------------------------------------------------
// Git object, tree capture, diff stats & ref pinning helpers
// ---------------------------------------------------------------------------

async function ensureGitCommitExists(
	originRepoRoot: string,
	gitCommonDir: string,
	commitOid: string,
	vcs: TargetStamp["vcs"],
	signal?: AbortSignal,
): Promise<void> {
	const check = await runGitBuffer(["--git-dir", gitCommonDir, "cat-file", "-e", `${commitOid}^{commit}`], { signal });
	if (check.exitCode === 0) return;
	if (vcs === "colocated-jj" || vcs === "jj") {
		const exp = await runJj(["-R", originRepoRoot, "git", "export"], { cwd: originRepoRoot, signal });
		if (exp.exitCode !== 0) {
			throw new Error(`jj git export failed for ${originRepoRoot}: ${exp.stderr.trim()}`);
		}
		const recheck = await runGitBuffer(["--git-dir", gitCommonDir, "cat-file", "-e", `${commitOid}^{commit}`], {
			signal,
		});
		if (recheck.exitCode === 0) return;
	}
	throw new Error(`Git commit ${commitOid} is missing from object store ${gitCommonDir}.`);
}

export async function createLightweightCommit(
	gitCommonDir: string,
	treeOid: string,
	parentCommitOid?: string,
	message = "herald-snap",
	signal?: AbortSignal,
): Promise<string> {
	const args = [
		"--git-dir",
		gitCommonDir,
		"-c",
		"user.name=Herald",
		"-c",
		"user.email=herald@localhost",
		"commit-tree",
		treeOid,
	];
	if (parentCommitOid) args.push("-p", parentCommitOid);
	args.push("-m", message);
	const out = await execGit(args, { signal });
	return out.trim();
}

/**
 * Capture a working directory's current contents (tracked + untracked non-ignored) into a Git tree OID
 * stored in `gitCommonDir`, using an isolated temporary index file (never modifies the repo's `.git/index`).
 */
export async function captureWorkingTreeToGitTree(options: {
	workTreeDir: string;
	gitCommonDir: string;
	seedIndexPath?: string;
	seedTreeOid?: string;
	excludePaths?: readonly string[];
	signal?: AbortSignal;
}): Promise<string> {
	const { workTreeDir, gitCommonDir, seedIndexPath, seedTreeOid, excludePaths, signal } = options;
	const tmpDir = await mkdtemp(join(tmpdir(), "herald-snap-idx-"));
	const tempIndex = join(tmpDir, "index");
	const env = { GIT_INDEX_FILE: tempIndex };
	try {
		if (seedIndexPath && (await pathEntryExists(seedIndexPath))) {
			const srcStat = await lstat(seedIndexPath);
			await copyFile(seedIndexPath, tempIndex);
			// Preserve index mtime (backdated 1s when freshly written) so Git's racy-git detection
			// never skips same-second, same-size edits in freshly created worktrees.
			const mtime = Date.now() - srcStat.mtimeMs < 2000 ? new Date(srcStat.mtimeMs - 1000) : srcStat.mtime;
			await utimes(tempIndex, srcStat.atime, mtime).catch(() => {});
		} else if (seedTreeOid) {
			await execGit(["--git-dir", gitCommonDir, "read-tree", seedTreeOid], { env, signal });
		}
		await execGit(["--git-dir", gitCommonDir, "--work-tree", workTreeDir, "add", "-A"], {
			cwd: workTreeDir,
			env,
			signal,
		});
		if (excludePaths && excludePaths.length > 0) {
			const cleanExcludes = excludePaths.map((p) => toPosix(p).replace(/^\/+|\/+$/g, "")).filter(Boolean);
			if (cleanExcludes.length > 0) {
				await runGitBuffer(
					["--git-dir", gitCommonDir, "rm", "-rf", "--cached", "--ignore-unmatch", "--", ...cleanExcludes],
					{ env, signal },
				);
			}
		}
		const treeOid = (await execGit(["--git-dir", gitCommonDir, "write-tree"], { env, signal })).trim();
		if (!OID.test(treeOid)) {
			throw new Error(`Unexpected Git tree OID: ${treeOid}`);
		}
		return treeOid;
	} finally {
		await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
	}
}

function parseNumstatZ(output: string): Map<string, { additions: number; deletions: number }> {
	const map = new Map<string, { additions: number; deletions: number }>();
	const parts = output.split("\0");
	for (let i = 0; i < parts.length; i++) {
		const token = parts[i];
		if (!token) continue;
		const match = /^(-|\d+)\t(-|\d+)\t(.*)$/.exec(token);
		if (!match) continue;
		const additions = match[1] === "-" ? 0 : Number(match[1]) || 0;
		const deletions = match[2] === "-" ? 0 : Number(match[2]) || 0;
		let path = match[3] ?? "";
		if (!path) {
			// Rename format in -z numstat: "<add>\t<del>\t\0<old>\0<new>\0"
			const oldP = parts[i + 1];
			const newP = parts[i + 2];
			if (oldP !== undefined && newP !== undefined) {
				path = newP;
				i += 2;
			}
		}
		if (path) map.set(path, { additions, deletions });
	}
	return map;
}

interface FastTreeNode {
	dirs: Map<string, FastTreeNode>;
	files: Map<string, { mode: string; oid: string }>;
}

function buildGitTreesFromMap(
	entries: ReadonlyMap<string, { mode: string; oid: string }>,
	algo: HashAlgo,
): { rootOid: string; trees: Map<string, Buffer> } {
	const root: FastTreeNode = { dirs: new Map(), files: new Map() };
	for (const [relPath, entry] of entries) {
		const parts = relPath.split("/");
		let current = root;
		for (let i = 0; i < parts.length - 1; i++) {
			const part = parts[i];
			if (!part) continue;
			let next = current.dirs.get(part);
			if (!next) {
				next = { dirs: new Map(), files: new Map() };
				current.dirs.set(part, next);
			}
			current = next;
		}
		const leaf = parts[parts.length - 1];
		if (leaf) current.files.set(leaf, entry);
	}

	const trees = new Map<string, Buffer>();
	const serialize = (node: FastTreeNode): string => {
		const items: Array<{ sortKey: Buffer; chunk: Buffer }> = [];
		for (const [name, child] of node.dirs) {
			const childOid = serialize(child);
			items.push({
				sortKey: Buffer.from(`${name}/`, "utf8"),
				chunk: Buffer.concat([Buffer.from(`40000 ${name}\0`, "utf8"), Buffer.from(childOid, "hex")]),
			});
		}
		for (const [name, file] of node.files) {
			const modeStr = file.mode.replace(/^0+/, "") || "100644";
			items.push({
				sortKey: Buffer.from(name, "utf8"),
				chunk: Buffer.concat([Buffer.from(`${modeStr} ${name}\0`, "utf8"), Buffer.from(file.oid, "hex")]),
			});
		}
		items.sort((a, b) => Buffer.compare(a.sortKey, b.sortKey));
		const buf = Buffer.concat(items.map((item) => item.chunk));
		const oid = hashGitObject(algo, "tree", buf);
		trees.set(oid, buf);
		return oid;
	};

	const rootOid = serialize(root);
	return { rootOid, trees };
}

async function writeLooseGitObject(
	gitCommonDir: string,
	algo: HashAlgo,
	type: "blob" | "tree" | "commit",
	data: Buffer,
): Promise<string> {
	const header = Buffer.from(`${type} ${data.length}\0`, "utf8");
	const full = Buffer.concat([header, data]);
	const oid = createHash(algo).update(full).digest("hex");
	const objDir = join(gitCommonDir, "objects", oid.slice(0, 2));
	const objPath = join(objDir, oid.slice(2));
	if (await pathEntryExists(objPath)) return oid;
	await mkdir(objDir, { recursive: true });
	const tmpPath = `${objPath}.${process.pid}.${++tempSeq}.tmp`;
	try {
		await writeFile(tmpPath, deflateSync(full), { mode: 0o444 });
		await rename(tmpPath, objPath);
	} catch (error) {
		await tryUnlink(tmpPath);
		// Ignore race if another writer materialized the same content-addressed object
		if (!(await pathEntryExists(objPath))) throw error;
	}
	return oid;
}

async function pinSnapRefsFast(
	gitCommonDir: string,
	refs: ReadonlyArray<{ refName: string; oid: string }>,
	signal?: AbortSignal,
): Promise<void> {
	if (refs.length === 0) return;
	const hasReftable = await pathEntryExists(join(gitCommonDir, "reftable"));
	const hasRefsDir = await pathExists(join(gitCommonDir, "refs"), { directory: true });
	if (hasReftable || !hasRefsDir) {
		await pinSnapRefs(gitCommonDir, refs, signal);
		return;
	}
	for (const { refName, oid } of refs) {
		const refPath = join(gitCommonDir, refName);
		await mkdir(dirname(refPath), { recursive: true });
		await writeBufferAtomic(refPath, Buffer.from(`${oid}\n`, "utf8"), 0o644);
	}
}

interface FastCaptureParams {
	sessionDir: string;
	parentSessionId: string;
	originRoot: string;
	workingDir: string;
	vcs: "git" | "colocated-jj";
	originGitDir: string;
	workGitDir: string;
	gitCommonDir: string;
	hashAlgo: HashAlgo;
	originHead?: string;
	originBranch: string;
	baseCommitOid: string;
	group?: string;
	provenance: SnapManifestV1["provenance"];
	excludePaths?: readonly string[];
	signal?: AbortSignal;
}

interface CachedBaseCommitTree {
	baseMap: Map<string, { mode: string; oid: string }>;
	baseBuilt: { rootOid: string; trees: Map<string, Buffer> };
}

const BASE_COMMIT_TREE_CACHE_MAX = 16;
const baseCommitTreeCache = new Map<string, CachedBaseCommitTree>();

async function loadCachedBaseCommitTree(
	gitCommonDir: string,
	baseCommitOid: string,
	hashAlgo: HashAlgo,
	signal?: AbortSignal,
): Promise<CachedBaseCommitTree> {
	const cacheKey = `${gitCommonDir}:${baseCommitOid}`;
	const hit = baseCommitTreeCache.get(cacheKey);
	if (hit) {
		baseCommitTreeCache.delete(cacheKey);
		baseCommitTreeCache.set(cacheKey, hit);
		return hit;
	}
	const lsTreeBuf = await execGitBuffer(["--git-dir", gitCommonDir, "ls-tree", "-r", "-z", `${baseCommitOid}^{tree}`], {
		signal,
	});
	const baseMap = new Map<string, { mode: string; oid: string }>();
	if (lsTreeBuf.length > 0) {
		for (const row of lsTreeBuf.toString("utf8").split("\0")) {
			if (!row) continue;
			const tab = row.indexOf("\t");
			if (tab < 0) continue;
			const parts = row.slice(0, tab).split(" ");
			const mode = parts[0];
			const oid = parts[2];
			const relPath = row.slice(tab + 1);
			if (mode && oid) baseMap.set(relPath, { mode, oid });
		}
	}
	const baseBuilt = buildGitTreesFromMap(baseMap, hashAlgo);
	const entry: CachedBaseCommitTree = { baseMap, baseBuilt };
	if (baseMap.size <= 50_000) {
		if (baseCommitTreeCache.size >= BASE_COMMIT_TREE_CACHE_MAX) {
			const oldest = baseCommitTreeCache.keys().next().value;
			if (oldest !== undefined) baseCommitTreeCache.delete(oldest);
		}
		baseCommitTreeCache.set(cacheKey, entry);
	}
	return entry;
}

async function captureGitWorktreeFast(params: FastCaptureParams): Promise<SnapManifestV1> {
	const {
		sessionDir,
		parentSessionId,
		originRoot,
		workingDir,
		vcs,
		originGitDir,
		workGitDir,
		gitCommonDir,
		hashAlgo,
		originHead,
		originBranch,
		baseCommitOid,
		group,
		provenance,
		excludePaths,
		signal,
	} = params;

	const sameDir = workingDir === originRoot;
	const excludeSet = new Set((excludePaths ?? []).map((p) => toPosix(p).replace(/^\/+|\/+$/g, "")));
	const isExcluded = (relPath: string): boolean => {
		if (excludeSet.size === 0) return false;
		for (const ex of excludeSet) {
			if (relPath === ex || relPath.startsWith(`${ex}/`)) return true;
		}
		return false;
	};

	// Step 1: cached immutable base tree + workingDir status + origin metadata
	const [cachedBase, statusBuf, originIndexHash, jjMeta, separateOriginStamp] = await Promise.all([
		loadCachedBaseCommitTree(gitCommonDir, baseCommitOid, hashAlgo, signal),
		execGitBuffer(
			[
				"--git-dir",
				workGitDir,
				"--work-tree",
				workingDir,
				"status",
				"--porcelain=v1",
				"-z",
				"--untracked-files=all",
				"--no-renames",
			],
			{ cwd: workingDir, signal },
		),
		sameDir ? sha256FileOptional(join(originGitDir, "index")) : Promise.resolve(undefined),
		sameDir && vcs === "colocated-jj" ? readJjStampReadOnly(originRoot, signal) : Promise.resolve(undefined),
		sameDir ? Promise.resolve(undefined) : observeOriginStamp(originRoot, { signal }),
	]);
	const { baseMap, baseBuilt } = cachedBase;

	const resultMap = new Map(baseMap);
	for (const relPath of [...resultMap.keys()]) {
		if (isExcluded(relPath)) resultMap.delete(relPath);
	}

	const dirtyStatus = new Map<string, { stagedDelete: boolean; untracked: boolean; worktreeDelete: boolean }>();
	if (statusBuf.length > 0) {
		for (const row of statusBuf.toString("utf8").split("\0")) {
			if (row.length < 4) continue;
			const x = row[0];
			const y = row[1];
			const relPath = row.slice(3);
			if (!relPath || isExcluded(relPath)) continue;
			const prev = dirtyStatus.get(relPath) ?? { stagedDelete: false, untracked: false, worktreeDelete: false };
			if (x === "?" && y === "?") prev.untracked = true;
			if (x === "D") prev.stagedDelete = true;
			if (y === "D") prev.worktreeDelete = true;
			dirtyStatus.set(relPath, prev);
		}
	}

	const pathsToRead: string[] = [];
	for (const [relPath, flags] of dirtyStatus) {
		if (flags.worktreeDelete || (flags.stagedDelete && !flags.untracked)) {
			resultMap.delete(relPath);
		} else {
			pathsToRead.push(relPath);
		}
	}

	const blobBuffers = new Map<string, Buffer>();
	for (let i = 0; i < pathsToRead.length; i += IO_BATCH_SIZE) {
		const batch = pathsToRead.slice(i, i + IO_BATCH_SIZE);
		const inspected = await Promise.all(
			batch.map(async (relPath) => {
				const full = join(workingDir, relPath);
				const stat = await ignoreNotFound(lstat(full), undefined);
				if (!stat) return { relPath, entry: undefined, data: undefined };
				if (stat.isSymbolicLink()) {
					const target = await readlink(full, { encoding: "buffer" });
					return {
						relPath,
						entry: { mode: "120000", oid: hashGitObject(hashAlgo, "blob", target) },
						data: target,
					};
				}
				if (stat.isFile()) {
					const data = await readFile(full);
					const mode = stat.mode & 0o100 ? "100755" : "100644";
					return {
						relPath,
						entry: { mode, oid: hashGitObject(hashAlgo, "blob", data) },
						data,
					};
				}
				if (stat.isDirectory()) {
					const subHead = await runGitBuffer(["-C", full, "rev-parse", "--verify", "--quiet", "HEAD"], { signal });
					if (subHead.exitCode === 0) {
						const oid = subHead.stdout.toString("utf8").trim();
						if (OID.test(oid)) return { relPath, entry: { mode: "160000", oid }, data: undefined };
					}
				}
				return { relPath, entry: undefined, data: undefined };
			}),
		);
		for (const { relPath, entry, data } of inspected) {
			if (entry) {
				resultMap.set(relPath, entry);
				if (data !== undefined) blobBuffers.set(relPath, data);
			} else {
				resultMap.delete(relPath);
			}
		}
	}

	const trackedDirtyPaths = [...dirtyStatus.entries()]
		.filter(([relPath, flags]) => !flags.untracked || baseMap.has(relPath))
		.map(([relPath]) => relPath);
	const numstatPromise =
		trackedDirtyPaths.length === 0
			? Promise.resolve("")
			: execGit(
					[
						"--git-dir",
						workGitDir,
						"--work-tree",
						workingDir,
						"diff",
						"--no-renames",
						"--numstat",
						"-z",
						baseCommitOid,
						...(trackedDirtyPaths.length <= 64 ? ["--", ...trackedDirtyPaths] : []),
					],
					{ cwd: workingDir, signal },
				);
	const resultBuilt = buildGitTreesFromMap(resultMap, hashAlgo);
	const baseTreeOid = baseBuilt.rootOid;
	const resultTreeOid = resultBuilt.rootOid;
	const numstatMap = parseNumstatZ(await numstatPromise);

	const modifiedPaths: Array<{ path: string; mode: string; oid: string; data?: Buffer }> = [];
	const changedFiles: WorkspaceFileChange[] = [];
	let totalAdditions = 0;
	let totalDeletions = 0;

	const allPaths = [...new Set([...baseMap.keys(), ...resultMap.keys()])].sort();
	for (const relPath of allPaths) {
		const b = baseMap.get(relPath);
		const r = resultMap.get(relPath);
		if (b && r && b.mode === r.mode && b.oid === r.oid) continue;
		if (!r) {
			const counts = numstatMap.get(relPath) ?? { additions: 0, deletions: 0 };
			totalAdditions += counts.additions;
			totalDeletions += counts.deletions;
			changedFiles.push({ path: relPath, status: "deleted", additions: counts.additions, deletions: counts.deletions });
		} else {
			const data = blobBuffers.get(relPath);
			modifiedPaths.push({ path: relPath, mode: r.mode, oid: r.oid, data });
			let counts = numstatMap.get(relPath);
			if (!counts) {
				const add = data && r.mode !== "120000" && !isLikelyBinary(data) ? countLines(data) : 0;
				counts = { additions: add, deletions: 0 };
			}
			totalAdditions += counts.additions;
			totalDeletions += counts.deletions;
			changedFiles.push({
				path: relPath,
				status: b ? "modified" : "added",
				additions: counts.additions,
				deletions: counts.deletions,
			});
		}
	}

	const originStamp: TargetStamp = separateOriginStamp ?? {
		vcs,
		...(originHead !== undefined && { head: originHead }),
		branch: originBranch,
		gitCommonDir,
		gitDir: originGitDir,
		...(originIndexHash !== undefined && { indexHash: originIndexHash }),
		sourceDigest: hashCanonicalTreeEntries(
			[...resultMap.entries()].map(([path, { mode, oid }]) => ({ path, mode, oid })),
		),
		...(jjMeta?.jjChangeId !== undefined && { jjChangeId: jjMeta.jjChangeId }),
		...(jjMeta?.jjCommitId !== undefined && { jjCommitId: jjMeta.jjCommitId }),
		...(jjMeta?.jjOpId !== undefined && { jjOpId: jjMeta.jjOpId }),
	};

	const snapId = computeSnapId({
		parentSessionId,
		originRoot,
		provenance,
		members: [{ relRoot: ".", baseTreeOid, resultTreeOid }],
	});
	const hex = snapHex(snapId);
	const pinnedBaseRef = `refs/herald/snaps/${hex}/0/base`;
	const pinnedResultRef = `refs/herald/snaps/${hex}/0/result`;

	// Step 2 (zero extra Git spawns on standard files ref storage): write ONLY changed loose blobs/trees/commit & pin refs
	let resultCommitOid = baseCommitOid;
	await withRepoLock(originRoot, async () => {
		if (resultTreeOid !== baseTreeOid) {
			const objectWrites: Array<Promise<string>> = [];
			// Write only newly added/modified blobs (excluding gitlinks)
			for (const mod of modifiedPaths) {
				if (mod.mode === "160000") continue;
				const buf = mod.data ?? (await readFile(join(workingDir, mod.path)));
				objectWrites.push(writeLooseGitObject(gitCommonDir, hashAlgo, "blob", buf));
			}
			// Write only tree objects whose OID changed relative to baseTree
			for (const [treeOid, treeBuf] of resultBuilt.trees) {
				if (!baseBuilt.trees.has(treeOid)) {
					objectWrites.push(writeLooseGitObject(gitCommonDir, hashAlgo, "tree", treeBuf));
				}
			}
			await Promise.all(objectWrites);

			const ts = Math.floor(Date.now() / 1000);
			const commitPayload = Buffer.from(
				`tree ${resultTreeOid}\nparent ${baseCommitOid}\nauthor Herald <herald@localhost> ${ts} +0000\ncommitter Herald <herald@localhost> ${ts} +0000\n\nherald-result\n`,
				"utf8",
			);
			resultCommitOid = await writeLooseGitObject(gitCommonDir, hashAlgo, "commit", commitPayload);
		}
		await pinSnapRefsFast(
			gitCommonDir,
			[
				{ refName: pinnedBaseRef, oid: baseCommitOid },
				{ refName: pinnedResultRef, oid: resultCommitOid },
			],
			signal,
		);
	});

	await ensureSnapsDir(sessionDir);
	const manifest: SnapManifestV1 = {
		version: 1,
		snapId,
		parentSessionId,
		originRoot,
		...(group !== undefined && { group }),
		createdAt: Date.now(),
		empty: baseTreeOid === resultTreeOid && changedFiles.length === 0,
		provenance,
		members: [
			{
				relRoot: ".",
				vcs,
				hashAlgo,
				baseTreeOid,
				resultTreeOid,
				baseCommitOid,
				resultCommitOid,
				pinnedBaseRef,
				pinnedResultRef,
				changedFiles,
				additions: totalAdditions,
				deletions: totalDeletions,
				originStamp,
			},
		],
	};
	await writeJsonAtomic(snapManifestPath(sessionDir, snapId), manifest);
	return manifest;
}

export async function computeTreeDiffStats(
	gitCommonDir: string,
	fromTreeOid: string,
	toTreeOid: string,
	options?: { prefix?: string; paths?: readonly string[]; signal?: AbortSignal },
): Promise<{ changedFiles: WorkspaceFileChange[]; additions: number; deletions: number }> {
	if (fromTreeOid === toTreeOid) {
		return { changedFiles: [], additions: 0, deletions: 0 };
	}
	const pathArgs = options?.paths && options.paths.length > 0 ? ["--", ...options.paths] : [];
	const combinedOut = await execGit(
		[
			"--git-dir",
			gitCommonDir,
			"diff",
			"--no-renames",
			"--no-ext-diff",
			"--no-textconv",
			"--raw",
			"--numstat",
			"-z",
			fromTreeOid,
			toTreeOid,
			...pathArgs,
		],
		{ signal: options?.signal },
	);
	const tokens = combinedOut.split("\0");
	const statuses: Array<{ status: WorkspaceFileChange["status"]; path: string }> = [];
	const stats = new Map<string, { additions: number; deletions: number }>();

	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i];
		if (!tok) continue;
		if (tok.startsWith(":")) {
			const filePath = tokens[i + 1];
			if (!filePath) continue;
			i += 1;
			const parts = tok.slice(1).split(" ");
			const kind = parts[4]?.[0] ?? "M";
			const status: WorkspaceFileChange["status"] = kind === "A" ? "added" : kind === "D" ? "deleted" : "modified";
			statuses.push({ status, path: filePath });
			continue;
		}
		const match = /^(-|\d+)\t(-|\d+)\t(.*)$/.exec(tok);
		if (!match) continue;
		const add = match[1] === "-" ? 0 : Number(match[1]) || 0;
		const del = match[2] === "-" ? 0 : Number(match[2]) || 0;
		const p = match[3];
		if (p) stats.set(p, { additions: add, deletions: del });
	}

	const prefix = options?.prefix ?? "";
	let additions = 0;
	let deletions = 0;
	const changedFiles: WorkspaceFileChange[] = [];
	for (const entry of statuses) {
		const counts = stats.get(entry.path) ?? { additions: 0, deletions: 0 };
		additions += counts.additions;
		deletions += counts.deletions;
		changedFiles.push({
			path: prefix ? `${prefix}${entry.path}` : entry.path,
			status: entry.status,
			additions: counts.additions,
			deletions: counts.deletions,
		});
	}
	return { changedFiles, additions, deletions };
}

async function pinSnapRefs(
	gitCommonDir: string,
	refs: ReadonlyArray<{ refName: string; oid: string }>,
	signal?: AbortSignal,
): Promise<void> {
	if (refs.length === 0) return;
	const input = `${refs.map((r) => `update ${r.refName} ${r.oid}`).join("\n")}\n`;
	await execGit(["--git-dir", gitCommonDir, "update-ref", "--stdin"], { input, signal });
}

// ---------------------------------------------------------------------------
// Deterministic SnapId & disk layout
// ---------------------------------------------------------------------------

export function computeSnapId(input: {
	parentSessionId: string;
	originRoot: string;
	provenance: SnapManifestV1["provenance"];
	members: ReadonlyArray<{ relRoot: string; baseTreeOid: string; resultTreeOid: string }>;
}): SnapId {
	const canonical = {
		version: 1,
		parentSessionId: input.parentSessionId,
		originRoot: input.originRoot,
		provenance: input.provenance,
		members: [...input.members]
			.map((m) => ({
				relRoot: m.relRoot,
				baseTreeOid: m.baseTreeOid,
				resultTreeOid: m.resultTreeOid,
			}))
			.sort((a, b) => (a.relRoot < b.relRoot ? -1 : a.relRoot > b.relRoot ? 1 : 0)),
	};
	const digest = createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
	return `s:${digest.slice(0, 24)}`;
}

function snapHex(snapId: SnapId): string {
	return snapId.slice(2);
}

async function ensureSnapsDir(sessionDir: string): Promise<string> {
	const dir = join(sessionDir, "snaps");
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await chmod(dir, 0o700).catch(() => {});
	return dir;
}

function snapManifestPath(sessionDir: string, snapId: SnapId): string {
	return join(sessionDir, "snaps", `${snapHex(snapId)}.json`);
}

function loosePackFileName(snapId: SnapId): string {
	return `${snapHex(snapId)}-loose.pack`;
}

// ---------------------------------------------------------------------------
// Loose member packing & diffing
// ---------------------------------------------------------------------------

function isLikelyBinary(buf: Buffer): boolean {
	const len = Math.min(buf.length, 8192);
	for (let i = 0; i < len; i++) {
		if (buf[i] === 0) return true;
	}
	return false;
}

function countLines(buf: Buffer): number {
	if (buf.length === 0) return 0;
	let count = 0;
	for (let i = 0; i < buf.length; i++) {
		if (buf[i] === 0x0a) count++;
	}
	if (buf[buf.length - 1] !== 0x0a) count++;
	return count;
}

async function diffBuffersWithGit(
	relPath: string,
	beforeBuf: Buffer | undefined,
	afterBuf: Buffer | undefined,
	signal?: AbortSignal,
): Promise<{ patch: string; additions: number; deletions: number }> {
	const tmpDir = await mkdtemp(join(tmpdir(), "herald-loose-diff-"));
	try {
		const beforePath = beforeBuf !== undefined ? join(tmpDir, "before") : "/dev/null";
		const afterPath = afterBuf !== undefined ? join(tmpDir, "after") : "/dev/null";
		if (beforeBuf !== undefined) await writeFile(beforePath, beforeBuf);
		if (afterBuf !== undefined) await writeFile(afterPath, afterBuf);

		const [patchRes, numRes] = await Promise.all([
			runGitBuffer(["diff", "--no-index", "--binary", "--no-color", "--", beforePath, afterPath], { signal }),
			runGitBuffer(["diff", "--no-index", "--numstat", "--", beforePath, afterPath], { signal }),
		]);
		let rawPatch = patchRes.stdout.toString("utf8");
		// Rewrite temp paths to standard a/<relPath> and b/<relPath>
		rawPatch = rawPatch
			.replace(/^diff --git [^\n]+/m, `diff --git a/${relPath} b/${relPath}`)
			.replace(/^--- [^\n]+/m, beforeBuf !== undefined ? `--- a/${relPath}` : "--- /dev/null")
			.replace(/^\+\+\+ [^\n]+/m, afterBuf !== undefined ? `+++ b/${relPath}` : "+++ /dev/null");

		const numLine = numRes.stdout.toString("utf8").trim();
		const [addRaw, delRaw] = numLine.split("\t");
		const additions = addRaw === "-" ? 0 : Number(addRaw) || 0;
		const deletions = delRaw === "-" ? 0 : Number(delRaw) || 0;
		return { patch: rawPatch, additions, deletions };
	} finally {
		await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
	}
}

function buildLooseMemberFromFileSets(
	baseFiles: readonly ScannedLooseFile[],
	resultFiles: readonly ScannedLooseFile[],
	algo: HashAlgo,
): {
	baseTreeOid: string;
	resultTreeOid: string;
	pack: Buffer;
	changedFiles: WorkspaceFileChange[];
	additions: number;
	deletions: number;
} {
	const builtBase = buildTreesFromFiles(baseFiles, algo);
	const baseObjects = new Map<string, CasObject>();
	for (const [oid, data] of builtBase.trees) {
		baseObjects.set(oid, { type: "tree", oid, data });
	}
	for (const file of baseFiles) {
		baseObjects.set(file.oid, { type: "blob", oid: file.oid, data: file.data });
	}
	const baseEntries: TreeEntry[] = [];
	for (const [oid] of builtBase.trees) {
		if (oid !== builtBase.rootOid) {
			baseEntries.push({ path: "", oid, size: 0, mode: 0 });
		}
	}
	for (const file of baseFiles) {
		baseEntries.push({ path: file.path, oid: file.oid, size: file.data.length, mode: file.mode });
	}

	const revPack = buildPackFromFiles(algo, builtBase.rootOid, baseEntries, baseObjects, resultFiles);

	const baseByPath = new Map(baseFiles.map((f) => [f.path, f]));
	const resultByPath = new Map(resultFiles.map((f) => [f.path, f]));
	const allPaths = [...new Set([...baseByPath.keys(), ...resultByPath.keys()])].sort();

	const changedFiles: WorkspaceFileChange[] = [];
	let totalAdd = 0;
	let totalDel = 0;
	for (const relPath of allPaths) {
		const before = baseByPath.get(relPath);
		const after = resultByPath.get(relPath);
		if (before && after && before.oid === after.oid && before.mode === after.mode) continue;
		const status: WorkspaceFileChange["status"] = !before ? "added" : !after ? "deleted" : "modified";
		let add = 0;
		let del = 0;
		if (status === "added" && after && !isLikelyBinary(after.data)) {
			add = countLines(after.data);
		} else if (status === "deleted" && before && !isLikelyBinary(before.data)) {
			del = countLines(before.data);
		} else if (before && after && !isLikelyBinary(before.data) && !isLikelyBinary(after.data)) {
			const bLines = before.data.toString("utf8").split("\n");
			const aLines = after.data.toString("utf8").split("\n");
			const bSet = new Map<string, number>();
			for (const l of bLines) bSet.set(l, (bSet.get(l) ?? 0) + 1);
			for (const l of aLines) {
				const rem = bSet.get(l) ?? 0;
				if (rem > 0) bSet.set(l, rem - 1);
				else add++;
			}
			for (const rem of bSet.values()) del += rem;
		}
		totalAdd += add;
		totalDel += del;
		changedFiles.push({ path: relPath, status, additions: add, deletions: del });
	}

	return {
		baseTreeOid: revPack.base,
		resultTreeOid: revPack.result,
		pack: revPack.pack,
		changedFiles,
		additions: totalAdd,
		deletions: totalDel,
	};
}

// ---------------------------------------------------------------------------
// Capture APIs
// ---------------------------------------------------------------------------

export interface CaptureFromWorkspaceOptions {
	sessionDir: string;
	parentSessionId: string;
	agentDir: string;
	runId: string;
	agentId?: string;
	parentSnapId?: SnapId;
	baseGitRef?: string;
	group?: string;
	signal?: AbortSignal;
}

export async function captureSnapFromWorkspace(options: CaptureFromWorkspaceOptions): Promise<SnapManifestV1> {
	const { sessionDir, parentSessionId, agentDir, runId, parentSnapId, baseGitRef, group, signal } = options;
	const record = await readWorkspaceRecord(agentDir);
	if (!record) {
		throw new Error(`No workspace record found at ${agentDir}.`);
	}
	const originRoot = await realpath(record.originRoot);
	const agentId = options.agentId ?? record.agentId;

	const provenance: SnapManifestV1["provenance"] = {
		kind: "run",
		runId,
		agentId,
		...(parentSnapId !== undefined && { parentSnapId }),
		...(baseGitRef !== undefined && { baseGitRef }),
	};

	const pendingMembers: Array<{
		member: SnapMemberRecord;
		originRepoRoot: string;
		gitCommonDir?: string;
		basePinOid?: string;
		resultPinOid?: string;
		loosePack?: Buffer;
	}> = [];

	for (const wsMember of record.members) {
		const originRepoRoot = await realpath(wsMember.originRepoRoot);
		const vcs = await detectVcsKind(originRepoRoot);
		const relRoot = record.kind === "single-repo" ? "." : wsMember.relPath;
		const prefix = record.kind === "multi-repo" ? `${wsMember.relPath}/` : "";

		let gitCommonDir: string | undefined;
		if (vcs === "git" || vcs === "colocated-jj") {
			gitCommonDir = (await resolveGitDirs(originRepoRoot, signal)).gitCommonDir;
		} else if (vcs === "jj") {
			const internalGit = join(originRepoRoot, ".jj", "repo", "store", "git");
			if (await pathExists(internalGit, { directory: true })) {
				gitCommonDir = await realpath(internalGit);
			}
		}
		if (!gitCommonDir) {
			throw new Error(`No Git object store found for workspace member ${originRepoRoot}.`);
		}

		const baseCommitOid = wsMember.baseCommitId;
		const resultCommitOid = wsMember.resultCommitId ?? wsMember.baseCommitId;

		await withRepoLock(originRepoRoot, async () => {
			await ensureGitCommitExists(originRepoRoot, gitCommonDir, baseCommitOid, vcs, signal);
			if (resultCommitOid !== baseCommitOid) {
				await ensureGitCommitExists(originRepoRoot, gitCommonDir, resultCommitOid, vcs, signal);
			}
		});

		const treeLines = (
			await execGit(["--git-dir", gitCommonDir, "rev-parse", `${baseCommitOid}^{tree}`, `${resultCommitOid}^{tree}`], {
				signal,
			})
		)
			.trim()
			.split("\n");
		const baseTreeOid = treeLines[0]?.trim();
		const resultTreeOid = treeLines[1]?.trim();
		if (!baseTreeOid || !resultTreeOid) {
			throw new Error(`Unable to resolve base/result trees for ${originRepoRoot}.`);
		}
		const hashAlgo = algoForOid(baseTreeOid);

		const [diffStats, originStamp] = await Promise.all([
			computeTreeDiffStats(gitCommonDir, baseTreeOid, resultTreeOid, { prefix, signal }),
			observeOriginStamp(originRepoRoot, { signal }),
		]);

		pendingMembers.push({
			originRepoRoot,
			gitCommonDir,
			basePinOid: baseCommitOid,
			resultPinOid: resultCommitOid,
			member: {
				relRoot,
				vcs,
				hashAlgo,
				baseTreeOid,
				resultTreeOid,
				baseCommitOid,
				resultCommitOid,
				changedFiles: diffStats.changedFiles,
				additions: diffStats.additions,
				deletions: diffStats.deletions,
				originStamp,
			},
		});
	}

	// Umbrella loose files (multi-repo mode)
	if (record.kind === "multi-repo" && (record.looseFiles.length > 0 || (record.settledLooseChanges?.length ?? 0) > 0)) {
		const baseFiles: ScannedLooseFile[] = [];
		const resultByPath = new Map<string, ScannedLooseFile>();

		for (const looseBase of record.looseFiles) {
			const baseCandidate = join(agentDir, "loose-base", looseBase.relPath);
			const srcPath = (await pathEntryExists(baseCandidate)) ? baseCandidate : join(originRoot, looseBase.relPath);
			const data = await ignoreNotFound(readFile(srcPath), undefined);
			if (!data) continue;
			const stat = await lstat(srcPath);
			const mode = stat.mode & 0o100 ? 0o755 : 0o644;
			const file: ScannedLooseFile = {
				path: looseBase.relPath,
				mode,
				oid: hashGitObject("sha1", "blob", data),
				data,
			};
			baseFiles.push(file);
			resultByPath.set(file.path, file);
		}

		for (const settled of record.settledLooseChanges ?? []) {
			if (settled.status === "deleted") {
				resultByPath.delete(settled.relPath);
				continue;
			}
			const afterPath = settled.snapshotPath ?? join(record.wsRoot, settled.relPath);
			const data = await ignoreNotFound(readFile(afterPath), undefined);
			if (!data) continue;
			const stat = await lstat(afterPath);
			const mode = stat.mode & 0o100 ? 0o755 : 0o644;
			resultByPath.set(settled.relPath, {
				path: settled.relPath,
				mode,
				oid: hashGitObject("sha1", "blob", data),
				data,
			});
		}

		const resultFiles = [...resultByPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
		const built = buildLooseMemberFromFileSets(baseFiles, resultFiles, "sha1");
		const originStamp: TargetStamp = {
			vcs: "loose",
			sourceDigest: hashCanonicalTreeEntries(
				baseFiles.map((f) => ({ path: f.path, mode: f.mode === 0o755 ? "100755" : "100644", oid: f.oid })),
			),
		};

		pendingMembers.push({
			originRepoRoot: originRoot,
			loosePack: built.pack,
			member: {
				relRoot: ":loose",
				vcs: "loose",
				hashAlgo: "sha1",
				baseTreeOid: built.baseTreeOid,
				resultTreeOid: built.resultTreeOid,
				changedFiles: built.changedFiles,
				additions: built.additions,
				deletions: built.deletions,
				originStamp,
			},
		});
	}

	return await persistSnapManifest({
		sessionDir,
		parentSessionId,
		originRoot,
		group,
		provenance,
		pendingMembers,
		signal,
	});
}

export interface CaptureFromDirectoryOptions {
	sessionDir: string;
	parentSessionId: string;
	originRoot: string;
	workingDir?: string;
	baseRef?: string;
	baseDir?: string;
	runId: string;
	agentId: string;
	parentSnapId?: SnapId;
	baseGitRef?: string;
	group?: string;
	excludePaths?: readonly string[];
	signal?: AbortSignal;
}

export async function captureSnapFromDirectory(options: CaptureFromDirectoryOptions): Promise<SnapManifestV1> {
	const {
		sessionDir,
		parentSessionId,
		baseRef,
		baseDir,
		runId,
		agentId,
		parentSnapId,
		baseGitRef,
		group,
		excludePaths,
		signal,
	} = options;
	const originRoot = await realpath(options.originRoot);
	const workingDir = await realpath(options.workingDir ?? options.originRoot);
	const vcs = await detectVcsKind(originRoot);

	const provenance: SnapManifestV1["provenance"] = {
		kind: "run",
		runId,
		agentId,
		...(parentSnapId !== undefined && { parentSnapId }),
		...(baseGitRef !== undefined && { baseGitRef }),
	};

	if (vcs === "git" || vcs === "colocated-jj") {
		const { gitDir, gitCommonDir, hashAlgo, head, branch } = await resolveGitDirs(originRoot, signal);
		let effectiveBaseRef = baseRef;
		if (!effectiveBaseRef && !baseDir && parentSnapId) {
			const parentManifest = await readSnap(sessionDir, parentSnapId).catch(() => undefined);
			const parentMember = parentManifest?.members.find((m) => m.relRoot === ".") ?? parentManifest?.members[0];
			if (parentMember?.baseCommitOid && OID.test(parentMember.baseCommitOid)) {
				effectiveBaseRef = parentMember.baseCommitOid;
			}
		}

		// Fast O(changed) 2-spawn path when baseDir is not overridden and workingDir is a Git checkout
		const workGitDirs =
			!baseDir && workingDir === originRoot
				? { gitDir, head }
				: !baseDir && (await pathEntryExists(join(workingDir, ".git")))
					? await resolveGitDirs(workingDir, signal).catch(() => undefined)
					: undefined;

		if (
			workGitDirs &&
			(!effectiveBaseRef ||
				effectiveBaseRef === "HEAD" ||
				(OID.test(effectiveBaseRef) && effectiveBaseRef === workGitDirs.head))
		) {
			const baseCommitOid =
				effectiveBaseRef && OID.test(effectiveBaseRef) ? effectiveBaseRef : (workGitDirs.head ?? head);
			if (baseCommitOid) {
				return await captureGitWorktreeFast({
					sessionDir,
					parentSessionId,
					originRoot,
					workingDir,
					vcs,
					originGitDir: gitDir,
					workGitDir: workGitDirs.gitDir,
					gitCommonDir,
					hashAlgo,
					originHead: head,
					originBranch: branch,
					baseCommitOid,
					group,
					provenance,
					excludePaths,
					signal,
				});
			}
		}

		let baseCommitOid: string;
		let baseTreeOid: string;
		if (baseDir) {
			const realBaseDir = await realpath(baseDir);
			baseTreeOid = await captureWorkingTreeToGitTree({
				workTreeDir: realBaseDir,
				gitCommonDir,
				excludePaths,
				signal,
			});
			baseCommitOid = await createLightweightCommit(gitCommonDir, baseTreeOid, head, "herald-base", signal);
		} else {
			const targetRef = effectiveBaseRef ?? "HEAD";
			const revOut = (
				await execGit(["--git-dir", gitCommonDir, "rev-parse", `${targetRef}^{commit}`, `${targetRef}^{tree}`], {
					signal,
				})
			)
				.trim()
				.split("\n");
			const parsedCommit = revOut[0]?.trim();
			const parsedTree = revOut[1]?.trim();
			if (!parsedCommit || !parsedTree) {
				throw new Error(`Unable to resolve baseRef ${targetRef} in ${originRoot}.`);
			}
			baseCommitOid = parsedCommit;
			baseTreeOid = parsedTree;
		}

		let seedIndexPath: string | undefined;
		if (workingDir === originRoot) {
			seedIndexPath = join(gitDir, "index");
		} else if (workGitDirs) {
			seedIndexPath = join(workGitDirs.gitDir, "index");
		}

		const resultTreeOid = await captureWorkingTreeToGitTree({
			workTreeDir: workingDir,
			gitCommonDir,
			seedIndexPath,
			seedTreeOid: seedIndexPath ? undefined : baseTreeOid,
			excludePaths,
			signal,
		});

		const resultCommitOid =
			resultTreeOid === baseTreeOid
				? baseCommitOid
				: await createLightweightCommit(gitCommonDir, resultTreeOid, baseCommitOid, "herald-result", signal);

		const [diffStats, originStamp] = await Promise.all([
			computeTreeDiffStats(gitCommonDir, baseTreeOid, resultTreeOid, { signal }),
			observeOriginStamp(originRoot, { signal }),
		]);

		return await persistSnapManifest({
			sessionDir,
			parentSessionId,
			originRoot,
			group,
			provenance,
			pendingMembers: [
				{
					originRepoRoot: originRoot,
					gitCommonDir,
					basePinOid: baseCommitOid,
					resultPinOid: resultCommitOid,
					member: {
						relRoot: ".",
						vcs,
						hashAlgo,
						baseTreeOid,
						resultTreeOid,
						baseCommitOid,
						resultCommitOid,
						changedFiles: diffStats.changedFiles,
						additions: diffStats.additions,
						deletions: diffStats.deletions,
						originStamp,
					},
				},
			],
			signal,
		});
	}

	// Plain `:loose` directory (or pure non-colocated jj without git backing)
	const resolvedBaseDir = await realpath(baseDir ?? originRoot);
	const [baseFiles, resultFiles, originStamp] = await Promise.all([
		scanLooseDirectory(resolvedBaseDir, "sha1", excludePaths),
		scanLooseDirectory(workingDir, "sha1", excludePaths),
		observeOriginStamp(originRoot, { signal }),
	]);
	const built = buildLooseMemberFromFileSets(baseFiles, resultFiles, "sha1");

	return await persistSnapManifest({
		sessionDir,
		parentSessionId,
		originRoot,
		group,
		provenance,
		pendingMembers: [
			{
				originRepoRoot: originRoot,
				loosePack: built.pack,
				member: {
					relRoot: ":loose",
					vcs: "loose",
					hashAlgo: "sha1",
					baseTreeOid: built.baseTreeOid,
					resultTreeOid: built.resultTreeOid,
					changedFiles: built.changedFiles,
					additions: built.additions,
					deletions: built.deletions,
					originStamp,
				},
			},
		],
		signal,
	});
}

interface PendingMember {
	originRepoRoot: string;
	gitCommonDir?: string;
	basePinOid?: string;
	resultPinOid?: string;
	loosePack?: Buffer;
	member: SnapMemberRecord;
}

async function persistSnapManifest(options: {
	sessionDir: string;
	parentSessionId: string;
	originRoot: string;
	group?: string;
	provenance: SnapManifestV1["provenance"];
	pendingMembers: PendingMember[];
	signal?: AbortSignal;
}): Promise<SnapManifestV1> {
	const { sessionDir, parentSessionId, originRoot, group, provenance, signal } = options;
	const sortedPending = [...options.pendingMembers].sort((a, b) =>
		a.member.relRoot < b.member.relRoot ? -1 : a.member.relRoot > b.member.relRoot ? 1 : 0,
	);

	const snapId = computeSnapId({
		parentSessionId,
		originRoot,
		provenance,
		members: sortedPending.map((p) => p.member),
	});
	const hex = snapHex(snapId);
	const snapsDir = await ensureSnapsDir(sessionDir);

	const finalizedMembers: SnapMemberRecord[] = [];
	for (let idx = 0; idx < sortedPending.length; idx++) {
		const item = sortedPending[idx];
		if (!item) continue;
		const member: SnapMemberRecord = { ...item.member };

		if (item.gitCommonDir && item.basePinOid && item.resultPinOid) {
			const pinnedBaseRef = `refs/herald/snaps/${hex}/${idx}/base`;
			const pinnedResultRef = `refs/herald/snaps/${hex}/${idx}/result`;
			await withRepoLock(item.originRepoRoot, async () => {
				await pinSnapRefs(
					item.gitCommonDir as string,
					[
						{ refName: pinnedBaseRef, oid: item.basePinOid as string },
						{ refName: pinnedResultRef, oid: item.resultPinOid as string },
					],
					signal,
				);
			});
			member.pinnedBaseRef = pinnedBaseRef;
			member.pinnedResultRef = pinnedResultRef;
		}

		if (item.loosePack) {
			const packName = loosePackFileName(snapId);
			await writeBufferAtomic(join(snapsDir, packName), item.loosePack, 0o600);
			member.deltaPackFile = packName;
		}

		finalizedMembers.push(member);
	}

	const empty = finalizedMembers.every((m) => m.baseTreeOid === m.resultTreeOid && m.changedFiles.length === 0);
	const manifest: SnapManifestV1 = {
		version: 1,
		snapId,
		parentSessionId,
		originRoot,
		...(group !== undefined && { group }),
		createdAt: Date.now(),
		empty,
		provenance,
		members: finalizedMembers,
	};

	await writeJsonAtomic(snapManifestPath(sessionDir, snapId), manifest);
	return manifest;
}

// ---------------------------------------------------------------------------
// Read, List, Diff, Export & Cold Re-materialization
// ---------------------------------------------------------------------------

function isValidSnapManifest(value: unknown, expectedSnapId?: SnapId): value is SnapManifestV1 {
	if (!isPlainRecord(value)) return false;
	if (value.version !== 1) return false;
	if (!isSnapId(value.snapId)) return false;
	if (expectedSnapId && value.snapId !== expectedSnapId) return false;
	if (typeof value.parentSessionId !== "string" || typeof value.originRoot !== "string") return false;
	if (typeof value.createdAt !== "number" || typeof value.empty !== "boolean") return false;
	if (!isPlainRecord(value.provenance) || !Array.isArray(value.members)) return false;
	return true;
}

export async function readSnap(sessionDir: string, snapId: SnapId): Promise<SnapManifestV1 | undefined> {
	if (!isSnapId(snapId)) return undefined;
	const parsed = await readJson<unknown>(snapManifestPath(sessionDir, snapId));
	return isValidSnapManifest(parsed, snapId) ? parsed : undefined;
}

export interface ListSnapsFilter {
	group?: string;
	agentId?: string;
	runId?: string;
	originRoot?: string;
	kind?: "run" | "combined";
}

export async function listSnaps(sessionDir: string, filter?: ListSnapsFilter): Promise<SnapManifestV1[]> {
	const dir = join(sessionDir, "snaps");
	const entries = await ignoreNotFound(readdir(dir), []);
	const manifests: SnapManifestV1[] = [];
	const targetOrigin = filter?.originRoot
		? await ignoreNotFound(realpath(filter.originRoot), filter.originRoot)
		: undefined;

	for (const name of entries) {
		if (!name.endsWith(".json")) continue;
		const parsed = await readJson<unknown>(join(dir, name));
		if (!isValidSnapManifest(parsed)) continue;
		if (filter?.group !== undefined && parsed.group !== filter.group) continue;
		if (targetOrigin !== undefined && parsed.originRoot !== targetOrigin) continue;
		if (filter?.kind !== undefined && parsed.provenance.kind !== filter.kind) continue;
		if (filter?.agentId !== undefined) {
			if (parsed.provenance.kind !== "run" || parsed.provenance.agentId !== filter.agentId) continue;
		}
		if (filter?.runId !== undefined) {
			const matchesRun =
				parsed.provenance.kind === "run"
					? parsed.provenance.runId === filter.runId
					: parsed.provenance.runIds.includes(filter.runId);
			if (!matchesRun) continue;
		}
		manifests.push(parsed);
	}
	manifests.sort((a, b) => b.createdAt - a.createdAt || (a.snapId < b.snapId ? -1 : 1));
	return manifests;
}

export interface SnapDiffOptions {
	paths?: readonly string[];
	step?: boolean;
	signal?: AbortSignal;
}

export interface SnapDiffResult {
	snapId: SnapId;
	diff: string;
	changedFiles: WorkspaceFileChange[];
	additions: number;
	deletions: number;
	step: boolean;
	fromSnapId?: SnapId;
}

function filterMemberPaths(relRoot: string, paths?: readonly string[]): string[] | undefined {
	if (!paths || paths.length === 0) return undefined;
	if (relRoot === "." || relRoot === ":loose") return [...paths];
	const prefix = `${relRoot}/`;
	const matched: string[] = [];
	for (const p of paths) {
		if (p === relRoot) return [];
		if (p.startsWith(prefix)) matched.push(p.slice(prefix.length));
	}
	return matched;
}

export async function diffSnap(sessionDir: string, snapId: SnapId, options?: SnapDiffOptions): Promise<SnapDiffResult> {
	const manifest = await readSnap(sessionDir, snapId);
	if (!manifest) {
		throw new Error(`Snapshot ${snapId} not found.`);
	}
	const signal = options?.signal;
	let parentSnap: SnapManifestV1 | undefined;
	if (options?.step && manifest.provenance.kind === "run" && manifest.provenance.parentSnapId) {
		parentSnap = await readSnap(sessionDir, manifest.provenance.parentSnapId);
	}

	const diffChunks: string[] = [];
	const allChanged: WorkspaceFileChange[] = [];
	let totalAdd = 0;
	let totalDel = 0;

	for (const member of manifest.members) {
		const parentMember = parentSnap?.members.find((m) => m.relRoot === member.relRoot);
		const fromTreeOid = parentMember ? parentMember.resultTreeOid : member.baseTreeOid;
		const toTreeOid = member.resultTreeOid;

		if (member.vcs === "loose" && member.deltaPackFile) {
			const packBuf = await readFile(join(sessionDir, "snaps", member.deltaPackFile));
			const parsed = parseRevisionPack({ base: member.baseTreeOid, result: member.resultTreeOid, pack: packBuf });
			const beforeMap = new Map<string, { mode: number; oid: string; data: Buffer }>();
			const afterMap = new Map<string, { mode: number; oid: string; data: Buffer }>();

			let beforeEntries = parsed.before;
			let beforeObjects = parsed.objects;
			if (parentMember?.deltaPackFile) {
				const pPack = await readFile(join(sessionDir, "snaps", parentMember.deltaPackFile));
				const pParsed = parseRevisionPack({
					base: parentMember.baseTreeOid,
					result: parentMember.resultTreeOid,
					pack: pPack,
				});
				beforeEntries = pParsed.after;
				beforeObjects = pParsed.objects;
			}

			for (const entry of beforeEntries) {
				if (!entry.mode) continue;
				const obj = beforeObjects.get(entry.oid);
				if (obj?.type === "blob") beforeMap.set(entry.path, { mode: entry.mode, oid: entry.oid, data: obj.data });
			}
			for (const entry of parsed.after) {
				if (!entry.mode) continue;
				const obj = parsed.objects.get(entry.oid);
				if (obj?.type === "blob") afterMap.set(entry.path, { mode: entry.mode, oid: entry.oid, data: obj.data });
			}

			const allPaths = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort();
			const requestedSet = options?.paths ? new Set(options.paths) : undefined;
			for (const relPath of allPaths) {
				if (requestedSet && !requestedSet.has(relPath)) continue;
				const b = beforeMap.get(relPath);
				const a = afterMap.get(relPath);
				if (b && a && b.oid === a.oid && b.mode === a.mode) continue;
				const status: WorkspaceFileChange["status"] = !b ? "added" : !a ? "deleted" : "modified";
				const { patch, additions, deletions } = await diffBuffersWithGit(relPath, b?.data, a?.data, signal);
				if (patch) diffChunks.push(patch);
				allChanged.push({ path: relPath, status, additions, deletions });
				totalAdd += additions;
				totalDel += deletions;
			}
			continue;
		}

		const gitCommonDir = member.originStamp.gitCommonDir;
		if (!gitCommonDir) {
			throw new Error(`Snapshot member ${member.relRoot} has no backing Git object store.`);
		}

		const memberPaths = filterMemberPaths(member.relRoot, options?.paths);
		if (options?.paths && memberPaths && memberPaths.length === 0 && !options.paths.includes(member.relRoot)) {
			continue;
		}
		const prefix = member.relRoot === "." ? "" : `${member.relRoot}/`;
		const pathArgs = memberPaths && memberPaths.length > 0 ? ["--", ...memberPaths] : [];

		if (fromTreeOid === toTreeOid) continue;

		const [stats, patchBuf] = await Promise.all([
			computeTreeDiffStats(gitCommonDir, fromTreeOid, toTreeOid, {
				prefix,
				paths: memberPaths && memberPaths.length > 0 ? memberPaths : undefined,
				signal,
			}),
			execGitBuffer(
				[
					"--git-dir",
					gitCommonDir,
					"diff",
					"--no-renames",
					"--binary",
					"--no-ext-diff",
					"--no-textconv",
					"--no-color",
					`--src-prefix=a/${prefix}`,
					`--dst-prefix=b/${prefix}`,
					fromTreeOid,
					toTreeOid,
					...pathArgs,
				],
				{ signal },
			),
		]);
		if (patchBuf.length > 0) diffChunks.push(patchBuf.toString("utf8"));
		allChanged.push(...stats.changedFiles);
		totalAdd += stats.additions;
		totalDel += stats.deletions;
	}

	return {
		snapId,
		diff: diffChunks.join(""),
		changedFiles: allChanged,
		additions: totalAdd,
		deletions: totalDel,
		step: Boolean(options?.step && parentSnap),
		...(parentSnap !== undefined && { fromSnapId: parentSnap.snapId }),
	};
}

async function resolveRealOrAncestor(targetPath: string): Promise<string> {
	const resolved = resolve(targetPath);
	const direct = await realpath(resolved).catch(() => undefined);
	if (direct) return direct;
	const missingSegments: string[] = [];
	let cur = resolved;
	while (true) {
		const parent = dirname(cur);
		if (parent === cur) return resolved;
		missingSegments.unshift(basename(cur));
		const parentReal = await realpath(parent).catch(() => undefined);
		if (parentReal) return join(parentReal, ...missingSegments);
		cur = parent;
	}
}

export async function exportSnap(
	sessionDir: string,
	snapId: SnapId,
	destDir: string,
	side: "base" | "result" = "result",
	options?: { signal?: AbortSignal },
): Promise<void> {
	const manifest = await readSnap(sessionDir, snapId);
	if (!manifest) {
		throw new Error(`Snapshot ${snapId} not found.`);
	}

	const resolvedDest = resolve(destDir);
	const resolvedOrigin = resolve(manifest.originRoot);
	const [realDest, realOrigin] = await Promise.all([
		resolveRealOrAncestor(resolvedDest),
		realpath(resolvedOrigin).catch(() => resolvedOrigin),
	]);
	if (isWithinDirectory(resolvedOrigin, resolvedDest) || isWithinDirectory(realOrigin, realDest)) {
		throw new Error(`Refusing to export snapshot ${snapId} into Main repository (${manifest.originRoot}).`);
	}

	const existingStat = await ignoreNotFound(lstat(resolvedDest), undefined);
	if (existingStat) {
		if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
			throw new Error(`Refusing to export snapshot ${snapId} into non-directory or symlink: ${destDir}`);
		}
		const existingEntries = await readdir(resolvedDest);
		if (existingEntries.length > 0) {
			throw new Error(`Refusing to export snapshot ${snapId} into non-empty directory: ${destDir}`);
		}
	}

	await mkdir(resolvedDest, { recursive: true, mode: 0o700 });

	for (const member of manifest.members) {
		const targetDir = member.relRoot === "." || member.relRoot === ":loose" ? destDir : join(destDir, member.relRoot);
		await mkdir(targetDir, { recursive: true, mode: 0o700 });

		if (member.vcs === "loose" && member.deltaPackFile) {
			const packBuf = await readFile(join(sessionDir, "snaps", member.deltaPackFile));
			const parsed = parseRevisionPack({ base: member.baseTreeOid, result: member.resultTreeOid, pack: packBuf });
			const entries = side === "base" ? parsed.before : parsed.after;
			await materializeMemoryTree(parsed, entries, targetDir, false);
			continue;
		}

		const gitCommonDir = member.originStamp.gitCommonDir;
		if (!gitCommonDir) {
			throw new Error(`Snapshot member ${member.relRoot} has no backing Git object store.`);
		}
		const treeOid = side === "base" ? member.baseTreeOid : member.resultTreeOid;
		const tmpDir = await mkdtemp(join(tmpdir(), "herald-export-idx-"));
		const tempIndex = join(tmpDir, "index");
		const env = { GIT_INDEX_FILE: tempIndex };
		try {
			await execGit(["--git-dir", gitCommonDir, "read-tree", treeOid], { env, signal: options?.signal });
			const prefix = targetDir.endsWith(sep) ? targetDir : `${targetDir}${sep}`;
			await execGit(["--git-dir", gitCommonDir, "checkout-index", "-a", "-f", `--prefix=${prefix}`], {
				env,
				signal: options?.signal,
			});
		} finally {
			await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		}
	}
}

// ---------------------------------------------------------------------------
// Shared checkout mounting helpers (copyFiles, symlinkDirs, setup)
// ---------------------------------------------------------------------------

export async function mountCheckoutExtras(options: {
	originRepoRoot: string;
	checkoutRepoPath: string;
	gitCommonDir?: string;
	worktreeConfig?: WorktreeConfig;
	signal?: AbortSignal;
}): Promise<string[]> {
	const { originRepoRoot, checkoutRepoPath, gitCommonDir, worktreeConfig, signal } = options;
	const symlinkedPaths: string[] = [];

	// 1. copyFiles
	const copyFiles = worktreeConfig?.copyFiles ?? DEFAULT_COPY_FILES;
	for (const rel of copyFiles) {
		const src = resolve(originRepoRoot, rel);
		const dest = resolve(checkoutRepoPath, rel);
		if (!isWithinDirectory(originRepoRoot, src) || !isWithinDirectory(checkoutRepoPath, dest)) {
			throw new Error(`copyFiles path "${rel}" escapes repository root.`);
		}
		if (!(await isRegularFileWithinSize(src, MAX_COPY_FILE_BYTES))) continue;
		if (await pathEntryExists(dest)) continue;
		await mkdir(dirname(dest), { recursive: true });
		await copyFile(src, dest);
	}

	// 2. symlinkDirs (must exist in originRepoRoot and be gitignored when in a Git repo)
	const symlinkDirs = worktreeConfig?.symlinkDirs ?? [];
	for (const rel of symlinkDirs) {
		const src = resolve(originRepoRoot, rel);
		const dest = resolve(checkoutRepoPath, rel);
		if (!isWithinDirectory(originRepoRoot, src) || !isWithinDirectory(checkoutRepoPath, dest)) {
			throw new Error(`symlinkDirs path "${rel}" escapes repository root.`);
		}
		const srcInfo = await ignoreNotFound(lstat(src), undefined);
		if (!srcInfo?.isDirectory()) continue;

		if (gitCommonDir) {
			const relPosix = toPosix(rel).replace(/\/+$/, "");
			const ignoreCheck = await runGitBuffer(
				["--git-dir", gitCommonDir, "--work-tree", originRepoRoot, "check-ignore", "-q", "--", `${relPosix}/`],
				{ cwd: originRepoRoot, signal },
			);
			if (ignoreCheck.exitCode !== 0) {
				throw new Error(
					`symlinkDirs entry "${rel}" in ${originRepoRoot} is not ignored by Git. Add it to .gitignore before symlinking.`,
				);
			}
		}

		if (await pathEntryExists(dest)) continue;
		await mkdir(dirname(dest), { recursive: true });
		await symlink(src, dest, "dir");
		symlinkedPaths.push(dest);
	}

	return symlinkedPaths;
}

export async function runCheckoutSetup(
	checkoutDir: string,
	worktreeConfig?: WorktreeConfig,
	signal?: AbortSignal,
): Promise<void> {
	if (!worktreeConfig?.setup) return;
	const shell = process.platform === "win32" ? "cmd" : "sh";
	const shellArgs = process.platform === "win32" ? ["/c", worktreeConfig.setup] : ["-c", worktreeConfig.setup];
	const timeoutMs = (worktreeConfig.setupTimeoutSec ?? DEFAULT_SETUP_TIMEOUT_SEC) * 1000;
	try {
		await execFileAsync(shell, shellArgs, {
			cwd: checkoutDir,
			timeout: timeoutMs,
			maxBuffer: MAX_GIT_BUFFER,
			signal,
			killSignal: "SIGKILL",
		});
	} catch (error) {
		throw new Error(`Worktree setup command failed in ${checkoutDir}: ${errorMessage(error)}`);
	}
}

export interface ReconstructCheckoutOptions {
	sessionDir: string;
	snapId: SnapId;
	checkoutDir: string;
	worktreeConfig?: WorktreeConfig;
	side?: "base" | "result";
	signal?: AbortSignal;
}

export interface ReconstructedCheckout {
	snapId: SnapId;
	checkoutDir: string;
	originRoot: string;
	symlinkedPaths: string[];
	members: Array<{
		relRoot: string;
		vcs: SnapMemberRecord["vcs"];
		originRepoRoot: string;
		checkoutRepoPath: string;
		worktreeLinked: boolean;
		baseCommitId?: string;
	}>;
}

export async function reconstructCheckoutFromSnap(options: ReconstructCheckoutOptions): Promise<ReconstructedCheckout> {
	const { sessionDir, snapId, checkoutDir, worktreeConfig, side = "result", signal } = options;
	const manifest = await readSnap(sessionDir, snapId);
	if (!manifest) {
		throw new Error(`Snapshot ${snapId} not found.`);
	}

	await mkdir(dirname(checkoutDir), { recursive: true });
	if (await pathEntryExists(checkoutDir)) {
		for (const member of manifest.members) {
			if (member.vcs !== "git" && member.vcs !== "colocated-jj") continue;
			const originRepoRoot =
				member.relRoot === "." || member.relRoot === ":loose"
					? manifest.originRoot
					: join(manifest.originRoot, member.relRoot);
			const checkoutRepoPath =
				member.relRoot === "." || member.relRoot === ":loose" ? checkoutDir : join(checkoutDir, member.relRoot);
			await withRepoLock(originRepoRoot, async () => {
				await runGitBuffer(["-C", originRepoRoot, "worktree", "remove", "--force", checkoutRepoPath], {
					signal,
				}).catch(() => {});
				await runGitBuffer(["-C", originRepoRoot, "worktree", "prune"], { signal }).catch(() => {});
			}).catch(() => {});
		}
		await rm(checkoutDir, { recursive: true, force: true }).catch(() => {});
	}
	const symlinkedPaths: string[] = [];
	const reconstructedMembers: ReconstructedCheckout["members"] = [];

	const isSingleRoot =
		manifest.members.length === 1 &&
		(manifest.members[0]?.relRoot === "." || manifest.members[0]?.relRoot === ":loose");
	if (!isSingleRoot) {
		await mkdir(checkoutDir, { recursive: true, mode: 0o700 });
	}

	for (const member of manifest.members) {
		const originRepoRoot =
			member.relRoot === "." || member.relRoot === ":loose"
				? manifest.originRoot
				: join(manifest.originRoot, member.relRoot);
		const checkoutRepoPath =
			member.relRoot === "." || member.relRoot === ":loose" ? checkoutDir : join(checkoutDir, member.relRoot);

		if (member.vcs === "loose" && member.deltaPackFile) {
			await mkdir(checkoutRepoPath, { recursive: true, mode: 0o700 });
			const packBuf = await readFile(join(sessionDir, "snaps", member.deltaPackFile));
			const parsed = parseRevisionPack({ base: member.baseTreeOid, result: member.resultTreeOid, pack: packBuf });
			await materializeMemoryTree(parsed, side === "base" ? parsed.before : parsed.after, checkoutRepoPath, false);
			const links = await mountCheckoutExtras({
				originRepoRoot,
				checkoutRepoPath,
				worktreeConfig,
				signal,
			});
			symlinkedPaths.push(...links);
			reconstructedMembers.push({
				relRoot: member.relRoot,
				vcs: member.vcs,
				originRepoRoot,
				checkoutRepoPath,
				worktreeLinked: false,
			});
			continue;
		}

		const gitCommonDir = member.originStamp.gitCommonDir;
		if (!gitCommonDir) {
			throw new Error(`Snapshot member ${member.relRoot} has no backing Git object store.`);
		}

		const treeOid = side === "base" ? member.baseTreeOid : member.resultTreeOid;
		let commitOid = side === "base" ? member.baseCommitOid : member.resultCommitOid;
		const pinnedRef = side === "base" ? member.pinnedBaseRef : member.pinnedResultRef;

		if (pinnedRef) {
			const resolved = await runGitBuffer(
				["--git-dir", gitCommonDir, "rev-parse", "--verify", `${pinnedRef}^{commit}`],
				{
					signal,
				},
			);
			if (resolved.exitCode === 0) {
				commitOid = resolved.stdout.toString("utf8").trim();
			}
		}
		if (!commitOid) {
			commitOid = await createLightweightCommit(gitCommonDir, treeOid, undefined, "herald-reconstruct", signal);
		}
		let baseCommitOid = member.baseCommitOid;
		if (member.pinnedBaseRef) {
			const resolvedBase = await runGitBuffer(
				["--git-dir", gitCommonDir, "rev-parse", "--verify", `${member.pinnedBaseRef}^{commit}`],
				{ signal },
			);
			if (resolvedBase.exitCode === 0) {
				baseCommitOid = resolvedBase.stdout.toString("utf8").trim();
			}
		}
		if (!baseCommitOid) {
			baseCommitOid =
				member.baseTreeOid === treeOid
					? commitOid
					: await createLightweightCommit(gitCommonDir, member.baseTreeOid, undefined, "herald-base", signal);
		}

		let worktreeLinked = false;
		if (member.vcs === "git" || member.vcs === "colocated-jj") {
			await withRepoLock(originRepoRoot, async () => {
				await mkdir(dirname(checkoutRepoPath), { recursive: true });
				if (await pathEntryExists(checkoutRepoPath)) {
					await runGitBuffer(["-C", originRepoRoot, "worktree", "remove", "--force", checkoutRepoPath], {
						signal,
					}).catch(() => {});
					await rm(checkoutRepoPath, { recursive: true, force: true }).catch(() => {});
					await runGitBuffer(["-C", originRepoRoot, "worktree", "prune"], { signal }).catch(() => {});
				}
				await execGit(["-C", originRepoRoot, "worktree", "add", "--detach", checkoutRepoPath, commitOid as string], {
					signal,
				});
			});
			worktreeLinked = true;
		} else {
			await mkdir(checkoutRepoPath, { recursive: true, mode: 0o700 });
			const tmpDir = await mkdtemp(join(tmpdir(), "herald-reconstruct-idx-"));
			const tempIndex = join(tmpDir, "index");
			const env = { GIT_INDEX_FILE: tempIndex };
			try {
				await execGit(["--git-dir", gitCommonDir, "read-tree", treeOid], { env, signal });
				const prefix = checkoutRepoPath.endsWith(sep) ? checkoutRepoPath : `${checkoutRepoPath}${sep}`;
				await execGit(["--git-dir", gitCommonDir, "checkout-index", "-a", "-f", `--prefix=${prefix}`], {
					env,
					signal,
				});
			} finally {
				await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
			}
		}

		const links = await mountCheckoutExtras({
			originRepoRoot,
			checkoutRepoPath,
			gitCommonDir,
			worktreeConfig,
			signal,
		});
		symlinkedPaths.push(...links);
		reconstructedMembers.push({
			relRoot: member.relRoot,
			vcs: member.vcs,
			originRepoRoot,
			checkoutRepoPath,
			worktreeLinked,
			...(baseCommitOid ? { baseCommitId: baseCommitOid } : {}),
		});
	}

	await runCheckoutSetup(checkoutDir, worktreeConfig, signal);

	return {
		snapId,
		checkoutDir,
		originRoot: manifest.originRoot,
		symlinkedPaths,
		members: reconstructedMembers,
	};
}

// ---------------------------------------------------------------------------
// 2..16-Way combineSnaps
// ---------------------------------------------------------------------------

export interface CombineSnapsOptions {
	sessionDir: string;
	snapIds: readonly SnapId[];
	parentSessionId?: string;
	group?: string;
	signal?: AbortSignal;
}

export type CombineSnapsResult =
	{ ok: true; manifest: SnapManifestV1; existing: boolean } | { ok: false; conflicts: string[] };

export function parseMergeTreeConflictPaths(stdout: string): string[] {
	const lines = stdout.split(/\r?\n/);
	const conflicts: string[] = [];
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i]?.trim() ?? "";
		if (!line) break;
		conflicts.push(line);
	}
	return conflicts;
}

export async function mergeFileThreeWay(
	baseBuf: Buffer,
	oursBuf: Buffer,
	theirsBuf: Buffer,
	signal?: AbortSignal,
): Promise<{ ok: true; data: Buffer } | { ok: false }> {
	if (isLikelyBinary(baseBuf) || isLikelyBinary(oursBuf) || isLikelyBinary(theirsBuf)) {
		return { ok: false };
	}
	const tmpDir = await mkdtemp(join(tmpdir(), "herald-merge3-"));
	try {
		const baseFile = join(tmpDir, "base");
		const oursFile = join(tmpDir, "ours");
		const theirsFile = join(tmpDir, "theirs");
		await Promise.all([writeFile(baseFile, baseBuf), writeFile(oursFile, oursBuf), writeFile(theirsFile, theirsBuf)]);
		const res = await runGitBuffer(["merge-file", "-p", oursFile, baseFile, theirsFile], { signal });
		if (res.exitCode === 0) {
			return { ok: true, data: res.stdout };
		}
		return { ok: false };
	} finally {
		await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
	}
}

export async function combineSnaps(options: CombineSnapsOptions): Promise<CombineSnapsResult> {
	const { sessionDir, snapIds, group, signal } = options;
	if (snapIds.length < 2 || snapIds.length > 16) {
		throw new Error(`combineSnaps requires 2 to 16 snapshots (received ${snapIds.length}).`);
	}
	if (new Set(snapIds).size !== snapIds.length) {
		throw new Error("combineSnaps requires distinct SnapIds.");
	}
	for (const id of snapIds) {
		if (!isSnapId(id)) throw new Error(`Invalid SnapId: ${id}`);
	}

	const manifests: SnapManifestV1[] = [];
	for (const id of snapIds) {
		const loaded = await readSnap(sessionDir, id);
		if (!loaded) throw new Error(`Snapshot ${id} not found.`);
		manifests.push(loaded);
	}

	const first = manifests[0];
	if (!first) throw new Error("No snapshots to combine.");
	const originRoot = first.originRoot;
	const parentSessionId = options.parentSessionId ?? first.parentSessionId;

	for (const m of manifests.slice(1)) {
		if (m.originRoot !== originRoot) {
			throw new Error(`Cannot combine snapshots from different originRoots: ${originRoot} vs ${m.originRoot}.`);
		}
	}

	const runIds = new Set<string>();
	for (const m of manifests) {
		if (m.provenance.kind === "run") runIds.add(m.provenance.runId);
		else for (const r of m.provenance.runIds) runIds.add(r);
	}
	const provenance: SnapManifestV1["provenance"] = {
		kind: "combined",
		inputs: [...snapIds],
		runIds: [...runIds].sort(),
	};

	// Group members by relRoot across all input snaps
	const relRoots = [...new Set(manifests.flatMap((m) => m.members.map((mem) => mem.relRoot)))].sort();
	const conflicts: string[] = [];
	const pendingMembers: PendingMember[] = [];

	for (const relRoot of relRoots) {
		const membersForRoot = manifests
			.map((m) => m.members.find((mem) => mem.relRoot === relRoot))
			.filter((m): m is SnapMemberRecord => m !== undefined);
		const firstMem = membersForRoot[0];
		if (!firstMem) continue;

		if (firstMem.vcs === "loose") {
			// 3-way merge across loose packs
			const parsedList = await Promise.all(
				membersForRoot.map(async (mem) => {
					if (!mem.deltaPackFile) throw new Error(`Missing loose pack for member ${relRoot}.`);
					const pack = await readFile(join(sessionDir, "snaps", mem.deltaPackFile));
					return parseRevisionPack({ base: mem.baseTreeOid, result: mem.resultTreeOid, pack });
				}),
			);
			const firstParsed = parsedList[0];
			if (!firstParsed) continue;

			const toFileMap = (entries: readonly TreeEntry[], objects: ReadonlyMap<string, CasObject>) => {
				const map = new Map<string, ScannedLooseFile>();
				for (const e of entries) {
					if (!e.mode) continue;
					const obj = objects.get(e.oid);
					if (obj?.type === "blob") {
						map.set(e.path, { path: e.path, mode: e.mode, oid: e.oid, data: obj.data });
					}
				}
				return map;
			};

			const baseMap = toFileMap(firstParsed.before, firstParsed.objects);
			const currentMap = toFileMap(firstParsed.after, firstParsed.objects);

			for (let i = 1; i < parsedList.length; i++) {
				const parsed = parsedList[i];
				if (!parsed) continue;
				const stepBase = toFileMap(parsed.before, parsed.objects);
				const stepAfter = toFileMap(parsed.after, parsed.objects);
				const allPaths = [...new Set([...currentMap.keys(), ...stepBase.keys(), ...stepAfter.keys()])].sort();

				for (const relPath of allPaths) {
					const b = stepBase.get(relPath);
					const ours = currentMap.get(relPath);
					const theirs = stepAfter.get(relPath);

					const sameFile = (x?: ScannedLooseFile, y?: ScannedLooseFile) =>
						(!x && !y) || (Boolean(x && y) && x?.oid === y?.oid && x?.mode === y?.mode);

					// Theirs unchanged relative to base -> keep ours
					if (sameFile(b, theirs)) continue;
					// Ours unchanged relative to base -> take theirs
					if (sameFile(b, ours)) {
						if (theirs) currentMap.set(relPath, theirs);
						else currentMap.delete(relPath);
						continue;
					}
					// Both made identical edit
					if (sameFile(ours, theirs)) continue;
					// Both modified regular text file with same mode -> attempt 3-way merge
					if (b && ours && theirs && ours.mode === theirs.mode) {
						const merged = await mergeFileThreeWay(b.data, ours.data, theirs.data, signal);
						if (merged.ok) {
							currentMap.set(relPath, {
								path: relPath,
								mode: ours.mode,
								oid: hashGitObject(firstParsed.algo, "blob", merged.data),
								data: merged.data,
							});
							continue;
						}
					}
					conflicts.push(relPath);
				}
			}

			if (conflicts.length === 0) {
				const baseFiles = [...baseMap.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
				const resultFiles = [...currentMap.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
				const built = buildLooseMemberFromFileSets(baseFiles, resultFiles, firstParsed.algo);
				pendingMembers.push({
					originRepoRoot: originRoot,
					loosePack: built.pack,
					member: {
						relRoot: ":loose",
						vcs: "loose",
						hashAlgo: firstParsed.algo,
						baseTreeOid: built.baseTreeOid,
						resultTreeOid: built.resultTreeOid,
						changedFiles: built.changedFiles,
						additions: built.additions,
						deletions: built.deletions,
						originStamp: firstMem.originStamp,
					},
				});
			}
			continue;
		}

		// Git / jj member sequential merge-tree
		const gitCommonDir = firstMem.originStamp.gitCommonDir;
		if (!gitCommonDir) {
			throw new Error(`Snapshot member ${relRoot} has no backing Git object store.`);
		}
		const originRepoRoot = relRoot === "." ? originRoot : join(originRoot, relRoot);
		const prefix = relRoot === "." ? "" : `${relRoot}/`;

		const ensureCommit = async (mem: SnapMemberRecord, side: "base" | "result"): Promise<string> => {
			const existing = side === "base" ? mem.baseCommitOid : mem.resultCommitOid;
			if (existing) {
				const check = await runGitBuffer(["--git-dir", gitCommonDir, "cat-file", "-e", `${existing}^{commit}`], {
					signal,
				});
				if (check.exitCode === 0) return existing;
			}
			const tree = side === "base" ? mem.baseTreeOid : mem.resultTreeOid;
			return await createLightweightCommit(gitCommonDir, tree, undefined, `herald-combine-${side}`, signal);
		};

		const baseTreeOid = firstMem.baseTreeOid;
		const baseCommitOid = await ensureCommit(firstMem, "base");
		let currentTreeOid = firstMem.resultTreeOid;
		let currentCommitOid = await ensureCommit(firstMem, "result");

		let memberFailed = false;
		for (let i = 1; i < membersForRoot.length; i++) {
			const nextMem = membersForRoot[i];
			if (!nextMem) continue;
			if (nextMem.baseTreeOid === nextMem.resultTreeOid) continue;

			const nextBaseCommit = await ensureCommit(nextMem, "base");
			const nextResultCommit = await ensureCommit(nextMem, "result");

			const mergeRes = await runGitBuffer(
				[
					"--git-dir",
					gitCommonDir,
					"merge-tree",
					"--write-tree",
					"--name-only",
					`--merge-base=${nextBaseCommit}`,
					currentCommitOid,
					nextResultCommit,
				],
				{ signal },
			);
			if (mergeRes.exitCode !== 0) {
				const rawConflicts = parseMergeTreeConflictPaths(mergeRes.stdout.toString("utf8"));
				if (rawConflicts.length > 0) {
					for (const p of rawConflicts) conflicts.push(`${prefix}${p}`);
				} else {
					conflicts.push(`${prefix}(merge failed: ${mergeRes.stderr.toString("utf8").trim()})`);
				}
				memberFailed = true;
				break;
			}
			const mergedTree = mergeRes.stdout.toString("utf8").trim().split("\n")[0]?.trim();
			if (!mergedTree || !OID.test(mergedTree)) {
				throw new Error(`Unexpected git merge-tree output for ${relRoot}.`);
			}
			currentTreeOid = mergedTree;
			currentCommitOid =
				currentTreeOid === baseTreeOid
					? baseCommitOid
					: await createLightweightCommit(gitCommonDir, currentTreeOid, baseCommitOid, "herald-combined", signal);
		}

		if (!memberFailed) {
			const [diffStats, originStamp] = await Promise.all([
				computeTreeDiffStats(gitCommonDir, baseTreeOid, currentTreeOid, { prefix, signal }),
				observeOriginStamp(originRepoRoot, { signal }),
			]);
			pendingMembers.push({
				originRepoRoot,
				gitCommonDir,
				basePinOid: baseCommitOid,
				resultPinOid: currentCommitOid,
				member: {
					relRoot,
					vcs: firstMem.vcs,
					hashAlgo: firstMem.hashAlgo,
					baseTreeOid,
					resultTreeOid: currentTreeOid,
					baseCommitOid,
					resultCommitOid: currentCommitOid,
					changedFiles: diffStats.changedFiles,
					additions: diffStats.additions,
					deletions: diffStats.deletions,
					originStamp,
				},
			});
		}
	}

	if (conflicts.length > 0) {
		return { ok: false, conflicts: [...new Set(conflicts)].sort() };
	}

	const expectedSnapId = computeSnapId({
		parentSessionId,
		originRoot,
		provenance,
		members: pendingMembers.map((p) => p.member),
	});
	const existingManifest = await readSnap(sessionDir, expectedSnapId);
	if (existingManifest) {
		return { ok: true, manifest: existingManifest, existing: true };
	}

	const manifest = await persistSnapManifest({
		sessionDir,
		parentSessionId,
		originRoot,
		group: group ?? first.group,
		provenance,
		pendingMembers,
		signal,
	});
	return { ok: true, manifest, existing: false };
}

// ---------------------------------------------------------------------------
// HotWorktreeCache (K = 2 default, safe LRU eviction with pinned set)
// ---------------------------------------------------------------------------

export interface HotWorktreeEntry {
	agentId: string;
	agentDir: string;
	sessionDir: string;
	snapId?: SnapId;
	outliveParent?: boolean;
	unconfirmed?: boolean;
	captureFailed?: boolean;
}

export interface HotWorktreeCacheOptions {
	capacity?: number;
	discard?: (agentDir: string, options?: { signal?: AbortSignal }) => Promise<void>;
}

export class HotWorktreeCache {
	readonly capacity: number;
	private readonly discardFn: (agentDir: string, options?: { signal?: AbortSignal }) => Promise<void>;
	/** Insertion-ordered Map: oldest entry is LRU, newest entry is MRU. */
	private readonly entries = new Map<string, HotWorktreeEntry>();
	/** Reference-counted pins per agentId. */
	private readonly pins = new Map<string, number>();

	constructor(options?: HotWorktreeCacheOptions) {
		const cap = options?.capacity ?? 2;
		if (!Number.isSafeInteger(cap) || cap < 0) {
			throw new Error(`Invalid HotWorktreeCache capacity: ${cap}`);
		}
		this.capacity = cap;
		this.discardFn = options?.discard ?? discardAgentWorkspace;
	}

	pin(agentId: string): void {
		this.pins.set(agentId, (this.pins.get(agentId) ?? 0) + 1);
	}

	unpin(agentId: string): void {
		const count = this.pins.get(agentId) ?? 0;
		if (count <= 1) this.pins.delete(agentId);
		else this.pins.set(agentId, count - 1);
	}

	isPinned(agentId: string): boolean {
		return (this.pins.get(agentId) ?? 0) > 0;
	}

	register(entry: HotWorktreeEntry): void {
		this.entries.delete(entry.agentId);
		this.entries.set(entry.agentId, { ...entry });
	}

	touch(agentId: string): void {
		const existing = this.entries.get(agentId);
		if (!existing) return;
		this.entries.delete(agentId);
		this.entries.set(agentId, existing);
	}

	get(agentId: string): HotWorktreeEntry | undefined {
		const entry = this.entries.get(agentId);
		return entry ? { ...entry } : undefined;
	}

	list(): HotWorktreeEntry[] {
		return [...this.entries.values()].map((e) => ({ ...e }));
	}

	size(): number {
		return this.entries.size;
	}

	remove(agentId: string): boolean {
		return this.entries.delete(agentId);
	}

	private isEligibleMetadata(entry: HotWorktreeEntry): entry is HotWorktreeEntry & { snapId: SnapId } {
		if (this.isPinned(entry.agentId)) return false;
		if (entry.outliveParent) return false;
		if (entry.unconfirmed) return false;
		if (entry.captureFailed) return false;
		if (!entry.snapId || !isSnapId(entry.snapId)) return false;
		return true;
	}

	async evictIfNeeded(options?: { signal?: AbortSignal }): Promise<string[]> {
		const evicted: string[] = [];
		const skipped = new Set<string>();

		while (true) {
			const eligible: Array<HotWorktreeEntry & { snapId: SnapId }> = [];
			for (const entry of this.entries.values()) {
				if (skipped.has(entry.agentId)) continue;
				if (this.isEligibleMetadata(entry)) eligible.push(entry);
			}
			if (eligible.length <= this.capacity) break;
			const victim = eligible[0];
			if (!victim) break;

			// Commit-order invariant: verify SnapManifestV1 exists and parses cleanly on disk BEFORE evicting!
			const verified = await readSnap(victim.sessionDir, victim.snapId);
			if (!verified) {
				skipped.add(victim.agentId);
				continue;
			}

			await this.discardFn(victim.agentDir, options);
			this.entries.delete(victim.agentId);
			evicted.push(victim.agentId);
		}
		return evicted;
	}

	async settleAndRegister(entry: HotWorktreeEntry, options?: { signal?: AbortSignal }): Promise<string[]> {
		this.register(entry);
		return await this.evictIfNeeded(options);
	}
}

// ---------------------------------------------------------------------------
// Ergonomic SnapStore facade bound to a sessionDir
// ---------------------------------------------------------------------------

export class SnapStore {
	readonly hotCache: HotWorktreeCache;

	constructor(
		readonly sessionDir: string,
		options?: HotWorktreeCacheOptions,
	) {
		this.hotCache = new HotWorktreeCache(options);
	}

	captureFromWorkspace(options: Omit<CaptureFromWorkspaceOptions, "sessionDir">): Promise<SnapManifestV1> {
		return captureSnapFromWorkspace({ ...options, sessionDir: this.sessionDir });
	}

	captureFromDirectory(options: Omit<CaptureFromDirectoryOptions, "sessionDir">): Promise<SnapManifestV1> {
		return captureSnapFromDirectory({ ...options, sessionDir: this.sessionDir });
	}

	read(snapId: SnapId): Promise<SnapManifestV1 | undefined> {
		return readSnap(this.sessionDir, snapId);
	}

	list(filter?: ListSnapsFilter): Promise<SnapManifestV1[]> {
		return listSnaps(this.sessionDir, filter);
	}

	diff(snapId: SnapId, options?: SnapDiffOptions): Promise<SnapDiffResult> {
		return diffSnap(this.sessionDir, snapId, options);
	}

	export(snapId: SnapId, destDir: string, side: "base" | "result" = "result", options?: { signal?: AbortSignal }) {
		return exportSnap(this.sessionDir, snapId, destDir, side, options);
	}

	reconstructCheckout(options: Omit<ReconstructCheckoutOptions, "sessionDir">): Promise<ReconstructedCheckout> {
		return reconstructCheckoutFromSnap({ ...options, sessionDir: this.sessionDir });
	}

	combine(options: Omit<CombineSnapsOptions, "sessionDir">): Promise<CombineSnapsResult> {
		return combineSnaps({ ...options, sessionDir: this.sessionDir });
	}
}

export function isValidSnapPath(relPath: string): boolean {
	return isSafeRepoPath(relPath) && basename(relPath).length > 0;
}
