import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rmdir, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { confirmedProcessExit, ignoreNotFound, isWithinDirectory, observeStep, tryUnlink } from "./io.ts";
import { isSafeArtifactRelPath, normalizeArtifactRelPath } from "./safe-path.ts";
import type { ArtifactRecord, Handback, Review } from "./types.ts";

export const HANDBACK_ARTIFACT_TOOL_NAME = "herald_artifact";
export const ARTIFACT_MODES = ["overwrite", "append", "copy"] as const;
export type ArtifactMode = (typeof ARTIFACT_MODES)[number];

const ARTIFACT_MODE_SET = new Set<string>(ARTIFACT_MODES);
const NOFOLLOW_FLAG = fsConstants.O_NOFOLLOW ?? 0;

let tempSequence = 0;

function toPosixPath(value: string): string {
	return path.sep === "/" ? value : value.split(path.sep).join("/");
}

function countTextLines(buf: Buffer): number {
	if (buf.byteLength === 0) return 0;
	let lines = 0;
	for (let i = 0; i < buf.byteLength; i++) {
		if (buf[i] === 0x0a) lines++;
	}
	if (buf[buf.byteLength - 1] !== 0x0a) lines++;
	return lines;
}

function buildArtifactRecord(name: string, filePath: string, data: Buffer): ArtifactRecord {
	const sha256 = createHash("sha256").update(data).digest("hex");
	const isText = isUtf8(data) && !data.includes(0);
	return {
		name,
		path: filePath,
		bytes: data.byteLength,
		...(isText ? { lines: countTextLines(data) } : { binary: true }),
		sha256,
	};
}

async function writeBufferAtomic(targetPath: string, data: Buffer | string, mode = 0o600): Promise<void> {
	const tempPath = `${targetPath}.${process.pid}.${++tempSequence}.tmp`;
	try {
		await writeFile(tempPath, data, { mode });
		await rename(tempPath, targetPath);
	} catch (error) {
		await tryUnlink(tempPath).catch(() => {});
		throw error;
	}
}

type PublishObserver = (
	step: "Guard" | "Stale" | "Reap" | "Unguard" | "Acquire" | "Publish" | "Release" | "Busy",
) => void;

// Serialize reclaimers, not normal publishers. Never steal a stranded reclaim guard.
async function reclaimPublishLock(lockPath: string, observe?: PublishObserver): Promise<boolean> {
	const guard = `${lockPath}.reclaim`;
	try {
		await mkdir(guard, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	}
	observeStep(observe, "Guard");
	try {
		const st = await ignoreNotFound(lstat(lockPath), undefined);
		if (!st?.isFile() || Date.now() - st.mtimeMs <= 30_000) return false;
		const held = await open(lockPath, fsConstants.O_RDONLY | NOFOLLOW_FLAG | fsConstants.O_NONBLOCK);
		try {
			const info = await held.stat();
			if (!info.isFile() || info.dev !== st.dev || info.ino !== st.ino || Date.now() - info.mtimeMs <= 30_000)
				return false;
			const owner = /^([1-9]\d*):\d+\n$/.exec(await held.readFile("utf8"));
			if (!owner || !confirmedProcessExit(Number(owner[1]))) return false;
			// A live owner could have released and exited during the read. Pin the old inode until unlink.
			const current = await lstat(lockPath);
			if (current.dev !== info.dev || current.ino !== info.ino) return false;
			observeStep(observe, "Stale");
			if (!(await tryUnlink(lockPath))) return false;
			observeStep(observe, "Reap");
			return true;
		} finally {
			await held.close();
		}
	} finally {
		await rmdir(guard);
		observeStep(observe, "Unguard");
	}
}

async function withPublishTargetLock<T>(
	targetPath: string,
	fn: () => Promise<T>,
	observe?: PublishObserver,
): Promise<T> {
	const lockPath = `${targetPath}.herald-publish.lock`;
	const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW_FLAG;
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			handle = await open(lockPath, flags, 0o600);
			break;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "EEXIST" && attempt === 0 && (await reclaimPublishLock(lockPath, observe))) continue;
			observeStep(observe, "Busy");
			throw new Error(`Concurrent artifact publish lock busy for ${targetPath}.`);
		}
	}
	if (!handle) throw new Error(`Cannot acquire publish lock for ${targetPath}.`);
	try {
		await handle.writeFile(`${process.pid}:${Date.now()}\n`);
		observeStep(observe, "Acquire");
		return await fn();
	} finally {
		await handle.close().catch(() => {});
		if (await tryUnlink(lockPath).catch(() => false)) observeStep(observe, "Release");
	}
}

