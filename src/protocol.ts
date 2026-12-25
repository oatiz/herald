import { isAbsolute, normalize } from "node:path";
import { StringEnum, type Usage } from "@earendil-works/pi-ai";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, type SessionEntry, truncateHead } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { validTrace } from "./config.ts";
import {
	hasOnlyKeys,
	isNonBlankString,
	isOptionalNonBlankString,
	isOptionalStringArray,
	isPlainRecord,
	readOptional,
	writeJsonAtomic,
} from "./io.ts";
import { isValidScope } from "./scope.ts";
import {
	type ArtifactRecord,
	type Attention,
	type BatchDetails,
	type ChildFailureKind,
	type Handback,
	handbackOutcome,
	LEGACY_OR_SNAP_REF,
	type ModelTrace,
	type PostEditCheck,
	type Review,
	RUN_STATUS_SET,
	type RunDetails,
	type SessionMetrics,
	type TaskActivityStep,
	type TaskOutcome,
	type TaskPurpose,
	type TaskUsage,
	textPrefix,
	UsageAccumulator,
	uuid,
	validWork,
	workOutcome,
} from "./types.ts";

// Re-export sibling protocol & I/O utilities to preserve the public protocol facade.
export { readJson, readOptional, waitMs, writeJsonAtomic, writeJsonNew } from "./io.ts";
export { overlaps, resolveScope, scopeBrief, scopeSchema } from "./scope.ts";
export { createChildSteering, readSteerAck, requestSteer, type SteerAck, type SteerAckState } from "./steering.ts";
export { messageText } from "./types.ts";

// ---------------------------------------------------------------------------
// Protocol constants & worker instructions
// ---------------------------------------------------------------------------

export const POLL_INTERVAL_MS = 500;
export const HANDBACK_TOOL_NAME = "herald_report";
export const HERALD_REPORT_OUTCOMES = ["done", "partial", "blocked"] as const;
export type ReportedOutcome = (typeof HERALD_REPORT_OUTCOMES)[number];

const TASK_OUTCOME_SET = new Set<string>([...HERALD_REPORT_OUTCOMES, "unknown"]);
const ATTENTION_KIND_SET = new Set<string>([
	"decision",
	"missing-context",
	"permission",
	"environment",
	"scope-conflict",
]);
const REVIEW_VERDICT_SET = new Set<string>(["pass", "changes-requested", "inconclusive"]);

export const TRUNCATION_WARNING = "Report truncated at model output limit. Outcome unconfirmed.";
export const TRUNCATED_OUTPUT = "\n\n[Output truncated. Full output is available in the child session file.]";

export const HANDBACK_INSTRUCTIONS = [
	"Stay within your assignment; you do not see parent history.",
	`Finish with ${HANDBACK_TOOL_NAME} (it ends this run) and put your complete answer and key evidence in summary.`,
	"Use artifacts, verification, remaining, and blockers (only issues preventing completion). Set attention if blocked on user/parent input.",
	"Text fallback if tools are unavailable: include one standalone line Status: done, Status: partial, or Status: blocked.",
].join("\n");

export const REVIEW_INSTRUCTIONS = `${HANDBACK_INSTRUCTIONS}\nFor reviews, include review ({verdict, reviewedRevision?, findings?, missingEvidence?}). Put code issues in review.findings, not blockers.`;

const FORKED_HANDBACK_INSTRUCTIONS = [
	"Stay within your assignment; earlier messages are a forked conversation snapshot, and the parent only sees your final report.",
	`Finish with ${HANDBACK_TOOL_NAME} (it ends this run) and put your complete answer and key evidence in summary.`,
	"Use artifacts, verification, remaining, and blockers (only issues preventing completion). Set attention if blocked on user/parent input.",
	"Text fallback if tools are unavailable: include one standalone line Status: done, Status: partial, or Status: blocked.",
].join("\n");

const FORKED_REVIEW_INSTRUCTIONS = `${FORKED_HANDBACK_INSTRUCTIONS}\nFor reviews, include review ({verdict, reviewedRevision?, findings?, missingEvidence?}). Put code issues in review.findings, not blockers.`;

