import { mkdir, open, readdir, readFile, realpath, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import * as path from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	CURRENT_SESSION_VERSION,
	type ExtensionContext,
	parseSessionEntries,
	type SessionEntry,
	type SessionHeader,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { isChoice } from "./config.ts";
import { formatAttachCommand, readLaunchedTarget, recoverCoreExit } from "./core.ts";
import {
	CoalescedWriter,
	ignoreNotFound,
	isOptionalNonBlankString,
	isRegularFileWithinSize,
	readJson,
	readOptional,
	writeJsonAtomic,
	writeJsonNew,
} from "./io.ts";
import {
	applyReport,
	extractSessionEntryUsage,
	POLL_INTERVAL_MS,
	readChildResult,
	validBatchEntry,
} from "./protocol.ts";
import {
	admitted,
	type BatchEntry,
	displayText,
	isTerminal,
	type RunDetails,
	type SessionMetrics,
	type TranscriptLine,
	uuid,
	type WorkspaceMode,
} from "./types.ts";
import { discardAgentWorkspace, readWorkspaceRecord, settleAgentWorkspace } from "./worktree.ts";

export {
	type DetachedCoordinatorLauncher,
	inspectDetachedTerminal,
	launchDetachedCoordinator,
	type RpcClient,
	releaseCoreTerminal,
	sendCoreTerminalInput,
	stopDetachedCoordinator,
} from "./core.ts";
export { validBatchEntry } from "./protocol.ts";

// ---------------------------------------------------------------------------
// Agent & Pi session identity storage
// ---------------------------------------------------------------------------

export interface Agent {
	version: 1;
	id: string;
	parentId: string;
	name: string;
	cwd: string;
	originCwd?: string;
	workspaceMode?: WorkspaceMode;
	forkedFrom?: string;
	trusted: boolean;
	profile?: string;
	provider: string;
	model: string;
	thinking: ModelThinkingLevel;
}

export const BATCH_ENTRY = "herald:batch";

const SESSION_HEADER_READ_BYTES = 64 * 1024;

export function sessionDirectory(root: string, parentSessionId: string): string {
	if (!/^[\w.-]+$/.test(parentSessionId) || parentSessionId === "." || parentSessionId === "..") {
		throw new Error("Invalid parent session ID.");
	}
	return path.join(root, parentSessionId);
}

export async function readAgent(agentDir: string, agentId: string, parentId: string): Promise<Agent> {
	const saved: unknown = JSON.parse(await readFile(path.join(agentDir, "agent.json"), "utf8"));
	const candidate = saved as Partial<Agent> | null;
	if (
		!candidate ||
		typeof candidate !== "object" ||
		candidate.version !== 1 ||
		candidate.parentId !== parentId ||
		candidate.id !== agentId ||
		typeof candidate.name !== "string" ||
		typeof candidate.cwd !== "string" ||
		typeof candidate.trusted !== "boolean" ||
		!isOptionalNonBlankString(candidate.forkedFrom) ||
		(candidate.profile !== undefined && typeof candidate.profile !== "string") ||
		(candidate.originCwd !== undefined && typeof candidate.originCwd !== "string") ||
		(candidate.workspaceMode !== undefined &&
			candidate.workspaceMode !== "inherit" &&
			candidate.workspaceMode !== "worktree") ||
		!isChoice(candidate)
	) {
		throw new Error("Agent identity mismatch.");
	}
	return candidate as Agent;
}

async function readSessionHeader(sessionFile: string): Promise<{ type?: unknown; id?: unknown; cwd?: unknown }> {
	const handle = await open(sessionFile, "r");
	try {
		const buffer = Buffer.alloc(SESSION_HEADER_READ_BYTES);
		const { bytesRead } = await handle.read(buffer);
		const firstLine = buffer.toString("utf8", 0, bytesRead).split("\n", 1)[0] ?? "";
		return JSON.parse(firstLine) as { type?: unknown; id?: unknown; cwd?: unknown };
	} finally {
		await handle.close();
	}
}

export async function findSession(sessionDir: string, agent: Agent): Promise<string> {
	const entries = await readdir(sessionDir, { withFileTypes: true });
	const matches = entries.filter((entry) => entry.isFile() && entry.name.endsWith(`_${agent.id}.jsonl`));
	if (matches.length !== 1 || !matches[0]) {
		throw new Error("Missing or ambiguous Herald session. Start a fresh agent.");
	}

	const sessionFile = path.join(sessionDir, matches[0].name);
	if ((await realpath(sessionFile)) !== sessionFile) {
		throw new Error("Herald session path changed.");
	}

	const header = await readSessionHeader(sessionFile);
	if (header.type !== "session" || header.id !== agent.id || header.cwd !== agent.cwd) {
		throw new Error("Herald session ID or working directory changed. Start a fresh agent.");
	}
	return sessionFile;
}

export function extractForkEntries(branch: readonly SessionEntry[]): SessionEntry[] {
	let effectiveBranch = branch;
	let lastAssistantIdx = -1;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry?.type === "message" && entry.message.role === "assistant") {
			lastAssistantIdx = i;
			break;
		}
	}

	if (lastAssistantIdx >= 0) {
		const assistantEntry = branch[lastAssistantIdx];
		if (assistantEntry?.type === "message" && assistantEntry.message.role === "assistant") {
			const content = assistantEntry.message.content;
			const toolCallIds = Array.isArray(content)
				? content.flatMap((block) =>
						block && typeof block === "object" && block.type === "toolCall" && typeof block.id === "string"
							? [block.id]
							: [],
					)
				: [];
			if (toolCallIds.length > 0) {
				const resolvedIds = new Set<string>();
				for (let i = lastAssistantIdx + 1; i < branch.length; i++) {
					const entry = branch[i];
					if (
						entry?.type === "message" &&
						entry.message.role === "toolResult" &&
						typeof entry.message.toolCallId === "string"
					) {
						resolvedIds.add(entry.message.toolCallId);
					}
				}
				if (!toolCallIds.every((id) => resolvedIds.has(id))) {
					effectiveBranch = branch.slice(0, lastAssistantIdx);
				}
			}
		}
	}

	const retained: SessionEntry[] = [];
	const replacementByOmittedId = new Map<string, string>();
	const pendingOmittedIds: string[] = [];
	let pathParentId: string | null = null;

	for (const entry of effectiveBranch) {
		const isHeraldCustom =
			entry.type === "custom" && typeof entry.customType === "string" && entry.customType.startsWith("herald:");
		if (entry.type === "session_info" || isHeraldCustom) {
			pendingOmittedIds.push(entry.id);
			continue;
		}
		for (const omittedId of pendingOmittedIds) {
			replacementByOmittedId.set(omittedId, entry.id);
		}
		pendingOmittedIds.length = 0;

		const cloned = structuredClone(entry);
		cloned.parentId = pathParentId;
		// Pi persists section patches. A later deletion does not hide the earlier text from a fork's provider.
		if (cloned.type === "message" && cloned.message.role === "system" && cloned.message.sections) {
			const sections = cloned.message.sections;
			delete sections.herald_policy;
			delete sections.herald_lead;
			delete sections.herald_strategy;
			delete sections.herald_shared;
			delete sections.herald_contract;
			delete sections.herald_detached;
		}
		if (cloned.type === "compaction") {
			cloned.firstKeptEntryId =
				cloned.firstKeptEntryId === cloned.id
					? cloned.id
					: (replacementByOmittedId.get(cloned.firstKeptEntryId) ?? cloned.firstKeptEntryId);
		}
		retained.push(cloned);
		pathParentId = cloned.id;
	}
	return retained;
}