async function copyFileAtomicToDest(sourcePath: string, targetPath: string): Promise<void> {
	const bytes = await readRegularFileNoFollow(sourcePath);
	const parentDir = path.dirname(targetPath);
	const parentStat = await lstat(parentDir);
	if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
		throw new Error(`Refusing symbolic link or non-directory parent: ${parentDir}`);
	}

	const tempPath = `${targetPath}.${process.pid}.${++tempSequence}.tmp`;
	let createdTemp = false;
	try {
		const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW_FLAG;
		const handle = await open(tempPath, flags, 0o600);
		createdTemp = true;
		try {
			await handle.writeFile(bytes);
		} finally {
			await handle.close();
		}

		const targetStat = await ignoreNotFound(lstat(targetPath), undefined);
		if (targetStat) {
			if (targetStat.isSymbolicLink()) {
				throw new Error(`Refusing to overwrite symbolic link: ${targetPath}`);
			}
			if (targetStat.isDirectory()) {
				throw new Error(`Target output path is an existing directory: ${targetPath}`);
			}
		}
		const recheckParent = await lstat(parentDir);
		if (recheckParent.isSymbolicLink() || !recheckParent.isDirectory()) {
			throw new Error(`Refusing symbolic link or non-directory parent: ${parentDir}`);
		}
		await rename(tempPath, targetPath);
	} catch (error) {
		if (createdTemp) await tryUnlink(tempPath).catch(() => {});
		throw error;
	}
}

/**
 * Walk every path component from `rootDir` down to `targetPath` via `lstat`.
 * Throws if `targetPath` escapes `rootDir`, if any existing component is a symbolic link,
 * or if any intermediate directory component is not a directory.
 */
async function verifyNoSymlinkWalk(
	rootDir: string,
	targetPath: string,
	options: { createParentDirs?: boolean; requireRegularFile?: boolean; checkRootItself?: boolean } = {},
): Promise<{ leafExists: boolean; leafIsDirectory: boolean }> {
	const resolvedRoot = path.resolve(rootDir);
	const resolvedTarget = path.resolve(targetPath);
	if (!isWithinDirectory(resolvedRoot, resolvedTarget)) {
		throw new Error(`Path escapes allowed root ${resolvedRoot}: ${targetPath}`);
	}

	if (options.checkRootItself !== false) {
		const rootStat = await ignoreNotFound(lstat(resolvedRoot), undefined);
		if (rootStat) {
			if (rootStat.isSymbolicLink()) {
				throw new Error(`Refusing symbolic link component: ${resolvedRoot}`);
			}
			if (!rootStat.isDirectory()) {
				throw new Error(`Expected directory at root: ${resolvedRoot}`);
			}
		} else if (options.createParentDirs) {
			await mkdir(resolvedRoot, { recursive: true });
			const createdRoot = await lstat(resolvedRoot);
			if (createdRoot.isSymbolicLink() || !createdRoot.isDirectory()) {
				throw new Error(`Expected non-symlink directory at root: ${resolvedRoot}`);
			}
		}
	}

	const rel = path.relative(resolvedRoot, resolvedTarget);
	if (!rel) {
		const info = await ignoreNotFound(lstat(resolvedRoot), undefined);
		return { leafExists: Boolean(info), leafIsDirectory: Boolean(info?.isDirectory()) };
	}

	const segments = rel.split(path.sep).filter(Boolean);
	let current = resolvedRoot;

	for (let i = 0; i < segments.length; i++) {
		const segment = segments[i] as string;
		const isLeaf = i === segments.length - 1;
		current = path.join(current, segment);

		let info = await ignoreNotFound(lstat(current), undefined);
		if (!info) {
			if (!isLeaf && options.createParentDirs) {
				try {
					await mkdir(current);
				} catch (error) {
					if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
				}
				info = await lstat(current);
			} else {
				if (options.requireRegularFile) {
					throw new Error(`Source file does not exist: ${resolvedTarget}`);
				}
				return { leafExists: false, leafIsDirectory: false };
			}
		}

		if (info.isSymbolicLink()) {
			throw new Error(`Refusing symbolic link component: ${current}`);
		}

		if (!isLeaf) {
			if (!info.isDirectory()) {
				throw new Error(`Expected directory component along path: ${current}`);
			}
		} else {
			if (options.requireRegularFile && !info.isFile()) {
				throw new Error(`Expected regular file: ${current}`);
			}
			return { leafExists: true, leafIsDirectory: info.isDirectory() };
		}
	}

	return { leafExists: false, leafIsDirectory: false };
}