export function childHandbackInstructions(purpose?: TaskPurpose, forked = false): string {
	if (forked) return purpose === "review" ? FORKED_REVIEW_INSTRUCTIONS : FORKED_HANDBACK_INSTRUCTIONS;
	return purpose === "review" ? REVIEW_INSTRUCTIONS : HANDBACK_INSTRUCTIONS;
}

export const FRESH_REPORT_INSTRUCTIONS =
	"A previous report is no longer final. Address the latest input and give a fresh outcome.";

// ---------------------------------------------------------------------------
// Report tool schemas & hot-path validators
// ---------------------------------------------------------------------------

const optional = Type.Optional;
const nonBlankString = Type.String({ pattern: "\\S" });
const optionalStringList = optional(Type.Array(Type.String()));
const strictObject = <T extends Parameters<typeof Type.Object>[0]>(properties: T) =>
	Type.Object(properties, { additionalProperties: false });

const attentionSchema = strictObject({
	kind: Type.Unsafe<Attention["kind"]>(
		StringEnum(["decision", "missing-context", "permission", "environment", "scope-conflict"] as const),
	),
	question: nonBlankString,
	options: optional(Type.Array(nonBlankString, { minItems: 1, maxItems: 6 })),
	evidence: optionalStringList,
	canContinue: Type.Boolean(),
});

const reviewSchema = strictObject({
	verdict: Type.Unsafe<Review["verdict"]>(StringEnum(["pass", "changes-requested", "inconclusive"] as const)),
	reviewedRevision: optional(nonBlankString),
	findings: optional(
		Type.Array(
			strictObject({ blocking: Type.Boolean(), description: nonBlankString, evidence: optional(nonBlankString) }),
		),
	),
	missingEvidence: optional(nonBlankString),
});

const reportFields = {
	attention: optional(attentionSchema),
	outcome: Type.Unsafe<ReportedOutcome>(StringEnum(HERALD_REPORT_OUTCOMES)),
	summary: Type.String(),
	artifacts: optionalStringList,
	verification: optionalStringList,
	remaining: optionalStringList,
	blockers: optionalStringList,
};

export const heraldReportParameters = strictObject(reportFields);
export const reviewReportParameters = strictObject({ review: optional(reviewSchema), ...reportFields });
export type HeraldReportParams = Static<typeof reviewReportParameters>;

const ATTENTION_KEYS = new Set(["kind", "question", "options", "evidence", "canContinue"]);
const FINDING_KEYS = new Set(["blocking", "description", "evidence"]);
const REVIEW_KEYS = new Set(["verdict", "reviewedRevision", "findings", "missingEvidence"]);
const REPORT_JSON_KEYS = new Set([
	"outcome",
	"summary",
	"artifacts",
	"verification",
	"remaining",
	"blockers",
	"attention",
	"review",
]);
const CHILD_FAILURE_KIND_SET = new Set<string>(["runtime", "quota"]);

function isValidAttention(value: unknown): value is Attention {
	if (!isPlainRecord(value) || !hasOnlyKeys(value, ATTENTION_KEYS)) return false;
	return (
		typeof value.kind === "string" &&
		ATTENTION_KIND_SET.has(value.kind) &&
		isNonBlankString(value.question) &&
		typeof value.canContinue === "boolean" &&
		(value.options === undefined ||
			(Array.isArray(value.options) &&
				value.options.length >= 1 &&
				value.options.length <= 6 &&
				value.options.every(isNonBlankString))) &&
		isOptionalStringArray(value.evidence)
	);
}

function isValidReviewFinding(value: unknown): boolean {
	if (!isPlainRecord(value) || !hasOnlyKeys(value, FINDING_KEYS)) return false;
	return (
		typeof value.blocking === "boolean" &&
		isNonBlankString(value.description) &&
		isOptionalNonBlankString(value.evidence)
	);
}

function isValidReview(value: unknown): value is Review {
	if (!isPlainRecord(value) || !hasOnlyKeys(value, REVIEW_KEYS)) return false;
	return (
		typeof value.verdict === "string" &&
		REVIEW_VERDICT_SET.has(value.verdict) &&
		isOptionalNonBlankString(value.reviewedRevision) &&
		isOptionalNonBlankString(value.missingEvidence) &&
		(value.findings === undefined ||
			(Array.isArray(value.findings) &&
				value.findings.every(isValidReviewFinding) &&
				!(value.verdict === "pass" && value.findings.some((finding) => finding.blocking))))
	);
}

