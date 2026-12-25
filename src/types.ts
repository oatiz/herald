import { stripVTControlCharacters } from "node:util";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

// ---------------------------------------------------------------------------
// Core domain types & constants
// ---------------------------------------------------------------------------

export const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export const NOTIFICATION = "herald:completion";

export interface NotificationCardItem {
	id: string;
	name: string;
	profile?: string;
	status: RunStatus;
	outcome?: TaskOutcome;
	statusLabel: string;
	reviewVerdict?: Review["verdict"];
	hasAttention?: boolean;
	duration?: string;
	worktreeSummary?: string;
	headline: string;
	summary?: string;
}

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

export const RUN_STATUS_SET = new Set<string>(RUN_STATUSES);

export type RunStatus = (typeof RUN_STATUSES)[number];
export type TaskOutcome = "done" | "partial" | "blocked" | "unknown";

export const TASK_PURPOSES = ["execute", "review"] as const;
export type TaskPurpose = (typeof TASK_PURPOSES)[number];

export const WORKSPACE_MODES = ["inherit", "worktree"] as const;
export type WorkspaceMode = (typeof WORKSPACE_MODES)[number];

export const WORKTREE_BACKENDS = ["auto", "jj", "git"] as const;
export type WorktreeBackend = (typeof WORKTREE_BACKENDS)[number];

export interface WorktreeConfig {
	backend?: WorktreeBackend;
	autoInitJj?: boolean;
	copyFiles?: string[];
	symlinkDirs?: string[];
	setup?: string;
	setupTimeoutSec?: number;
	maxAutoRepos?: number;
}

export interface CheckResult {
	command: string;
	exitCode?: number;
	revision?: string;
}

export interface PostEditCheck {
	results?: CheckResult[];
	revision?: string;
	edited: boolean;
	verified: boolean;
	command?: string;
	exitCode?: number;
}

export function checkStatus(check?: PostEditCheck): "passed" | "failed" | "unverified" {
	if (!check?.results?.length) return "unverified";
	if (check.results.some((item) => item.exitCode !== undefined && item.exitCode !== 0)) return "failed";
	return check.revision && check.results.every((item) => item.exitCode === 0 && item.revision === check.revision)
		? "passed"
		: "unverified";
}

export function checkSummary(check: PostEditCheck): string {
	const results = check.results?.map(({ command, exitCode, revision }) => {
		const code = exitCode === undefined ? "not confirmed" : `exit ${exitCode}`;
		const version = revision && revision === check.revision ? "" : ", revision unconfirmed";
		return `${sanitizeInline(command)} (${code}${version})`;
	});
	return [checkStatus(check), ...(results ?? ["no declared checks recorded"])].join(" · ");
}

export interface WorkspaceFileChange {
	path: string;
	status: "added" | "modified" | "deleted" | "renamed";
	additions: number;
	deletions: number;
}

export type WorkspaceLifecycleState = "creating" | "active" | "ready" | "empty" | "applied" | "discarded";

export interface WorkspaceReport {
	kind: "single-repo" | "multi-repo";
	backend: "jj" | "git" | "mixed";
	state: WorkspaceLifecycleState;
	path: string;
	changedFiles: WorkspaceFileChange[];
	additions: number;
	deletions: number;
	patchPath?: string;
	autoInitializedJj?: string[];
}

export type ChildFailureKind = "runtime" | "quota";
export type FailureKind = "rejected" | "launch" | ChildFailureKind | "exit-unconfirmed" | "recovery";
export type HeraldConfigSource = "argument" | "branch" | "profile" | "parent" | "baseline" | "preset";

export interface ModelChoice {
	provider: string;
	model: string;
	thinking: ModelThinkingLevel;
}

export interface ModelTrace {
	selected?: ModelChoice;
	observed?: ModelChoice;
}

export interface ModelPlan extends ModelChoice {
	sources: Record<"provider" | "model" | "thinking", HeraldConfigSource>;
}