async function readRegularFileNoFollow(filePath: string): Promise<Buffer> {
	const handle = await open(filePath, fsConstants.O_RDONLY | NOFOLLOW_FLAG);
	try {
		const info = await handle.stat();
		if (!info.isFile()) {
			throw new Error(`Expected regular file: ${filePath}`);
		}
		return await handle.readFile();
	} finally {
		await handle.close();
	}
}

// ---------------------------------------------------------------------------
// Child artifact staging
// ---------------------------------------------------------------------------

export interface StageChildArtifactOptions {
	stagedDir: string;
	relPath: string;
	content?: string;
	sourcePath?: string;
	allowSourceRoot?: string;
	mode?: ArtifactMode;
}

export async function stageChildArtifact(options: StageChildArtifactOptions): Promise<ArtifactRecord> {
	const stagedDir = path.resolve(options.stagedDir);
	const normalizedRel = normalizeArtifactRelPath(options.relPath);
	const mode: ArtifactMode =
		options.mode ?? (options.sourcePath !== undefined && options.content === undefined ? "copy" : "overwrite");

	if (!ARTIFACT_MODE_SET.has(mode)) {
		throw new Error(`Unsupported artifact mode: ${String(options.mode)}`);
	}

	const destPath = path.resolve(stagedDir, normalizedRel);
	if (!isWithinDirectory(stagedDir, destPath) || destPath === stagedDir) {
		throw new Error(`Staged artifact destination escapes staging directory: ${options.relPath}`);
	}

	const leaf = await verifyNoSymlinkWalk(stagedDir, destPath, { createParentDirs: true });
	if (leaf.leafExists && leaf.leafIsDirectory) {
		throw new Error(`Staged artifact destination is an existing directory: ${normalizedRel}`);
	}

	if (mode === "overwrite") {
		if (typeof options.content !== "string") {
			throw new Error('stageChildArtifact in "overwrite" mode requires string content.');
		}
		const data = Buffer.from(options.content, "utf8");
		await writeBufferAtomic(destPath, data, 0o600);
		return buildArtifactRecord(normalizedRel, destPath, data);
	}

	if (mode === "append") {
		if (typeof options.content !== "string") {
			throw new Error('stageChildArtifact in "append" mode requires string content.');
		}
		const chunk = Buffer.from(options.content, "utf8");
		const handle = await open(
			destPath,
			fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | NOFOLLOW_FLAG,
			0o600,
		);
		try {
			const info = await handle.stat();
			if (!info.isFile()) {
				throw new Error(`Staged artifact destination is not a regular file: ${normalizedRel}`);
			}
			await handle.writeFile(chunk);
		} finally {
			await handle.close();
		}
		const fullData = await readRegularFileNoFollow(destPath);
		return buildArtifactRecord(normalizedRel, destPath, fullData);
	}

	// mode === "copy"
	if (typeof options.sourcePath !== "string" || !options.sourcePath.trim()) {
		throw new Error('stageChildArtifact in "copy" mode requires sourcePath.');
	}
	if (typeof options.allowSourceRoot !== "string" || !options.allowSourceRoot.trim()) {
		throw new Error('stageChildArtifact in "copy" mode requires allowSourceRoot.');
	}

	const allowedRoot = path.resolve(options.allowSourceRoot);
	const resolvedSource = path.isAbsolute(options.sourcePath)
		? path.resolve(options.sourcePath)
		: path.resolve(allowedRoot, options.sourcePath);

	if (!isWithinDirectory(allowedRoot, resolvedSource) || resolvedSource === allowedRoot) {
		throw new Error(`Copy source escapes allowed root: ${options.sourcePath}`);
	}

	const relSourcePosix = toPosixPath(path.relative(allowedRoot, resolvedSource));
	normalizeArtifactRelPath(relSourcePosix);

	await verifyNoSymlinkWalk(allowedRoot, resolvedSource, { requireRegularFile: true });
	const copiedData = await readRegularFileNoFollow(resolvedSource);
	await writeBufferAtomic(destPath, copiedData, 0o600);
	return buildArtifactRecord(normalizedRel, destPath, copiedData);
}