export function validHandback(value: unknown): value is Handback | undefined {
	if (value === undefined) return true;
	if (!isPlainRecord(value)) return false;
	return (
		TASK_OUTCOME_SET.has(String(value.outcome)) &&
		typeof value.summary === "string" &&
		isOptionalStringArray(value.artifacts) &&
		isOptionalStringArray(value.verification) &&
		isOptionalStringArray(value.remaining) &&
		isOptionalStringArray(value.blockers) &&
		(value.attention === undefined || isValidAttention(value.attention)) &&
		(value.review === undefined || isValidReview(value.review))
	);
}

export function validBatchEntry(entry: unknown): boolean {
	if (!isPlainRecord(entry)) return false;
	return (
		typeof entry.task === "string" &&
		typeof entry.status === "string" &&
		RUN_STATUS_SET.has(entry.status) &&
		validWork(entry) &&
		(entry.base === undefined ||
			(typeof entry.base === "string" &&
				LEGACY_OR_SNAP_REF.test(entry.base) &&
				(entry.workspaceMode === "worktree" || entry.workspaceMode === "inherit") &&
				isNonBlankString(entry.originCwd))) &&
		(entry.approvedRepair === undefined ||
			(entry.approvedRepair === true &&
				entry.base !== undefined &&
				entry.purpose !== "review" &&
				isValidScope(entry.scope) &&
				entry.scope.access === "write" &&
				entry.scope.paths?.length === 1)) &&
		(entry.reviewProof === undefined ||
			(isPlainRecord(entry.reviewProof) &&
				entry.purpose === "review" &&
				entry.status === "completed" &&
				typeof entry.base === "string" &&
				entry.reviewProof.ref === entry.base &&
				entry.reviewProof.runId === entry.runId &&
				typeof entry.reviewProof.revision === "string" &&
				/^[a-f0-9]{64}$/.test(entry.reviewProof.revision) &&
				typeof entry.reviewProof.indexRevision === "string" &&
				/^[a-f0-9]{64}$/.test(entry.reviewProof.indexRevision))) &&
		(entry.revision === undefined ||
			(entry.base !== undefined &&
				entry.purpose !== "review" &&
				typeof entry.revision === "string" &&
				LEGACY_OR_SNAP_REF.test(entry.revision) &&
				entry.status === "completed")) &&
		isOptionalNonBlankString(entry.originCwd) &&
		(entry.candidateGroupId === undefined ||
			(typeof entry.candidateGroupId === "string" && uuid.test(entry.candidateGroupId))) &&
		(entry.batchId === undefined || (typeof entry.batchId === "string" && uuid.test(entry.batchId))) &&
		isOptionalNonNegativeFinite(entry.admittedAt) &&
		isOptionalNonNegativeFinite(entry.settledAt) &&
		(entry.checks === undefined || (Array.isArray(entry.checks) && entry.checks.every(isNonBlankString))) &&
		(entry.details === undefined ||
			(isPlainRecord(entry.details) &&
				isValidPostEditCheck(entry.details.postEditCheck) &&
				(!entry.base || entry.purpose !== "review" || validHandback(entry.details.handback)) &&
				isOptionalNonBlankString(entry.details.reviewRevision) &&
				isOptionalNonBlankString(entry.details.reviewHead))) &&
		(entry.scope === undefined || isValidScope(entry.scope)) &&
		isOptionalNonBlankString(entry.exclusiveGroup) &&
		(entry.workspaceRoots === undefined ||
			(Array.isArray(entry.workspaceRoots) &&
				entry.workspaceRoots.length > 0 &&
				entry.workspaceRoots.every(
					(root) => typeof root === "string" && isAbsolute(root) && normalize(root) === root,
				))) &&
		(entry.workspaceMode === undefined || entry.workspaceMode === "inherit" || entry.workspaceMode === "worktree") &&
		isOptionalNonBlankString(entry.forkedFrom) &&
		isOptionalStringArray(entry.peers) &&
		(entry.handoff === undefined || typeof entry.handoff === "boolean")
	);
}

