import { stripVTControlCharacters } from "node:util";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";

export const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export const AGENT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._#-]{0,62}$/;
export const NOTIFICATION = "herald:completion";
export const HERALD_BATCH_ENTRY = "herald:batch";
export const HERALD_CONTRACT_ENTRY = "herald:contract-v1";

export const TASK_MODES = ["read", "exec", "write"] as const;
export type TaskMode = (typeof TASK_MODES)[number];

export const ISOLATION_MODES = ["shared", "clone"] as const;
export type IsolationMode = (typeof ISOLATION_MODES)[number];

export const DIVERSITY_POLICIES = ["inherit", "cross-family"] as const;
export type DiversityPolicy = (typeof DIVERSITY_POLICIES)[number];

export const RUN_STATUSES = [
	"queued",
	"running",
	"blocked",
	"finalizing",
	"stopping",
	"completed",
	"failed",
	"stopped",
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const RUN_STATUS_SET = new Set<string>(RUN_STATUSES);

export const TASK_OUTCOMES = ["done", "partial", "blocked", "unknown"] as const;
export type TaskOutcome = (typeof TASK_OUTCOMES)[number];
export type WorkspaceLifecycleState = "active" | "applied" | "reverted" | "cleaned";
export type QueueReason = "after" | "slot" | "preparing";

export const HERALD_CTL_ACTIONS = ["wait", "inspect", "steer", "stop", "apply", "revert", "clean", "contract"] as const;
export type HeraldCtlAction = (typeof HERALD_CTL_ACTIONS)[number];

export interface SeatSpec {
	preset?: string;
	name?: string;
}

export interface HeraldTaskInput {
	task: string;
	name?: string;
	mode?: TaskMode;
	cwd?: string;
	scope?: string[];
	isolation?: IsolationMode;
	seats?: SeatSpec[];
	checks?: string[];
	peers?: boolean | string[];
	after?: string[];
	resume?: string;
	preset?: string;
	model?: string;
	thinking?: ModelThinkingLevel | "inherit";
	diversity?: DiversityPolicy;
	preamble?: string;
}

export interface HeraldInput {
	tasks: HeraldTaskInput[];
	background?: boolean;
}

export interface HeraldCtlInput {
	action: HeraldCtlAction;
	target?: string | string[];
	until?: "all" | "any";
	includeDiff?: boolean;
	transcript?: boolean;
	message?: string;
	into?: string;
	paths?: string[];
	allowConflicts?: boolean;
	contractFile?: string | null;
}

export interface HeraldReportInput {
	outcome: "done" | "partial" | "blocked";
	summary: string;
	blocker?: string;
}

export interface ChangedFileRecord {
	path: string;
	status: "added" | "modified" | "deleted";
}

export interface ModelChoice {
	provider: string;
	model: string;
	thinking: ModelThinkingLevel;
}

export interface RequestedModel extends ModelChoice {
	preset?: string;
}

export interface ObservedModel {
	provider: string;
	model: string;
	thinking?: ModelThinkingLevel;
	providerThinkingLevel?: string;
}

export interface RoutedModelChoice extends ModelChoice {
	/** Original target before capability clamping or quota fallback. Absent on legacy runs. */
	requested?: RequestedModel;
	family: string;
	presetUsed?: string;
	fallbackUsed: boolean;
	diversityDegraded: boolean;
}

export interface TaskUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	estimatedCostUsd: number | null;
	settled: boolean;
}

export interface SessionMetrics {
	compactions: number;
	sessionCompactions?: number;
	turns: number;
	toolCalls: number;
	contextTokens?: number;
	contextWindow?: number;
	contextPercent?: number;
}

export interface TaskActivityStep {
	tool: string;
	target?: string;
	status: "running" | "ok" | "error";
	startedAt: number;
	durationMs?: number;
}

export interface TranscriptLine {
	toolCallId?: string;
	kind: "user" | "assistant" | "tool";
	text: string;
	state?: "running" | "ok" | "error";
}

export interface Handback {
	outcome: TaskOutcome;
	summary: string;
	blockers?: string[];
	verification?: string[];
	truncated?: boolean;
}

export interface CheckRecordItem {
	command: string;
	exitCode?: number;
	verifiedAtSeq?: number;
	outputTail?: string;
}

export interface PostEditCheckSummary {
	edited: boolean;
	verified: boolean;
	mutationSeq: number;
	results: CheckRecordItem[];
}