// ---------------------------------------------------------------------------
// Deterministic staged artifact collection
// ---------------------------------------------------------------------------

export async function collectStagedArtifacts(stagedDir: string): Promise<ArtifactRecord[]> {
	const resolvedStaged = path.resolve(stagedDir);
	const rootStat = await ignoreNotFound(lstat(resolvedStaged), undefined);
	if (!rootStat) return [];
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
		throw new Error(`Staged artifacts directory is invalid or a symbolic link: ${resolvedStaged}`);
	}

	const collected: Array<{ name: string; fullPath: string }> = [];

	async function walk(currentDir: string): Promise<void> {
		const entries = await readdir(currentDir, { withFileTypes: true });
		for (const entry of entries) {
			const fullPath = path.join(currentDir, entry.name);
			if (entry.isSymbolicLink()) {
				throw new Error(`Refusing symbolic link inside staged artifacts directory: ${fullPath}`);
			}
			if (entry.isDirectory()) {
				await walk(fullPath);
			} else if (entry.isFile()) {
				const relPosix = toPosixPath(path.relative(resolvedStaged, fullPath));
				const normalized = normalizeArtifactRelPath(relPosix);
				collected.push({ name: normalized, fullPath });
			}
		}
	}

	await walk(resolvedStaged);
	collected.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

	const records: ArtifactRecord[] = [];
	for (const item of collected) {
		const data = await readRegularFileNoFollow(item.fullPath);
		records.push(buildArtifactRecord(item.name, item.fullPath, data));
	}
	return records;
}

// ---------------------------------------------------------------------------
// Parent-side output claim table & TOCTOU-free publication
// ---------------------------------------------------------------------------

export type OutputClaimResult = { ok: true } | { ok: false; existingOwner: string };

export class OutputFileClaims {
	private readonly ownersByPath = new Map<string, string>();
	private readonly pathsByOwner = new Map<string, Set<string>>();

	claim(destPath: string, ownerRunName: string): OutputClaimResult {
		const normalized = path.resolve(destPath);
		const existing = this.ownersByPath.get(normalized);
		if (existing !== undefined && existing !== ownerRunName) {
			return { ok: false, existingOwner: existing };
		}
		this.ownersByPath.set(normalized, ownerRunName);
		let owned = this.pathsByOwner.get(ownerRunName);
		if (!owned) {
			owned = new Set();
			this.pathsByOwner.set(ownerRunName, owned);
		}
		owned.add(normalized);
		return { ok: true };
	}

	releaseRun(ownerRunName: string): void {
		const owned = this.pathsByOwner.get(ownerRunName);
		if (!owned) return;
		for (const p of owned) {
			if (this.ownersByPath.get(p) === ownerRunName) {
				this.ownersByPath.delete(p);
			}
		}
		this.pathsByOwner.delete(ownerRunName);
	}
}

