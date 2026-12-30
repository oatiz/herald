import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
	copyFile,
	lstat,
	mkdir,
	readdir,
	readFile,
	realpath,
	rm,
	stat,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
	confirmedProcessExit,
	ignoreNotFound,
	isWithinDirectory,
	pathExists,
	readJson,
	writeJsonAtomic,
} from "./io.ts";

export interface JjChangedFile {
	path: string;
	status: "added" | "modified" | "deleted";
}

export interface JjWorkspaceConfig {
	symlinkDirs?: string[];
	copyFiles?: string[];
	setup?: string;
	setupTimeoutSec?: number;
	maxAutoRepos?: number;
	maxNewFileMiB?: number;
	ttlHours?: number;
}

export interface RoutedRepoMember {
	relPath: string;
	slug: string;
	repoRoot: string;
}

export interface RoutedWorkspace {
	kind: "repo" | "umbrella" | "plain";
	originRoot: string;
	subpath: string;
	members: RoutedRepoMember[];
}

export interface CloneMemberRecord {
	relPath: string;
	slug: string;
	originRepoRoot: string;
	sandboxRepoPath: string;
	workspaceName: string;
	baseCommitId: string;
	excludedRelPaths: string[];
	latestCommitId?: string;
}

export interface LooseUmbrellaFileRecord {
	relPath: string;
	baseSha256: string | null;
	baseBackupPath?: string;
}

export interface SandboxRecord {
	version: 3;
	runId: string;
	kind: "repo" | "umbrella" | "plain";
	originCwd: string;
	originRoot: string;
	subpath: string;
	sandboxRoot: string;
	looseBackupRoot?: string;
	workerCwd: string;
	state: "active" | "applied" | "cleaned";
	createdAt: number;
	symlinks: string[];
	members: CloneMemberRecord[];
	looseFiles: LooseUmbrellaFileRecord[];
	warnings: string[];
	cleanedAt?: number;
}

export interface RevertMemberToken {
	repoRoot: string;
	relPrefix: string;
	preCommitId: string;
	changedPaths: string[];
}

export interface RevertLooseToken {
	relPath: string;
	existedBefore: boolean;
	backupPath?: string;
}

export interface RevertToken {
	version: 3;
	runId: string;
	targetRoot: string;
	createdAt: number;
	members: RevertMemberToken[];
	loose: RevertLooseToken[];
}

export interface InspectSandboxResult {
	changedFiles: JjChangedFile[];
	diffText: string;
	warnings: string[];
}

export interface ApplySandboxOptions {
	into?: string;
	paths?: string[];
	allowConflicts?: boolean;
	autoClean?: boolean;
	signal?: AbortSignal;
}

export interface ApplySandboxResult {
	ok: boolean;
	appliedFiles: string[];
	conflicts: string[];
	revertToken?: RevertToken;
	warnings: string[];
}

const DEFAULT_SYMLINK_DIRS = ["node_modules", ".venv"];
const DEFAULT_COPY_FILES = [
	".env",
	".env.local",
	".env.development.local",
	".env.test.local",
	".dev.vars",
	"mise.local.toml",
];
const SKIP_UMBRELLA_DIRS = new Set([
	".git",
	".jj",
	".pi",
	".audit",
	".scratch",
	".worktrees",
	"node_modules",
	"target",
	".venv",
	"dist",
]);
const CACHEDIR_SIGNATURE = "Signature: 8a477f597d28d172789f06886806bc55";
const MAX_ENV_COPY_BYTES = 16 * 1024 * 1024;
const DEFAULT_TTL_HOURS = 72;

const repoLocks = new Map<string, Promise<void>>();
const nonFicloneDevs = new Set<string>();

export async function withRepoLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
	const key = await realpath(repoRoot).catch(() => path.resolve(repoRoot));
	const prev = repoLocks.get(key) ?? Promise.resolve();
	let release!: () => void;
	const gate = new Promise<void>((r) => {
		release = r;
	});
	const next = prev.then(() => gate);
	repoLocks.set(key, next);
	await prev;
	try {
		return await fn();
	} finally {
		release();
		if (repoLocks.get(key) === next) {
			repoLocks.delete(key);
		}
	}
}

interface CmdResult {
	code: number;
	stdout: string;
	stderr: string;
}