export function inferForkHistoryProvider(
	entries: readonly SessionEntry[],
	fallbackProvider?: string,
): string | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (
			entry?.type === "message" &&
			entry.message.role === "assistant" &&
			typeof entry.message.provider === "string" &&
			entry.message.provider &&
			entry.message.api !== "pi-virtual"
		) {
			return entry.message.provider;
		}
		if (entry?.type === "model_change" && typeof entry.provider === "string" && entry.provider) {
			return entry.provider;
		}
	}
	return entries.length > 0 ? fallbackProvider : undefined;
}

export async function readAgentForkEntries(sessionFile: string, cwd: string): Promise<SessionEntry[]> {
	const raw = await readFile(sessionFile, "utf8");
	const parsed = parseSessionEntries(raw);
	const inMemory = SessionManager.inMemory(cwd, undefined, parsed);
	return extractForkEntries(inMemory.getBranch());
}

export function createForkSessionPlan(
	sessionDir: string,
	agent: Pick<Agent, "id" | "cwd">,
	entries: readonly SessionEntry[],
	parentSession?: string,
): { sessionFile: string; write: () => Promise<void> } {
	const timestamp = new Date().toISOString();
	const fileTimestamp = timestamp.replace(/[:.]/g, "-");
	const sessionFile = path.join(sessionDir, `${fileTimestamp}_${agent.id}.jsonl`);
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: agent.id,
		timestamp,
		cwd: agent.cwd,
		...(parentSession ? { parentSession } : {}),
	};
	return {
		sessionFile,
		async write() {
			const payload = `${[header, ...entries].map((item) => JSON.stringify(item)).join("\n")}\n`;
			await writeFile(sessionFile, payload, { flag: "wx", mode: 0o600 });
		},
	};
}