export interface QuarantinedArtifact {
	name: string;
	stagedPath: string;
	reason: string;
}

export interface PublishStagedOutputsOptions {
	observe?: PublishObserver;
	stagedDir: string;
	declaredOutputs?: readonly string[];
	workspaceRoot: string;
	isProjectTrusted: boolean;
	runName: string;
	claims?: OutputFileClaims;
}

export interface PublishStagedOutputsResult {
	published: ArtifactRecord[];
	quarantined: QuarantinedArtifact[];
}

interface ResolvedMount {
	raw: string;
	kind: "dir" | "file";
	walkRoot: string;
	checkFromFsRoot: boolean;
	mountAbs: string;
	relPosix: string;
	symlinkError?: string;
}

async function resolveAllowedTmpPrefix(absPath: string): Promise<{ walkRoot: string; relInside: string } | undefined> {
	const candidates = [
		{ raw: "/tmp", real: await realpath("/tmp").catch(() => "/tmp") },
		{ raw: os.tmpdir(), real: await realpath(os.tmpdir()).catch(() => os.tmpdir()) },
	];

	const normalizedAbs = path.resolve(absPath);
	for (const candidate of candidates) {
		for (const prefix of new Set([path.resolve(candidate.raw), path.resolve(candidate.real)])) {
			if (isWithinDirectory(prefix, normalizedAbs) && normalizedAbs !== prefix) {
				const relInside = toPosixPath(path.relative(prefix, normalizedAbs));
				return { walkRoot: path.resolve(candidate.real), relInside };
			}
		}
	}
	return undefined;
}

async function resolveDeclaredMounts(
	declaredOutputs: readonly string[],
	workspaceRoot: string,
): Promise<ResolvedMount[]> {
	const resolvedWorkspace = path.resolve(workspaceRoot);
	const mounts: ResolvedMount[] = [];

	for (const rawEntry of declaredOutputs) {
		if (typeof rawEntry !== "string" || !rawEntry.trim()) {
			throw new Error("Declared output path must be a non-empty string.");
		}
		const trimmed = rawEntry.trim();
		const explicitDir = trimmed.endsWith("/");
		const withoutTrailing = explicitDir ? trimmed.replace(/\/+$/, "") : trimmed;
		if (!withoutTrailing) {
			throw new Error(`Unsafe declared output path: ${JSON.stringify(rawEntry)}.`);
		}

		let walkRoot: string;
		let relPosix: string;
		let mountAbs: string;
		let checkFromFsRoot = false;

		if (path.isAbsolute(withoutTrailing)) {
			const tmpMatch = await resolveAllowedTmpPrefix(withoutTrailing);
			if (!tmpMatch) {
				throw new Error(`Absolute declared output must stay inside /tmp or system temp dir: ${rawEntry}`);
			}
			relPosix = normalizeArtifactRelPath(tmpMatch.relInside);
			walkRoot = tmpMatch.walkRoot;
			mountAbs = path.resolve(walkRoot, relPosix);
			checkFromFsRoot = true;
		} else {
			relPosix = normalizeArtifactRelPath(withoutTrailing);
			walkRoot = resolvedWorkspace;
			mountAbs = path.resolve(resolvedWorkspace, relPosix);
			if (!isWithinDirectory(resolvedWorkspace, mountAbs) || mountAbs === resolvedWorkspace) {
				throw new Error(`Declared output escapes workspaceRoot: ${rawEntry}`);
			}
		}

		let kind: "dir" | "file" = explicitDir ? "dir" : "file";
		let symlinkError: string | undefined;
		if (!explicitDir) {
			// Probe safely via lstat walk (do not follow symlinks to determine directory status).
			try {
				const probe = await verifyNoSymlinkWalk(walkRoot, mountAbs, { checkRootItself: !checkFromFsRoot });
				if (probe.leafExists && probe.leafIsDirectory) {
					kind = "dir";
				}
			} catch (error) {
				symlinkError = error instanceof Error ? error.message : String(error);
			}
		}

		mounts.push({
			raw: rawEntry,
			kind,
			walkRoot,
			checkFromFsRoot,
			mountAbs,
			relPosix,
			...(symlinkError ? { symlinkError } : {}),
		});
	}

	return mounts;
}