export function validBatchDetails(value: unknown): value is BatchDetails {
	return isPlainRecord(value) && Array.isArray(value.tasks) && value.tasks.every(validBatchEntry);
}

// ---------------------------------------------------------------------------
// Handback normalization & Markdown formatting
// ---------------------------------------------------------------------------

export function reviewNeedsAttention(verdict?: Review["verdict"]): boolean {
	return verdict === "changes-requested" || verdict === "inconclusive";
}

export function attentionText(attention: Attention): string {
	return [
		`Settled worker question (${attention.kind}): ${attention.question}`,
		`canContinue: ${attention.canContinue}`,
		...(attention.options?.length
			? [`options: ${attention.options.map((opt, idx) => `[${idx + 1}] ${opt}`).join(" · ")}`]
			: []),
		...(attention.evidence ?? []).map((item) => `Evidence: ${item}`),
	].join("\n");
}

export function reviewText(review: Review): string {
	const revisionSuffix = review.reviewedRevision ? ` · ${review.reviewedRevision}` : "";
	const lines = [`Proposed review: ${review.verdict}${revisionSuffix}`];
	if (review.missingEvidence) lines.push(`Missing evidence: ${review.missingEvidence}`);
	for (const finding of review.findings ?? []) {
		const severity = finding.blocking ? "blocking" : "non-blocking";
		const evidenceSuffix = finding.evidence ? ` · evidence: ${finding.evidence}` : "";
		lines.push(`- [${severity}] ${finding.description}${evidenceSuffix}`);
	}
	return lines.join("\n");
}

function normalizeStringList(items?: readonly string[]): string[] | undefined {
	const cleaned = items?.map((item) => item.trim()).filter(Boolean);
	return cleaned?.length ? cleaned : undefined;
}

function normalizeReview(rawReview?: Review): Review | undefined {
	if (!rawReview) return undefined;
	return {
		verdict: rawReview.verdict,
		...(rawReview.reviewedRevision && { reviewedRevision: rawReview.reviewedRevision.trim() }),
		...(rawReview.missingEvidence && { missingEvidence: rawReview.missingEvidence.trim() }),
		...(rawReview.findings && {
			findings: rawReview.findings.map((finding) => ({
				blocking: finding.blocking,
				description: finding.description.trim(),
				...(finding.evidence && { evidence: finding.evidence.trim() }),
			})),
		}),
	};
}

export function normalizeHandbackInput(params: HeraldReportParams, purpose: TaskPurpose = "execute"): Handback {
	if (!HERALD_REPORT_OUTCOMES.some((outcome) => outcome === params.outcome)) {
		throw new Error(`${HANDBACK_TOOL_NAME} outcome must be done, partial, or blocked.`);
	}
	const summary = typeof params.summary === "string" ? params.summary.trim() : "";
	if (!summary) throw new Error(`${HANDBACK_TOOL_NAME} requires a non-empty summary.`);
	if (purpose === "review" && params.outcome === "done" && !params.review) {
		throw new Error("A completed review needs a verdict. Use inconclusive if evidence is missing.");
	}
	if (purpose === "execute" && params.review !== undefined) {
		throw new Error("Execute tasks cannot submit a review.");
	}
	if (params.attention !== undefined && !isValidAttention(params.attention)) {
		throw new Error("Invalid herald_report attention.");
	}
	if (params.review !== undefined && !isValidReview(params.review)) {
		throw new Error("Invalid herald_report review.");
	}

	const blockers = normalizeStringList(params.blockers);
	const artifacts = normalizeStringList(params.artifacts);
	const verification = normalizeStringList(params.verification);
	const remaining = normalizeStringList(params.remaining);
	const review = normalizeReview(params.review);
	const outcome = handbackOutcome({ outcome: params.outcome, blockers, attention: params.attention });
	if (review?.verdict === "pass" && outcome !== "done") {
		throw new Error("A partial or blocked review cannot pass. Use inconclusive instead.");
	}

	const normalizedAttention = params.attention
		? {
				...params.attention,
				question: params.attention.question.trim(),
				...(params.attention.options?.length ? { options: params.attention.options.map((opt) => opt.trim()) } : {}),
			}
		: undefined;

	return {
		outcome,
		...(review && { review }),
		...(normalizedAttention && { attention: normalizedAttention }),
		summary,
		...(artifacts && { artifacts }),
		...(verification && { verification }),
		...(remaining && { remaining }),
		...(blockers && { blockers }),
	};
}