// ---------------------------------------------------------------------------
// Process liveness & cross-process session lease
// ---------------------------------------------------------------------------

export function gone(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

export async function handoffExited(runDir: string, client?: Parameters<typeof recoverCoreExit>[1]): Promise<boolean> {
	const code = await readJson<number>(path.join(runDir, "exit-code"));
	if (code !== undefined && Number.isSafeInteger(code) && code >= 0) return true;
	if (code === -1) {
		const proof = await readJson<unknown>(path.join(runDir, "exit-proof.json"));
		if (proof === "not-launched" || proof === "finished") return true;
	}
	return recoverCoreExit(runDir, client, { requireFinished: true });
}

export async function exited(runDir: string, options: { unconfirmed?: boolean } = {}): Promise<boolean> {
	if ((await readOptional(path.join(runDir, "exit-code"))) !== undefined) return true;

	const [launchIntent, workerPidText] = await Promise.all([
		readOptional(path.join(runDir, "hc-launch.json")),
		readOptional(path.join(runDir, "worker.pid")),
	]);

	if (launchIntent !== undefined) {
		return gone(Number(workerPidText)) || recoverCoreExit(runDir);
	}
	if (options.unconfirmed) return false;
	return workerPidText === undefined && (await readOptional(path.join(runDir, "target.json"))) === undefined;
}

interface LeaseRecord {
	runId?: unknown;
	owner?: unknown;
	released?: unknown;
}

export async function leasedRuns(baseDir: string): Promise<Array<{ dir: string; entry: BatchEntry }>> {
	const agentsDir = path.join(baseDir, "agents");
	const agents = await ignoreNotFound(readdir(agentsDir), []);
	const claims: Array<{ dir: string; entry: BatchEntry }> = [];
	await Promise.all(
		agents
			.filter((id) => uuid.test(id))
			.map(async (id) => {
				const lease = await readJson<LeaseRecord>(path.join(agentsDir, id, "session", ".running"));
				if (typeof lease?.runId !== "string" || !uuid.test(lease.runId)) return;
				const dir = path.join(baseDir, "runs", lease.runId);
				const entry = await readJson<BatchEntry>(path.join(dir, "state.json"));
				if (!entry || !validBatchEntry(entry) || entry.agentId !== id || entry.runId !== lease.runId) return;
				if (
					entry.failureKind !== "exit-unconfirmed" &&
					(isTerminal(entry.status) || (gone(Number(lease.owner)) && (await exited(dir))))
				)
					return;
				claims.push({ dir, entry });
			}),
	);
	return claims;
}

async function isStaleLease(lease: LeaseRecord, runsDir: string): Promise<boolean> {
	if (typeof lease.runId !== "string" || !uuid.test(lease.runId)) return false;
	const ownerReleasedOrGone = lease.released === true || gone(Number(lease.owner));
	if (!ownerReleasedOrGone) return false;

	const previousRunDir = path.join(runsDir, lease.runId);
	return exited(previousRunDir, { unconfirmed: lease.released === true });
}

/**
 * Acquire an exclusive `.running` lease inside `sessionDir` so two parent runs never write
 * to the same child Pi session concurrently. Stale leases are reclaimed under a `.reclaim` mutex dir.
 */
export async function acquireLease(
	sessionDir: string,
	runDir: string,
): Promise<(unconfirmed: boolean) => Promise<void>> {
	const lockPath = path.join(sessionDir, ".running");
	const runId = path.basename(runDir);
	const createLock = () =>
		writeFile(lockPath, JSON.stringify({ runId, owner: process.pid }), { flag: "wx", mode: 0o600 });

	try {
		await createLock();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;

		const reclaimMutexDir = `${lockPath}.reclaim`;
		await mkdir(reclaimMutexDir, { mode: 0o700 });
		try {
			const heldLease = JSON.parse(await readFile(lockPath, "utf8")) as LeaseRecord;
			const stale = await isStaleLease(heldLease, path.dirname(runDir));
			if (!stale) {
				throw new Error(`Previous worker may still be running. Inspect ${lockPath} before resuming.`);
			}
			await unlink(lockPath);
			await createLock();
		} finally {
			await rmdir(reclaimMutexDir);
		}
	}

	return async (unconfirmed: boolean) => {
		if (unconfirmed && !(await exited(runDir, { unconfirmed: true }))) {
			await writeJsonAtomic(lockPath, { runId, owner: process.pid, released: true });
		} else {
			await unlink(lockPath);
		}
	};
}

// ---------------------------------------------------------------------------
// Branch batch discovery & session head claims
// ---------------------------------------------------------------------------

export function branchBatchIds(ctx: ExtensionContext, parentId: string): string[] {
	const batchIds = new Set<string>();
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== BATCH_ENTRY) continue;
		const data = entry.data as { parentId?: string; id?: string } | undefined;
		if (data?.parentId === parentId && typeof data.id === "string" && uuid.test(data.id)) {
			batchIds.add(data.id);
		}
	}
	return [...batchIds];
}

