import { readFileSync } from "node:fs";
import { lstat, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import * as path from "node:path";

// ---------------------------------------------------------------------------
// Error & value guards
// ---------------------------------------------------------------------------

const NON_BLANK_PATTERN = /\S/;

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function hasOnlyKeys(record: Record<string, unknown>, allowedKeys: ReadonlySet<string>): boolean {
	for (const key in record) {
		if (!allowedKeys.has(key)) return false;
	}
	return true;
}

export function isNonBlankString(value: unknown): value is string {
	return typeof value === "string" && NON_BLANK_PATTERN.test(value);
}

export function isOptionalNonBlankString(value: unknown): value is string | undefined {
	return value === undefined || isNonBlankString(value);
}

export function isOptionalStringArray(value: unknown): value is string[] | undefined {
	return value === undefined || (Array.isArray(value) && value.every((item) => typeof item === "string"));
}

export function isNonNegInt(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

// ---------------------------------------------------------------------------
// Filesystem & atomic JSON helpers
// ---------------------------------------------------------------------------

export function ignoreNotFound<T>(promise: Promise<T>, fallback: T): Promise<T> {
	return promise.catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? fallback : Promise.reject(error)));
}

export function readOptional(filePath: string): Promise<string | undefined> {
	return ignoreNotFound<string | undefined>(readFile(filePath, "utf8"), undefined);
}

export async function readJson<T>(filePath: string): Promise<T | undefined> {
	try {
		const content = await readOptional(filePath);
		return content !== undefined ? (JSON.parse(content) as T) : undefined;
	} catch {
		return undefined;
	}
}

let tempFileSequence = 0;

/** Write JSON through a process-unique sibling temp file so readers never observe partial output. */
export async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
	const tempPath = `${filePath}.${process.pid}.${++tempFileSequence}.tmp`;
	await writeFile(tempPath, `${JSON.stringify(value)}\n`, { encoding: "utf8", mode: 0o600 });
	await rename(tempPath, filePath);
}

export function writeJsonNew(filePath: string, value: unknown): Promise<void> {
	return writeFile(filePath, `${JSON.stringify(value)}\n`, { encoding: "utf8", mode: 0o600 });
}

export function pathExists(targetPath: string, options?: { directory?: boolean }): Promise<boolean> {
	const requireDirectory = options?.directory === true;
	return stat(targetPath).then(
		(info) => !requireDirectory || info.isDirectory(),
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT" || (requireDirectory && error.code === "ENOTDIR")) return false;
			return Promise.reject(error);
		},
	);
}

export function isRegularFileWithinSize(filePath: string, maxBytes: number): Promise<boolean> {
	return lstat(filePath).then(
		(info) => info.isFile() && !info.isSymbolicLink() && info.size <= maxBytes,
		() => false,
	);
}

export function tryUnlink(filePath: string): Promise<boolean> {
	return ignoreNotFound(
		unlink(filePath).then(() => true),
		false,
	);
}

export function tryRename(fromPath: string, toPath: string): Promise<boolean> {
	return ignoreNotFound(
		rename(fromPath, toPath).then(() => true),
		false,
	);
}

// ---------------------------------------------------------------------------
// Path containment
// ---------------------------------------------------------------------------

const PATH_SEP = path.sep;
const PATH_SEP_CODE = PATH_SEP.charCodeAt(0);
const DOUBLE_SEP = `${PATH_SEP}${PATH_SEP}`;

/** True for canonical absolute paths without `..` or duplicate separators, enabling O(1) prefix checks. */
export function isSimpleAbsolutePath(candidate: string): boolean {
	if (candidate.length === 0 || candidate.charCodeAt(0) !== PATH_SEP_CODE) return false;
	if (candidate.length > 1 && candidate.charCodeAt(candidate.length - 1) === PATH_SEP_CODE) return false;
	return !candidate.includes("..") && !candidate.includes(DOUBLE_SEP);
}