const HANDBACK_LIST_SECTIONS = ["artifacts", "verification", "remaining", "blockers"] as const;

export function formatHandbackMarkdown(handback: Handback): string {
	const sections: string[] = [`Status: ${handbackOutcome(handback)}`];
	if (handback.truncated) sections.push(TRUNCATION_WARNING);
	if (handback.attention) sections.push(attentionText(handback.attention));
	if (handback.review) sections.push(reviewText(handback.review));
	const trimmedSummary = handback.summary.trim();
	if (trimmedSummary) sections.push(trimmedSummary);

	for (const key of HANDBACK_LIST_SECTIONS) {
		const items = handback[key];
		if (!items?.length) continue;
		const title = `${key[0]?.toUpperCase()}${key.slice(1)}`;
		sections.push(`### ${title}\n${items.map((item) => `- ${item}`).join("\n")}`);
	}
	return sections.join("\n\n");
}

// ---------------------------------------------------------------------------
// Plain-text Status: fallback parser (fenced-code aware, single pass)
// ---------------------------------------------------------------------------

const FENCE_RE = /^\s*(`{3,}|~{3,})(.*)$/;
const STATUS_LINE_RE = /^\s*(?:[*_`]{1,2})?status(?:[*_`]{1,2})?\s*:\s*(.+?)\s*$/i;

const CHAR_CR = 13;
const CHAR_SPACE = 32;
const CHAR_STAR = 42; // *
const CHAR_UPPER_S = 83; // S
const CHAR_UNDERSCORE = 95; // _
const CHAR_BACKTICK = 96; // `
const CHAR_LOWER_S = 115; // s
const CHAR_TILDE = 126; // ~

interface StatusLineMatch {
	start: number;
	end: number;
	previousNewline: number;
	outcome: ReportedOutcome;
}

function isPossibleStatusStart(charCode: number): boolean {
	return (
		charCode === CHAR_LOWER_S ||
		charCode === CHAR_UPPER_S ||
		charCode === CHAR_STAR ||
		charCode === CHAR_UNDERSCORE ||
		charCode === CHAR_BACKTICK
	);
}

function parseStatusLine(trimmedLine: string): { matched: false } | { matched: true; outcome?: ReportedOutcome } {
	const match = STATUS_LINE_RE.exec(trimmedLine);
	if (!match?.[1]) return { matched: false };

	const value = match[1]
		.replace(/^[*_`\s]+|[*_`\s]+$/g, "")
		.replace(/\.$/, "")
		.trim()
		.toLowerCase();
	if (value === "done" || value === "partial" || value === "blocked") {
		return { matched: true, outcome: value };
	}
	return { matched: true, outcome: undefined };
}

function updateFenceState(
	currentFence: string | undefined,
	trimmedLine: string,
): { matchedFence: boolean; nextFence: string | undefined } {
	const match = FENCE_RE.exec(trimmedLine);
	if (!match) return { matchedFence: false, nextFence: currentFence };

	const marker = match[1];
	const trailing = match[2];
	if (!currentFence) return { matchedFence: true, nextFence: marker };
	if (marker?.startsWith(currentFence) && !trailing?.trim()) {
		return { matchedFence: true, nextFence: undefined };
	}
	return { matchedFence: true, nextFence: currentFence };
}

function removeMatchedStatusLine(text: string, match: StatusLineMatch, hasCarriageReturn: boolean): string {
	let withoutStatus: string;
	if (match.start === 0) {
		withoutStatus = text.slice(match.end);
	} else if (match.end === text.length) {
		withoutStatus = text.slice(0, match.previousNewline);
	} else {
		withoutStatus = text.slice(0, match.start) + text.slice(match.end);
	}
	return (hasCarriageReturn ? withoutStatus.replaceAll("\r\n", "\n") : withoutStatus).trim();
}

function parseJsonHandbackFallback(text: string, purpose?: TaskPurpose): Handback | undefined {
	const trimmed = text.trim();
	let candidate = trimmed;
	if (!candidate.startsWith("{")) {
		const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(candidate);
		if (!fenced?.[1]) return undefined;
		candidate = fenced[1].trim();
	}
	if (!candidate.startsWith("{") || !candidate.endsWith("}")) return undefined;
	try {
		const parsed: unknown = JSON.parse(candidate);
		if (!isPlainRecord(parsed) || !hasOnlyKeys(parsed, REPORT_JSON_KEYS)) return undefined;
		const inferredPurpose: TaskPurpose = purpose ?? (parsed.review !== undefined ? "review" : "execute");
		return normalizeHandbackInput(parsed as HeraldReportParams, inferredPurpose);
	} catch {
		return undefined;
	}
}

export function parsePlainHandback(text: string, purpose?: TaskPurpose): Handback {
	const length = text.length;
	let activeFence: string | undefined;
	let hasCarriageReturn = false;
	let matchedStatus: StatusLineMatch | undefined;
	let lineStart = 0;

	while (lineStart <= length) {
		const newlineIndex = text.indexOf("\n", lineStart);
		const lineEnd = newlineIndex === -1 ? length : newlineIndex;
		let contentEnd = lineEnd;

		if (contentEnd > lineStart && text.charCodeAt(contentEnd - 1) === CHAR_CR) {
			hasCarriageReturn = true;
			contentEnd--;
		}

		let firstNonSpace = lineStart;
		while (firstNonSpace < contentEnd && text.charCodeAt(firstNonSpace) <= CHAR_SPACE) firstNonSpace++;

		if (firstNonSpace < contentEnd) {
			const firstChar = text.charCodeAt(firstNonSpace);

			if (firstChar === CHAR_BACKTICK || firstChar === CHAR_TILDE) {
				const fence = updateFenceState(activeFence, text.slice(firstNonSpace, contentEnd));
				if (fence.matchedFence) {
					activeFence = fence.nextFence;
					if (newlineIndex === -1) break;
					lineStart = newlineIndex + 1;
					continue;
				}
			}

			if (!activeFence && isPossibleStatusStart(firstChar)) {
				const colonIndex = text.indexOf(":", firstNonSpace);
				if (colonIndex !== -1 && colonIndex < contentEnd) {
					const parsed = parseStatusLine(text.slice(firstNonSpace, contentEnd));
					if (parsed.matched) {
						// Duplicate or unrecognized standalone Status lines leave outcome unconfirmed.
						if (matchedStatus || !parsed.outcome) {
							return { outcome: "unknown", summary: text.trim() };
						}
						matchedStatus = {
							start: lineStart,
							end: newlineIndex === -1 ? length : newlineIndex + 1,
							previousNewline: lineStart > 0 ? lineStart - 1 : 0,
							outcome: parsed.outcome,
						};
					}
				}
			}
		}

		if (newlineIndex === -1) break;
		lineStart = newlineIndex + 1;
	}

	if (!matchedStatus) {
		return parseJsonHandbackFallback(text, purpose) ?? { outcome: "unknown", summary: text.trim() };
	}
	const summary = removeMatchedStatusLine(text, matchedStatus, hasCarriageReturn);
	return { outcome: matchedStatus.outcome, summary: summary || text.trim() };
}

// ---------------------------------------------------------------------------
// Tool output truncation & session usage extraction
// ---------------------------------------------------------------------------

export function truncateToolText(text: string, suffix = TRUNCATED_OUTPUT): string {
	const result = truncateHead(text, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
	if (!result.truncated) return result.content;
	const prefix = result.firstLineExceedsLimit ? textPrefix(text, DEFAULT_MAX_BYTES, 1) : result.content;
	return prefix + suffix;
}

export function extractSessionEntryUsage(entry: SessionEntry): Usage | undefined {
	if (entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult")) {
		return entry.message.usage;
	}
	if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") {
		return entry.usage;
	}
	return undefined;
}

export function collectTaskUsage(entries: readonly SessionEntry[], settled: boolean): TaskUsage | undefined {
	const accumulator = new UsageAccumulator();
	for (const entry of entries) {
		const usage = extractSessionEntryUsage(entry);
		if (usage) accumulator.addRawUsage(usage);
	}
	return accumulator.snapshot(settled);
}

// ---------------------------------------------------------------------------
// Child preview & final result I/O
// ---------------------------------------------------------------------------

export interface ChildPreview extends ModelTrace {
	text: string;
	recentSteps?: TaskActivityStep[];
	usage?: TaskUsage;
	metrics?: SessionMetrics;
}

export interface ChildResult extends ModelTrace {
	version: 1;
	status: "completed" | "failed";
	outcome?: TaskOutcome;
	handback?: Handback;
	supersededReports?: number;
	output: string;
	error?: string;
	failureKind?: ChildFailureKind;
	stopReason?: string;
	sessionFile?: string;
	provider?: string;
	model?: string;
	thinking?: string;
	usage?: TaskUsage;
	metrics?: SessionMetrics;
	recentSteps?: TaskActivityStep[];
	postEditCheck?: PostEditCheck;
	reviewRevision?: string;
	reviewHead?: string;
	startedToolCalls?: number;
	reportPath?: string;
	artifactRecords?: ArtifactRecord[];
	finishedAt: number;
}

/** A model length cutoff invalidates any claimed verdict while preserving reported evidence. */
function enforceTruncationInvariant(result: ChildResult): ChildResult {
	if (result.status !== "completed" || result.stopReason !== "length") return result;
	return {
		...result,
		outcome: "unknown",
		handback: {
			...(result.handback ?? { summary: result.output }),
			truncated: true,
			outcome: "unknown",
		},
	};
}

const POST_EDIT_CHECK_KEYS = new Set(["edited", "verified", "command", "exitCode", "results", "revision"]);
const CHECK_KEYS = new Set(["command", "exitCode", "revision"]);
const ARTIFACT_RECORD_KEYS = new Set(["name", "path", "bytes", "lines", "binary", "sha256"]);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SESSION_METRICS_KEYS = new Set([
	"compactions",
	"sessionCompactions",
	"turns",
	"toolCalls",
	"contextTokens",
	"contextWindow",
	"contextPercent",
]);

function isNonNegativeInt(value: unknown): boolean {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isValidArtifactRecord(value: unknown): value is ArtifactRecord {
	if (!isPlainRecord(value) || !hasOnlyKeys(value, ARTIFACT_RECORD_KEYS)) return false;
	return (
		isNonBlankString(value.name) &&
		isNonBlankString(value.path) &&
		isNonNegativeInt(value.bytes) &&
		(value.lines === undefined || isNonNegativeInt(value.lines)) &&
		(value.binary === undefined || typeof value.binary === "boolean") &&
		typeof value.sha256 === "string" &&
		SHA256_HEX_RE.test(value.sha256)
	);
}

function isValidArtifactRecords(value: unknown): value is ArtifactRecord[] | undefined {
	return value === undefined || (Array.isArray(value) && value.every(isValidArtifactRecord));
}

function isOptionalNonNegativeFinite(value: unknown): boolean {
	return value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0);
}

function isValidSessionMetrics(value: unknown): value is SessionMetrics | undefined {
	if (value === undefined) return true;
	if (!isPlainRecord(value) || !hasOnlyKeys(value, SESSION_METRICS_KEYS)) return false;
	return (
		isNonNegativeInt(value.compactions) &&
		isNonNegativeInt(value.turns) &&
		isNonNegativeInt(value.toolCalls) &&
		isOptionalNonNegativeFinite(value.sessionCompactions) &&
		isOptionalNonNegativeFinite(value.contextTokens) &&
		isOptionalNonNegativeFinite(value.contextWindow) &&
		isOptionalNonNegativeFinite(value.contextPercent)
	);
}

function isValidPostEditCheck(value: unknown): value is PostEditCheck | undefined {
	if (value === undefined) return true;
	if (!isPlainRecord(value) || !hasOnlyKeys(value, POST_EDIT_CHECK_KEYS)) return false;
	return (
		typeof value.edited === "boolean" &&
		typeof value.verified === "boolean" &&
		isOptionalNonBlankString(value.revision) &&
		(value.results === undefined ||
			(Array.isArray(value.results) &&
				value.results.every(
					(item) =>
						isPlainRecord(item) &&
						hasOnlyKeys(item, CHECK_KEYS) &&
						isNonBlankString(item.command) &&
						(item.exitCode === undefined || Number.isInteger(item.exitCode)) &&
						isOptionalNonBlankString(item.revision),
				))) &&
		(value.command === undefined || typeof value.command === "string") &&
		(value.exitCode === undefined || (typeof value.exitCode === "number" && Number.isFinite(value.exitCode)))
	);
}

export async function readChildResult(filePath: string): Promise<ChildResult | undefined> {
	const text = await readOptional(filePath);
	if (text === undefined) return undefined;

	const result = JSON.parse(text) as ChildResult;
	const validSupersededCount =
		result.supersededReports === undefined ||
		(Number.isInteger(result.supersededReports) && result.supersededReports >= 0);

	if (
		result?.version !== 1 ||
		(result.status !== "completed" && result.status !== "failed") ||
		(result.failureKind !== undefined &&
			(result.status !== "failed" || !CHILD_FAILURE_KIND_SET.has(result.failureKind))) ||
		(result.outcome !== undefined && !TASK_OUTCOME_SET.has(result.outcome)) ||
		!validSupersededCount ||
		!validTrace(result) ||
		!validHandback(result.handback) ||
		!isValidPostEditCheck(result.postEditCheck) ||
		!isOptionalNonBlankString(result.reviewRevision) ||
		!isOptionalNonBlankString(result.reviewHead) ||
		(result.startedToolCalls !== undefined && !isNonNegativeInt(result.startedToolCalls)) ||
		!isOptionalNonBlankString(result.reportPath) ||
		!isValidArtifactRecords(result.artifactRecords) ||
		!isValidSessionMetrics(result.metrics) ||
		typeof result.output !== "string" ||
		!Number.isFinite(result.finishedAt)
	) {
		throw new Error("Invalid Herald subagent result file.");
	}
	return enforceTruncationInvariant(result);
}

export async function readChildPreview(filePath: string): Promise<ChildPreview | undefined> {
	const text = await readOptional(filePath);
	if (text === undefined) return undefined;

	const preview = JSON.parse(text) as ChildPreview;
	if (!preview || !validTrace(preview) || !isValidSessionMetrics(preview.metrics) || typeof preview.text !== "string") {
		throw new Error("Invalid Herald subagent preview file.");
	}
	return preview;
}

export function writeChildResult(filePath: string, result: ChildResult): Promise<void> {
	return writeJsonAtomic(filePath, enforceTruncationInvariant(result));
}

function isCleanZeroExit(exitCode: number | string | undefined): boolean {
	return exitCode === 0 || (typeof exitCode === "string" && exitCode.trim() === "0");
}

/** Combine a child result file with verified supervisor exit evidence into final RunDetails. */
export function applyReport(
	details: RunDetails,
	report: ChildResult,
	exitCode: number | string | undefined,
): RunDetails {
	const succeeded = isCleanZeroExit(exitCode) && report.status === "completed";
	return {
		...details,
		status: succeeded ? "completed" : "failed",
		...(!succeeded && report.failureKind && { failureKind: report.failureKind }),
		stopReason: report.stopReason,
		output: truncateToolText(report.output.trim() || "(no text output)"),
		sessionFile: report.sessionFile,
		handback: succeeded ? report.handback : undefined,
		supersededReports: report.supersededReports,
		outcome: succeeded ? workOutcome(report) : undefined,
		usage: report.usage ?? details.usage,
		metrics: report.metrics ?? details.metrics,
		provider: report.provider ?? details.provider,
		model: report.model ?? details.model,
		thinking: report.thinking ?? details.thinking,
		selected: report.selected ?? details.selected,
		observed: report.observed ?? details.observed,
		recentSteps: report.recentSteps ?? details.recentSteps,
		postEditCheck: report.postEditCheck ?? details.postEditCheck,
		reviewRevision: succeeded ? report.reviewRevision : undefined,
		...(succeeded && report.reviewHead !== undefined && { reviewHead: report.reviewHead }),
		...(report.startedToolCalls !== undefined && { startedToolCalls: report.startedToolCalls }),
		...(report.reportPath !== undefined && { reportPath: report.reportPath }),
		...(report.artifactRecords !== undefined && { artifactRecords: report.artifactRecords }),
		finishedAt: report.finishedAt,
		prompt: undefined,
	};
}