function runCmd(
	cmd: string,
	args: readonly string[],
	options?: { cwd?: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<CmdResult> {
	return new Promise((resolve) => {
		const child = spawn(cmd, [...args], {
			cwd: options?.cwd,
			env: {
				...process.env,
				GIT_TERMINAL_PROMPT: "0",
				EDITOR: "true",
				VISUAL: "true",
			},
			signal: options?.signal,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let timer: ReturnType<typeof setTimeout> | undefined;
		if (options?.timeoutMs && options.timeoutMs > 0) {
			timer = setTimeout(() => {
				child.kill("SIGKILL");
			}, options.timeoutMs);
		}
		child.stdout.on("data", (d: Buffer) => {
			stdout += d.toString("utf8");
		});
		child.stderr.on("data", (d: Buffer) => {
			stderr += d.toString("utf8");
		});
		child.on("error", (err) => {
			if (timer) clearTimeout(timer);
			resolve({ code: 1, stdout, stderr: `${stderr}\n${err.message}`.trim() });
		});
		child.on("close", (code) => {
			if (timer) clearTimeout(timer);
			resolve({ code: code ?? 1, stdout, stderr });
		});
	});
}

async function execJj(
	repoPath: string,
	args: readonly string[],
	options?: {
		excludedRelPaths?: readonly string[];
		maxNewFileMiB?: number;
		ignoreWorkingCopy?: boolean;
		signal?: AbortSignal;
		warnings?: string[];
	},
): Promise<CmdResult> {
	const maxMiB = options?.maxNewFileMiB ?? 16;
	const extraExcludes = [...(options?.excludedRelPaths ?? [])];
	const cacheDirs = await detectTopLevelCacheDirs(repoPath);
	for (const cd of cacheDirs) {
		if (!extraExcludes.includes(cd)) extraExcludes.push(cd);
	}

	const buildArgs = (excludes: readonly string[]): string[] => {
		const autoTrack = buildAutoTrackFileset(excludes);
		return [
			"-R",
			repoPath,
			"--no-pager",
			"--color=never",
			...(options?.ignoreWorkingCopy ? ["--ignore-working-copy"] : []),
			"--config",
			"user.name=herald",
			"--config",
			"user.email=herald@local",
			"--config",
			`snapshot.max-new-file-size=${maxMiB}MiB`,
			"--config",
			`snapshot.auto-track=${autoTrack}`,
			...args,
		];
	};

	let res = await runCmd("jj", buildArgs(extraExcludes), { cwd: repoPath, signal: options?.signal });
	if (res.code !== 0 && /max-new-file-size|too large to snapshot/i.test(res.stderr)) {
		const pathMatch = res.stderr.match(/['"`]([^'"`\n]+)['"`]\s+is\s+larger|New file\s+([^\s:]+)\s+is/i);
		const largeRel = (pathMatch?.[1] ?? pathMatch?.[2])?.trim();
		if (largeRel && !extraExcludes.includes(largeRel)) {
			extraExcludes.push(largeRel);
			options?.warnings?.push(`Skipped oversized untracked artifact "${largeRel}" (> ${maxMiB} MiB).`);
			res = await runCmd("jj", buildArgs(extraExcludes), { cwd: repoPath, signal: options?.signal });
		}
	}
	return res;
}

function escapeFilesetLiteral(p: string): string {
	const posix = p
		.split(path.sep)
		.join("/")
		.replace(/^\/+|\/+$/g, "");
	return `"${posix.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function buildAutoTrackFileset(excludedRelPaths: readonly string[]): string {
	const terms = [
		'glob:"**/node_modules/**"',
		'glob:"**/.venv/**"',
		'glob:"**/__pycache__/**"',
		'glob:"**/.pytest_cache/**"',
		'glob:"**/.ruff_cache/**"',
		'glob:"**/.mypy_cache/**"',
	];
	for (const rel of excludedRelPaths) {
		const clean = rel
			.split(path.sep)
			.join("/")
			.replace(/^\.\/+|\/+$/g, "");
		if (!clean) continue;
		terms.push(`root:${escapeFilesetLiteral(clean)}`);
	}
	return `~(${terms.join(" | ")})`;
}

async function hasCacheDirTag(dirPath: string): Promise<boolean> {
	const tagFile = path.join(dirPath, "CACHEDIR.TAG");
	const head = await ignoreNotFound(readFile(tagFile, "utf8"), "");
	return head.startsWith(CACHEDIR_SIGNATURE);
}

async function detectTopLevelCacheDirs(repoPath: string): Promise<string[]> {
	const out: string[] = [];
	const entries = await ignoreNotFound(readdir(repoPath, { withFileTypes: true }), []);
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.name === ".git" || entry.name === ".jj") continue;
		if (await hasCacheDirTag(path.join(repoPath, entry.name))) {
			out.push(entry.name);
		}
	}
	return out;
}

let verifiedToolchainPromise: Promise<void> | undefined;

export function verifyJjToolchain(): Promise<void> {
	if (!verifiedToolchainPromise) {
		verifiedToolchainPromise = (async () => {
			const jjRes = await runCmd("jj", ["--version"]);
			if (jjRes.code !== 0) {
				throw new Error(
					"Herald requires Jujutsu (`jj >= 0.46`) on PATH. Install via `brew install jj` (macOS) or https://jj-vcs.dev.",
				);
			}
			const m = jjRes.stdout.match(/(\d+)\.(\d+)/);
			const major = Number(m?.[1] ?? 0);
			const minor = Number(m?.[2] ?? 0);
			if (major === 0 && minor < 46) {
				throw new Error(`Herald requires jj >= 0.46 (found "${jjRes.stdout.trim()}").`);
			}
		})();
	}
	return verifiedToolchainPromise;
}

export async function copyFileAdaptive(src: string, dst: string): Promise<void> {
	const [sStat, dParentStat] = await Promise.all([stat(src), stat(path.dirname(dst))]);
	const devKey = `${sStat.dev}:${dParentStat.dev}`;
	if (sStat.dev === dParentStat.dev && !nonFicloneDevs.has(devKey)) {
		try {
			await copyFile(src, dst, fsConstants.COPYFILE_FICLONE);
			return;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EXDEV" || code === "ENOSYS") {
				nonFicloneDevs.add(devKey);
			} else {
				throw err;
			}
		}
	}
	await copyFile(src, dst);
}

async function sha256File(filePath: string): Promise<string | null> {
	const buf = await ignoreNotFound(readFile(filePath), undefined);
	if (!buf) return null;
	return createHash("sha256").update(buf).digest("hex");
}

function toPosix(p: string): string {
	return p.split(path.sep).join("/");
}

function makeSlug(relPath: string, index: number): string {
	if (relPath === ".") return "root";
	const clean = relPath
		.replace(/[^a-zA-Z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 20);
	return clean ? `${clean}-${index}` : `m${index}`;
}

async function hasVcsMarker(dir: string): Promise<boolean> {
	const [jj, git] = await Promise.all([
		pathExists(path.join(dir, ".jj"), { directory: true }),
		ignoreNotFound(lstat(path.join(dir, ".git")), undefined),
	]);
	return jj || Boolean(git);
}

export async function ensureColocatedJj(repoRoot: string, signal?: AbortSignal): Promise<void> {
	if (await pathExists(path.join(repoRoot, ".jj"), { directory: true })) return;
	const gitEntry = await ignoreNotFound(lstat(path.join(repoRoot, ".git")), undefined);
	if (gitEntry) {
		const res = await runCmd("jj", ["git", "init", "--colocate"], { cwd: repoRoot, signal });
		if (res.code !== 0) {
			throw new Error(`Failed to initialize colocated jj in ${repoRoot}: ${res.stderr || res.stdout}`);
		}
		return;
	}
	const res = await runCmd("jj", ["git", "init", "--colocate"], { cwd: repoRoot, signal });
	if (res.code !== 0) {
		throw new Error(`Failed to initialize jj repository in ${repoRoot}: ${res.stderr || res.stdout}`);
	}
}

export async function routeWorkspace(
	cwd: string,
	scope?: readonly string[],
	options?: { maxAutoRepos?: number; signal?: AbortSignal },
): Promise<RoutedWorkspace> {
	await verifyJjToolchain();
	const realCwd = await realpath(cwd);

	let cur = realCwd;
	while (true) {
		if (await hasVcsMarker(cur)) {
			const sub = toPosix(path.relative(cur, realCwd));
			return {
				kind: "repo",
				originRoot: cur,
				subpath: sub === "." ? "" : sub,
				members: [{ relPath: ".", slug: "root", repoRoot: cur }],
			};
		}
		const parent = path.dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}

	const entries = await readdir(realCwd, { withFileTypes: true });
	const discovered: Array<{ relPath: string; repoRoot: string }> = [];
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
		if (SKIP_UMBRELLA_DIRS.has(entry.name)) continue;
		const childDir = path.join(realCwd, entry.name);
		if (await hasCacheDirTag(childDir)) continue;
		if (await hasVcsMarker(childDir)) {
			discovered.push({ relPath: entry.name, repoRoot: await realpath(childDir) });
		}
	}
	discovered.sort((a, b) => a.relPath.localeCompare(b.relPath));

	if (discovered.length > 0) {
		let selected = discovered;
		if (scope && scope.length > 0) {
			const normScopes = scope.map((s) => toPosix(s).replace(/^\.\/+|\/+$/g, "")).filter(Boolean);
			const filtered = discovered.filter((d) =>
				normScopes.some((s) => s === d.relPath || s.startsWith(`${d.relPath}/`) || d.relPath.startsWith(`${s}/`)),
			);
			if (filtered.length > 0) {
				selected = filtered;
			}
		}
		const maxRepos = options?.maxAutoRepos ?? 16;
		if (selected.length > maxRepos) {
			throw new Error(
				`Found ${selected.length} child repositories under ${realCwd} (limit ${maxRepos}). Narrow scope or set cwd to a child repository.`,
			);
		}
		return {
			kind: "umbrella",
			originRoot: realCwd,
			subpath: "",
			members: selected.map((d, idx) => ({
				relPath: d.relPath,
				slug: makeSlug(d.relPath, idx),
				repoRoot: d.repoRoot,
			})),
		};
	}

	return { kind: "plain", originRoot: realCwd, subpath: "", members: [] };
}

export async function captureRepoCommitId(
	repoRoot: string,
	options?: { excludedRelPaths?: readonly string[]; maxNewFileMiB?: number; signal?: AbortSignal; warnings?: string[] },
): Promise<string> {
	return withRepoLock(repoRoot, async () => {
		await ensureColocatedJj(repoRoot, options?.signal);
		const res = await execJj(repoRoot, ["log", "--no-graph", "-r", "@", "-T", "commit_id"], options);
		if (res.code !== 0 || !res.stdout.trim()) {
			throw new Error(`jj snapshot failed in ${repoRoot}: ${res.stderr || res.stdout}`);
		}
		return res.stdout.trim();
	});
}

async function parseWorktreeIncludeFiles(originRepoRoot: string, signal?: AbortSignal): Promise<string[]> {
	const includePath = path.join(originRepoRoot, ".worktreeinclude");
	const raw = await ignoreNotFound(readFile(includePath, "utf8"), "");
	if (!raw.trim()) return [];
	const patterns = raw
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.length > 0 && !l.startsWith("#"));
	if (patterns.length === 0) return [];

	const res = await runCmd(
		"git",
		["-C", originRepoRoot, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ...patterns],
		{ signal },
	);
	if (res.code !== 0 || !res.stdout) return [];
	return res.stdout.split("\0").filter(Boolean);
}

async function mountIgnoredDependencySymlinks(
	originRepoRoot: string,
	sandboxRepoPath: string,
	configuredSymlinkDirs: readonly string[] | undefined,
	recordedSymlinks: string[],
	excludedRelPaths: string[],
	signal?: AbortSignal,
): Promise<void> {
	const wantedPatterns = configuredSymlinkDirs ?? DEFAULT_SYMLINK_DIRS;
	if (wantedPatterns.length === 0) return;

	const wantedBasenames = new Set(wantedPatterns.filter((p) => !p.includes("/")).map((p) => p.trim()));
	const wantedExplicitRels = wantedPatterns
		.filter((p) => p.includes("/"))
		.map((p) => toPosix(p).replace(/^\.\/+|\/+$/g, ""));

	const candidates = new Set<string>(wantedExplicitRels);
	if (await ignoreNotFound(lstat(path.join(originRepoRoot, ".git")), undefined)) {
		const lsRes = await runCmd(
			"git",
			["-C", originRepoRoot, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"],
			{ signal },
		);
		if (lsRes.code === 0 && lsRes.stdout) {
			for (const rawEntry of lsRes.stdout.split("\0")) {
				const clean = rawEntry.replace(/\/+$/, "");
				if (!clean || clean.startsWith(".jj")) continue;
				const base = path.posix.basename(clean);
				if (wantedBasenames.has(base)) {
					candidates.add(clean);
				}
			}
		}
	} else {
		for (const base of wantedBasenames) {
			candidates.add(base);
		}
	}

	for (const rel of candidates) {
		const src = path.resolve(originRepoRoot, rel);
		const dst = path.resolve(sandboxRepoPath, rel);
		if (!isWithinDirectory(originRepoRoot, src) || !isWithinDirectory(sandboxRepoPath, dst)) continue;
		const info = await ignoreNotFound(lstat(src), undefined);
		if (!info?.isDirectory()) continue;
		if (await ignoreNotFound(lstat(dst), undefined)) continue;

		await mkdir(path.dirname(dst), { recursive: true });
		await symlink(src, dst, "dir");
		recordedSymlinks.push(dst);
		excludedRelPaths.push(rel);
	}
}

async function copyLocalEnvFiles(
	originRepoRoot: string,
	sandboxRepoPath: string,
	configuredCopyFiles: readonly string[] | undefined,
	excludedRelPaths: string[],
	signal?: AbortSignal,
): Promise<void> {
	const worktreeIncludes = await parseWorktreeIncludeFiles(originRepoRoot, signal);
	const files = new Set<string>([...(configuredCopyFiles ?? DEFAULT_COPY_FILES), ...worktreeIncludes]);
	for (const rel of files) {
		const clean = toPosix(rel).replace(/^\.\/+/, "");
		if (!clean || clean.includes("..")) continue;
		const src = path.resolve(originRepoRoot, clean);
		const dst = path.resolve(sandboxRepoPath, clean);
		if (!isWithinDirectory(originRepoRoot, src) || !isWithinDirectory(sandboxRepoPath, dst)) continue;
		const info = await ignoreNotFound(lstat(src), undefined);
		if (!info?.isFile() || info.isSymbolicLink() || info.size > MAX_ENV_COPY_BYTES) continue;
		if (await ignoreNotFound(lstat(dst), undefined)) continue;

		await mkdir(path.dirname(dst), { recursive: true });
		await copyFileAdaptive(src, dst);
		if (!excludedRelPaths.includes(clean)) {
			excludedRelPaths.push(clean);
		}
	}
}

async function copyUmbrellaLooseTree(
	umbrellaRoot: string,
	sandboxRoot: string,
	looseBackupRoot: string,
	excludedTopDirs: ReadonlySet<string>,
	looseRecords: LooseUmbrellaFileRecord[],
	relPrefix = "",
): Promise<void> {
	const curSrc = relPrefix ? path.join(umbrellaRoot, relPrefix) : umbrellaRoot;
	const entries = await ignoreNotFound(readdir(curSrc, { withFileTypes: true }), []);
	for (const entry of entries) {
		if (entry.isSymbolicLink()) continue;
		if (
			!relPrefix &&
			(entry.name.startsWith(".") || SKIP_UMBRELLA_DIRS.has(entry.name) || excludedTopDirs.has(entry.name))
		) {
			continue;
		}
		if (SKIP_UMBRELLA_DIRS.has(entry.name)) continue;
		const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
		const srcPath = path.join(umbrellaRoot, relPath);
		if (entry.isDirectory()) {
			if (await hasCacheDirTag(srcPath)) continue;
			if (await hasVcsMarker(srcPath)) continue;
			await copyUmbrellaLooseTree(umbrellaRoot, sandboxRoot, looseBackupRoot, excludedTopDirs, looseRecords, relPath);
		} else if (entry.isFile()) {
			const info = await stat(srcPath);
			if (info.size > MAX_ENV_COPY_BYTES) continue;
			const dstPath = path.join(sandboxRoot, relPath);
			const bkpPath = path.join(looseBackupRoot, relPath);
			await mkdir(path.dirname(dstPath), { recursive: true });
			await mkdir(path.dirname(bkpPath), { recursive: true });
			await copyFileAdaptive(srcPath, dstPath);
			await copyFileAdaptive(srcPath, bkpPath);
			const digest = await sha256File(srcPath);
			looseRecords.push({ relPath, baseSha256: digest, baseBackupPath: bkpPath });
		}
	}
}

function sandboxMetaPath(runDir: string): string {
	return path.join(runDir, "sandbox.json");
}

export function readSandboxRecord(runDir: string): Promise<SandboxRecord | undefined> {
	return readJson<SandboxRecord>(sandboxMetaPath(runDir));
}

export async function inheritCloneSandboxForResume(
	priorRunDir: string,
	nextRunDir: string,
	nextRunId: string,
): Promise<SandboxRecord | undefined> {
	const prior = await readSandboxRecord(priorRunDir);
	if (!prior || prior.state === "cleaned") return undefined;
	const inherited: SandboxRecord = {
		...prior,
		runId: nextRunId,
		looseBackupRoot: prior.looseBackupRoot ?? path.join(priorRunDir, "loose-base"),
	};
	await mkdir(nextRunDir, { recursive: true });
	await writeJsonAtomic(sandboxMetaPath(nextRunDir), inherited);
	return inherited;
}

async function unlinkAllSymlinksRecursive(targetDir: string): Promise<void> {
	const info = await ignoreNotFound(lstat(targetDir), undefined);
	if (!info) return;
	if (info.isSymbolicLink()) {
		await ignoreNotFound(unlink(targetDir), undefined);
		return;
	}
	if (!info.isDirectory()) return;
	const entries = await ignoreNotFound(readdir(targetDir), []);
	for (const name of entries) {
		const child = path.join(targetDir, name);
		const cInfo = await ignoreNotFound(lstat(child), undefined);
		if (!cInfo) continue;
		if (cInfo.isSymbolicLink()) {
			await ignoreNotFound(unlink(child), undefined);
		} else if (cInfo.isDirectory()) {
			await unlinkAllSymlinksRecursive(child);
		}
	}
}

export async function prepareCloneSandbox(options: {
	runId: string;
	runDir: string;
	cwd: string;
	scope?: readonly string[];
	config?: JjWorkspaceConfig;
	signal?: AbortSignal;
}): Promise<SandboxRecord> {
	const { runId, runDir, cwd, scope, config, signal } = options;
	const routed = await routeWorkspace(cwd, scope, {
		maxAutoRepos: config?.maxAutoRepos,
		signal,
	});

	const sandboxRoot = path.join(runDir, "sandbox");
	const looseBackupRoot = path.join(runDir, "loose-base");
	const workerCwd = routed.subpath ? path.join(sandboxRoot, routed.subpath) : sandboxRoot;
	const shortId = runId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12);

	await mkdir(runDir, { recursive: true });
	const record: SandboxRecord = {
		version: 3,
		runId,
		kind: routed.kind,
		originCwd: await realpath(cwd),
		originRoot: routed.originRoot,
		subpath: routed.subpath,
		sandboxRoot,
		looseBackupRoot,
		workerCwd,
		state: "active",
		createdAt: Date.now(),
		symlinks: [],
		members: [],
		looseFiles: [],
		warnings: [],
	};
	await writeJsonAtomic(sandboxMetaPath(runDir), record);

	try {
		if (record.kind === "umbrella" || record.kind === "plain") {
			await mkdir(sandboxRoot, { recursive: true });
			const childRepoNames = new Set<string>();
			if (record.kind === "umbrella") {
				const allChildEntries = await readdir(routed.originRoot, { withFileTypes: true });
				for (const e of allChildEntries) {
					if (
						e.isDirectory() &&
						!e.name.startsWith(".") &&
						(await hasVcsMarker(path.join(routed.originRoot, e.name)))
					) {
						childRepoNames.add(e.name);
					}
				}
			}
			await copyUmbrellaLooseTree(routed.originRoot, sandboxRoot, looseBackupRoot, childRepoNames, record.looseFiles);
			if (record.kind === "plain") {
				const plainExcludes: string[] = [];
				await copyLocalEnvFiles(routed.originRoot, sandboxRoot, config?.copyFiles, plainExcludes, signal);
				await mountIgnoredDependencySymlinks(
					routed.originRoot,
					sandboxRoot,
					config?.symlinkDirs,
					record.symlinks,
					plainExcludes,
					signal,
				);
			}
			await writeJsonAtomic(sandboxMetaPath(runDir), record);
		}

		for (const member of routed.members) {
			const wsName = record.kind === "repo" ? `h-${shortId}` : `h-${shortId}-${member.slug}`;
			const sandboxRepoPath = record.kind === "repo" ? sandboxRoot : path.join(sandboxRoot, member.relPath);
			const excludedRelPaths: string[] = [];

			const baseCommitId = await withRepoLock(member.repoRoot, async () => {
				await ensureColocatedJj(member.repoRoot, signal);
				const snapRes = await execJj(member.repoRoot, ["log", "--no-graph", "-r", "@", "-T", "commit_id"], {
					maxNewFileMiB: config?.maxNewFileMiB,
					signal,
					warnings: record.warnings,
				});
				if (snapRes.code !== 0 || !snapRes.stdout.trim()) {
					throw new Error(`Failed to snapshot ${member.repoRoot}: ${snapRes.stderr || snapRes.stdout}`);
				}
				const atCid = snapRes.stdout.trim();

				// Create an immutable sibling snapshot commit via `jj duplicate` so concurrent edits on `default@`
				// never auto-rebase or mark the worker workspace stale.
				const beforeSibRes = await execJj(
					member.repoRoot,
					["log", "--no-graph", "-r", `children(parents(${atCid}))`, "-T", 'commit_id ++ "\\n"'],
					{ ignoreWorkingCopy: true, signal },
				);
				const priorSiblings = new Set(
					beforeSibRes.stdout
						.split(/\r?\n/)
						.map((s) => s.trim())
						.filter(Boolean),
				);
				const dupRes = await execJj(member.repoRoot, ["duplicate", atCid], {
					ignoreWorkingCopy: true,
					signal,
				});
				let baseCid = atCid;
				if (dupRes.code === 0) {
					const afterSibRes = await execJj(
						member.repoRoot,
						["log", "--no-graph", "-r", `children(parents(${atCid}))`, "-T", 'commit_id ++ "\\n"'],
						{ ignoreWorkingCopy: true, signal },
					);
					const created = afterSibRes.stdout
						.split(/\r?\n/)
						.map((s) => s.trim())
						.find((s) => Boolean(s && !priorSiblings.has(s)));
					if (created) baseCid = created;
				}

				await mkdir(path.dirname(sandboxRepoPath), { recursive: true });
				const addRes = await execJj(
					member.repoRoot,
					["workspace", "add", "--name", wsName, "-r", baseCid, sandboxRepoPath],
					{ signal },
				);
				if (addRes.code !== 0) {
					if (baseCid !== atCid) {
						await execJj(member.repoRoot, ["abandon", baseCid], { ignoreWorkingCopy: true, signal });
					}
					throw new Error(`jj workspace add failed for ${member.repoRoot}: ${addRes.stderr || addRes.stdout}`);
				}
				return baseCid;
			});

			await copyLocalEnvFiles(member.repoRoot, sandboxRepoPath, config?.copyFiles, excludedRelPaths, signal);
			await mountIgnoredDependencySymlinks(
				member.repoRoot,
				sandboxRepoPath,
				config?.symlinkDirs,
				record.symlinks,
				excludedRelPaths,
				signal,
			);

			record.members.push({
				relPath: member.relPath,
				slug: member.slug,
				originRepoRoot: member.repoRoot,
				sandboxRepoPath,
				workspaceName: wsName,
				baseCommitId,
				excludedRelPaths,
			});
			await writeJsonAtomic(sandboxMetaPath(runDir), record);
		}

		if (config?.setup) {
			const shell = process.platform === "win32" ? "cmd" : "/bin/sh";
			const shellArgs = process.platform === "win32" ? ["/c", config.setup] : ["-c", config.setup];
			const timeoutMs = (config.setupTimeoutSec ?? 120) * 1000;
			const setupRes = await runCmd(shell, shellArgs, { cwd: workerCwd, signal, timeoutMs });
			if (setupRes.code !== 0) {
				throw new Error(
					`Sandbox setup command failed (exit ${setupRes.code}): ${(setupRes.stderr || setupRes.stdout).slice(-1000)}`,
				);
			}
		}

		await writeJsonAtomic(sandboxMetaPath(runDir), record);
		return record;
	} catch (err) {
		await cleanCloneSandbox(runDir, { signal }).catch(() => {});
		throw err;
	}
}

export function parseJjSummaryLines(summaryOutput: string, prefix: string): JjChangedFile[] {
	const files: JjChangedFile[] = [];
	const seen = new Set<string>();
	const push = (rel: string, status: JjChangedFile["status"]) => {
		const clean = rel.replace(/^\/+|\/+$/g, "");
		if (!clean) return;
		const full = prefix ? `${prefix}/${clean}` : clean;
		const key = `${status}:${full}`;
		if (!seen.has(key)) {
			seen.add(key);
			files.push({ path: full, status });
		}
	};

	for (const rawLine of summaryOutput.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const code = line[0];
		const rawPath = line.slice(2).trim();
		if (!rawPath) continue;
		if ((code === "R" || code === "C") && rawPath.includes(" => ")) {
			let oldPath = "";
			let newPath = "";
			const braceMatch = rawPath.match(/^(.*)\{([^}]*?)\s*=>\s*([^}]*?)\}(.*)$/);
			if (braceMatch) {
				oldPath = `${braceMatch[1]}${(braceMatch[2] ?? "").trim()}${braceMatch[4]}`.replace(/\/+/g, "/");
				newPath = `${braceMatch[1]}${(braceMatch[3] ?? "").trim()}${braceMatch[4]}`.replace(/\/+/g, "/");
			} else {
				const parts = rawPath.split(" => ");
				oldPath = (parts[0] ?? "").trim();
				newPath = (parts.pop() ?? rawPath).trim();
			}
			if (code === "R" && oldPath && oldPath !== newPath) {
				push(oldPath, "deleted");
			}
			push(newPath, "added");
			continue;
		}
		const status: JjChangedFile["status"] = code === "A" ? "added" : code === "D" ? "deleted" : "modified";
		push(rawPath, status);
	}
	return files;
}

export async function inspectCloneSandbox(
	runDir: string,
	options?: { paths?: readonly string[]; maxNewFileMiB?: number; signal?: AbortSignal },
): Promise<InspectSandboxResult> {
	const record = await readSandboxRecord(runDir);
	if (!record) {
		return { changedFiles: [], diffText: "", warnings: [] };
	}

	const warnings = [...record.warnings];
	const changedFiles: JjChangedFile[] = [];
	const diffChunks: string[] = [];
	const pathFilter = options?.paths?.map((p) => toPosix(p).replace(/^\.\/+/, ""));

	for (const member of record.members) {
		const prefix = member.relPath === "." ? "" : member.relPath;
		let memberFilter: string[] | undefined;
		if (pathFilter && pathFilter.length > 0) {
			if (prefix) {
				memberFilter = pathFilter
					.filter((p) => p === prefix || p.startsWith(`${prefix}/`))
					.map((p) => (p === prefix ? "." : p.slice(prefix.length + 1)));
				if (memberFilter.length === 0) continue;
			} else {
				memberFilter = pathFilter;
			}
		}

		const sbExists = await pathExists(member.sandboxRepoPath, { directory: true });
		await withRepoLock(member.originRepoRoot, async () => {
			if (sbExists) {
				const snap = await execJj(member.sandboxRepoPath, ["log", "--no-graph", "-r", "@", "-T", "commit_id"], {
					excludedRelPaths: member.excludedRelPaths,
					maxNewFileMiB: options?.maxNewFileMiB,
					signal: options?.signal,
					warnings,
				});
				if (snap.code === 0 && snap.stdout.trim()) {
					member.latestCommitId = snap.stdout.trim();
				}
			}
			const rev = member.latestCommitId ?? `${member.workspaceName}@`;
			const filterArgs = memberFilter ? memberFilter.map((f) => `root:${escapeFilesetLiteral(f)}`) : [];

			const [sumRes, diffRes] = await Promise.all([
				execJj(
					member.originRepoRoot,
					["diff", "--summary", "--from", member.baseCommitId, "--to", rev, ...filterArgs],
					{
						ignoreWorkingCopy: true,
						signal: options?.signal,
					},
				),
				execJj(member.originRepoRoot, ["diff", "--git", "--from", member.baseCommitId, "--to", rev, ...filterArgs], {
					ignoreWorkingCopy: true,
					signal: options?.signal,
				}),
			]);
			if (sumRes.code === 0 && sumRes.stdout.trim()) {
				changedFiles.push(...parseJjSummaryLines(sumRes.stdout, prefix));
			}
			if (diffRes.code === 0 && diffRes.stdout.trim()) {
				diffChunks.push(diffRes.stdout.trimEnd());
			}
		});
	}

	if (
		(record.kind === "umbrella" || record.kind === "plain") &&
		(await pathExists(record.sandboxRoot, { directory: true }))
	) {
		const seenLoose = new Set<string>();
		for (const lf of record.looseFiles) {
			seenLoose.add(lf.relPath);
			if (pathFilter && !pathFilter.some((p) => lf.relPath === p || lf.relPath.startsWith(`${p}/`))) continue;
			const sbFile = path.join(record.sandboxRoot, lf.relPath);
			const curSha = await sha256File(sbFile);
			if (curSha === null) {
				changedFiles.push({ path: lf.relPath, status: "deleted" });
				if (lf.baseBackupPath) {
					const d = await runCmd("git", ["diff", "--no-index", "--", lf.baseBackupPath, "/dev/null"]);
					if (d.stdout) diffChunks.push(d.stdout.trimEnd());
				}
			} else if (curSha !== lf.baseSha256) {
				changedFiles.push({ path: lf.relPath, status: "modified" });
				if (lf.baseBackupPath) {
					const d = await runCmd("git", ["diff", "--no-index", "--", lf.baseBackupPath, sbFile]);
					if (d.stdout) diffChunks.push(d.stdout.trimEnd());
				}
			}
		}

		const memberDirs = new Set(record.members.map((m) => m.relPath));
		const scanNewLoose = async (relDir = "") => {
			const abs = relDir ? path.join(record.sandboxRoot, relDir) : record.sandboxRoot;
			const entries = await ignoreNotFound(readdir(abs, { withFileTypes: true }), []);
			for (const e of entries) {
				if (e.isSymbolicLink()) continue;
				if (!relDir && (e.name.startsWith(".") || SKIP_UMBRELLA_DIRS.has(e.name) || memberDirs.has(e.name))) continue;
				if (SKIP_UMBRELLA_DIRS.has(e.name)) continue;
				const relP = relDir ? `${relDir}/${e.name}` : e.name;
				const fullP = path.join(record.sandboxRoot, relP);
				if (e.isDirectory()) {
					if (await hasCacheDirTag(fullP)) continue;
					await scanNewLoose(relP);
				} else if (e.isFile() && !seenLoose.has(relP)) {
					if (pathFilter && !pathFilter.some((p) => relP === p || relP.startsWith(`${p}/`))) continue;
					changedFiles.push({ path: relP, status: "added" });
					const d = await runCmd("git", ["diff", "--no-index", "--", "/dev/null", fullP]);
					if (d.stdout) diffChunks.push(d.stdout.trimEnd());
				}
			}
		};
		await scanNewLoose();
	}

	await writeJsonAtomic(sandboxMetaPath(runDir), { ...record, warnings });
	return { changedFiles, diffText: diffChunks.join("\n"), warnings };
}

export async function inspectSharedDiff(
	repoRoot: string,
	baseCommitId: string,
	options?: { paths?: readonly string[]; signal?: AbortSignal },
): Promise<InspectSandboxResult> {
	const warnings: string[] = [];
	return withRepoLock(repoRoot, async () => {
		await ensureColocatedJj(repoRoot, options?.signal);
		const filterArgs = options?.paths
			? options.paths.map((p) => `root:${escapeFilesetLiteral(toPosix(p).replace(/^\.\/+/, ""))}`)
			: [];
		const [sumRes, diffRes] = await Promise.all([
			execJj(repoRoot, ["diff", "--summary", "--from", baseCommitId, "--to", "@", ...filterArgs], {
				signal: options?.signal,
				warnings,
			}),
			execJj(repoRoot, ["diff", "--git", "--from", baseCommitId, "--to", "@", ...filterArgs], {
				ignoreWorkingCopy: true,
				signal: options?.signal,
			}),
		]);
		return {
			changedFiles: sumRes.code === 0 ? parseJjSummaryLines(sumRes.stdout, "") : [],
			diffText: diffRes.code === 0 ? diffRes.stdout.trimEnd() : "",
			warnings,
		};
	});
}

export async function applyCloneSandbox(runDir: string, options?: ApplySandboxOptions): Promise<ApplySandboxResult> {
	const record = await readSandboxRecord(runDir);
	if (!record) {
		throw new Error(`No clone sandbox found at ${runDir}.`);
	}
	if (record.state === "cleaned") {
		throw new Error(`Sandbox for run ${record.runId} has already been cleaned.`);
	}

	const targetRoot = options?.into ? await realpath(options.into) : record.originRoot;
	const inspected = await inspectCloneSandbox(runDir, { paths: options?.paths, signal: options?.signal });
	if (inspected.changedFiles.length === 0) {
		if (options?.autoClean !== false) {
			await cleanCloneSandbox(runDir, { signal: options?.signal });
		}
		return { ok: true, appliedFiles: [], conflicts: [], warnings: inspected.warnings };
	}

	const conflicts: string[] = [];
	const memberApplyPlans: Array<{
		member: CloneMemberRecord;
		destRepoRoot: string;
		destPreCid: string;
		probeChangeId: string;
		memberPaths: string[];
	}> = [];

	const abandonAllProbes = async () => {
		for (const p of memberApplyPlans) {
			await withRepoLock(p.destRepoRoot, async () => {
				await execJj(p.destRepoRoot, ["abandon", p.probeChangeId], {
					ignoreWorkingCopy: true,
					signal: options?.signal,
				});
			}).catch(() => {});
		}
	};

	const pathFilter = options?.paths?.map((p) => toPosix(p).replace(/^\.\/+/, ""));

	for (const member of record.members) {
		const prefix = member.relPath === "." ? "" : member.relPath;
		const memberChanged = [
			...new Set(
				inspected.changedFiles
					.filter((f) =>
						prefix ? f.path.startsWith(`${prefix}/`) : !record.looseFiles.some((l) => l.relPath === f.path),
					)
					.map((f) => (prefix ? f.path.slice(prefix.length + 1) : f.path)),
			),
		];
		if (memberChanged.length === 0) continue;

		const candidateSubRepo = prefix ? path.join(targetRoot, prefix) : targetRoot;
		const destRepoRoot = (await hasVcsMarker(candidateSubRepo)) ? candidateSubRepo : targetRoot;

		await withRepoLock(destRepoRoot, async () => {
			await ensureColocatedJj(destRepoRoot, options?.signal);
			const destSnap = await execJj(destRepoRoot, ["log", "--no-graph", "-r", "@", "-T", "commit_id"], {
				signal: options?.signal,
				warnings: inspected.warnings,
			});
			if (destSnap.code !== 0 || !destSnap.stdout.trim()) {
				throw new Error(`Failed to snapshot destination ${destRepoRoot}: ${destSnap.stderr}`);
			}
			const destPreCid = destSnap.stdout.trim();
			const workerCid = member.latestCommitId ?? `${member.workspaceName}@`;
			const filterArgs = pathFilter ? memberChanged.map((mp) => `root:${escapeFilesetLiteral(mp)}`) : [];

			// Materialize net tree delta `(baseCommitId -> workerCid)` onto a single probe change and 3-way rebase onto `destPreCid`.
			// This handles any number of intermediate commits inside the worker sandbox without mutating `workerCid`.
			const probeTag = `herald-apply-probe-${record.runId}-${Date.now()}`;
			const newProbe = await execJj(destRepoRoot, ["new", "--no-edit", "-m", probeTag, member.baseCommitId], {
				ignoreWorkingCopy: true,
				signal: options?.signal,
			});
			if (newProbe.code !== 0) {
				throw new Error(`Failed to create merge probe in ${destRepoRoot}: ${newProbe.stderr}`);
			}
			const findProbe = await execJj(
				destRepoRoot,
				[
					"log",
					"--no-graph",
					"-r",
					`children(${member.baseCommitId}) & description(substring:"${probeTag}")`,
					"-T",
					"change_id",
				],
				{ ignoreWorkingCopy: true, signal: options?.signal },
			);
			const probeChangeId = findProbe.stdout.trim().split(/\r?\n/)[0]?.trim();
			if (!probeChangeId) {
				throw new Error(`Failed to locate merge probe ${probeTag} in ${destRepoRoot}.`);
			}

			const restoreProbe = await execJj(
				destRepoRoot,
				["restore", "--from", workerCid, "--into", probeChangeId, ...filterArgs],
				{ ignoreWorkingCopy: true, signal: options?.signal },
			);
			if (restoreProbe.code !== 0) {
				await execJj(destRepoRoot, ["abandon", probeChangeId], { ignoreWorkingCopy: true, signal: options?.signal });
				throw new Error(`Failed to stage net changes onto probe: ${restoreProbe.stderr}`);
			}

			const rebaseProbe = await execJj(destRepoRoot, ["rebase", "-s", probeChangeId, "-d", destPreCid], {
				ignoreWorkingCopy: true,
				signal: options?.signal,
			});
			if (rebaseProbe.code !== 0) {
				await execJj(destRepoRoot, ["abandon", probeChangeId], { ignoreWorkingCopy: true, signal: options?.signal });
				throw new Error(`Failed to rebase merge probe onto ${destPreCid}: ${rebaseProbe.stderr}`);
			}

			const conflictCheck = await execJj(destRepoRoot, ["log", "--no-graph", "-r", probeChangeId, "-T", "conflict"], {
				ignoreWorkingCopy: true,
				signal: options?.signal,
			});
			if (conflictCheck.stdout.trim() === "true") {
				const listRes = await execJj(destRepoRoot, ["resolve", "--list", "-r", probeChangeId], {
					ignoreWorkingCopy: true,
					signal: options?.signal,
				});
				const rawConflictLines = listRes.stdout
					.split(/\r?\n/)
					.map((l) => l.trim().split(/\s+/)[0])
					.filter(Boolean) as string[];
				if (rawConflictLines.length > 0) {
					for (const cp of rawConflictLines) {
						conflicts.push(prefix ? `${prefix}/${cp}` : cp);
					}
				} else {
					conflicts.push(prefix || "(conflict)");
				}
			}

			memberApplyPlans.push({
				member,
				destRepoRoot,
				destPreCid,
				probeChangeId,
				memberPaths: memberChanged,
			});
		});
	}

	// Preflight loose umbrella files via 3-way `git merge-file -p`
	const looseApplyPlans: Array<{
		relPath: string;
		action: "write" | "delete";
		bytes?: Buffer;
		existedBefore: boolean;
		preBackupPath?: string;
	}> = [];
	const looseRevertBackupDir = path.join(runDir, "apply-loose-backup");

	if (record.kind === "umbrella" || record.kind === "plain") {
		const baseByRel = new Map(record.looseFiles.map((l) => [l.relPath, l]));
		const memberPrefixes = record.members.map((m) => `${m.relPath}/`);
		const looseChanges = inspected.changedFiles.filter((f) => !memberPrefixes.some((pfx) => f.path.startsWith(pfx)));

		for (const lc of looseChanges) {
			const baseInfo = baseByRel.get(lc.path);
			const sbFile = path.join(record.sandboxRoot, lc.path);
			const dstFile = path.join(targetRoot, lc.path);
			const dstSha = await sha256File(dstFile);
			const existedBefore = dstSha !== null;

			if (lc.status === "deleted") {
				if (existedBefore && baseInfo?.baseSha256 && dstSha !== baseInfo.baseSha256) {
					conflicts.push(lc.path);
				} else if (existedBefore) {
					looseApplyPlans.push({ relPath: lc.path, action: "delete", existedBefore: true });
				}
				continue;
			}

			const sbBytes = await readFile(sbFile);
			if (!baseInfo || baseInfo.baseSha256 === null) {
				if (!existedBefore) {
					looseApplyPlans.push({ relPath: lc.path, action: "write", bytes: sbBytes, existedBefore: false });
				} else if (dstSha !== (await sha256File(sbFile))) {
					conflicts.push(lc.path);
				}
				continue;
			}

			if (!existedBefore) {
				conflicts.push(lc.path);
				continue;
			}
			if (dstSha === baseInfo.baseSha256) {
				looseApplyPlans.push({ relPath: lc.path, action: "write", bytes: sbBytes, existedBefore: true });
				continue;
			}
			if (!baseInfo.baseBackupPath) {
				conflicts.push(lc.path);
				continue;
			}

			const mRes = await runCmd("git", [
				"merge-file",
				"-p",
				"--diff3",
				"-L",
				"TARGET",
				"-L",
				"BASE",
				"-L",
				"WORKER",
				dstFile,
				baseInfo.baseBackupPath,
				sbFile,
			]);
			if (mRes.code === 0) {
				looseApplyPlans.push({
					relPath: lc.path,
					action: "write",
					bytes: Buffer.from(mRes.stdout, "utf8"),
					existedBefore: true,
				});
			} else if (mRes.code > 0 && mRes.code < 128) {
				conflicts.push(lc.path);
				if (options?.allowConflicts) {
					looseApplyPlans.push({
						relPath: lc.path,
						action: "write",
						bytes: Buffer.from(mRes.stdout, "utf8"),
						existedBefore: true,
					});
				}
			} else {
				conflicts.push(lc.path);
			}
		}
	}

	if (conflicts.length > 0 && !options?.allowConflicts) {
		await abandonAllProbes();
		return {
			ok: false,
			appliedFiles: [],
			conflicts,
			warnings: inspected.warnings,
		};
	}

	const revertToken: RevertToken = {
		version: 3,
		runId: record.runId,
		targetRoot,
		createdAt: Date.now(),
		members: [],
		loose: [],
	};
	const appliedFiles: string[] = [];

	try {
		for (const plan of memberApplyPlans) {
			await withRepoLock(plan.destRepoRoot, async () => {
				const sqRes = await execJj(
					plan.destRepoRoot,
					[
						"--config",
						"ui.conflict-marker-style=git",
						"squash",
						"--use-destination-message",
						"--from",
						plan.probeChangeId,
						"--into",
						"@",
					],
					{ signal: options?.signal, warnings: inspected.warnings },
				);
				if (sqRes.code !== 0) {
					throw new Error(`jj squash failed into ${plan.destRepoRoot}: ${sqRes.stderr || sqRes.stdout}`);
				}
				const prefix = plan.member.relPath === "." ? "" : plan.member.relPath;
				revertToken.members.push({
					repoRoot: plan.destRepoRoot,
					relPrefix: prefix,
					preCommitId: plan.destPreCid,
					changedPaths: plan.memberPaths,
				});
				for (const mp of plan.memberPaths) {
					appliedFiles.push(prefix ? `${prefix}/${mp}` : mp);
				}
			});
		}
	} catch (err) {
		await abandonAllProbes();
		throw err;
	}
	for (const lp of looseApplyPlans) {
		const dstFile = path.join(targetRoot, lp.relPath);
		let backupPath: string | undefined;
		if (lp.existedBefore) {
			backupPath = path.join(looseRevertBackupDir, lp.relPath);
			await mkdir(path.dirname(backupPath), { recursive: true });
			await copyFileAdaptive(dstFile, backupPath);
		}
		if (lp.action === "delete") {
			await ignoreNotFound(unlink(dstFile), undefined);
		} else if (lp.bytes) {
			await mkdir(path.dirname(dstFile), { recursive: true });
			await writeFile(dstFile, lp.bytes);
		}
		revertToken.loose.push({
			relPath: lp.relPath,
			existedBefore: lp.existedBefore,
			...(backupPath ? { backupPath } : {}),
		});
		appliedFiles.push(lp.relPath);
	}

	await writeJsonAtomic(path.join(runDir, "revert.json"), revertToken);

	if (options?.autoClean !== false && conflicts.length === 0) {
		await cleanCloneSandbox(runDir, { markApplied: true, signal: options?.signal });
	} else {
		record.state = "applied";
		await writeJsonAtomic(sandboxMetaPath(runDir), record);
	}

	return {
		ok: conflicts.length === 0,
		appliedFiles,
		conflicts,
		revertToken,
		warnings: inspected.warnings,
	};
}

export async function revertRunChanges(token: RevertToken, signal?: AbortSignal): Promise<string[]> {
	const reverted: string[] = [];

	for (const member of token.members) {
		if (member.changedPaths.length === 0) continue;
		await withRepoLock(member.repoRoot, async () => {
			await ensureColocatedJj(member.repoRoot, signal);
			const filesets = member.changedPaths.map((p) => `root:${escapeFilesetLiteral(p)}`);
			const res = await execJj(member.repoRoot, ["restore", "--from", member.preCommitId, "--into", "@", ...filesets], {
				signal,
			});
			if (res.code !== 0) {
				throw new Error(`jj restore failed in ${member.repoRoot}: ${res.stderr || res.stdout}`);
			}
			for (const p of member.changedPaths) {
				reverted.push(member.relPrefix ? `${member.relPrefix}/${p}` : p);
			}
		});
	}

	for (const lp of token.loose) {
		const dst = path.join(token.targetRoot, lp.relPath);
		if (lp.existedBefore && lp.backupPath && (await pathExists(lp.backupPath))) {
			await mkdir(path.dirname(dst), { recursive: true });
			await copyFileAdaptive(lp.backupPath, dst);
		} else if (!lp.existedBefore) {
			await ignoreNotFound(unlink(dst), undefined);
		}
		reverted.push(lp.relPath);
	}

	return reverted;
}

export async function cleanCloneSandbox(
	runDir: string,
	options?: { markApplied?: boolean; signal?: AbortSignal },
): Promise<boolean> {
	const record = await readSandboxRecord(runDir);
	if (!record) return false;
	const sbExists = await pathExists(record.sandboxRoot, { directory: true });
	if (record.state !== "active" && !sbExists && !options?.markApplied) {
		return false;
	}

	for (const link of record.symlinks) {
		const info = await ignoreNotFound(lstat(link), undefined);
		if (info?.isSymbolicLink()) {
			await ignoreNotFound(unlink(link), undefined);
		}
	}
	await unlinkAllSymlinksRecursive(record.sandboxRoot);

	for (const member of record.members) {
		await withRepoLock(member.originRepoRoot, async () => {
			const liveRes = await execJj(
				member.originRepoRoot,
				["log", "--no-graph", "-r", `${member.workspaceName}@`, "-T", "commit_id"],
				{ ignoreWorkingCopy: true, signal: options?.signal },
			);
			const liveCid = liveRes.code === 0 ? liveRes.stdout.trim() : undefined;

			await execJj(member.originRepoRoot, ["workspace", "forget", member.workspaceName], {
				ignoreWorkingCopy: true,
				signal: options?.signal,
			});

			await rm(member.sandboxRepoPath, { recursive: true, force: true }).catch(() => {});

			const abandonSet = liveCid
				? `((${member.baseCommitId}::) | (${liveCid}::)) ~ (::@)`
				: `(${member.baseCommitId}::) ~ (::@)`;
			await execJj(member.originRepoRoot, ["abandon", abandonSet], {
				ignoreWorkingCopy: true,
				signal: options?.signal,
			});

			if (await ignoreNotFound(lstat(path.join(member.originRepoRoot, ".git")), undefined)) {
				await runCmd("git", ["-C", member.originRepoRoot, "worktree", "prune"], { signal: options?.signal });
			}
		}).catch(() => {});
	}

	await rm(record.sandboxRoot, { recursive: true, force: true }).catch(() => {});
	await rm(record.looseBackupRoot ?? path.join(runDir, "loose-base"), { recursive: true, force: true }).catch(() => {});

	record.state = options?.markApplied ? "applied" : "cleaned";
	record.cleanedAt = Date.now();
	await writeJsonAtomic(sandboxMetaPath(runDir), record);
	return true;
}

export async function sweepExpiredSandboxes(
	heraldRunsDir: string,
	options?: { ttlHours?: number; forceAllInactive?: boolean; signal?: AbortSignal },
): Promise<{ cleanedCount: number; cleanedRunIds: string[] }> {
	const ttlMs = (options?.ttlHours ?? DEFAULT_TTL_HOURS) * 3600 * 1000;
	const now = Date.now();
	const cleanedRunIds: string[] = [];

	const sessions = await ignoreNotFound(readdir(heraldRunsDir, { withFileTypes: true }), []);
	for (const sEntry of sessions) {
		if (!sEntry.isDirectory() || sEntry.name.startsWith(".")) continue;
		const runsDir = path.join(heraldRunsDir, sEntry.name, "runs");
		const runs = await ignoreNotFound(readdir(runsDir, { withFileTypes: true }), []);
		for (const rEntry of runs) {
			if (!rEntry.isDirectory()) continue;
			const runDir = path.join(runsDir, rEntry.name);
			const record = await readSandboxRecord(runDir);
			if (!record || !(await pathExists(record.sandboxRoot, { directory: true }))) continue;

			const pidRaw = await ignoreNotFound(readFile(path.join(runDir, "worker.pid"), "utf8"), "");
			const pid = Number(pidRaw.trim());
			if (Number.isInteger(pid) && pid > 1 && !confirmedProcessExit(pid)) {
				continue;
			}

			const expired = options?.forceAllInactive === true || now - record.createdAt >= ttlMs;
			if (!expired) continue;

			if (await cleanCloneSandbox(runDir, { signal: options?.signal })) {
				cleanedRunIds.push(record.runId);
			}
		}
	}

	// Also sweep stale temp merge dirs if any
	const tmpEntries = await ignoreNotFound(readdir(tmpdir()), []);
	for (const name of tmpEntries) {
		if (name.startsWith("herald-merge3-")) {
			const full = path.join(tmpdir(), name);
			const info = await ignoreNotFound(lstat(full), undefined);
			if (info && now - info.mtimeMs >= ttlMs) {
				await rm(full, { recursive: true, force: true }).catch(() => {});
			}
		}
	}

	return { cleanedCount: cleanedRunIds.length, cleanedRunIds };
}