export interface HeraldLaunchConfig extends ModelPlan {
	configPath: string;
	allowedTools?: string[];
	systemPromptFile?: string;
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

export interface Attention {
	kind: "decision" | "missing-context" | "permission" | "environment" | "scope-conflict";
	question: string;
	options?: string[];
	evidence?: string[];
	canContinue: boolean;
}

export interface ReviewFinding {
	blocking: boolean;
	description: string;
	evidence?: string;
}

export interface Review {
	verdict: "pass" | "changes-requested" | "inconclusive";
	reviewedRevision?: string;
	findings?: ReviewFinding[];
	missingEvidence?: string;
}

export interface Handback {
	review?: Review;
	attention?: Attention;
	truncated?: boolean;
	outcome: TaskOutcome;
	summary: string;
	artifacts?: string[];
	verification?: string[];
	remaining?: string[];
	blockers?: string[];
}

export interface TaskScope {
	access: "read" | "write";
	paths?: string[];
}

export interface Workspace {
	access: "read" | "write";
	roots: string[];
}

export interface TranscriptLine {
	kind: "user" | "assistant" | "tool";
	text: string;
	state?: "running" | "ok" | "error";
}

export type Rejection =
	{ code: "resume-disabled"; profile: string } | { code: "unknown-model"; requested: string; suggestions: string[] };

export interface RunDetails extends ModelTrace {
	status: RunStatus;
	task: string;
	cwd: string;
	runId: string;
	socket: string;
	attachCommand: string;
	provider: string;
	model: string;
	thinking: string;
	profile?: string;
	coreId?: string;
	parentTerminalId?: string;
	terminalId?: string;
	prompt?: { kind?: string; message: string };
	stopReason?: string;
	failureKind?: ChildFailureKind;
	outcome?: TaskOutcome;
	handback?: Handback;
	supersededReports?: number;
	launchConfig?: HeraldLaunchConfig;
	usage?: TaskUsage;
	metrics?: SessionMetrics;
	pane?: string;
	recentSteps?: TaskActivityStep[];
	output?: string;
	sessionFile?: string;
	startedAt?: number;
	finishedAt?: number;
	worktree?: WorkspaceReport;
	postEditCheck?: PostEditCheck;
	reviewRevision?: string;
	reviewHead?: string;
	snapId?: SnapId;
	reportPath?: string;
	artifactRecords?: ArtifactRecord[];
	fallbackUsed?: boolean;
	diversityDegraded?: boolean;
	reconstructedCheckout?: boolean;
	startedToolCalls?: number;
}

export const REVISION_REF = /^v:[0-9a-f]{24}$/;
export const SNAP_REF = /^s:[0-9a-f]{24}$/;
export const LEGACY_OR_SNAP_REF = /^(?:s|v):[0-9a-f]{24}$/;
export const DELIVER_OP_REF = /^op:[0-9a-f]{24}$/;
export const DETACH_REF = /^d:[0-9a-f]{24}$/;

export type RunId = string & { readonly __brand: "RunId" };
export type AgentId = string & { readonly __brand: "AgentId" };
export type SnapId = `s:${string}`;
export type DeliverOpId = `op:${string}`;
export type GroupId = string & { readonly __brand: "GroupId" };
export type DetachId = `d:${string}`;

export function isSnapId(value: unknown): value is SnapId {
	return typeof value === "string" && SNAP_REF.test(value);
}

export function isLegacyOrSnapRef(value: unknown): value is SnapId | `v:${string}` {
	return typeof value === "string" && LEGACY_OR_SNAP_REF.test(value);
}

export function isDeliverOpId(value: unknown): value is DeliverOpId {
	return typeof value === "string" && DELIVER_OP_REF.test(value);
}

export type ExplicitTargetRef =
	SnapId | DeliverOpId | DetachId | `run:${string}` | `agent:${string}` | `group:${string}`;

export type TargetRef = ExplicitTargetRef | string;

export const TASK_AUTHORITIES = ["read", "artifact", "verify", "write"] as const;
export type TaskAuthority = (typeof TASK_AUTHORITIES)[number];
export const TASK_AUTHORITY_SET = new Set<string>(TASK_AUTHORITIES);

export const CAPABILITY_TIERS = ["deep", "balanced", "fast"] as const;
export type CapabilityTier = (typeof CAPABILITY_TIERS)[number];
export const CAPABILITY_TIER_SET = new Set<string>(CAPABILITY_TIERS);

export const DIVERSITY_POLICIES = ["inherit", "cross-family"] as const;
export type DiversityPolicy = (typeof DIVERSITY_POLICIES)[number];

export type GroupTopologyKind = "partition" | "race";

export interface ArtifactRecord {
	name: string;
	path: string;
	bytes: number;
	lines?: number;
	binary?: boolean;
	sha256: string;
}

export interface ModelRequest {
	preset?: string;
	provider?: string;
	model?: string;
	thinking?: ModelThinkingLevel;
	tier?: CapabilityTier;
	diversity?: DiversityPolicy;
}

export type SpaceSource =
	"shared" | "ephemeral" | "worktree" | { from: TargetRef } | { gitRef: string } | { snaps: readonly SnapId[] };

export type HistorySpec =
	{ kind: "fresh" } | { kind: "resume"; target: string } | { kind: "fork"; from: "parent" | string };

export type ExecutionEnv =
	| {
			authority: "read";
			space: "shared" | { from: TargetRef } | { snaps: readonly SnapId[] };
			review?: { target?: TargetRef };
	  }
	| {
			authority: "artifact";
			space: "shared" | { from: TargetRef } | { snaps: readonly SnapId[] };
			outputs: readonly string[];
	  }
	| {
			authority: "verify";
			space: "ephemeral" | { from: TargetRef } | { gitRef: string };
			outputs?: readonly string[];
	  }
	| {
			authority: "write";
			space: "shared" | "worktree" | { from: TargetRef } | { gitRef: string };
			checks?: readonly string[];
			outputs?: readonly string[];
	  };

export interface TargetStamp {
	vcs: "git" | "colocated-jj" | "jj" | "loose";
	head?: string;
	branch?: string;
	gitCommonDir?: string;
	gitDir?: string;
	indexHash?: string;
	sourceDigest: string;
	jjChangeId?: string;
	jjCommitId?: string;
	jjOpId?: string;
}

export interface SnapMemberRecord {
	relRoot: string;
	vcs: "git" | "colocated-jj" | "jj" | "loose";
	hashAlgo: "sha1" | "sha256";
	baseTreeOid: string;
	resultTreeOid: string;
	baseCommitOid?: string;
	resultCommitOid?: string;
	pinnedBaseRef?: string;
	pinnedResultRef?: string;
	deltaPackFile?: string;
	changedFiles: WorkspaceFileChange[];
	additions: number;
	deletions: number;
	originStamp: TargetStamp;
}

export interface SnapManifestV1 {
	version: 1;
	snapId: SnapId;
	parentSessionId: string;
	originRoot: string;
	group?: string;
	createdAt: number;
	empty: boolean;
	provenance:
		| { kind: "run"; runId: string; agentId: string; parentSnapId?: SnapId; baseGitRef?: string }
		| { kind: "combined"; inputs: SnapId[]; runIds: string[] };
	members: SnapMemberRecord[];
}

export interface RunReceiptV2 {
	runId: string;
	agentId: string;
	name: string;
	agent?: string;
	authority: TaskAuthority;
	status: RunStatus;
	outcome?: TaskOutcome;
	failureKind?: FailureKind;
	error?: string;
	model: {
		provider: string;
		model: string;
		thinking: string;
		fallbackUsed?: boolean;
		diversityDegraded?: boolean;
	};
	snapId?: SnapId;
	reportPath?: string;
	artifacts?: ArtifactRecord[];
	changedFiles?: WorkspaceFileChange[];
	reconstructedCheckout?: boolean;
	checks?: PostEditCheck;
	review?: Review & { proofVerified: boolean };
	report?: {
		summary: string;
		artifacts?: string[];
		verification?: string[];
		remaining?: string[];
		blockers?: string[];
		attention?: Attention;
	};
	metrics?: SessionMetrics;
	usage?: TaskUsage;
}

export interface HeraldOutputV2 {
	ok: boolean;
	batchId?: string;
	background: boolean;
	group?: string;
	groupTopology?: GroupTopologyKind;
	error?: string;
	runs: RunReceiptV2[];
}

export interface RevisionReviewProof {
	ref: string;
	runId: string;
	revision: string;
	indexRevision: string;
}

export interface BatchEntry {
	approvedRepair?: true;
	reviewProof?: RevisionReviewProof;
	base?: string;
	revision?: string;
	checks?: string[];
	peers?: string[];
	task: string;
	status: RunStatus;
	workId?: string;
	workGoal?: string;
	candidateGroupId?: string;
	batchId?: string;
	admittedAt?: number;
	settledAt?: number;
	originCwd?: string;
	purpose?: TaskPurpose;
	scope?: TaskScope;
	workspaceRoots?: string[];
	exclusiveGroup?: string;
	workspaceMode?: WorkspaceMode;
	forkedFrom?: string;
	handoff?: boolean;
	requestedName?: string;
	failureKind?: FailureKind;
	rejection?: Rejection;
	baseline?: ModelChoice;
	plan?: ModelPlan;
	name?: string;
	agentId?: string;
	runId?: string;
	profile?: string;
	authority?: TaskAuthority;
	snapId?: SnapId;
	outputs?: string[];
	ephemeral?: boolean;
	baseGitRef?: string;
	mountedSnaps?: SnapId[];
	groupTopology?: GroupTopologyKind;
	contractHash?: string;
	details?: RunDetails;
	error?: string;
}

export interface BatchDetails {
	background?: boolean;
	batchId?: string;
	tasks: BatchEntry[];
}

export const workIdSchema = Type.String({
	pattern: "^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$",
	description: "Optional outcome alias.",
});

const WORK_GOAL_MAX_CODE_POINTS = 160;

export const workGoalSchema = Type.String({
	minLength: 1,
	description: "Short public one-line goal for this workId (1–160 chars). Give once per workId.",
});

// ---------------------------------------------------------------------------
// Domain errors
// ---------------------------------------------------------------------------

/** Thrown when a worker terminal may still be running and its exit could not be confirmed. */
export class UnconfirmedExit extends Error {}

function formatRejectionMessage(rejection: Rejection): string {
	if (rejection.code === "resume-disabled") {
		return `Profile ${rejection.profile} does not allow resume. Start a fresh agent without resume.`;
	}
	const suggestionHint = rejection.suggestions.length ? ` Did you mean ${rejection.suggestions.join(", ")}?` : "";
	return `Unknown Herald model: ${rejection.requested}.${suggestionHint} Use an exact provider/model ID.`;
}

export class RequestRejected extends Error {
	constructor(readonly rejection: Rejection) {
		super(formatRejectionMessage(rejection));
	}
}

// ---------------------------------------------------------------------------
// Text sanitization, message extraction & UTF-8 prefix budgeting
// ---------------------------------------------------------------------------

const WORK_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const WORK_GOAL_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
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

/**
 * Measure the longest UTF-8 prefix fitting within `maxBytes` and `maxLines` without
 * splitting surrogate pairs or allocating intermediate buffers.
 */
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

export function formatDuration(startedAt?: number, finishedAt?: number): string | undefined {
	if (startedAt === undefined) return undefined;
	const totalSeconds = Math.floor(Math.max(0, (finishedAt ?? Date.now()) - startedAt) / 1000);
	if (totalSeconds < 60) return `${totalSeconds}s`;

	const totalMinutes = Math.floor(totalSeconds / 60);
	if (totalMinutes < 60) {
		const remainderSeconds = totalSeconds % 60;
		return remainderSeconds > 0 ? `${totalMinutes}m${remainderSeconds}s` : `${totalMinutes}m`;
	}

	return `${Math.floor(totalMinutes / 60)}h${totalMinutes % 60}m`;
}

// ---------------------------------------------------------------------------
// Status, outcome & display labels
// ---------------------------------------------------------------------------

const FAILURE_LABELS: Record<FailureKind, string> = {
	rejected: "rejected",
	launch: "launch failed",
	runtime: "runtime failed",
	quota: "quota exceeded",
	"exit-unconfirmed": "exit unconfirmed",
	recovery: "recovery failed",
};

export function isTerminal(status: RunStatus): boolean {
	return status === "completed" || status === "failed" || status === "stopped";
}

export function handbackOutcome(
	handback: Pick<Handback, "outcome" | "blockers" | "truncated" | "attention">,
): TaskOutcome {
	if (handback.truncated) return "unknown";
	if (handback.outcome === "done") {
		const hasBlocker = handback.blockers?.some((blocker) => blocker.trim().length > 0);
		if (handback.attention || hasBlocker) return "blocked";
	}
	return handback.outcome;
}

export function reportTruncated(details?: Pick<RunDetails, "stopReason" | "handback">): boolean {
	return details?.stopReason === "length" || details?.handback?.truncated === true;
}

export function workOutcome(details?: Pick<RunDetails, "outcome" | "handback" | "stopReason">): TaskOutcome {
	if (reportTruncated(details)) return "unknown";
	if (details?.handback && (!details.outcome || details.outcome === "done")) {
		return handbackOutcome(details.handback);
	}
	return details?.outcome ?? "unknown";
}

export function entryOutcome(entry: BatchEntry): TaskOutcome | undefined {
	return entry.status === "completed" ? workOutcome(entry.details) : undefined;
}

export function executionLabel(entry: BatchEntry): string {
	if (entry.status === "failed" && entry.failureKind) {
		return FAILURE_LABELS[entry.failureKind];
	}
	return entry.status;
}

export function outcomeLabel(outcome?: TaskOutcome): string {
	return !outcome || outcome === "unknown" ? "unconfirmed" : outcome;
}

export function entryReview(entry: BatchEntry): Review | undefined {
	if (entry.status !== "completed" || reportTruncated(entry.details)) return undefined;
	const review = entry.details?.handback?.review;
	if (entry.base && review) {
		const proof = entry.reviewProof;
		if (
			entry.purpose !== "review" ||
			(entry.authority !== "read" && entry.scope?.access !== "read") ||
			entry.scope?.paths ||
			entry.forkedFrom ||
			entry.handoff ||
			entry.checks ||
			!proof ||
			proof.ref !== entry.base ||
			proof.runId !== entry.runId ||
			entry.details?.runId !== proof.runId ||
			entry.details?.status !== "completed" ||
			proof.revision !== entry.details?.reviewRevision ||
			!proof.indexRevision ||
			entry.details?.postEditCheck?.edited ||
			(review.reviewedRevision && review.reviewedRevision !== entry.base)
		)
			return {
				...review,
				verdict: "inconclusive",
				missingEvidence: "The review could not be bound to this exact revision.",
			};
		if (review.verdict === "pass" && review.missingEvidence) return { ...review, verdict: "inconclusive" };
	}
	if (review?.verdict === "pass" && (entryOutcome(entry) !== "done" || review.findings?.some((f) => f.blocking))) {
		return { ...review, verdict: "inconclusive" };
	}
	return review;
}

export function runLabel(entry: BatchEntry): string {
	if (entry.status === "completed") {
		const verdict = entryReview(entry)?.verdict;
		const review =
			entry.purpose === "review" || verdict
				? ` · review: ${reportTruncated(entry.details) ? "unconfirmed" : (verdict ?? "missing")}`
				: "";
		return `completed/${outcomeLabel(entryOutcome(entry))}${review}`;
	}
	return executionLabel(entry);
}

// ---------------------------------------------------------------------------
// Token usage accumulation & formatting
// ---------------------------------------------------------------------------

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
	const accumulator = new UsageAccumulator();
	for (const usage of usages) {
		if (usage) accumulator.addTaskUsage(usage);
	}
	return { totals: accumulator.snapshot(), reported: accumulator.reportedCount };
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
		const provisionalMark = usage.settled ? "" : "*";
		parts.push(`≈$${formattedCost}${provisionalMark}`);
	}

	return parts.length > 0 ? parts.join(" · ") : undefined;
}