export async function claimHead(sessionDir: string, runId: string, predecessors?: ReadonlySet<string>): Promise<void> {
	const headPath = path.join(sessionDir, "head.json");
	if (predecessors) {
		const currentHead = await readJson<{ runId?: string }>(headPath);
		if (!predecessors.has(currentHead?.runId ?? "")) {
			throw new Error("Child session advanced outside this branch. Start a fresh agent.");
		}
		await writeJsonAtomic(headPath, { runId });
		return;
	}
	await writeJsonNew(headPath, { runId });
}

// ---------------------------------------------------------------------------
// Run recovery & batch restoration
// ---------------------------------------------------------------------------

async function reconstructRunDetails(entry: BatchEntry, runDir: string): Promise<RunDetails | undefined> {
	if (!admitted(entry)) return undefined;

	const target = await readLaunchedTarget(runDir);
	if (!target || entry.runId !== target.runId || entry.agentId !== target.agentId) return undefined;

	const baseDir = path.resolve(runDir, "../..");
	const agentDir = path.join(baseDir, "agents", target.agentId);
	const agent = await readAgent(agentDir, target.agentId, target.parentSessionId).catch(() => undefined);
	if (!agent) return undefined;

	if (
		agent.cwd !== target.cwd ||
		entry.name !== agent.name ||
		entry.profile !== agent.profile ||
		(entry.workspaceMode ?? "inherit") !== (agent.workspaceMode ?? "inherit") ||
		(entry.originCwd ?? target.cwd) !== (agent.originCwd ?? agent.cwd)
	) {
		return undefined;
	}

	const choice = isChoice(entry.plan) ? entry.plan : agent;
	return {
		status: "running",
		task: entry.task,
		cwd: target.cwd,
		runId: target.runId,
		coreId: target.coreId,
		...(target.parentTerminalId !== undefined && { parentTerminalId: target.parentTerminalId }),
		terminalId: target.terminalId,
		socket: target.socket,
		attachCommand: formatAttachCommand(target),
		...(agent.profile !== undefined && { profile: agent.profile }),
		provider: choice.provider,
		model: choice.model,
		thinking: choice.thinking,
		startedAt: target.createdMs,
	};
}