function resolveArtifactTarget(
	stagedName: string,
	totalStagedCount: number,
	mounts: readonly ResolvedMount[],
): { mount: ResolvedMount; targetAbs: string } | undefined {
	// 1. Exact file mount match (full relPath or basename)
	for (const mount of mounts) {
		if (mount.kind !== "file") continue;
		if (stagedName === mount.relPosix || stagedName === path.posix.basename(mount.relPosix)) {
			return { mount, targetAbs: mount.mountAbs };
		}
	}

	// 2. Directory mount whose prefix matches stagedName
	for (const mount of mounts) {
		if (mount.kind !== "dir") continue;
		const prefix = `${mount.relPosix}/`;
		if (stagedName.startsWith(prefix)) {
			const rest = normalizeArtifactRelPath(stagedName.slice(prefix.length));
			return { mount, targetAbs: path.resolve(mount.mountAbs, rest) };
		}
	}

	// 3. Single directory mount accepts any safe relative staged path inside it
	const dirMounts = mounts.filter((m) => m.kind === "dir");
	if (dirMounts.length === 1) {
		const onlyDir = dirMounts[0] as ResolvedMount;
		return { mount: onlyDir, targetAbs: path.resolve(onlyDir.mountAbs, stagedName) };
	}

	// 4. Single exact file mount accepts a single staged file
	if (mounts.length === 1 && mounts[0]?.kind === "file" && totalStagedCount === 1) {
		return { mount: mounts[0], targetAbs: mounts[0].mountAbs };
	}

	return undefined;
}

async function canonicalClaimPath(targetAbs: string): Promise<string> {
	const resolved = path.resolve(targetAbs);
	const missingSegments: string[] = [];
	let cursor = resolved;
	while (true) {
		const real = await realpath(cursor).catch(() => undefined);
		if (real !== undefined) {
			return missingSegments.length > 0 ? path.join(real, ...missingSegments.reverse()) : real;
		}
		const parent = path.dirname(cursor);
		if (parent === cursor) return resolved;
		missingSegments.push(path.basename(cursor));
		cursor = parent;
	}
}