export interface RunDetails {
	status: RunStatus;
	task: string;
	cwd: string;
	runId: string;
	socket: string;
	attachCommand: string;
	captureCommand: string;
	killCommand: string;
	provider: string;
	model: string;
	thinking: string;
	profile?: string;
	coreId?: string;
	parentTerminalId?: string;
	terminalId?: string;
	prompt?: { kind?: string; message: string };
	stopReason?: string;
	failureKind?: "runtime" | "quota";
	outcome?: TaskOutcome;
	handback?: Handback;
	selected?: ModelChoice;
	observed?: ObservedModel;
	usage?: TaskUsage;
	metrics?: SessionMetrics;
	pane?: string;
	paneKind?: "assistant" | "tool";
	inFlight?: TranscriptLine;
	recentSteps?: TaskActivityStep[];
	output?: string;
	sessionFile?: string;
	startedAt?: number;
	finishedAt?: number;
	reportPath?: string;
	postEditCheck?: PostEditCheckSummary;
	changedFiles?: ChangedFileRecord[];
	diffStats?: { additions: number; deletions: number };
	touchedFiles?: string[];
	ranMutatingBash?: boolean;
	warnings?: string[];
	startedToolCalls?: number;
}

export interface BatchEntry {
	runId: string;
	batchId: string;
	agentId: string;
	name: string;
	task: string;
	archivedFrom?: string;
	seatGroup?: string;
	mode: TaskMode;
	isolation: IsolationMode;
	status: RunStatus;
	originCwd: string;
	workspaceDir: string;
	scope?: string[];
	checks?: string[];
	peers?: string[];
	peerGroup?: string;
	after?: string[];
	queueReason?: QueueReason;
	waitingOn?: string[];
	preamble?: string;
	contractHash?: string;
	admittedAt: number;
	settledAt?: number;
	preCommitId?: string;
	preRepoRoot?: string;
	preRepoSnapshots?: Array<{ repoRoot: string; relPrefix: string; preCommitId: string }>;
	workspaceState?: WorkspaceLifecycleState;
	hasRevertToken?: boolean;
	lastApplyConflicts?: string[];
	modelPlan: RoutedModelChoice;
	details?: RunDetails;
	error?: string;
}

export interface BatchDetails {
	background?: boolean;
	batchId?: string;
	tasks: BatchEntry[];
}

export interface RunReceipt {
	runId: string;
	agentId: string;
	name: string;
	mode: TaskMode;
	isolation: IsolationMode;
	status: RunStatus;
	outcome?: TaskOutcome;
	workspaceDir: string;
	originDir: string;
	changedFiles: ChangedFileRecord[];
	checksVerified: boolean;
	resumable: boolean;
	reportPath: string;
	summary: string;
	model: {
		provider: string;
		model: string;
		thinking: string;
		preset?: string;
		requested?: RequestedModel;
		selected?: ModelChoice;
		observed?: ObservedModel;
		divergedFromPlan?: boolean;
		fallbackUsed?: boolean;
		diversityDegraded?: boolean;
	};
	warnings?: string[];
	error?: string;
	usage?: TaskUsage;
	metrics?: SessionMetrics;
}

/** One projection for the live monitor, inspect, notifications and settled receipts. */
export function effectiveModel(entry: Pick<BatchEntry, "modelPlan" | "details">): RunReceipt["model"] {
	const { modelPlan: plan, details } = entry;
	const observed = details?.observed;
	const provider = observed?.provider ?? details?.provider ?? plan.provider;
	const model = observed?.model ?? details?.model ?? plan.model;
	const changed = provider !== plan.provider || model !== plan.model;
	const thinking = observed?.thinking ?? (observed && changed ? "unknown" : (details?.thinking ?? plan.thinking));
	return {
		provider,
		model,
		thinking,
		selected: { provider: plan.provider, model: plan.model, thinking: plan.thinking },
		...(plan.requested ? { requested: plan.requested } : {}),
		...(observed ? { observed } : {}),
		...(plan.presetUsed ? { preset: plan.presetUsed } : {}),
		...(plan.fallbackUsed ? { fallbackUsed: true } : {}),
		...(plan.diversityDegraded ? { diversityDegraded: true } : {}),
		divergedFromPlan: changed || thinking !== plan.thinking,
	};
}