export async function recover(entry: BatchEntry, runDir: string): Promise<boolean> {
	if (entry.handoff && !(await handoffExited(runDir))) {
		entry.status = "failed";
		entry.failureKind = "exit-unconfirmed";
		entry.error = "Handoff terminal exit unconfirmed. Close the detached terminal before modifying the workspace.";
		return false;
	}
	const exitPath = path.join(runDir, "exit-code");
	let exitCode = await readOptional(exitPath);
	if (exitCode === undefined && (await recoverCoreExit(runDir))) {
		exitCode = await readOptional(exitPath);
	}

	const baseDetails =
		entry.details ??
		(exitCode !== undefined && !entry.handoff ? await reconstructRunDetails(entry, runDir) : undefined);
	const report =
		exitCode !== undefined && baseDetails
			? await readChildResult(path.join(runDir, "result.json")).catch(() => undefined)
			: undefined;
	if (report && baseDetails) {
		entry.details = applyReport(baseDetails, report, exitCode);
		entry.status = entry.details.status;
		if (entry.status === "failed") {
			entry.error = report.error ?? `Child exited (${exitCode?.trim()}).`;
			entry.failureKind = report.failureKind ?? "runtime";
		}
		return true;
	}

	const interruptedBeforeLaunch = exitCode === undefined && (await exited(runDir));
	if (interruptedBeforeLaunch) {
		entry.status = "stopped";
		entry.error = "Interrupted parent; no worker adopted.";
	} else if (exitCode !== undefined) {
		entry.status = "failed";
		entry.failureKind = "recovery";
		entry.error = `Child exited (${exitCode.trim()}) without a verified result.`;
	} else {
		entry.status = "failed";
		entry.failureKind = "exit-unconfirmed";
		entry.error = `Worker exit unconfirmed. Inspect ${runDir} before resuming.`;
	}

	if (entry.details) {
		entry.details = { ...entry.details, status: entry.status, handback: undefined, outcome: undefined };
	}
	return exitCode !== undefined || interruptedBeforeLaunch;
}

interface BatchManifest {
	id?: string;
	parentId?: string;
	background?: boolean;
	runIds?: string[];
}

function isValidBatchManifest(manifest: BatchManifest | null, expectedId: string, expectedParentId: string): boolean {
	if (!manifest || manifest.id !== expectedId || manifest.parentId !== expectedParentId) return false;
	if (!Array.isArray(manifest.runIds)) return false;
	if (!manifest.runIds.every((runId) => typeof runId === "string" && uuid.test(runId))) return false;
	if (manifest.runIds.length > 1 && new Set(manifest.runIds).size !== manifest.runIds.length) return false;
	return true;
}

async function recoverWorkspace(
	baseDir: string,
	dir: string,
	entry: BatchEntry,
	warn: (message: string) => void,
): Promise<void> {
	if (entry.base || entry.workspaceMode !== "worktree" || !admitted(entry) || entry.failureKind === "exit-unconfirmed")
		return;
	const agentDir = path.join(baseDir, "agents", entry.agentId);
	const sessionDir = path.join(agentDir, "session");
	const release = await acquireLease(sessionDir, dir).catch(() => undefined);
	if (!release) return;
	try {
		const head = await readJson<{ runId: string }>(path.join(sessionDir, "head.json"));
		if (head?.runId !== entry.runId) return;
		const workspace = await readWorkspaceRecord(agentDir);
		if (workspace?.state === "creating") {
			await discardAgentWorkspace(agentDir).catch((err) =>
				warn(`Cannot discard worktree for ${entry.runId}: ${String(err)}`),
			);
		} else if (workspace?.state === "active") {
			try {
				const report = await settleAgentWorkspace(agentDir, dir, { runId: entry.runId });
				if (report && entry.details) entry.details = { ...entry.details, worktree: report };
			} catch (error) {
				entry.status = "failed";
				entry.failureKind = "recovery";
				entry.error = `Cannot settle worktree at ${workspace.wsRoot}: ${String(error)}`;
				if (entry.details) {
					entry.details = { ...entry.details, status: "failed", handback: undefined, outcome: undefined };
				}
			}
		}
		await writeJsonAtomic(path.join(dir, "state.json"), entry).catch((error) => warn(String(error)));
	} finally {
		await release(false).catch((error) => warn(String(error)));
	}
}