export function isWithinDirectory(parentDir: string, candidatePath: string): boolean {
	if (parentDir === candidatePath) return true;
	if (isSimpleAbsolutePath(parentDir) && isSimpleAbsolutePath(candidatePath)) {
		return (
			candidatePath.length > parentDir.length &&
			candidatePath.startsWith(parentDir) &&
			(parentDir.length === 1 || candidatePath.charCodeAt(parentDir.length) === PATH_SEP_CODE)
		);
	}
	const relative = path.relative(parentDir, candidatePath);
	return relative !== ".." && !relative.startsWith(`..${PATH_SEP}`) && !path.isAbsolute(relative);
}

// ---------------------------------------------------------------------------
// Async primitives
// ---------------------------------------------------------------------------

export function waitMs(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0 || signal?.aborted) return Promise.resolve();
	return new Promise<void>((resolve) => {
		const finish = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", finish);
			resolve();
		};
		const timer = setTimeout(finish, ms);
		signal?.addEventListener("abort", finish, { once: true });
	});
}

/**
 * Single-waiter sticky wake latch.
 * If `wake()` fires before `wait()`, the next `wait()` resolves immediately without sleeping.
 */
export class WakeSignal {
	private pending = false;
	private resolver?: () => void;

	wake(): void {
		if (this.resolver) {
			const resolve = this.resolver;
			this.resolver = undefined;
			resolve();
			return;
		}
		this.pending = true;
	}

	wait(timeoutMs: number, signal?: AbortSignal): Promise<void> {
		if (this.pending) {
			this.pending = false;
			return Promise.resolve();
		}
		if (timeoutMs <= 0 || signal?.aborted) return Promise.resolve();

		return new Promise<void>((resolve) => {
			const finish = () => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", finish);
				if (this.resolver === finish) this.resolver = undefined;
				resolve();
			};
			this.resolver = finish;
			const timer = setTimeout(finish, timeoutMs);
			signal?.addEventListener("abort", finish, { once: true });
		});
	}
}

/**
 * Serializes latest-state writes so bursty updates coalesce into at most one in-flight write
 * plus one trailing write, while `flush()` waits until all scheduled snapshots have persisted.
 */
export class CoalescedWriter {
	private writing = false;
	private dirty = false;
	private waiters: Array<() => void> = [];

	constructor(private readonly performWrite: () => Promise<void>) {}

	schedule(): Promise<void> {
		this.dirty = true;
		return this.drain();
	}

	flush(): Promise<void> {
		if (!this.writing && !this.dirty) return Promise.resolve();
		return this.drain();
	}

	private drain(): Promise<void> {
		if (!this.writing && this.dirty) {
			this.writing = true;
			void this.runLoop();
		}
		if (!this.writing && !this.dirty) return Promise.resolve();
		return new Promise<void>((resolve) => {
			this.waiters.push(resolve);
		});
	}

	private async runLoop(): Promise<void> {
		try {
			while (this.dirty) {
				this.dirty = false;
				await this.performWrite().catch(() => {});
			}
		} finally {
			this.writing = false;
			const completedWaiters = this.waiters;
			this.waiters = [];
			for (const resolve of completedWaiters) resolve();
			if (this.dirty) void this.drain();
		}
	}
}

export function readLinuxProcStat(pid: number): { state: string; startTicks: string } | undefined {
	if (process.platform !== "linux") return undefined;
	try {
		const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
		const closeParen = raw.lastIndexOf(")");
		if (closeParen < 0) return undefined;
		const fields = raw
			.slice(closeParen + 2)
			.trim()
			.split(/\s+/);
		const state = fields[0];
		const startTicks = fields[19];
		return state && startTicks ? { state, startTicks } : undefined;
	} catch {
		return undefined;
	}
}

export function confirmedProcessExit(pid: number, expectedLinuxStartTicks?: string): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff) return false;
	try {
		process.kill(pid, 0);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
	const proc = readLinuxProcStat(pid);
	if (proc) {
		if (proc.state === "Z" || proc.state === "X") return true;
		if (expectedLinuxStartTicks && proc.startTicks !== expectedLinuxStartTicks) return true;
	}
	return false;
}

/** Diagnostics must not interrupt a transaction, change its result or skip lock cleanup. */
export function observeStep<T extends string>(sink: ((step: T) => void) | undefined, step: T): void {
	try {
		sink?.(step);
	} catch {
		// Trace completeness is checked by the caller, outside the protocol.
	}
}