export async function publishStagedOutputs(options: PublishStagedOutputsOptions): Promise<PublishStagedOutputsResult> {
	const { stagedDir, declaredOutputs, workspaceRoot, isProjectTrusted, runName, claims } = options;
	const resolvedStaged = path.resolve(stagedDir);
	const stagedArtifacts = await collectStagedArtifacts(resolvedStaged);

	// Private fallback when no declaredOutputs are specified.
	if (!declaredOutputs || declaredOutputs.length === 0) {
		const privateDir =
			path.basename(resolvedStaged) === "staged-outputs"
				? path.join(path.dirname(resolvedStaged), "artifacts")
				: resolvedStaged;

		if (privateDir === resolvedStaged) {
			return { published: stagedArtifacts, quarantined: [] };
		}

		const published: ArtifactRecord[] = [];
		for (const artifact of stagedArtifacts) {
			const destPath = path.resolve(privateDir, artifact.name);
			await verifyNoSymlinkWalk(privateDir, destPath, { createParentDirs: true });
			await copyFileAtomicToDest(artifact.path, destPath);
			await tryUnlink(artifact.path).catch(() => {});
			published.push({ ...artifact, path: destPath });
		}
		return { published, quarantined: [] };
	}

	if (!isProjectTrusted) {
		throw new Error("Cannot publish declared outputs in an untrusted project.");
	}

	const mounts = await resolveDeclaredMounts(declaredOutputs, workspaceRoot);
	const published: ArtifactRecord[] = [];
	const quarantined: QuarantinedArtifact[] = [];

	for (const artifact of stagedArtifacts) {
		const matched = resolveArtifactTarget(artifact.name, stagedArtifacts.length, mounts);
		if (!matched) {
			const rejectedMount = mounts.find((m) => m.symlinkError !== undefined);
			quarantined.push({
				name: artifact.name,
				stagedPath: artifact.path,
				reason: rejectedMount?.symlinkError ?? "Staged artifact does not match any declared output mount.",
			});
			continue;
		}

		const { mount, targetAbs } = matched;
		if (!isWithinDirectory(mount.walkRoot, targetAbs) || targetAbs === mount.walkRoot) {
			quarantined.push({
				name: artifact.name,
				stagedPath: artifact.path,
				reason: `Resolved output escapes allowed mount root: ${targetAbs}`,
			});
			continue;
		}

		const relUnderWalkRoot = toPosixPath(path.relative(mount.walkRoot, targetAbs));
		if (!isSafeArtifactRelPath(relUnderWalkRoot)) {
			quarantined.push({
				name: artifact.name,
				stagedPath: artifact.path,
				reason: `Unsafe target output path: ${relUnderWalkRoot}`,
			});
			continue;
		}

		try {
			// Verify no symlink components exist from walkRoot (or "/" for /tmp mounts) down to target parent & leaf.
			const checkRoot = mount.checkFromFsRoot ? path.parse(targetAbs).root : mount.walkRoot;
			const probe = await verifyNoSymlinkWalk(checkRoot, targetAbs, {
				createParentDirs: false,
				checkRootItself: !mount.checkFromFsRoot,
			});
			if (probe.leafExists && probe.leafIsDirectory) {
				quarantined.push({
					name: artifact.name,
					stagedPath: artifact.path,
					reason: `Target output path is an existing directory: ${targetAbs}`,
				});
				continue;
			}
		} catch (error) {
			quarantined.push({
				name: artifact.name,
				stagedPath: artifact.path,
				reason: error instanceof Error ? error.message : String(error),
			});
			continue;
		}

		if (claims) {
			const claimKey = await canonicalClaimPath(targetAbs);
			const claimResult = claims.claim(claimKey, runName);
			if (!claimResult.ok) {
				quarantined.push({
					name: artifact.name,
					stagedPath: artifact.path,
					reason: `Output file collision: ${targetAbs} is already claimed by "${claimResult.existingOwner}".`,
				});
				continue;
			}
		}

		try {
			// Create missing parent directories safely without traversing symlinks, then hold an exclusive
			// cross-process lock around the final leaf lstat re-verification and atomic rename.
			await verifyNoSymlinkWalk(mount.walkRoot, targetAbs, {
				createParentDirs: true,
				checkRootItself: !mount.checkFromFsRoot,
			});
			await withPublishTargetLock(
				targetAbs,
				async () => {
					const leafCheck = await verifyNoSymlinkWalk(mount.walkRoot, targetAbs, {
						createParentDirs: false,
						checkRootItself: !mount.checkFromFsRoot,
					});
					if (leafCheck.leafExists && leafCheck.leafIsDirectory) {
						throw new Error(`Target output path is an existing directory: ${targetAbs}`);
					}
					await copyFileAtomicToDest(artifact.path, targetAbs);
					observeStep(options.observe, "Publish");
				},
				options.observe,
			);
			published.push({ ...artifact, path: targetAbs });
		} catch (error) {
			quarantined.push({
				name: artifact.name,
				stagedPath: artifact.path,
				reason: error instanceof Error ? error.message : String(error),
			});
		}
	}

	return { published, quarantined };
}

// ---------------------------------------------------------------------------
// Idempotent run report.md generator
// ---------------------------------------------------------------------------

export interface RunReportMarkdownInput {
	runId: string;
	name?: string;
	agent?: string;
	status: string;
	outcome?: string;
	handback?: Handback;
	output?: string;
	review?: Review;
	artifacts?: readonly ArtifactRecord[];
}