async function restoreRun(baseDir: string, runId: string, background: boolean, warn: (message: string) => void) {
	const dir = path.join(baseDir, "runs", runId);
	let entry: BatchEntry;

	try {
		entry = JSON.parse(await readFile(path.join(dir, "state.json"), "utf8")) as BatchEntry;
		// Keep a valid target visible when only its review receipt is broken. Dropping the run revives older passes.
		if (
			entry?.base &&
			entry.purpose === "review" &&
			entry.status === "completed" &&
			(!validBatchEntry(entry) || entry.details?.runId !== runId)
		) {
			entry = {
				...entry,
				reviewProof: undefined,
				details: undefined,
				status: "failed",
				failureKind: "recovery",
				error: "Invalid revision review record. Inspect this run before relying on its verdict.",
			};
		}
		if (!validBatchEntry(entry) || entry.runId !== runId || (entry.details && entry.details.runId !== runId)) {
			throw new Error("Invalid run state");
		}
		if (!isTerminal(entry.status)) {
			await recover(entry, dir);
			if (entry.base && entry.status === "completed" && !entry.revision) {
				entry.status = "failed";
				entry.failureKind = "recovery";
				entry.error =
					entry.purpose === "review"
						? "Review interrupted before the parent confirmed the input. Review again."
						: "Worker exited without a confirmed revision. Inspect the run files and /herald revision list.";
				if (entry.details)
					entry.details = { ...entry.details, status: "failed", handback: undefined, outcome: undefined };
			}
			await recoverWorkspace(baseDir, dir, entry, warn);
		}
	} catch (error) {
		const message = `Cannot reopen run ${runId}: ${String(error)}`;
		entry = { runId, task: "(unavailable)", status: "failed", failureKind: "recovery", error: message };
		warn(message);
	}

	if (isTerminal(entry.status) && entry.settledAt === undefined && entry.details?.finishedAt === undefined) {
		const stateStat = await ignoreNotFound(stat(path.join(dir, "state.json")), undefined);
		if (stateStat?.mtimeMs !== undefined) entry.settledAt = stateStat.mtimeMs;
	}
	return { id: runId, dir, entry, background, ready: true, consumed: false };
}

export async function restoreBatch(
	baseDir: string,
	parentId: string,
	batchId: string,
	warn: (message: string) => void,
) {
	const manifest = JSON.parse(
		await readFile(path.join(baseDir, "batches", `${batchId}.json`), "utf8"),
	) as BatchManifest;

	if (!isValidBatchManifest(manifest, batchId, parentId) || !manifest.runIds) {
		throw new Error("Invalid batch manifest");
	}

	const manifestPath = path.join(baseDir, "batches", `${batchId}.json`);
	const manifestStat = await ignoreNotFound(stat(manifestPath), undefined);
	const background = manifest.background === true;
	const jobs = await Promise.all(manifest.runIds.map((runId) => restoreRun(baseDir, runId, background, warn)));
	for (const job of jobs) {
		job.entry.batchId ??= batchId;
		if (
			isTerminal(job.entry.status) &&
			job.entry.settledAt === undefined &&
			job.entry.details?.finishedAt === undefined &&
			manifestStat?.mtimeMs !== undefined
		) {
			job.entry.settledAt = manifestStat.mtimeMs;
		}
	}
	return { id: batchId, background, jobs };
}

export async function listSessionBatchManifests(
	baseDir: string,
	parentId: string,
): Promise<Array<{ id: string; background: boolean; runIds: string[]; orderMs: number }>> {
	const batchesDir = path.join(baseDir, "batches");
	const files = await ignoreNotFound(readdir(batchesDir, { withFileTypes: true }), []);
	const manifests: Array<{ id: string; background: boolean; runIds: string[]; orderMs: number }> = [];
	for (const file of files) {
		if (!file.isFile() || !file.name.endsWith(".json")) continue;
		const batchId = file.name.slice(0, -5);
		if (!uuid.test(batchId)) continue;
		const filePath = path.join(batchesDir, file.name);
		const manifest = await readJson<BatchManifest>(filePath);
		if (!isValidBatchManifest(manifest ?? null, batchId, parentId) || !manifest?.runIds) continue;
		const fileStat = await ignoreNotFound(stat(filePath), undefined);
		manifests.push({
			id: batchId,
			background: manifest.background === true,
			runIds: manifest.runIds,
			orderMs: fileStat?.mtimeMs ?? 0,
		});
	}
	manifests.sort((a, b) => a.orderMs - b.orderMs || a.id.localeCompare(b.id));
	return manifests;
}