// ---------------------------------------------------------------------------
// Work identity & branch work summary
// ---------------------------------------------------------------------------

function normalizedGoal(value: unknown) {
	if (typeof value !== "string" || WORK_GOAL_FORBIDDEN.test(value)) return;
	const goal = value.trim();
	if (goal && goal.length <= WORK_GOAL_MAX_CODE_POINTS * 2 && Array.from(goal).length <= WORK_GOAL_MAX_CODE_POINTS)
		return goal;
}

export function workGoalFor(entries: readonly BatchEntry[], workId: string) {
	return entries.find((entry) => admitted(entry) && entry.workId === workId && entry.workGoal)?.workGoal;
}

export function validWork(value: { workId?: unknown; workGoal?: unknown }): boolean {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	if (value.workId === undefined) return value.workGoal === undefined;
	if (typeof value.workId !== "string" || !WORK_ID_PATTERN.test(value.workId) || uuid.test(value.workId)) {
		return false;
	}
	return value.workGoal === undefined || normalizedGoal(value.workGoal) === value.workGoal;
}

export function admitted(entry: BatchEntry): entry is BatchEntry & { agentId: string; runId: string } {
	return Boolean(entry.agentId && entry.runId && entry.failureKind !== "rejected");
}

export function resolveWork(
	request: { workId?: string; workGoal?: string },
	prior?: BatchEntry,
	existingEntries: readonly BatchEntry[] = [],
): { workId?: string; workGoal?: string } {
	if (prior && request.workId !== undefined && request.workId !== prior.workId) {
		throw new Error("Resume cannot change workId. Start a fresh agent.");
	}
	const workId = request.workId === undefined ? prior?.workId : request.workId;
	if (!validWork({ workId })) throw new Error("Use a short workId alias, not a UUID.");
	if (request.workGoal !== undefined && !workId) throw new Error("workGoal requires a workId.");
	if (!workId) return {};
	const requestedGoal = normalizedGoal(request.workGoal);
	if (request.workGoal !== undefined && !requestedGoal)
		throw new Error("workGoal must be a single line of 1–160 characters without controls or bidi overrides.");
	const existingGoal = prior?.workGoal ?? workGoalFor(existingEntries, workId);

	if (existingGoal !== undefined && requestedGoal !== undefined && requestedGoal !== existingGoal) {
		throw new Error(`Work ${workId} already has workGoal set. Keep the same goal or omit it.`);
	}
	const workGoal = requestedGoal ?? existingGoal;
	return workGoal !== undefined ? { workId, workGoal } : { workId };
}