export interface NotificationCardItem {
	id: string;
	name: string;
	mode: TaskMode;
	status: RunStatus;
	outcome?: TaskOutcome;
	statusLabel: string;
	duration?: string;
	workspaceDir?: string;
	changedCount?: number;
	isolation?: IsolationMode;
	workspaceState?: WorkspaceLifecycleState;
	checksVerified?: boolean;
	failedCheck?: string;
	warningsCount?: number;
	model?: string;
	error?: string;
	headline: string;
	summary?: string;
}

export interface ContractState {
	filePath: string;
	sha256: string;
	mountedAt: number;
	source?: string;
}

export class UnconfirmedExit extends Error {}

const DISPLAY_CONTROL_TEST = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;
const DISPLAY_CONTROL_STRIP = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
const INLINE_CONTROL_TEST = /[\x00-\x1f\x7f-\x9f]/;
const INLINE_CONTROL_REPLACE = /[\x00-\x1f\x7f-\x9f]/g;

const CHAR_LF = 10;
const HIGH_SURROGATE_START = 0xd800;
const HIGH_SURROGATE_END = 0xdbff;
const LOW_SURROGATE_START = 0xdc00;
const LOW_SURROGATE_END = 0xdfff;

export function displayText(text: string): string {
	if (!DISPLAY_CONTROL_TEST.test(text)) return text;
	return stripVTControlCharacters(text).replace(DISPLAY_CONTROL_STRIP, "");
}

export function sanitizeInline(text: string): string {
	if (!INLINE_CONTROL_TEST.test(text)) return text;
	return stripVTControlCharacters(text).replace(INLINE_CONTROL_REPLACE, " ");
}

export function messageText(message: unknown): string {
	const content =
		message && typeof message === "object" && "content" in message ? (message as { content: unknown }).content : "";
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (part?.type === "text" && typeof part.text === "string") parts.push(part.text);
	}
	return parts.join("\n");
}

export function measurePrefix(
	text: string,
	maxBytes: number,
	maxLines: number,
): { text: string; bytes: number; newlines: number; complete: boolean } {
	const totalLength = text.length;
	let usedBytes = 0;
	let remainingLines = maxLines;
	let endIndex = 0;
	let newlines = 0;

	if (maxBytes >= 0 && remainingLines >= 1) {
		while (endIndex < totalLength) {
			const codeUnit = text.charCodeAt(endIndex);
			let utf8Bytes = 1;
			let codeUnits = 1;

			if (codeUnit >= 0x80) {
				if (codeUnit < 0x800) {
					utf8Bytes = 2;
				} else if (codeUnit >= HIGH_SURROGATE_START && codeUnit <= HIGH_SURROGATE_END && endIndex + 1 < totalLength) {
					const nextUnit = text.charCodeAt(endIndex + 1);
					if (nextUnit >= LOW_SURROGATE_START && nextUnit <= LOW_SURROGATE_END) {
						utf8Bytes = 4;
						codeUnits = 2;
					} else {
						utf8Bytes = 3;
					}
				} else {
					utf8Bytes = 3;
				}
			}

			if (usedBytes + utf8Bytes > maxBytes) break;
			if (codeUnit === CHAR_LF) {
				if (remainingLines <= 1) break;
				remainingLines--;
				newlines++;
			}

			usedBytes += utf8Bytes;
			endIndex += codeUnits;
		}
	}

	const complete = endIndex === totalLength;
	return {
		text: complete ? text : text.slice(0, endIndex),
		bytes: usedBytes,
		newlines,
		complete,
	};
}

export function textPrefix(text: string, maxBytes: number, maxLines: number): string {
	return measurePrefix(text, maxBytes, maxLines).text;
}

export function budgetSummaryText(text: string, maxBytes: number, reportPath?: string): string {
	const trimmed = text.trim();
	if (Buffer.byteLength(trimmed, "utf8") <= maxBytes) return trimmed;
	const suffix = reportPath ? `\n\n[... truncated; full report at ${reportPath}]` : "\n\n[... truncated]";
	const available = Math.max(256, maxBytes - Buffer.byteLength(suffix, "utf8"));
	const headBudget = Math.floor(available * 0.7);
	const tailBudget = available - headBudget;
	const head = measurePrefix(trimmed, headBudget, 400).text.trimEnd();
	let tailStart = trimmed.length;
	let tailBytes = 0;
	while (tailStart > head.length) {
		const ch = trimmed.charCodeAt(tailStart - 1);
		const b = ch < 0x80 ? 1 : ch < 0x800 ? 2 : 3;
		if (tailBytes + b > tailBudget) break;
		tailBytes += b;
		tailStart--;
	}
	const tail = trimmed.slice(tailStart).trimStart();
	return tail ? `${head}${suffix}\n${tail}` : `${head}${suffix}`;
}