// ---------------------------------------------------------------------------
// Bounded conversation transcript reader & writer
// ---------------------------------------------------------------------------

const TRANSCRIPT_MAX_FILE_BYTES = 640_000;
const TRANSCRIPT_MAX_LINES = 120;
const TRANSCRIPT_MAX_CHARS = 100_000;
const TRANSCRIPT_MESSAGE_CAP = 16_000;
const TRANSCRIPT_TOOL_START_CAP = 256;
const TRANSCRIPT_TOOL_RESULT_CAP = 512;

const TRANSCRIPT_KINDS = new Set(["user", "assistant", "tool"]);
const TRANSCRIPT_STATES = new Set(["running", "ok", "error"]);

function isValidTranscriptLine(value: unknown): value is TranscriptLine {
	if (!value || typeof value !== "object") return false;
	const line = value as Record<string, unknown>;
	return (
		TRANSCRIPT_KINDS.has(String(line.kind)) &&
		typeof line.text === "string" &&
		(line.state === undefined || TRANSCRIPT_STATES.has(String(line.state)))
	);
}

export async function readTranscript(runDir: string): Promise<TranscriptLine[]> {
	const filePath = path.join(runDir, "transcript.json");
	if (!(await isRegularFileWithinSize(filePath, TRANSCRIPT_MAX_FILE_BYTES))) return [];

	const lines = await readJson<unknown>(filePath);
	if (!Array.isArray(lines) || lines.length > TRANSCRIPT_MAX_LINES) return [];
	return lines.every(isValidTranscriptLine) ? (lines as TranscriptLine[]) : [];
}

function cleanTranscriptText(raw: string): string {
	const displayed = displayText(raw);
	return (displayed.includes("\r\n") ? displayed.replaceAll("\r\n", "\n") : displayed).trim();
}