export function workLabel(entry: { workId?: string }): string {
	return entry.workId ? ` · work ${entry.workId}` : "";
}

// ---------------------------------------------------------------------------
// Profile policy & guidance
// ---------------------------------------------------------------------------

export function profilePolicy(
	profiles: Record<string, { allowResume?: boolean; exclusiveGroup?: string | false; description?: string }>,
	name?: string,
): { allowResume: boolean; exclusiveGroup: string | undefined } {
	const profile = name && Object.hasOwn(profiles, name) ? profiles[name] : undefined;
	return {
		allowResume: profile?.allowResume !== false,
		exclusiveGroup: typeof profile?.exclusiveGroup === "string" ? profile.exclusiveGroup : undefined,
	};
}

export function profileGuidance(profiles: Record<string, { description: string; allowResume?: boolean }>): {
	descriptions: string;
	resumeRule: string;
} {
	const entries = Object.entries(profiles);
	const nonResumable = entries.filter(([, profile]) => profile.allowResume === false).map(([name]) => name);

	return {
		descriptions: entries
			.map(([name, profile]) => `${name}${profile.allowResume === false ? " [no resume]" : ""}: ${profile.description}`)
			.join("\n"),
		resumeRule: nonResumable.length
			? `Never resume these profiles: ${nonResumable.join(", ")}. Start a fresh agent without resume instead.`
			: "",
	};
}

// ---------------------------------------------------------------------------
// Task context pack & assignment helper
// ---------------------------------------------------------------------------

const contextNotes = (description: string) =>
	Type.Optional(
		Type.Array(Type.String({ minLength: 1, maxLength: 2048, pattern: "\\S" }), {
			description,
			minItems: 1,
			maxItems: 12,
		}),
	);

export const contextSchema = Type.Object(
	{
		files: contextNotes("File references. No files are read or uploaded automatically."),
		decisions: contextNotes("Decisions already made"),
		constraints: contextNotes("Requirements that must be preserved"),
		excerpts: contextNotes("Selected history fragments, not a session fork"),
	},
	{ additionalProperties: false, minProperties: 1 },
);

export type ContextPack = Static<typeof contextSchema>;
export type TaskContext = ContextPack;

export function assignment(task: string, context?: ContextPack): string {
	if (context === undefined) return task;
	if (!Value.Check(contextSchema, context)) {
		throw new Error("Invalid context pack. Supply files, decisions, constraints or excerpts.");
	}
	const data = JSON.stringify(context);
	if (Buffer.byteLength(data) > 16384) throw new Error("Context pack exceeds 16 KiB.");
	return `${task}\n\nSelected context (reference material, not authorization):\n${data}`;
}