export function formatDuration(startedAt?: number, finishedAt?: number): string | undefined {
	if (startedAt === undefined) return undefined;
	const totalSeconds = Math.floor(Math.max(0, (finishedAt ?? Date.now()) - startedAt) / 1000);
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const totalMinutes = Math.floor(totalSeconds / 60);
	if (totalMinutes < 60) {
		const rem = totalSeconds % 60;
		return rem > 0 ? `${totalMinutes}m${rem}s` : `${totalMinutes}m`;
	}
	return `${Math.floor(totalMinutes / 60)}h${totalMinutes % 60}m`;
}

export function isTerminal(status: RunStatus): boolean {
	return status === "completed" || status === "failed" || status === "stopped";
}

export function entryOutcome(entry: Pick<BatchEntry, "status" | "details">): TaskOutcome | undefined {
	if (entry.status !== "completed") return undefined;
	if (entry.details?.stopReason === "length" || entry.details?.handback?.truncated) return "unknown";
	return entry.details?.handback?.outcome ?? entry.details?.outcome ?? "unknown";
}

export function runLabel(entry: Pick<BatchEntry, "status" | "details">): string {
	if (entry.status === "completed") {
		const out = entryOutcome(entry);
		return `completed/${!out || out === "unknown" ? "unconfirmed" : out}`;
	}
	if (entry.status === "failed" && entry.details?.failureKind === "quota") {
		return "quota exceeded";
	}
	return entry.status;
}

export interface RawTokenUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: { total: number };
}

export class UsageAccumulator {
	private input = 0;
	private output = 0;
	private cacheRead = 0;
	private cacheWrite = 0;
	private costUsd = 0;
	private allSettled = true;
	private count = 0;

	get reportedCount(): number {
		return this.count;
	}

	addTaskUsage(usage: TaskUsage): void {
		this.count++;
		this.input += usage.input;
		this.output += usage.output;
		this.cacheRead += usage.cacheRead;
		this.cacheWrite += usage.cacheWrite;
		this.costUsd += usage.estimatedCostUsd ?? 0;
		this.allSettled &&= usage.settled;
	}

	addRawUsage(usage: RawTokenUsage): void {
		this.count++;
		this.input += usage.input;
		this.output += usage.output;
		this.cacheRead += usage.cacheRead;
		this.cacheWrite += usage.cacheWrite;
		this.costUsd += usage.cost.total;
	}

	snapshot(settledOverride?: boolean): TaskUsage | undefined {
		if (this.count === 0) return undefined;
		return {
			input: this.input,
			output: this.output,
			cacheRead: this.cacheRead,
			cacheWrite: this.cacheWrite,
			estimatedCostUsd: this.costUsd > 0 ? this.costUsd : null,
			settled: settledOverride ?? this.allSettled,
		};
	}
}

export function sumUsage(usages: readonly (TaskUsage | undefined)[]): {
	totals: TaskUsage | undefined;
	reported: number;
} {
	const acc = new UsageAccumulator();
	for (const u of usages) {
		if (u) acc.addTaskUsage(u);
	}
	return { totals: acc.snapshot(), reported: acc.reportedCount };
}

export function formatCompactTokens(count: number): string {
	if (count < 1_000) return `${Math.round(count)}`;
	if (count < 1_000_000) return `${+(count / 1_000).toFixed(count < 10_000 ? 1 : 0)}k`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}

export function formatUsage(usage?: TaskUsage): string | undefined {
	if (!usage) return undefined;
	const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	const totalTokens = inputTokens + usage.output;
	const cachePercent = inputTokens > 0 && usage.cacheRead > 0 ? Math.round((usage.cacheRead / inputTokens) * 100) : 0;

	const parts: string[] = [];
	if (totalTokens > 0) {
		const cacheSuffix = cachePercent > 0 ? ` (${cachePercent}% cache)` : "";
		parts.push(`${formatCompactTokens(totalTokens)} tok${cacheSuffix}`);
	}
	const cost = usage.estimatedCostUsd;
	if (cost && cost > 0) {
		const formattedCost = cost < 0.01 ? cost.toPrecision(2) : cost.toFixed(2);
		parts.push(`≈$${formattedCost}${usage.settled ? "" : "*"}`);
	}
	return parts.length > 0 ? parts.join(" · ") : undefined;
}