export async function writeRunReportMarkdown(runDir: string, input: RunReportMarkdownInput): Promise<string> {
	const resolvedRunDir = path.resolve(runDir);
	await mkdir(resolvedRunDir, { recursive: true });

	const review = input.review ?? input.handback?.review;
	const outcome = input.outcome ?? input.handback?.outcome;
	const title = input.name?.trim() || input.runId;

	const sections: string[] = [];

	const metaLines: string[] = [`# Run Report: ${title}`, "", `- Run ID: \`${input.runId}\``];
	if (input.agent?.trim()) metaLines.push(`- Agent: \`${input.agent.trim()}\``);
	metaLines.push(`- Status: \`${input.status}\``);
	if (outcome) metaLines.push(`- Outcome: \`${outcome}\``);
	if (review) {
		const revSuffix = review.reviewedRevision ? ` (revision \`${review.reviewedRevision}\`)` : "";
		metaLines.push(`- Review Verdict: \`${review.verdict}\`${revSuffix}`);
	}
	sections.push(metaLines.join("\n"));

	if (review) {
		const reviewLines: string[] = ["## Review", "", `- Verdict: \`${review.verdict}\``];
		if (review.reviewedRevision) reviewLines.push(`- Reviewed Revision: \`${review.reviewedRevision}\``);
		if (review.missingEvidence) reviewLines.push(`- Missing Evidence: ${review.missingEvidence}`);
		if (review.findings?.length) {
			reviewLines.push("", "### Findings", "");
			review.findings.forEach((finding, index) => {
				const severity = finding.blocking ? "blocking" : "non-blocking";
				const evidence = finding.evidence ? ` — evidence: ${finding.evidence}` : "";
				reviewLines.push(`${index + 1}. [${severity}] ${finding.description}${evidence}`);
			});
		}
		sections.push(reviewLines.join("\n"));
	}

	if (input.handback?.attention) {
		const attn = input.handback.attention;
		const attnLines: string[] = [
			"## Attention",
			"",
			`- Kind: \`${attn.kind}\``,
			`- Question: ${attn.question}`,
			`- Can Continue: \`${attn.canContinue}\``,
		];
		if (attn.options?.length) {
			attnLines.push(`- Options: ${attn.options.map((opt, idx) => `[${idx + 1}] ${opt}`).join(" | ")}`);
		}
		if (attn.evidence?.length) {
			for (const item of attn.evidence) attnLines.push(`- Evidence: ${item}`);
		}
		sections.push(attnLines.join("\n"));
	}

	const summaryBody = input.handback?.summary?.trim() || input.output?.trim() || "(no text output)";
	sections.push(`## Summary\n\n${summaryBody}`);

	if (input.handback?.verification?.length) {
		sections.push(`## Verification\n\n${input.handback.verification.map((item) => `- ${item}`).join("\n")}`);
	}

	if (input.handback?.remaining?.length) {
		sections.push(`## Remaining\n\n${input.handback.remaining.map((item) => `- ${item}`).join("\n")}`);
	}

	if (input.handback?.blockers?.length) {
		sections.push(`## Blockers\n\n${input.handback.blockers.map((item) => `- ${item}`).join("\n")}`);
	}

	const artifactLines: string[] = [];
	const listedNames = new Set<string>();
	for (const rec of input.artifacts ?? []) {
		listedNames.add(rec.name);
		listedNames.add(rec.path);
		const kindMeta = rec.binary ? "binary" : `${rec.lines ?? 0} lines`;
		artifactLines.push(
			`- \`${rec.name}\` -> \`${rec.path}\` (${rec.bytes} bytes, ${kindMeta}, sha256:${rec.sha256.slice(0, 12)})`,
		);
	}
	for (const item of input.handback?.artifacts ?? []) {
		if (!listedNames.has(item)) {
			artifactLines.push(`- \`${item}\``);
		}
	}
	if (artifactLines.length > 0) {
		sections.push(`## Artifacts\n\n${artifactLines.join("\n")}`);
	}

	const reportPath = path.join(resolvedRunDir, "report.md");
	const markdown = `${sections.join("\n\n")}\n`;
	await writeBufferAtomic(reportPath, markdown, 0o600);
	return reportPath;
}