export function createTranscriptWriter(runDir: string) {
	const filePath = path.join(runDir, "transcript.json");
	const lines: Array<TranscriptLine & { callId?: string }> = [];

	let activeDraft: TranscriptLine | undefined;
	let deferredStreamText: (() => string) | undefined;
	let totalChars = 0;
	let lastStreamWriteAt = 0;

	const writer = new CoalescedWriter(async () => {
		const snapshot = lines.map(({ callId: _ignored, ...line }) => line);
		await writeJsonAtomic(filePath, snapshot);
	});

	const evictOverflow = () => {
		while (lines.length > TRANSCRIPT_MAX_LINES || (lines.length > 1 && totalChars > TRANSCRIPT_MAX_CHARS)) {
			const evicted = lines.shift();
			if (!evicted) break;
			totalChars -= evicted.text.length;
			if (evicted === activeDraft) activeDraft = undefined;
		}
	};

	const applyAssistantText = (raw: string, streaming: boolean): boolean => {
		const text = cleanTranscriptText(raw).slice(-TRANSCRIPT_MESSAGE_CAP);
		if (!text) {
			if (!activeDraft) return false;
			const index = lines.indexOf(activeDraft);
			if (index >= 0) {
				totalChars -= activeDraft.text.length;
				lines.splice(index, 1);
			}
			activeDraft = undefined;
			return true;
		}

		if (activeDraft) {
			totalChars += text.length - activeDraft.text.length;
			activeDraft.text = text;
			if (!streaming) activeDraft = undefined;
		} else {
			const line: TranscriptLine = { kind: "assistant", text };
			lines.push(line);
			totalChars += text.length;
			if (streaming) activeDraft = line;
		}

		evictOverflow();
		return true;
	};

	const materializeDeferredStream = (): boolean => {
		if (!deferredStreamText) return false;
		const readLatest = deferredStreamText;
		deferredStreamText = undefined;
		return applyAssistantText(readLatest(), true);
	};

	return {
		flush(): Promise<void> {
			materializeDeferredStream();
			return writer.schedule();
		},

		message(kind: "user" | "assistant", raw: string | (() => string), streaming = false) {
			if (kind === "assistant" && streaming) {
				const now = Date.now();
				if (now - lastStreamWriteAt < POLL_INTERVAL_MS) {
					deferredStreamText = typeof raw === "function" ? raw : () => raw;
					return Promise.resolve();
				}
				deferredStreamText = undefined;
				lastStreamWriteAt = now;
				const text = typeof raw === "function" ? raw() : raw;
				return applyAssistantText(text, true) ? writer.schedule() : Promise.resolve();
			}

			if (kind === "assistant") {
				deferredStreamText = undefined;
				lastStreamWriteAt = 0;
				const text = typeof raw === "function" ? raw() : raw;
				return applyAssistantText(text, false) ? writer.schedule() : undefined;
			}

			materializeDeferredStream();
			lastStreamWriteAt = 0;
			const text = cleanTranscriptText(typeof raw === "function" ? raw() : raw).slice(-TRANSCRIPT_MESSAGE_CAP);
			if (!text) return undefined;

			lines.push({ kind: "user", text });
			totalChars += text.length;
			evictOverflow();
			return writer.schedule();
		},

		start(callId: string, summary: string): Promise<void> {
			materializeDeferredStream();
			lastStreamWriteAt = 0;
			const text = cleanTranscriptText(summary).slice(0, TRANSCRIPT_TOOL_START_CAP);
			lines.push({ callId, kind: "tool", text, state: "running" });
			totalChars += text.length;
			evictOverflow();
			return writer.schedule();
		},

		end(callId: string, toolName: string, isError: boolean, result: string): Promise<void> {
			materializeDeferredStream();
			lastStreamWriteAt = 0;
			const existing = lines.findLast((line) => line.callId === callId);
			const resultPreview = cleanTranscriptText(result).slice(0, TRANSCRIPT_TOOL_RESULT_CAP);
			const state = isError ? "error" : "ok";

			if (existing) {
				existing.state = state;
				if (resultPreview) {
					existing.text += `\n${resultPreview}`;
					totalChars += resultPreview.length + 1;
				}
			} else {
				const base = cleanTranscriptText(toolName).slice(0, TRANSCRIPT_TOOL_START_CAP);
				const text = resultPreview ? `${base}\n${resultPreview}` : base;
				lines.push({ kind: "tool", text, state });
				totalChars += text.length;
			}

			evictOverflow();
			return writer.schedule();
		},
	};
}

// ---------------------------------------------------------------------------
// Historical session metrics backfill
// ---------------------------------------------------------------------------

const SESSION_METRICS_MAX_BYTES = 16 * 1024 * 1024;

export async function readSessionMetrics(sessionFile?: string): Promise<SessionMetrics | undefined> {
	if (!sessionFile || !(await isRegularFileWithinSize(sessionFile, SESSION_METRICS_MAX_BYTES))) return undefined;
	let raw: string;
	try {
		raw = await readFile(sessionFile, "utf8");
	} catch {
		return undefined;
	}

	let compactions = 0;
	let turns = 0;
	let toolCalls = 0;
	let lastContextTokens = 0;

	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let entry: unknown;
		try {
			entry = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (!entry || typeof entry !== "object") continue;
		const record = entry as { type?: unknown; message?: { role?: unknown; stopReason?: unknown } };
		if (record.type === "compaction") {
			compactions++;
			lastContextTokens = 0;
		} else if (record.type === "message" && record.message && typeof record.message === "object") {
			if (record.message.role === "assistant") {
				turns++;
				if (record.message.stopReason !== "aborted" && record.message.stopReason !== "error") {
					const usage = extractSessionEntryUsage(entry as SessionEntry);
					if (usage) {
						const total = (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
						if (Number.isFinite(total) && total > 0) lastContextTokens = Math.round(total);
					}
				}
			} else if (record.message.role === "toolResult") {
				toolCalls++;
			}
		}
	}

	return {
		compactions,
		turns,
		toolCalls,
		...(lastContextTokens > 0 && { contextTokens: lastContextTokens }),
	};
}
