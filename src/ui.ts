import { stat } from "node:fs/promises";
import * as path from "node:path";
import {
	type AgentToolResult,
	CustomEditor,
	copyToClipboard,
	type ExtensionAPI,
	type ExtensionContext,
	getSelectListTheme,
	type MessageRenderer,
	type MessageRenderOptions,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Box,
	CombinedAutocompleteProvider,
	type Component,
	Editor,
	type Focusable,
	getKeybindings,
	isKeyRelease,
	isKeyRepeat,
	type Keybinding,
	MouseRegion,
	matchesKey,
	type OverlayOptions,
	Text,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { currentChoice, formatChoice, type HeraldConfig, type HeraldMode, selectedChoice } from "./config.ts";
import {
	type HeraldConfigHost,
	type HeraldConfigScope,
	HeraldConfigView,
	listAvailableCatalogModels,
} from "./config-ui.ts";
import { errorMessage } from "./io.ts";
import type { HeraldManager, Job } from "./manager.ts";
import { type ProjectedWorkGroup, projectWorkGroups } from "./projection.ts";
import { attentionText, readSteerAck, reviewNeedsAttention, reviewText, validBatchDetails } from "./protocol.ts";
import { readSessionMetrics, readTranscript } from "./storage.ts";
import {
	alignRight,
	BRACKETED_PASTE_END,
	BRACKETED_PASTE_START,
	type ClickableSegment,
	createBoxFrame,
	layoutClickableSegments,
	padVisible,
	type SegmentHit,
	sanitizeDraftInput,
} from "./tui-kit.ts";
import {
	type BatchDetails,
	type BatchEntry,
	checkStatus,
	checkSummary,
	displayText,
	entryOutcome,
	entryReview,
	executionLabel,
	formatCompactTokens,
	formatDuration,
	formatUsage,
	isTerminal,
	messageText,
	type NotificationCardItem,
	outcomeLabel,
	type PostEditCheck,
	type RunStatus,
	reportTruncated,
	runLabel,
	type SessionMetrics,
	sanitizeInline,
	sumUsage,
	type TaskOutcome,
	type TranscriptLine,
	textPrefix,
} from "./types.ts";
import { checkExecutor } from "./verification.ts";
import { WorkScreen, type WorkScreenPage } from "./work-screen.ts";

export interface PolicyControl {
	mode(): HeraldMode;
	setMode(mode: HeraldMode): void;
	hasOverride?(): boolean;
	resetMode?(): void;
}

export type InboxBucket = "needs-input" | "working" | "ready" | "settled";

export function classifyInboxBucket(job: Job, isLatestForAgent: boolean): InboxBucket {
	if (!job.ready) {
		return job.entry.status === "blocked" ? "needs-input" : "working";
	}
	if (isLatestForAgent && job.entry.details?.handback?.attention) {
		return "needs-input";
	}
	const wtState = job.entry.details?.worktree?.state;
	if (wtState === "ready") {
		return "ready";
	}
	if (
		(job.entry.snapId ?? job.entry.details?.snapId) &&
		wtState !== "applied" &&
		wtState !== "discarded" &&
		wtState !== "empty"
	) {
		return "ready";
	}
	return "settled";
}

function inboxBucketLabel(bucket: InboxBucket): string {
	if (bucket === "needs-input") return "Needs input";
	if (bucket === "working") return "Working";
	if (bucket === "ready") return "Ready";
	return "Settled";
}

function inboxBucketColor(bucket: InboxBucket): DetailColor {
	if (bucket === "needs-input") return "warning";
	if (bucket === "working") return "accent";
	if (bucket === "ready") return "success";
	return "dim";
}

// ---------------------------------------------------------------------------
// Icons, task row & detail pane formatters
// ---------------------------------------------------------------------------

type ThemeColor = "accent" | "warning" | "success" | "error" | "muted";
type DetailColor = Parameters<Theme["fg"]>[0];

interface StatusIndicator {
	icon: string;
	color: ThemeColor;
}

const HANDBACK_DETAIL_SECTIONS = ["artifacts", "verification", "remaining", "blockers"] as const;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DIGIT_KEY_RE = /^[1-9]$/;
const TRANSCRIPT_TAIL_LIMIT = 25;
const DETAIL_PAGE_SCROLL_LINES = 8;

const STAR = ["·", "✢", "✱", "✶", "✻", "✽"];
const SPINNER = [...STAR, ...STAR.slice(1, -1).toReversed()];
const FRAME_MS = 120;
export const DOCK_LINGER_MS = 10_000;
const DOCK_MAX_ROWS = 4;

const ALLOWED_DOWN_ACTIONS = new Set(["tui.editor.cursorDown", "tui.select.down"]);
const LEGACY_NOTIFICATION_HEADER_RE =
	/^(.+?) · (.+?) · ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

function stepStatusIcon(status?: string): string {
	if (status === "running") return "…";
	if (status === "error") return "✗";
	return "✓";
}

function stepStatusColor(status: string): DetailColor {
	if (status === "running") return "accent";
	if (status === "error") return "error";
	return "success";
}

function statusIndicator(entry: BatchEntry): StatusIndicator {
	if (entry.status === "blocked") return { icon: "!", color: "warning" };
	if (entry.status === "running" || entry.status === "finalizing") return { icon: "●", color: "accent" };
	if (entry.status === "queued" || entry.status === "stopping") return { icon: "○", color: "muted" };
	if (entry.status === "failed") return { icon: "✗", color: "error" };
	if (entry.status === "stopped") return { icon: "■", color: "muted" };

	const outcome = entryOutcome(entry);
	const reviewFlagged = reviewNeedsAttention(entryReview(entry)?.verdict);
	if (outcome === "done" && !reviewFlagged) return { icon: "✓", color: "success" };
	return { icon: outcome === "partial" ? "◐" : "!", color: "warning" };
}

function displayAgentName(entry: BatchEntry): string {
	return sanitizeInline(entry.name ?? entry.requestedName ?? entry.runId?.slice(0, 8) ?? "worker");
}

function formatActivityPreview(entry: BatchEntry): string | undefined {
	const details = entry.details;
	if (entry.status === "blocked") return details?.prompt?.message ?? "Waiting for terminal input";

	const latestStep = details?.recentSteps?.at(-1);
	if (!isTerminal(entry.status) && latestStep) {
		const targetSuffix = latestStep.target ? ` ${latestStep.target}` : "";
		return sanitizeInline(`${stepStatusIcon(latestStep.status)} ${latestStep.tool}${targetSuffix}`);
	}

	const handback = entry.status === "completed" ? details?.handback : undefined;
	if (handback?.attention) return sanitizeInline(`? ${handback.attention.question}`);
	const review = entryReview(entry);
	if (review) return `review: ${review.verdict}`;

	const firstLine = (handback?.summary ?? entry.error ?? details?.pane ?? "").split("\n", 1)[0] ?? "";
	return sanitizeInline(firstLine) || undefined;
}

function formatRowStatusLabel(entry: BatchEntry, compactCompleted: boolean): string {
	if (!compactCompleted) return runLabel(entry);
	return entry.status === "completed" ? outcomeLabel(entryOutcome(entry)) : executionLabel(entry);
}

function formatTaskRow(entry: BatchEntry, theme: Theme, showProfile = false): string {
	const { icon, color } = statusIndicator(entry);
	const duration = formatDuration(entry.details?.startedAt, entry.details?.finishedAt);
	const activity = formatActivityPreview(entry);
	const statusLabel = formatRowStatusLabel(entry, showProfile);

	const profileBadge = showProfile && entry.profile ? theme.fg("accent", `[${sanitizeInline(entry.profile)}] `) : "";
	const wt = entry.details?.worktree;
	const wtBadge = wt
		? theme.fg(wt.state === "ready" ? "warning" : wt.state === "applied" ? "success" : "dim", ` [wt:${wt.state}]`)
		: entry.workspaceMode === "worktree" && !isTerminal(entry.status)
			? theme.fg("dim", " [wt:active]")
			: "";
	const durationSuffix = duration ? theme.fg("dim", ` ${duration}`) : "";
	const activitySuffix = activity ? theme.fg("dim", ` · ${activity}`) : "";

	return `${theme.fg(color, icon)} ${profileBadge}${theme.bold(displayAgentName(entry))} ${theme.fg("muted", statusLabel)}${wtBadge}${durationSuffix}${activitySuffix}`;
}

function transcriptLineColor(line: TranscriptLine): DetailColor | undefined {
	if (line.kind === "user") return "accent";
	if (line.kind === "tool") return line.state === "error" ? "error" : "dim";
	return undefined;
}

function transcriptLinePrefix(line: TranscriptLine): string {
	if (line.kind === "user") return "You: ";
	if (line.kind === "assistant") return "Agent: ";
	return `[${stepStatusIcon(line.state)}] `;
}

function conciseStatus(entry: BatchEntry): { text: string; color: DetailColor } {
	if (entry.status === "completed") {
		if (reportTruncated(entry.details)) return { text: "unconfirmed", color: "warning" };
		const handback = entry.details?.handback;
		const verdict = entryReview(entry)?.verdict;
		if (verdict) {
			return {
				text: `review: ${verdict}`,
				color: reviewNeedsAttention(verdict) ? "warning" : "success",
			};
		}
		if (handback?.attention) {
			return { text: "needs answer", color: "warning" };
		}
		const outcome = entryOutcome(entry);
		return {
			text: outcomeLabel(outcome),
			color: outcome === "done" ? "success" : "warning",
		};
	}
	if (entry.status === "running" || entry.status === "finalizing") {
		return { text: "running", color: "accent" };
	}
	if (entry.status === "blocked") return { text: executionLabel(entry), color: "warning" };
	if (entry.status === "failed") return { text: executionLabel(entry), color: "error" };
	return { text: executionLabel(entry), color: "muted" };
}

function overlayStatusIndicator(entry: BatchEntry, spinnerFrame: number): StatusIndicator {
	if (entry.status === "running" || entry.status === "finalizing") {
		return { icon: SPINNER[spinnerFrame % SPINNER.length] ?? "·", color: "accent" };
	}
	if (entry.status === "blocked") return { icon: "!", color: "warning" };
	if (entry.status === "queued") return { icon: "○", color: "muted" };
	if (entry.status === "stopping" || entry.status === "stopped") return { icon: "■", color: "muted" };
	if (entry.status === "failed") return { icon: "✗", color: "error" };
	return dockSettledIndicator(entry);
}

function computeAttemptNumbers(list: readonly Job[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const job of list) {
		const key = job.entry.agentId ?? job.id;
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}

	const attempts = new Map<string, number>();
	const seen = new Map<string, number>();
	// list is newest-first; assign #1 to oldest, #N to newest
	for (let i = list.length - 1; i >= 0; i--) {
		const job = list[i];
		if (!job) continue;
		const key = job.entry.agentId ?? job.id;
		if ((counts.get(key) ?? 0) <= 1) continue;
		const next = (seen.get(key) ?? 0) + 1;
		seen.set(key, next);
		attempts.set(job.id, next);
	}
	return attempts;
}

interface OverlayColumnWidths {
	nameCol: number;
	profileCol: number;
}

function formatOverlayListRow(
	job: Job,
	absoluteIndex: number,
	selected: boolean,
	attemptNumber: number | undefined,
	cols: OverlayColumnWidths,
	spinnerFrame: number,
	theme: Theme,
	contentWidth: number,
	bucket?: InboxBucket,
): string {
	const { entry } = job;
	const details = entry.details;
	const pointer = selected ? theme.fg("accent", "› ") : "  ";
	const hotkey = theme.fg("dim", absoluteIndex < 9 ? `${absoluteIndex + 1} ` : "  ");
	const { icon, color: iconColor } = overlayStatusIndicator(entry, spinnerFrame);
	const nameText = displayAgentName(entry);
	const name = selected ? theme.bold(nameText) : theme.fg("text", nameText);
	const attemptPart = attemptNumber !== undefined ? theme.fg("dim", ` #${attemptNumber}`) : "";
	const nameCell = padVisible(`${name}${attemptPart}`, cols.nameCol);

	const rawProfile =
		entry.profile ??
		details?.profile ??
		(contentWidth >= 64 && (entry.workId || entry.workspaceMode === "worktree")
			? currentChoice(entry)?.model
			: undefined);
	const profileCell =
		cols.profileCol > 0
			? `  ${padVisible(rawProfile ? theme.fg("muted", sanitizeInline(rawProfile)) : "", cols.profileCol)}`
			: "";

	const status =
		bucket === "needs-input" && job.ready && details?.handback?.attention
			? { text: "needs input", color: "warning" as DetailColor }
			: conciseStatus(entry);
	const latestTool =
		(entry.status === "running" || entry.status === "finalizing") && details?.recentSteps?.at(-1)?.tool
			? theme.fg("dim", ` · ${sanitizeInline(details.recentSteps.at(-1)?.tool ?? "")}`)
			: "";
	const statusPart = `  ${theme.fg(status.color, status.text)}${latestTool}`;

	const wt = details?.worktree;
	let wtPart = "";
	if (wt?.state === "ready") {
		wtPart = `  ${theme.fg("warning", `wt:ready +${wt.additions} -${wt.deletions}`)}`;
	} else if (wt?.state === "applied") {
		wtPart = `  ${theme.fg("success", "wt:applied")}`;
	} else if (entry.handoff && wt?.state === "active") {
		wtPart = `  ${theme.fg("accent", "wt:handoff")}`;
	} else if (
		wt?.state === "active" ||
		wt?.state === "creating" ||
		(entry.workspaceMode === "worktree" && !isTerminal(entry.status))
	) {
		wtPart = `  ${theme.fg("dim", "wt:active")}`;
	}

	const check = details?.postEditCheck;
	const checkPart = check ? `  ${checkBadge(check, theme)}` : "";

	const left = `${pointer}${hotkey}${theme.fg(iconColor, icon)} ${nameCell}${profileCell}${statusPart}${wtPart}${checkPart}`;
	const duration = formatDuration(details?.startedAt, details?.finishedAt);
	const right = duration ? theme.fg("dim", duration) : "";
	return alignRight(left, right, contentWidth);
}

function formatWorkRun(run: BatchEntry, width: number): string {
	const name = truncateToWidth(displayAgentName(run), Math.floor(width / 3));
	const compact = width < 48;
	const id = !compact && run.runId ? ` #${sanitizeInline(run.runId.slice(0, 8))}` : "";
	const check = run.details?.postEditCheck;
	let status = conciseStatus(run).text;
	if (run.purpose === "review" && !run.details?.handback?.review) {
		status = `review: ${run.status === "completed" ? "unconfirmed" : status}`;
	}
	const fields = [name + id];
	if (!compact || !check || status !== "done") fields.push(sanitizeInline(status));
	if (check || run.checks?.length) {
		const checks = check && !compact ? checkSummary(check) : checkStatus(check);
		fields.push(`checks: ${sanitizeInline(checks)}`);
	}
	return fields.join(" · ");
}

function checkBadge(check: PostEditCheck, theme: Theme): string {
	const status = checkStatus(check);
	if (status === "passed") return theme.fg("success", "chk:✓");
	if (status === "failed") {
		const failed = check.results?.find((item) => item.exitCode);
		return theme.fg("error", `chk:✗${failed?.exitCode ?? ""}`);
	}
	return theme.fg("warning", "chk:!");
}

function formatDetailHeaderLines(
	job: Job,
	metrics: SessionMetrics | undefined,
	spinnerFrame: number,
	theme: Theme,
	width: number,
): string[] {
	const { entry } = job;
	const details = entry.details;
	const lines: string[] = [];

	// Zone 1, Line 1: Identity & Model (left) + short ID / workId (right)
	const name = theme.bold(displayAgentName(entry));
	const profile = entry.profile ?? details?.profile;
	const profilePart = profile ? ` ${theme.fg("muted", `[${sanitizeInline(profile)}]`)}` : "";
	const { icon, color: iconColor } = overlayStatusIndicator(entry, spinnerFrame);
	const status = conciseStatus(entry);
	const statusPart = `${theme.fg(iconColor, icon)} ${theme.fg(status.color, status.text)}`;
	const modelChoice = currentChoice(entry);
	const modelText = formatChoice(modelChoice);
	const duration = formatDuration(details?.startedAt, details?.finishedAt);

	const left1 = [
		`${name}${profilePart}`,
		statusPart,
		modelText ? theme.fg("muted", sanitizeInline(modelText)) : "",
		duration ? theme.fg("dim", duration) : "",
	]
		.filter(Boolean)
		.join(theme.fg("dim", " · "));
	const right1 = theme.fg(
		"dim",
		`#${job.id.slice(0, 8)}${entry.workId ? ` · work:${sanitizeInline(entry.workId)}` : ""}`,
	);
	lines.push(alignRight(left1, right1, width));

	// Zone 1, Line 2: Session Health & Usage Metrics
	const metricParts: string[] = [];
	if (metrics) {
		const sessionExtra =
			metrics.sessionCompactions !== undefined && metrics.sessionCompactions > metrics.compactions
				? ` (${metrics.sessionCompactions} session)`
				: "";
		const compLabel = `Compactions: ${metrics.compactions}${sessionExtra}`;
		metricParts.push(theme.fg(metrics.compactions > 0 ? "warning" : "muted", compLabel));

		if (metrics.contextTokens !== undefined) {
			const ctxText =
				metrics.contextWindow && metrics.contextWindow > 0
					? `${formatCompactTokens(metrics.contextTokens)}/${formatCompactTokens(metrics.contextWindow)}${
							metrics.contextPercent !== undefined ? ` (${metrics.contextPercent}%)` : ""
						}`
					: `${formatCompactTokens(metrics.contextTokens)} ctx`;
			metricParts.push(theme.fg("muted", `Context: ${ctxText}`));
		}

		metricParts.push(theme.fg("muted", `Turns: ${metrics.turns} (${metrics.toolCalls} tools)`));
	}

	const usageText = formatUsage(details?.usage);
	if (usageText) {
		metricParts.push(theme.fg("dim", `Tokens: ${usageText}`));
	}

	if (metricParts.length > 0) {
		lines.push(truncateToWidth(metricParts.join(theme.fg("dim", " · ")), width));
	}

	// Zone 2: Status & Verification Strip (only when applicable)
	if (!isTerminal(entry.status)) {
		const termLabel = details?.terminalId ? sanitizeInline(details.terminalId) : "live";
		const copyHint = details?.attachCommand ? " · press c to copy attach command" : "";
		lines.push(truncateToWidth(theme.fg("muted", `Terminal: ${termLabel}`) + theme.fg("dim", copyHint), width));
	}

	if (entry.status === "blocked" && details?.prompt) {
		lines.push(truncateToWidth(theme.fg("warning", `! Live prompt: ${sanitizeInline(details.prompt.message)}`), width));
	}

	if (entry.error) {
		lines.push(truncateToWidth(theme.fg("error", `Error: ${sanitizeInline(entry.error)}`), width));
	}

	if (entry.base) {
		lines.push(truncateToWidth(theme.fg("muted", `Base: ${entry.base}`), width));
		if (entry.revision) lines.push(truncateToWidth(theme.fg("accent", `Isolated result: ${entry.revision}`), width));
	}

	if (details?.postEditCheck) {
		const check = details.postEditCheck;
		const color = checkStatus(check) === "passed" ? "success" : "warning";
		lines.push(truncateToWidth(theme.fg(color, `Check: ${checkSummary(check)}`), width));
	}

	const wt = details?.worktree;
	if (wt) {
		const wtColor: DetailColor = wt.state === "ready" ? "warning" : wt.state === "applied" ? "success" : "muted";
		lines.push(
			truncateToWidth(
				theme.fg(
					wtColor,
					`Worktree: ${wt.backend} ${wt.state} · ${wt.changedFiles.length} file(s) (+${wt.additions} -${wt.deletions})`,
				),
				width,
			),
		);
	}

	return lines;
}

function formatSummaryBodyLines(
	job: Job,
	allJobs: readonly Job[],
	theme: Theme,
	width: number,
	isLatestForAgent: boolean,
): string[] {
	const { entry } = job;
	const details = entry.details;
	const wrap = (text: string, color?: DetailColor) =>
		wrapTextWithAnsi(color ? theme.fg(color, displayText(text)) : displayText(text), width);
	const lines: string[] = [];

	if (!job.ready && entry.status === "blocked") {
		const promptText = details?.prompt?.message ?? "Waiting for terminal input";
		lines.push(...wrap(`Blocked on terminal prompt: ${promptText}`, "warning"));
		lines.push(
			...wrap(
				entry.approvedRepair
					? "Instructions are fixed. Inspect the repair or press x to stop."
					: "Press r to send input, R to dismiss/deny, or Enter for chat.",
				"dim",
			),
		);
		lines.push("");
	}
	if (entry.candidateGroupId && entry.workId) {
		const seenAgents = new Set<string>();
		const candidates: Job[] = [];
		for (const item of allJobs) {
			if (item.entry.candidateGroupId !== entry.candidateGroupId || item.entry.workspaceMode !== "worktree") continue;
			const key = item.entry.agentId ?? item.id;
			if (seenAgents.has(key)) continue;
			seenAgents.add(key);
			candidates.push(item);
		}
		if (candidates.length >= 2) {
			lines.push(theme.fg("accent", theme.bold(`Candidates · work:${sanitizeInline(entry.workId)}`)));
			for (const cand of candidates) {
				const mark = cand.entry.agentId === entry.agentId ? "›" : " ";
				const cName = displayAgentName(cand.entry);
				const cModel = currentChoice(cand.entry)?.model ?? "-";
				const cWt = cand.entry.details?.worktree;
				const cCheck = cand.entry.details?.postEditCheck;
				const chkText = cCheck ? checkBadge(cCheck, theme) : "chk:-";
				const diffText = cWt
					? `+${cWt.additions} -${cWt.deletions} (${cWt.changedFiles.length}f) wt:${cWt.state}`
					: conciseStatus(cand.entry).text;
				const rowText = `${mark} ${cName} · ${cModel} · ${chkText} · ${diffText}`;
				lines.push(...wrap(rowText, cand.entry.agentId === entry.agentId ? "text" : "dim"));
			}
			lines.push("");
		}
	}

	const wt = details?.worktree;
	if (entry.handoff && wt?.state === "active") {
		lines.push(...wrap("Detached session. Exit its terminal before diff, apply, or discard.", "warning"));
	}
	if (details?.postEditCheck?.results?.length) {
		lines.push(...wrap(`Declared checks: ${checkSummary(details.postEditCheck)}`), "");
	}
	if (wt?.changedFiles.length) {
		const maxFiles = 8;
		for (const change of wt.changedFiles.slice(0, maxFiles)) {
			const code = change.status[0]?.toUpperCase() ?? "M";
			lines.push(...wrap(`  ${code} ${change.path} (+${change.additions} -${change.deletions})`, "dim"));
		}
		if (wt.changedFiles.length > maxFiles) {
			lines.push(...wrap(`  ... and ${wt.changedFiles.length - maxFiles} more`, "dim"));
		}
	}

	const handback = entry.status === "completed" ? details?.handback : undefined;
	if (handback) {
		if (handback.attention) {
			if (lines.length > 0) lines.push("");
			lines.push(...wrap(attentionText(handback.attention), "warning"));
			if (isLatestForAgent) {
				lines.push(...wrap("Press r to reply/decide or R to reject with reason.", "dim"));
			}
		}
		const review = entryReview(entry);
		if (review) {
			if (lines.length > 0) lines.push("");
			const reviewColor: DetailColor = reviewNeedsAttention(review.verdict) ? "warning" : "success";
			lines.push(...wrap(reviewText(review), reviewColor));
		}
		if (lines.length > 0) lines.push("");
		lines.push(...wrap(handback.summary));
		for (const section of HANDBACK_DETAIL_SECTIONS) {
			const items = handback[section];
			if (!items?.length) continue;
			lines.push("", theme.fg("muted", `${section}:`), ...items.flatMap((item) => wrap(`  - ${item}`)));
		}
		return lines;
	}

	if (details?.output) {
		if (lines.length > 0) lines.push("");
		lines.push(...wrap(details.output));
		return lines;
	}

	if (lines.length === 0) {
		lines.push(theme.fg("dim", "No summary available yet."));
	}
	return lines;
}

function formatTranscriptBodyLines(job: Job, transcript: TranscriptLine[], theme: Theme, width: number): string[] {
	const { entry } = job;
	const details = entry.details;
	const wrap = (text: string, color?: DetailColor) =>
		wrapTextWithAnsi(color ? theme.fg(color, displayText(text)) : displayText(text), width);
	const lines: string[] = [];

	if (details?.recentSteps?.length && !isTerminal(entry.status)) {
		lines.push(theme.fg("muted", "Recent steps:"));
		for (const step of details.recentSteps) {
			const targetSuffix = step.target ? ` ${step.target}` : "";
			lines.push(...wrap(`  ${stepStatusIcon(step.status)} ${step.tool}${targetSuffix}`, stepStatusColor(step.status)));
		}
	}

	if (transcript.length > 0) {
		if (lines.length > 0) lines.push("");
		for (const line of transcript.slice(-TRANSCRIPT_TAIL_LIMIT)) {
			lines.push(...wrap(transcriptLinePrefix(line) + line.text, transcriptLineColor(line)));
		}
	} else if (details?.pane || details?.output) {
		if (lines.length > 0) lines.push("");
		lines.push(...wrap(details.pane ?? details.output ?? ""));
	} else if (lines.length === 0) {
		lines.push(theme.fg("dim", "No transcript recorded."));
	}

	return lines;
}

// ---------------------------------------------------------------------------
// Interactive agents overlay (switcher, live chat & full panel)
// ---------------------------------------------------------------------------

export type OverlayView = "switcher" | "chat" | "panel" | "config" | "work";

const STEER_RESULT_RE = /^Steer (\S+) (queued|delivered|undelivered)(?::\s*(.*))?$/;

function defaultOverlayOptions(view: OverlayView): OverlayOptions {
	if (view === "panel" || view === "config" || view === "work")
		return { anchor: "center", width: "94%", maxHeight: "86%" };
	return { anchor: "bottom-center", width: "100%", maxHeight: "100%" };
}

interface PendingSteer {
	text: string;
	status: "sending" | "queued" | "delivered" | "undelivered";
	ackId?: string;
	detail?: string;
	sentAt: number;
}

interface TranscriptStat {
	mtimeMs: number;
	size: number;
}

async function readTranscriptIfChanged(
	runDir: string,
	prevStat: TranscriptStat | undefined,
	hasLoaded: boolean,
): Promise<{ changed: boolean; lines?: TranscriptLine[]; stat?: TranscriptStat }> {
	let nextStat: TranscriptStat | undefined;
	try {
		const info = await stat(path.join(runDir, "transcript.json"));
		if (info.isFile()) nextStat = { mtimeMs: info.mtimeMs, size: info.size };
	} catch {
		nextStat = undefined;
	}
	if (hasLoaded && nextStat?.mtimeMs === prevStat?.mtimeMs && nextStat?.size === prevStat?.size) {
		return { changed: false, stat: prevStat };
	}
	const lines = nextStat ? await readTranscript(runDir) : [];
	return { changed: true, lines, stat: nextStat };
}

interface LiveConversation {
	jobId: string;
	editor: Editor;
	scrollOffset: number;
	following: boolean;
	transcript: TranscriptLine[];
	lastStat?: TranscriptStat;
	loadedTranscript: boolean;
	loadingTranscript: boolean;
	pendingSteers: PendingSteer[];
	statusLine: string;
	statusColor: DetailColor;
	inputState?: "paste" | "jump";
}

function parseSteerResult(result: string): {
	ackId?: string;
	state: "queued" | "delivered" | "undelivered";
	detail?: string;
} {
	const trimmed = result.trim();
	const match = STEER_RESULT_RE.exec(trimmed.replace(/\.$/, ""));
	if (match) {
		const state = match[2] as "queued" | "delivered" | "undelivered";
		return { ackId: match[1], state, detail: match[3]?.trim() || undefined };
	}
	if (trimmed.startsWith("Undelivered:")) {
		return { state: "undelivered", detail: trimmed.slice("Undelivered:".length).trim() || undefined };
	}
	return { state: "undelivered", detail: trimmed || undefined };
}

function formatChatTranscriptLines(job: Job, conv: LiveConversation, theme: Theme, width: number): string[] {
	const { entry } = job;
	const details = entry.details;
	const name = displayAgentName(entry);
	const wrap = (text: string, color?: DetailColor) =>
		wrapTextWithAnsi(color ? theme.fg(color, displayText(text)) : displayText(text), width);
	const lines: string[] = [];

	if (entry.task) {
		lines.push(...wrap(`Task: ${entry.task}`, "muted"));
		lines.push("");
	}

	if (conv.transcript.length > 0) {
		for (const line of conv.transcript) {
			if (line.kind === "user") {
				lines.push(...wrap(`You → ${name}: ${line.text}`, "accent"));
			} else if (line.kind === "assistant") {
				lines.push(...wrap(`${name}: ${line.text}`));
			} else {
				const icon = line.state === "running" ? "✱" : line.state === "error" ? "✗" : "✓";
				const color: DetailColor = line.state === "running" ? "accent" : line.state === "error" ? "error" : "dim";
				lines.push(...wrap(`${icon} ${line.text}`, color));
			}
		}
	} else if (details?.recentSteps?.length && !isTerminal(entry.status)) {
		for (const step of details.recentSteps) {
			const icon = step.status === "running" ? "✱" : step.status === "error" ? "✗" : "✓";
			const targetSuffix = step.target ? ` ${step.target}` : "";
			lines.push(...wrap(`${icon} ${step.tool}${targetSuffix}`, stepStatusColor(step.status)));
		}
	} else if (details?.pane || details?.output) {
		lines.push(...wrap(details.pane ?? details.output ?? ""));
	} else if (conv.pendingSteers.length === 0) {
		lines.push(theme.fg("dim", "Waiting for agent activity…"));
	}

	const recentUserTexts = new Set(
		conv.transcript
			.slice(-12)
			.filter((item) => item.kind === "user")
			.map((item) => item.text.trim()),
	);
	for (const steer of conv.pendingSteers) {
		if (steer.status === "delivered" && recentUserTexts.has(steer.text.trim())) continue;
		const tag =
			steer.status === "sending"
				? theme.fg("dim", " (Sending…)")
				: steer.status === "queued"
					? theme.fg("accent", " (Queued)")
					: steer.status === "delivered"
						? theme.fg("success", " (Delivered)")
						: theme.fg("error", ` (Not delivered${steer.detail ? `: ${sanitizeInline(steer.detail)}` : ""})`);
		lines.push(...wrapTextWithAnsi(`${theme.fg("accent", displayText(`You → ${name}: ${steer.text}`))}${tag}`, width));
	}

	return lines;
}

export class GroupDesk {
	readonly screen: WorkScreen;
	private readonly lifetime = new AbortController();
	private back: () => void;
	private busy = false;

	constructor(
		tui: TUI,
		theme: Theme,
		private readonly groupId: string,
		private readonly manager: HeraldManager,
		private readonly ctx: ExtensionContext,
		private readonly pi: ExtensionAPI,
		private readonly leave: () => void,
		private readonly openAgent: (runId?: string) => void,
		private readonly close: () => void,
	) {
		this.back = leave;
		this.screen = new WorkScreen(tui, theme, this.loading("Inspecting group"), () => this.back());
		this.refresh();
	}

	dispose(): void {
		this.lifetime.abort();
	}

	private loading(summary: string): WorkScreenPage {
		return {
			title: `Group · ${this.groupId}`,
			summary: `${summary}…`,
			tone: "text",
			body: "",
			actions: [],
			busy: true,
		};
	}

	private show(page: WorkScreenPage, back = this.leave): void {
		if (this.lifetime.signal.aborted) return;
		this.back = back;
		this.screen.setPage(page);
	}

	refresh(): void {
		void this.perform("Inspecting group", async () => {
			const view = await this.manager.projectGroup(this.groupId);
			const lines = [
				view.summary,
				`Topology: ${view.topology} · Status: ${view.status}`,
				`Review: ${view.reviewVerdict} · Checks: ${view.checksState}`,
				`Recommended: ${view.recommendedAction}`,
				...(view.readySnaps.length ? [`Ready snaps: ${view.readySnaps.join(", ")}`] : []),
				...(view.combinedSnap ? [`Combined snap: ${view.combinedSnap.snapId}`] : []),
				...(view.stagedSnapId ? [`Staged snap: ${view.stagedSnapId}`] : []),
				...(view.uncertainOps.length
					? ["Uncertain deliveries:", ...view.uncertainOps.map((op) => `  - ${op.opId} (${op.phase}) · ${op.snapId}`)]
					: []),
			];

			const actions: Array<{ label: string; run: () => void; recommended?: boolean }> = [];
			const targetSnap = view.stagedSnapId ?? view.combinedSnap?.snapId ?? view.readySnaps[0];

			if (view.uncertainOps.length > 0) {
				const op = view.uncertainOps[0];
				if (op) {
					actions.push({
						label: `Reconcile ${op.opId} (accept current)`,
						run: () =>
							this.runResult("Reconcile", async () => {
								const res = await this.manager.spaceReconcile(op.opId, true);
								return `Reconciled ${res.op.opId}: ${res.op.phase} (reconciled=${res.reconciled})`;
							}),
					});
					actions.push({
						label: `Reconcile ${op.opId} (reject / retry)`,
						run: () =>
							this.runResult("Reconcile", async () => {
								const res = await this.manager.spaceReconcile(op.opId, false);
								return `Reconciled ${res.op.opId}: ${res.op.phase} (reconciled=${res.reconciled})`;
							}),
					});
				}
			}

			if (view.topology === "partition" && view.readySnaps.length >= 2) {
				actions.push({
					label: "Combine & check",
					run: () =>
						this.runResult("Combine & check", async () => {
							const res = await this.manager.spaceCombine({
								targets: view.readySnaps,
								groupId: this.groupId,
								runChecks: true,
								executeCheck: checkExecutor(this.pi),
								ctx: this.ctx,
								signal: this.lifetime.signal,
							});
							if (!res.ok) return `Combine conflicts:\n${res.conflicts.join("\n")}`;
							return [
								`Combined snap: ${res.snapId}`,
								...(res.checkReceipt ? [`Checks: ${res.checkReceipt.passed ? "passed" : "failed"}`] : []),
							].join("\n");
						}),
				});
			}

			if (targetSnap && view.uncertainOps.length === 0) {
				actions.push({
					label:
						view.topology === "race" && view.readySnaps.length > 1 ? "Deliver & discard siblings" : "Review & deliver",
					run: () =>
						this.runResult("Deliver", async () => {
							const res = await this.manager.spaceDeliver({
								target: targetSnap,
								mode: "merge",
								discardSiblings: view.topology === "race" && view.readySnaps.length > 1,
								ctx: this.ctx,
								signal: this.lifetime.signal,
							});
							return res.ok
								? `Delivered ${res.snapId} (${res.appliedFiles} file(s), op ${res.opId}).`
								: res.declined
									? `Delivery declined (${res.opId}).`
									: (res.error ?? `Delivery phase: ${res.phase}`);
						}),
				});
				actions.push({
					label: `Inspect diff (${targetSnap.slice(0, 10)})`,
					run: () =>
						this.runResult("Diff", async () => {
							const res = await this.manager.spaceDiff({
								target: targetSnap,
								signal: this.lifetime.signal,
							});
							return res.diff || "No diff.";
						}),
				});
			}

			actions.push({
				label: "Check Main",
				run: () =>
					this.runResult("Check Main", async () => {
						const { result } = await this.manager.spaceCheckMain({
							groupId: this.groupId,
							executeCheck: checkExecutor(this.pi),
							ctx: this.ctx,
							signal: this.lifetime.signal,
						});
						return result.text;
					}),
			});
			actions.push({ label: "Refresh", run: () => this.refresh() });
			actions.push({ label: "Inspect agents", run: () => this.openAgent() });
			actions.push({ label: "Close", run: () => this.close() });

			const tone =
				view.status === "uncertain-delivery" || view.status === "checks-failed" || view.status === "changes-requested"
					? "error"
					: "text";
			this.show({
				title: `Group · ${this.groupId}`,
				summary: `${view.status} (${view.topology})`,
				tone,
				body: lines.join("\n"),
				actions,
			});
		});
	}

	private runResult(label: string, run: () => Promise<string>): void {
		void this.perform(label, async () => {
			const text = await run();
			const body = textPrefix(text, 64 * 1024, 1500);
			this.show(
				{
					title: `Group · ${this.groupId}`,
					summary: label,
					tone: "text",
					body,
					actions: [{ label: "Back to group", run: () => this.refresh() }],
				},
				() => this.refresh(),
			);
		});
	}

	private async perform(label: string, run: () => Promise<void>): Promise<void> {
		if (this.busy || this.lifetime.signal.aborted) return;
		this.busy = true;
		this.show(this.loading(label));
		try {
			await run();
		} catch (error) {
			this.show({
				title: `Group · ${this.groupId}`,
				summary: `${label} failed`,
				tone: "error",
				body: textPrefix(errorMessage(error), 16 * 1024, 200),
				actions: [{ label: "Back to group", run: () => this.refresh() }],
			});
		} finally {
			this.busy = false;
		}
	}
}

interface AgentsOverlayHost {
	workGroups(): ProjectedWorkGroup[];
	openWork(id: string, back: () => void, agent: (id?: string) => void): GroupDesk;
	orderedJobs(): Job[];
	liveJobs(): Job[];
	isLatestForAgent(job: Job): boolean;
	queueReason(job: Job): string | undefined;
	canResumeJob(job: Job): boolean;
	profiles(): string[];
	canForkParent(): boolean;
	dispatchBackground(request: {
		task: string;
		profile?: string;
		workspace?: "worktree";
		fork?: boolean;
	}): Promise<{ message: string; job?: Job }>;
	resolveInput(
		job: Job,
		response: string,
		options?: { reject?: boolean },
	): Promise<{ message: string; resumedJob?: Job }>;
	getConversation(job: Job, tui: TUI, theme: Theme): LiveConversation;
	markSeen(jobId: string): void;
	steerJob(job: Job, message: string): Promise<string>;
	requestStop(job: Job): void;
	applyWorkspace(job: Job, options?: { discardOthers?: boolean }): Promise<string>;
	discardWorkspace(job: Job): Promise<string>;
	discardSiblingWorkspaces(job: Job): Promise<string>;
	siblingReadyCount(job: Job): number;
	openDiff(job: Job): Promise<{ opened: boolean; summary: string }>;
	mode(): HeraldMode;
	configHost(): HeraldConfigHost;
	spinnerFrame(): number;
	onOverlayFocused(): void;
	onDispose(): void;
}

interface SwitcherRowEntry {
	kind: "main" | "job";
	slot: number;
	key: string;
	job?: Job;
}

class AgentsOverlay implements Component, Focusable {
	private _focused = false;
	private view: OverlayView;
	private configView?: HeraldConfigView;
	private configReturnToPanel = false;
	private selectedId?: string;
	private work?: { key?: string; desk?: GroupDesk };
	private chatJobId?: string;
	private switcherSelectedKey = "main";
	private readonly switcherPinMap = new Map<string, number>();
	private detailTab: "summary" | "transcript" = "summary";
	private scrollOffset = 0;
	private notice = "";
	private steerDraft?: string;
	private dispatchDraft?: { text: string; profileIndex: number; worktree: boolean; fork: boolean };
	private replyDraft?: { mode: "reply" | "reject"; text: string; optionIndex: number; options: string[] };
	private transcript: TranscriptLine[] = [];
	private readonly transcriptCache = new Map<string, { lines: TranscriptLine[]; lastStat?: TranscriptStat }>();
	private readonly metricsCache = new Map<string, SessionMetrics | undefined>();
	private loadedTranscriptFor = "";
	private loadingTranscript = false;

	// Recorded layout geometry for mouse hit-testing
	private listStartY = 0;
	private listEndY = 0;
	private listRowTargets: Array<number | string | undefined> = [];
	private panelSwitch?: SegmentHit<() => void>;
	private switcherRows: SwitcherRowEntry[] = [];
	private tabBarY = -1;
	private tabHits: SegmentHit<"summary" | "transcript">[] = [];
	private lastMaxScroll = 0;
	private footerY = -1;
	private footerHits: SegmentHit<() => void>[] = [];

	// Chat layout geometry
	private chatTranscriptStartY = 0;
	private chatTranscriptEndY = 0;
	private chatMaxScroll = 0;
	private chatStripY = -1;
	private chatStripHits: SegmentHit<"main" | string>[] = [];
	private chatEditorStartY = -1;
	private chatEditorEndY = -1;
	private chatEditorOffsetX = 0;
	private chatEditorWidth = 0;

	constructor(
		private readonly host: AgentsOverlayHost,
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly close: () => void,
		initialJob?: Job,
		initialView: OverlayView = "panel",
		initialConfigScope: HeraldConfigScope = "session",
	) {
		this.view = initialView;
		this.selectedId = initialJob?.id ?? this.host.orderedJobs()[0]?.id;
		if (initialView === "work") {
			this.view = "panel";
			this.work = {};
		} else if (initialView === "switcher") {
			this.initSwitcher(initialJob);
		} else if (initialView === "config") {
			this.enterConfig(initialConfigScope, false);
		} else if (initialView === "chat") {
			const target = initialJob ?? this.host.liveJobs()[0] ?? this.host.orderedJobs()[0];
			if (target) {
				this.enterChat(target);
			} else {
				this.view = "panel";
				this.syncTranscript();
			}
		} else {
			this.syncTranscript();
		}
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		const conv = this.activeConversation();
		if (conv) conv.editor.focused = value;
		if (value) this.host.onOverlayFocused();
	}

	overlayOptions(): OverlayOptions {
		return defaultOverlayOptions(this.view);
	}

	invalidate(): void {
		this.work?.desk?.screen.invalidate();
	}

	refresh(): void {
		if (this.view === "chat") {
			const job = this.resolveChatJob();
			if (job) {
				const conv = this.host.getConversation(job, this.tui, this.theme);
				this.syncChatTranscript(job, conv);
			}
		} else if (this.view === "panel") {
			this.syncTranscript();
		}
		this.tui.requestRender();
	}

	requestRender(): void {
		this.tui.requestRender();
	}

	dispose(): void {
		const conv = this.activeConversation();
		if (conv) conv.editor.focused = false;
		this.work?.desk?.dispose();
		this.configView?.dispose();
		this.configView = undefined;
		this.host.onDispose();
	}

	handleInput(data: string): void {
		if (this.view === "config") {
			this.configView?.handleInput(data);
			return;
		}
		if (this.view === "switcher") {
			this.handleSwitcherInput(data);
			return;
		}
		if (this.view === "chat") {
			this.handleChatInput(data);
			return;
		}
		this.handlePanelInput(data);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.view === "config") return this.configView?.handleMouse(event);
		if (this.view === "switcher") return this.handleSwitcherMouse(event);
		if (this.view === "chat") return this.handleChatMouse(event);
		return this.handlePanelMouse(event);
	}

	render(width: number): string[] {
		if (this.view === "config") return this.configView?.render(width) ?? [];
		if (this.view === "switcher") return this.renderSwitcher(width);
		if (this.view === "chat") return this.renderChat(width);
		if (this.work?.desk) return this.work.desk.screen.render(width);
		return this.renderPanel(width);
	}

	// -----------------------------------------------------------------------
	// View transitions
	// -----------------------------------------------------------------------

	private activeConversation(): LiveConversation | undefined {
		if (this.view !== "chat" || !this.chatJobId) return undefined;
		const job = this.resolveChatJob();
		if (!job) return undefined;
		return this.host.getConversation(job, this.tui, this.theme);
	}

	private blurActiveChatEditor(): void {
		const conv = this.activeConversation();
		if (conv) conv.editor.focused = false;
	}

	private initSwitcher(preferredJob?: Job): void {
		this.switcherPinMap.clear();
		const live = this.host.liveJobs();
		for (let i = 0; i < live.length && i < 9; i++) {
			const job = live[i];
			if (job) this.switcherPinMap.set(job.id, i + 1);
		}
		if (preferredJob && live.some((j) => j.id === preferredJob.id)) {
			this.switcherSelectedKey = preferredJob.id;
		} else if (live.length > 0 && live[0]) {
			this.switcherSelectedKey = live[0].id;
		} else {
			this.switcherSelectedKey = "main";
		}
	}

	private enterSwitcher(preferredJob?: Job): void {
		this.blurActiveChatEditor();
		this.view = "switcher";
		this.notice = "";
		this.initSwitcher(preferredJob);
		this.tui.requestRender();
	}

	private enterConfig(scope: HeraldConfigScope = "session", returnToPanel = true): void {
		this.blurActiveChatEditor();
		this.configView?.dispose();
		this.configReturnToPanel = returnToPanel;
		this.view = "config";
		this.notice = "";
		this.configView = new HeraldConfigView(
			this.host.configHost(),
			this.tui,
			this.theme,
			() => {
				this.configView?.dispose();
				this.configView = undefined;
				if (this.configReturnToPanel) {
					this.view = "panel";
					this.syncTranscript();
					this.tui.requestRender();
				} else {
					this.close();
				}
			},
			scope,
		);
		this.tui.requestRender();
	}

	private enterChat(job: Job): void {
		this.blurActiveChatEditor();
		this.view = "chat";
		this.chatJobId = job.id;
		this.selectedId = job.id;
		this.notice = "";
		const conv = this.host.getConversation(job, this.tui, this.theme);
		conv.editor.focused = this._focused;
		conv.editor.onSubmit = (text: string) => {
			void this.handleChatSubmit(job.id, text);
		};
		this.syncChatTranscript(job, conv);
		this.tui.requestRender();
	}

	private enterPanel(preferredJob?: Job): void {
		this.blurActiveChatEditor();
		this.view = "panel";
		this.notice = "";
		if (preferredJob) this.selectedId = preferredJob.id;
		this.scrollOffset = 0;
		this.syncTranscript();
		this.tui.requestRender();
	}

	// -----------------------------------------------------------------------
	// View A: Switcher (compact bottom-anchored active agent switcher)
	// -----------------------------------------------------------------------

	private resolveSwitcherRows(): SwitcherRowEntry[] {
		const live = this.host.liveJobs();
		const liveById = new Map(live.map((job) => [job.id, job]));

		// Keep pinned slots for still-live jobs; assign lowest free 1..9 to newly arrived live jobs.
		const usedSlots = new Set<number>();
		for (const [id, slot] of this.switcherPinMap.entries()) {
			if (liveById.has(id)) usedSlots.add(slot);
		}
		for (const job of live) {
			if (this.switcherPinMap.has(job.id)) continue;
			for (let s = 1; s <= 9; s++) {
				if (!usedSlots.has(s)) {
					this.switcherPinMap.set(job.id, s);
					usedSlots.add(s);
					break;
				}
			}
		}

		const jobEntries: SwitcherRowEntry[] = live.map((job) => ({
			kind: "job",
			slot: this.switcherPinMap.get(job.id) ?? 99,
			key: job.id,
			job,
		}));
		jobEntries.sort((a, b) => a.slot - b.slot);

		const rows: SwitcherRowEntry[] = [{ kind: "main", slot: 0, key: "main" }, ...jobEntries];
		if (!rows.some((r) => r.key === this.switcherSelectedKey)) {
			this.switcherSelectedKey = rows[1]?.key ?? "main";
		}
		return rows;
	}

	private handleSwitcherInput(data: string): void {
		if (isKeyRelease(data)) return;
		if (matchesKey(data, "escape") || data === "q" || data === "0") {
			this.close();
			return;
		}

		const rows = this.resolveSwitcherRows();
		const selectedIndex = Math.max(
			0,
			rows.findIndex((row) => row.key === this.switcherSelectedKey),
		);
		const selected = rows[selectedIndex];

		if (matchesKey(data, "alt+h") || data === "m") {
			this.enterPanel(selected?.job);
			return;
		}

		if (matchesKey(data, "up") || data === "k") {
			const next = rows[Math.max(0, selectedIndex - 1)];
			if (next) this.switcherSelectedKey = next.key;
			this.notice = "";
		} else if (matchesKey(data, "down") || data === "j") {
			const next = rows[Math.min(rows.length - 1, selectedIndex + 1)];
			if (next) this.switcherSelectedKey = next.key;
			this.notice = "";
		} else if (matchesKey(data, "enter")) {
			if (!selected || selected.kind === "main") {
				this.close();
			} else if (selected.job) {
				this.enterChat(selected.job);
			}
			return;
		} else if (DIGIT_KEY_RE.test(data)) {
			const digit = Number(data);
			const match = rows.find((row) => row.kind === "job" && row.slot === digit);
			if (match?.job) {
				this.enterChat(match.job);
				return;
			}
		} else if (data === "x" && selected?.job && !selected.job.ready) {
			this.host.requestStop(selected.job);
			this.notice = `Stop requested for ${displayAgentName(selected.job.entry)}.`;
		}

		this.tui.requestRender();
	}

	private handleSwitcherMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel") {
			const delta = event.wheelDelta ?? 0;
			if (delta !== 0) {
				const rows = this.resolveSwitcherRows();
				const selectedIndex = Math.max(
					0,
					rows.findIndex((row) => row.key === this.switcherSelectedKey),
				);
				const next = rows[Math.max(0, Math.min(rows.length - 1, selectedIndex + Math.sign(delta)))];
				if (next) this.switcherSelectedKey = next.key;
				this.tui.requestRender();
			}
			return { handled: true, focus: true };
		}
		if (event.type === "press" && event.button === "left") {
			return { handled: true, focus: true };
		}
		if (event.type === "click" && event.button === "left") {
			if (event.y >= this.listStartY && event.y < this.listEndY) {
				const clicked = this.switcherRows[event.y - this.listStartY];
				if (clicked) {
					if (clicked.kind === "main") this.close();
					else if (clicked.job) this.enterChat(clicked.job);
				}
				return { handled: true, focus: true };
			}
			if (event.y === this.footerY) {
				const hit = this.footerHits.find((item) => event.x >= item.startX && event.x < item.endX);
				if (hit) {
					hit.value();
					this.tui.requestRender();
				}
				return { handled: true, focus: true };
			}
			return { handled: true, focus: true };
		}
		return undefined;
	}

	private renderSwitcher(width: number): string[] {
		const rows = this.resolveSwitcherRows();
		this.switcherRows = rows;
		const { contentWidth, borderLine, frameRow } = createBoxFrame(this.theme, width);
		const frame = this.host.spinnerFrame();
		const now = Date.now();

		const activeCount = rows.length - 1;
		const header = `${this.theme.bold("Switch Agent")} ${this.theme.fg("dim", `· ${activeCount} active`)}`;
		const selected = rows.find((row) => row.key === this.switcherSelectedKey);

		const out: string[] = [];
		out.push(borderLine("╭", "╮"));
		out.push(frameRow(header));
		out.push(borderLine("├", "┤"));

		this.listStartY = out.length;
		for (const row of rows) {
			const isSelected = row.key === this.switcherSelectedKey;
			const pointer = isSelected ? this.theme.fg("accent", "› ") : "  ";
			if (row.kind === "main") {
				const label = isSelected ? this.theme.bold("Main") : this.theme.fg("text", "Main");
				const line = `${pointer}${this.theme.fg("dim", "0 ")}${this.theme.fg("accent", "◆")} ${label}  ${this.theme.fg("dim", "current session")}`;
				out.push(frameRow(line));
				continue;
			}
			const job = row.job;
			if (!job) continue;
			const { entry } = job;
			const details = entry.details;
			const slotStr = row.slot <= 9 ? `${row.slot} ` : "  ";
			const { icon, color: iconColor } = overlayStatusIndicator(entry, frame);
			const nameText = displayAgentName(entry);
			const name = isSelected ? this.theme.bold(nameText) : this.theme.fg("text", nameText);
			const rawProfile = entry.profile ?? details?.profile;
			const profilePart = rawProfile ? ` ${this.theme.fg("muted", `[${sanitizeInline(rawProfile)}]`)}` : "";
			const status = conciseStatus(entry);
			const activity = formatActivityPreview(entry);
			const activityPart = activity ? this.theme.fg("dim", ` · ${activity}`) : "";
			const left = `${pointer}${this.theme.fg("dim", slotStr)}${this.theme.fg(iconColor, icon)} ${name}${profilePart}  ${this.theme.fg(status.color, status.text)}${activityPart}`;
			const duration = formatDuration(details?.startedAt, now);
			const right = duration ? this.theme.fg("dim", duration) : "";
			out.push(frameRow(alignRight(left, right, contentWidth)));
		}
		this.listEndY = out.length;

		out.push(borderLine("├", "┤"));
		this.footerY = out.length;
		out.push(frameRow(this.renderSwitcherFooter(selected?.job, contentWidth)));
		out.push(borderLine("╰", "╯"));
		return out;
	}

	private renderSwitcherFooter(selectedJob: Job | undefined, contentWidth: number): string {
		this.footerHits = [];
		if (this.notice) {
			return truncateToWidth(this.theme.fg("accent", sanitizeInline(this.notice)), contentWidth);
		}
		const segments: Array<ClickableSegment<() => void>> = [
			{ label: "↑↓ Select" },
			{
				label: "Enter/1-9 Chat",
				value: selectedJob ? () => this.enterChat(selectedJob) : () => this.close(),
			},
			{ label: "0/Esc Main", value: () => this.close() },
		];
		if (selectedJob && !selectedJob.ready) {
			segments.push({
				label: "x Stop",
				value: () => {
					this.host.requestStop(selectedJob);
					this.notice = `Stop requested for ${displayAgentName(selectedJob.entry)}.`;
				},
			});
		}
		segments.push({ label: "Alt+H/m Panel", value: () => this.enterPanel(selectedJob) });
		return this.formatClickableFooter(segments, contentWidth);
	}

	// -----------------------------------------------------------------------
	// View B: Chat (live subagent conversation & direct steer editor)
	// -----------------------------------------------------------------------

	private resolveChatJob(): Job | undefined {
		const all = this.host.orderedJobs();
		return all.find((j) => j.id === this.chatJobId) ?? this.host.liveJobs()[0] ?? all[0];
	}

	private syncChatTranscript(job: Job, conv: LiveConversation): void {
		if (conv.loadingTranscript) return;
		const hasQueuedSteers = conv.pendingSteers.some((s) => s.status === "queued" && s.ackId);
		if (conv.loadedTranscript && job.ready && !hasQueuedSteers) return;

		conv.loadingTranscript = true;
		const requestedId = job.id;
		const needsMetricsBackfill =
			!job.entry.details?.metrics && Boolean(job.entry.details?.sessionFile) && !this.metricsCache.has(job.id);
		const metricsPromise = needsMetricsBackfill
			? readSessionMetrics(job.entry.details?.sessionFile)
			: Promise.resolve(undefined);
		const queuedSteers = conv.pendingSteers.filter((s) => s.status === "queued" && s.ackId);
		const ackPromises = queuedSteers.map((s) => readSteerAck(job.dir, s.ackId as string));

		void Promise.all([
			readTranscriptIfChanged(job.dir, conv.lastStat, conv.loadedTranscript),
			metricsPromise,
			Promise.all(ackPromises),
		])
			.then(([transcriptRes, loadedMetrics, acks]) => {
				if (needsMetricsBackfill) this.metricsCache.set(requestedId, loadedMetrics);
				let updated = needsMetricsBackfill || !conv.loadedTranscript;
				if (transcriptRes.changed) {
					conv.transcript = transcriptRes.lines ?? [];
					conv.lastStat = transcriptRes.stat;
					updated = true;
				}
				conv.loadedTranscript = true;
				for (let i = 0; i < queuedSteers.length; i++) {
					const steer = queuedSteers[i];
					const ack = acks[i];
					if (!steer || !ack || ack.state === "queued") continue;
					steer.status = ack.state;
					updated = true;
					if (ack.state === "delivered") {
						conv.statusLine = "Delivered";
						conv.statusColor = "success";
					} else if (ack.state === "undelivered") {
						steer.detail = ack.reason;
						conv.statusLine = ack.reason ? `Not delivered: ${ack.reason}` : "Not delivered";
						conv.statusColor = "error";
						if (!conv.editor.getText()) conv.editor.setText(steer.text);
					}
				}
				if (updated && this.view === "chat" && this.chatJobId === requestedId) {
					this.tui.requestRender();
				}
			})
			.finally(() => {
				conv.loadingTranscript = false;
			});
	}

	private async handleChatSubmit(jobId: string, rawText: string): Promise<void> {
		const job = this.host.orderedJobs().find((j) => j.id === jobId);
		if (!job) return;
		const conv = this.host.getConversation(job, this.tui, this.theme);
		const text = rawText.trim();
		if (!text) return;

		if (job.entry.approvedRepair) {
			conv.editor.setText(rawText);
			conv.statusLine = "Repair instructions are fixed. Stop the worker to change plans.";
			conv.statusColor = "warning";
			this.tui.requestRender();
			return;
		}
		if (job.entry.status === "blocked") {
			conv.editor.setText(rawText);
			conv.statusLine = "Waiting for terminal input — press c in Alt+H panel to copy attach command";
			conv.statusColor = "warning";
			this.tui.requestRender();
			return;
		}
		if (job.ready || isTerminal(job.entry.status)) {
			conv.editor.setText(rawText);
			conv.statusLine = "Agent finished — press Alt+H for panel";
			conv.statusColor = "warning";
			this.tui.requestRender();
			return;
		}
		if (job.entry.status !== "running") {
			conv.editor.setText(rawText);
			conv.statusLine = `Cannot steer while ${job.entry.status}`;
			conv.statusColor = "warning";
			this.tui.requestRender();
			return;
		}

		conv.editor.addToHistory(text);
		const pending: PendingSteer = { text, status: "sending", sentAt: Date.now() };
		conv.pendingSteers.push(pending);
		conv.statusLine = "Sending…";
		conv.statusColor = "accent";
		conv.following = true;
		this.tui.requestRender();

		try {
			const response = await this.host.steerJob(job, text);
			const parsed = parseSteerResult(response);
			pending.ackId = parsed.ackId;
			pending.status = parsed.state;
			pending.detail = parsed.detail;
			if (parsed.state === "delivered") {
				conv.statusLine = "Delivered";
				conv.statusColor = "success";
			} else if (parsed.state === "queued") {
				conv.statusLine = "Queued";
				conv.statusColor = "accent";
			} else {
				conv.statusLine = parsed.detail ? `Not delivered: ${parsed.detail}` : "Not delivered";
				conv.statusColor = "error";
				if (!conv.editor.getText()) conv.editor.setText(rawText);
			}
		} catch (error) {
			const msg = errorMessage(error);
			pending.status = "undelivered";
			pending.detail = msg;
			conv.statusLine = `Not delivered: ${msg}`;
			conv.statusColor = "error";
			if (!conv.editor.getText()) conv.editor.setText(rawText);
		}

		this.syncChatTranscript(job, conv);
		this.tui.requestRender();
	}

	private handleChatInput(data: string): void {
		const job = this.resolveChatJob();
		if (!job) {
			this.close();
			return;
		}
		const conv = this.host.getConversation(job, this.tui, this.theme);
		const editor = conv.editor;

		// Track bracketed paste so pasted escape sequences never switch views.
		if (data.includes(BRACKETED_PASTE_START)) {
			const startIdx = data.indexOf(BRACKETED_PASTE_START);
			if (data.indexOf(BRACKETED_PASTE_END, startIdx + BRACKETED_PASTE_START.length) === -1) {
				conv.inputState = "paste";
			} else {
				conv.inputState = undefined;
			}
			editor.handleInput(data);
			this.tui.requestRender();
			return;
		}
		if (conv.inputState === "paste") {
			if (data.includes(BRACKETED_PASTE_END)) conv.inputState = undefined;
			editor.handleInput(data);
			this.tui.requestRender();
			return;
		}

		const kb = getKeybindings();
		if (conv.inputState === "jump") {
			if (!isKeyRelease(data) && !isKeyRepeat(data)) conv.inputState = undefined;
			editor.handleInput(data);
			this.tui.requestRender();
			return;
		}
		if (kb.matches(data, "tui.editor.jumpForward") || kb.matches(data, "tui.editor.jumpBackward")) {
			conv.inputState = "jump";
			editor.handleInput(data);
			this.tui.requestRender();
			return;
		}

		if (editor.isShowingAutocomplete()) {
			editor.handleInput(data);
			this.tui.requestRender();
			return;
		}

		if (!isKeyRelease(data)) {
			if (matchesKey(data, "alt+h")) {
				this.enterPanel(job);
				return;
			}
			if (matchesKey(data, "escape")) {
				this.close();
				return;
			}
			if (matchesKey(data, "down") && !isKeyRepeat(data) && editor.getText() === "") {
				this.enterSwitcher(job);
				return;
			}
			if (matchesKey(data, "pageUp")) {
				conv.following = false;
				conv.scrollOffset = Math.max(0, conv.scrollOffset - DETAIL_PAGE_SCROLL_LINES);
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "pageDown")) {
				conv.scrollOffset = Math.min(this.chatMaxScroll, conv.scrollOffset + DETAIL_PAGE_SCROLL_LINES);
				if (conv.scrollOffset >= this.chatMaxScroll) conv.following = true;
				this.tui.requestRender();
				return;
			}
		}

		editor.handleInput(data);
		this.tui.requestRender();
	}

	private handleChatMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const job = this.resolveChatJob();
		if (!job) return undefined;
		const conv = this.host.getConversation(job, this.tui, this.theme);

		if (event.type === "wheel") {
			const delta = event.wheelDelta ?? 0;
			if (delta !== 0 && event.y >= this.chatTranscriptStartY && event.y < this.chatTranscriptEndY) {
				conv.scrollOffset = Math.max(0, Math.min(this.chatMaxScroll, conv.scrollOffset + delta));
				conv.following = conv.scrollOffset >= this.chatMaxScroll;
				this.tui.requestRender();
			}
			return { handled: true, focus: true };
		}

		if (event.y >= this.chatEditorStartY && event.y < this.chatEditorEndY) {
			const editorEvent: TuiMouseEvent = {
				...event,
				x: event.x - this.chatEditorOffsetX,
				y: event.y - this.chatEditorStartY,
				width: this.chatEditorWidth,
				height: this.chatEditorEndY - this.chatEditorStartY,
			};
			const result = conv.editor.handleMouse(editorEvent);
			this.tui.requestRender();
			if (result) return { ...result, focus: true };
			if (event.type === "click" && event.button === "left") return { handled: true, focus: true };
			return undefined;
		}

		if (event.type === "press" && event.button === "left") {
			return { handled: true, focus: true };
		}

		if (event.type === "click" && event.button === "left") {
			if (event.y === this.chatStripY) {
				const hit = this.chatStripHits.find((item) => event.x >= item.startX && event.x < item.endX);
				if (hit) {
					if (hit.value === "main") {
						this.close();
					} else {
						const targetJob = this.host.orderedJobs().find((j) => j.id === hit.value);
						if (targetJob) this.enterChat(targetJob);
					}
				}
				return { handled: true, focus: true };
			}
			return { handled: true, focus: true };
		}

		return undefined;
	}

	private renderChat(width: number): string[] {
		const job = this.resolveChatJob();
		if (!job) return this.renderPanel(width);
		const conv = this.host.getConversation(job, this.tui, this.theme);
		conv.editor.focused = this._focused;

		const { contentWidth, borderLine, frameRow } = createBoxFrame(this.theme, width);
		const borderV = this.theme.fg("border", "│");
		const frame = this.host.spinnerFrame();
		const { entry } = job;
		const details = entry.details;
		const name = displayAgentName(entry);
		const now = Date.now();

		// 1. Header bar
		const profile = entry.profile ?? details?.profile;
		const profilePart = profile ? ` ${this.theme.fg("muted", `[${sanitizeInline(profile)}]`)}` : "";
		const { icon, color: iconColor } = overlayStatusIndicator(entry, frame);
		const status = conciseStatus(entry);
		const duration = formatDuration(details?.startedAt, job.ready ? details?.finishedAt : now);
		const durationPart = duration ? ` ${this.theme.fg("dim", `· ${duration}`)}` : "";
		const headerLeft = `${this.theme.fg("muted", "Main / ")}${this.theme.bold(name)}${profilePart} ${this.theme.fg(iconColor, icon)} ${this.theme.fg(status.color, status.text)}${durationPart}`;

		const metrics = details?.metrics ?? this.metricsCache.get(job.id);
		const modelText = formatChoice(currentChoice(entry));
		const usageText = formatUsage(details?.usage);
		const metricParts: string[] = [];
		if (modelText) metricParts.push(sanitizeInline(modelText));
		if (metrics) {
			metricParts.push(`Compactions:${metrics.compactions}`);
			if (metrics.contextTokens !== undefined) {
				const ctxPct = metrics.contextPercent !== undefined ? `(${metrics.contextPercent}%)` : "";
				metricParts.push(`Ctx:${formatCompactTokens(metrics.contextTokens)}${ctxPct}`);
			}
		}
		if (usageText) metricParts.push(`Tokens:${usageText}`);
		const hintRight = this.theme.fg("dim", "Alt+H Panel · Esc Main");
		const fullRight =
			metricParts.length > 0
				? `${this.theme.fg("muted", metricParts.join(" · "))} ${this.theme.fg("dim", "·")} ${hintRight}`
				: hintRight;
		const headerRight = visibleWidth(headerLeft) + visibleWidth(fullRight) + 2 <= contentWidth ? fullRight : hintRight;
		const headerLine = alignRight(headerLeft, headerRight, contentWidth);

		// 2. Editor lines with "<agent-name> › " prefix
		const maxPrefixNameWidth = Math.max(4, Math.floor(contentWidth * 0.3) - 3);
		const clippedPrefixName = truncateToWidth(name, maxPrefixNameWidth);
		const prefixPlain = `${clippedPrefixName} › `;
		const prefixWidth = visibleWidth(prefixPlain);
		const prefixStyled = `${this.theme.fg("accent", this.theme.bold(clippedPrefixName))} ${this.theme.fg("accent", "› ")}`;
		const prefixPad = " ".repeat(prefixWidth);
		const editorWidth = Math.max(10, contentWidth - prefixWidth);
		const editorLines = conv.editor.render(editorWidth);

		// 3. Transcript height fills remaining terminal rows cleanly
		const totalCap = Math.max(14, (this.tui.terminal.rows || 28) - 2);
		// Fixed chrome: top(1) + header(1) + sep(1) + sep(1) + strip(1) + status(1) + editorLines + bottom(1)
		const fixedChrome = 7 + editorLines.length;
		const transcriptCap = Math.max(4, totalCap - fixedChrome);

		const allLines = formatChatTranscriptLines(job, conv, this.theme, contentWidth);
		const maxScroll = Math.max(0, allLines.length - transcriptCap);
		this.chatMaxScroll = maxScroll;
		if (conv.following) {
			conv.scrollOffset = maxScroll;
		} else {
			conv.scrollOffset = Math.max(0, Math.min(conv.scrollOffset, maxScroll));
		}
		const visibleTranscript = allLines.slice(conv.scrollOffset, conv.scrollOffset + transcriptCap);
		while (visibleTranscript.length < Math.min(transcriptCap, 4)) visibleTranscript.push("");

		// 4. Compact active-agent switcher strip
		const stripLine = this.renderChatSwitcherStrip(job, frame, contentWidth);

		// 5. Status / hint bar above editor
		const statusBar = conv.statusLine
			? truncateToWidth(this.theme.fg(conv.statusColor, sanitizeInline(conv.statusLine)), contentWidth)
			: truncateToWidth(
					this.theme.fg("dim", "Enter Send · ↓ Empty to switch · PgUp/Dn Scroll · Alt+H Panel · Esc Main"),
					contentWidth,
				);

		const out: string[] = [];
		out.push(borderLine("╭", "╮"));
		out.push(frameRow(headerLine));
		out.push(borderLine("├", "┤"));

		this.chatTranscriptStartY = out.length;
		for (const row of visibleTranscript) out.push(frameRow(row));
		this.chatTranscriptEndY = out.length;

		out.push(borderLine("├", "┤"));
		this.chatStripY = out.length;
		out.push(frameRow(stripLine));
		out.push(frameRow(statusBar));

		this.chatEditorStartY = out.length;
		this.chatEditorOffsetX = 2 + prefixWidth;
		this.chatEditorWidth = editorWidth;
		for (let i = 0; i < editorLines.length; i++) {
			const edLine = editorLines[i] ?? "";
			const lead = i === 1 ? prefixStyled : prefixPad;
			const combined = `${lead}${edLine}`;
			const pad = Math.max(0, contentWidth - visibleWidth(combined));
			out.push(`${borderV} ${combined}${" ".repeat(pad)} ${borderV}`);
		}
		this.chatEditorEndY = out.length;
		out.push(borderLine("╰", "╯"));
		return out;
	}

	private renderChatSwitcherStrip(currentJob: Job, spinnerFrame: number, contentWidth: number): string {
		this.chatStripHits = [];
		const live = this.host.liveJobs();
		const shown: Job[] = [];
		if (live.some((j) => j.id === currentJob.id)) {
			for (const j of live) {
				if (shown.length < 3) shown.push(j);
			}
			if (!shown.some((j) => j.id === currentJob.id)) {
				shown[shown.length - 1] = currentJob;
			}
		} else {
			shown.push(currentJob);
			for (const j of live) {
				if (shown.length < 3) shown.push(j);
			}
		}

		const items: Array<ClickableSegment<"main" | string>> = [
			{ label: "Main", styled: this.theme.fg("muted", "Main"), value: "main" },
		];
		for (const item of shown) {
			const itemName = displayAgentName(item.entry);
			if (item.id === currentJob.id) {
				const label = `› ${itemName}`;
				items.push({
					label,
					styled: this.theme.fg("accent", this.theme.bold(label)),
					value: item.id,
				});
			} else {
				const { icon, color } = overlayStatusIndicator(item.entry, spinnerFrame);
				const label = `${icon} ${itemName}`;
				items.push({
					label,
					styled: `${this.theme.fg(color, icon)} ${this.theme.fg("muted", itemName)}`,
					value: item.id,
				});
			}
		}

		const strip = layoutClickableSegments(items, contentWidth, {
			separator: "  ·  ",
			styledSeparator: this.theme.fg("dim", "  ·  "),
		});
		this.chatStripHits = strip.hits;
		return strip.text;
	}

	// -----------------------------------------------------------------------
	// View C: Panel (full Herald Agents inspection & worktree panel)
	// -----------------------------------------------------------------------

	private switchPanel(runId?: string): void {
		this.footerHits = [];
		this.tabHits = [];
		this.listEndY = 0;
		this.panelSwitch = undefined;
		if (this.work) {
			this.work.desk?.dispose();
			this.work = undefined;
			if (runId) {
				this.selectedId = runId;
				this.scrollOffset = 0;
				this.notice = "";
			}
			this.syncTranscript();
		} else {
			this.work = {};
		}
		this.tui.requestRender();
	}

	private workSelection() {
		const groups = this.host.workGroups();
		const index = Math.max(
			0,
			groups.findIndex((group) => group.key === this.work?.key),
		);
		const group = groups[index];
		if (this.work) this.work.key = group?.key;
		return { groups, index, group };
	}

	private handlePanelInput(data: string): void {
		if (this.dispatchDraft !== undefined) {
			this.handleDispatchDraftInput(data);
			return;
		}
		if (this.replyDraft !== undefined) {
			this.handleReplyDraftInput(data);
			return;
		}
		if (this.steerDraft !== undefined) {
			this.handleSteerDraftInput(data);
			return;
		}
		if (isKeyRelease(data)) return;
		if (this.work?.desk) {
			if (data === "r" && !isKeyRepeat(data)) this.work.desk.refresh();
			else if (data === "q" || matchesKey(data, "alt+h")) this.close();
			else this.work.desk.screen.handleInput(data);
			return;
		}
		if (data === "w" || (this.work && matchesKey(data, "escape"))) {
			this.switchPanel();
			return;
		}
		if (matchesKey(data, "escape") || matchesKey(data, "alt+h") || data === "q") {
			this.close();
			return;
		}
		if (this.work) {
			const { groups, index, group } = this.workSelection();
			if (!group) return;
			if (matchesKey(data, "enter") && group.key.startsWith("work:") && group.focus.workId) {
				if (isKeyRepeat(data)) return;
				const work = this.work;
				work.desk = this.host.openWork(
					group.focus.workId,
					() => {
						work.desk?.dispose();
						work.desk = undefined;
						this.tui.requestRender();
					},
					(id) => this.switchPanel(id ?? group.focus.runId),
				);
				this.tui.requestRender();
				return;
			}
			if ((matchesKey(data, "enter") || matchesKey(data, "tab")) && group.focus.runId) {
				this.switchPanel(group.focus.runId);
				return;
			}
			let target = index;
			if (matchesKey(data, "up") || data === "k") target--;
			else if (matchesKey(data, "down") || data === "j") target++;
			else if (DIGIT_KEY_RE.test(data)) target = Number(data) - 1;
			this.work.key = groups[Math.max(0, Math.min(groups.length - 1, target))]?.key;
			this.tui.requestRender();
			return;
		}

		const { list, job } = this.resolveSelection();
		const selectedIndex = list.findIndex((item) => item.id === this.selectedId);

		if (matchesKey(data, "enter") && job && !job.ready) {
			this.enterChat(job);
			return;
		}
		if (matchesKey(data, "up") || data === "k") {
			this.selectByIndex(list, selectedIndex - 1);
		} else if (matchesKey(data, "down") || data === "j") {
			this.selectByIndex(list, selectedIndex + 1);
		} else if (DIGIT_KEY_RE.test(data)) {
			this.selectByIndex(list, Number(data) - 1);
		} else if (matchesKey(data, "pageUp")) {
			this.scrollOffset = Math.max(0, this.scrollOffset - DETAIL_PAGE_SCROLL_LINES);
		} else if (matchesKey(data, "pageDown")) {
			this.scrollOffset += DETAIL_PAGE_SCROLL_LINES;
		} else if (data === "t" && job) {
			this.toggleDetailTab(job);
		} else if (data === "c" && job) {
			void this.copyJobReference(job);
		} else if (data === "n") {
			this.openDispatchDraft();
		} else if (data === "g" || data === ",") {
			this.enterConfig("session", true);
			return;
		} else if (data === "r" && job && this.canReplyJob(job)) {
			this.openReplyDraft(job, "reply");
		} else if (data === "R" && job && this.canDenyJob(job)) {
			this.openReplyDraft(job, "reject");
		} else if (data === "s" && job) {
			if (job.entry.approvedRepair) this.notice = "Fixed repair. Press x to stop.";
			else if (job.entry.status !== "running") this.notice = `Cannot steer: ${job.entry.status}.`;
			else this.steerDraft = "";
		} else if (data === "x" && job && !job.ready) {
			this.host.requestStop(job);
			this.notice = `Stop requested for ${displayAgentName(job.entry)}.`;
		} else if (data === "d" && job && this.canOpenWorktreeDiff(job)) {
			void this.runOpenDiff(job);
		} else if (data === "a" && job && this.canApplyOrDiscardWorktree(job)) {
			void this.runWorkspaceAction(job, "apply");
		} else if (
			data === "A" &&
			job?.entry.details?.worktree?.state === "ready" &&
			this.host.siblingReadyCount(job) > 0
		) {
			void this.runWorkspaceAction(job, "apply-clean");
		} else if (data === "D" && job && this.canApplyOrDiscardWorktree(job)) {
			void this.runWorkspaceAction(job, "discard");
		} else if (
			data === "C" &&
			job?.entry.details?.worktree?.state === "applied" &&
			this.host.siblingReadyCount(job) > 0
		) {
			void this.runWorkspaceAction(job, "discard-siblings");
		}

		this.tui.requestRender();
	}

	private handlePanelMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.work?.desk) return this.work.desk.screen.handleMouse(event);
		if (this.work && event.type === "wheel") {
			if (event.wheelDelta) this.handlePanelInput(event.wheelDelta > 0 ? "j" : "k");
			return { handled: true, focus: true };
		}
		if (event.type === "wheel") {
			const delta = event.wheelDelta ?? 0;
			if (delta !== 0) {
				if (event.y >= this.listStartY && event.y < this.listEndY) {
					const { list } = this.resolveSelection();
					const selectedIndex = list.findIndex((item) => item.id === this.selectedId);
					this.selectByIndex(list, selectedIndex + Math.sign(delta));
				} else {
					this.scrollOffset = Math.max(0, Math.min(this.lastMaxScroll, this.scrollOffset + delta));
				}
				this.tui.requestRender();
			}
			return { handled: true, focus: true };
		}

		if (event.type === "press" && event.button === "left") {
			return { handled: true, focus: true };
		}

		if (event.type === "click" && event.button === "left") {
			if (event.y === 1 && this.panelSwitch && event.x >= this.panelSwitch.startX && event.x < this.panelSwitch.endX) {
				this.panelSwitch.value();
				return { handled: true, focus: true };
			}
			if (event.y >= this.listStartY && event.y < this.listEndY) {
				const target = this.listRowTargets[event.y - this.listStartY];
				if (this.work && typeof target === "string") this.work.key = target;
				else if (!this.work && typeof target === "number") this.selectByIndex(this.resolveSelection().list, target);
				this.tui.requestRender();
				return { handled: true, focus: true };
			}

			if (event.y === this.tabBarY) {
				const hit = this.tabHits.find((item) => event.x >= item.startX && event.x < item.endX);
				if (hit) {
					this.detailTab = hit.value;
					this.scrollOffset = 0;
					this.tui.requestRender();
				}
				return { handled: true, focus: true };
			}

			if (event.y === this.footerY) {
				const hit = this.footerHits.find((item) => event.x >= item.startX && event.x < item.endX);
				if (hit) {
					hit.value();
					this.tui.requestRender();
				}
				return { handled: true, focus: true };
			}

			return { handled: true, focus: true };
		}

		return undefined;
	}

	private renderWorkPanel(maxRows: number, contentWidth: number) {
		const { groups, index, group } = this.workSelection();
		const count = group && contentWidth >= 32 ? this.theme.fg("dim", ` · ${index + 1}/${groups.length}`) : "";
		const title = this.theme.bold("Herald Groups") + count;
		const availableRows = maxRows - 8;
		const cap = Math.min(availableRows - 3, Math.floor(maxRows * 0.34));
		const start = Math.max(0, Math.min(index - Math.floor(cap / 2), groups.length - cap));
		const slice = groups.slice(start, start + cap);
		const rowTargets = slice.map((item) => item.key);
		const listRows = slice.map((item, offset) => {
			const selected = item === group;
			const pointer = selected ? this.theme.fg("accent", "› ") : "  ";
			const hotkey = start + offset < 9 ? `${start + offset + 1} ` : "  ";
			const label = sanitizeInline(item.goal ?? item.groupId);
			const left = `${pointer}${this.theme.fg("dim", hotkey)}${selected ? this.theme.bold(label) : label}`;
			const state = truncateToWidth(
				sanitizeInline(`${item.view.status} · ${item.view.topology}`),
				Math.floor(contentWidth / 2),
			);
			return alignRight(left, this.theme.fg(selected ? "accent" : "muted", state), contentWidth);
		});
		const headerRows: string[] = [];
		const bodyRows: string[] = [];
		let tabBarLine = "";
		if (group) {
			const hint = group.goal
				? `Group ${group.groupId} · ${group.entries.length} ${group.entries.length === 1 ? "agent" : "agents"} · ${group.view.recommendedAction} · Enter to open desk`
				: `Group ${group.groupId} · ${group.view.summary} · Enter to open desk`;
			headerRows.push(...wrapTextWithAnsi(hint, contentWidth).slice(0, 2));
			const recent = group.entries.slice(-(availableRows - listRows.length - headerRows.length));
			const history = contentWidth < 36 ? "Group runs" : `Group runs · ${recent.length}/${group.entries.length}`;
			const focus = group.focus.runId ? `Tab: ${displayAgentName(group.focus)}` : "";
			tabBarLine = this.theme.fg("dim", alignRight(history, focus, contentWidth));
			for (const run of recent) {
				const color = run.runId === group.focus.runId ? "accent" : "text";
				bodyRows.push(this.theme.fg(color, formatWorkRun(run, contentWidth)));
			}
		} else {
			listRows.push(this.theme.fg("dim", "No work on this branch."));
		}
		this.footerHits = [];
		const segments: Array<ClickableSegment<() => void>> = [{ label: "Esc Agents", value: () => this.switchPanel() }];
		if (group?.focus.runId) {
			if (group.key.startsWith("work:"))
				segments.unshift({ label: "Tab Agent", value: () => this.handlePanelInput("\t") });
			segments.unshift({
				label: group.key.startsWith("work:") ? "Enter Inspect" : "Enter Agent",
				value: () => this.handlePanelInput("\r"),
			});
		}
		const footerLine = this.formatClickableFooter(
			group ? [...segments, { label: "↑↓/1-9 Select" }] : segments,
			contentWidth,
		);
		return { title, listRows, rowTargets, headerRows, tabBarLine, bodyRows, footerLine };
	}

	private renderAgentsPanel(maxRows: number, contentWidth: number) {
		const { list, job } = this.resolveSelection();
		const bucketCounts: Record<InboxBucket, number> = {
			"needs-input": 0,
			working: 0,
			ready: 0,
			settled: 0,
		};
		for (const item of list) {
			bucketCounts[classifyInboxBucket(item, this.host.isLatestForAgent(item))]++;
		}
		const inboxBadges: string[] = [];
		if (bucketCounts["needs-input"] > 0) {
			inboxBadges.push(this.theme.fg("warning", `${bucketCounts["needs-input"]} Needs input`));
		}
		if (bucketCounts.working > 0) {
			inboxBadges.push(this.theme.fg("accent", `${bucketCounts.working} Working`));
		}
		if (bucketCounts.ready > 0) {
			inboxBadges.push(this.theme.fg("success", `${bucketCounts.ready} Ready`));
		}
		const badgeSuffix =
			inboxBadges.length > 0 ? ` ${this.theme.fg("dim", "·")} ${inboxBadges.join(this.theme.fg("dim", " · "))}` : "";
		const title = `${this.theme.bold("Herald Agents")} ${this.theme.fg("dim", `· mode:${this.host.mode()} · ${list.length} run(s)`)}${badgeSuffix}`;
		const { rows: listRows, rowTargets } = this.renderJobList(list, maxRows, contentWidth);
		const metrics = job ? (job.entry.details?.metrics ?? this.metricsCache.get(job.id)) : undefined;
		const headerRows = job
			? formatDetailHeaderLines(job, metrics, this.host.spinnerFrame(), this.theme, contentWidth)
			: [];
		const reason = job?.entry.status === "queued" ? this.host.queueReason(job) : undefined;
		if (reason) headerRows.push(truncateToWidth(this.theme.fg("dim", sanitizeInline(reason)), contentWidth));
		const bodyCap = Math.max(4, maxRows - listRows.length - headerRows.length - 6);
		const { tabBarLine, bodyRows } = this.renderDetailBody(job, contentWidth, bodyCap);
		const footerLine = this.renderFooter(job, contentWidth);
		return { title, listRows, rowTargets, headerRows, tabBarLine, bodyRows, footerLine };
	}

	private renderPanel(width: number): string[] {
		const { contentWidth, borderLine, frameRow } = createBoxFrame(this.theme, width);
		const maxRows = Math.max(12, Math.floor((this.tui.terminal.rows || 28) * 0.78));
		const { title, listRows, rowTargets, headerRows, tabBarLine, bodyRows, footerLine } = this.work
			? this.renderWorkPanel(maxRows, contentWidth)
			: this.renderAgentsPanel(maxRows, contentWidth);
		const shortcut = this.work ? "w Agents" : "w Work";
		const drafting = this.dispatchDraft || this.replyDraft || this.steerDraft !== undefined;
		this.panelSwitch =
			drafting || contentWidth < shortcut.length
				? undefined
				: {
						startX: width - 2 - shortcut.length,
						endX: width - 2,
						value: () => this.switchPanel(),
					};

		const out: string[] = [];
		out.push(borderLine("╭", "╮"));
		out.push(frameRow(this.panelSwitch ? alignRight(title, this.theme.fg("accent", shortcut), contentWidth) : title));
		out.push(borderLine("├", "┤"));

		this.listStartY = out.length;
		this.listRowTargets = rowTargets;
		for (const row of listRows) out.push(frameRow(row));
		this.listEndY = this.listStartY + rowTargets.length;

		out.push(borderLine("├", "┤"));
		for (const row of headerRows) out.push(frameRow(row));

		this.tabBarY = out.length;
		out.push(frameRow(tabBarLine));
		for (const row of bodyRows) out.push(frameRow(row));

		out.push(borderLine("├", "┤"));
		this.footerY = out.length;
		out.push(frameRow(footerLine));
		out.push(borderLine("╰", "╯"));

		return out;
	}

	private resolveSelection(): { list: Job[]; job: Job | undefined } {
		const list = this.host.orderedJobs();
		const job = list.find((item) => item.id === this.selectedId) ?? list[0];
		this.selectedId = job?.id;
		if (job?.ready) this.host.markSeen(job.id);
		return { list, job };
	}

	private selectByIndex(list: Job[], targetIndex: number): void {
		const clamped = Math.max(0, Math.min(list.length - 1, targetIndex));
		const match = list[clamped];
		if (!match) return;
		this.selectedId = match.id;
		this.scrollOffset = 0;
		this.syncTranscript();
	}

	private effectiveTab(job: Job): "summary" | "transcript" {
		if (!isTerminal(job.entry.status) && !job.entry.details?.handback) {
			return "transcript";
		}
		return this.detailTab;
	}

	private toggleDetailTab(job: Job): void {
		if (!isTerminal(job.entry.status) && !job.entry.details?.handback) return;
		this.detailTab = this.detailTab === "summary" ? "transcript" : "summary";
		this.scrollOffset = 0;
	}

	private async copyJobReference(job: Job): Promise<void> {
		const isLive = !isTerminal(job.entry.status);
		const text =
			isLive && job.entry.details?.attachCommand
				? job.entry.details.attachCommand
				: (job.entry.details?.worktree?.patchPath ?? job.dir);
		const label =
			isLive && job.entry.details?.attachCommand
				? "attach command"
				: job.entry.details?.worktree?.patchPath
					? "patch path"
					: "run directory";
		try {
			await copyToClipboard(text);
			this.notice = `Copied ${label}.`;
		} catch (error) {
			this.notice = `Copy failed: ${errorMessage(error)}`;
		}
		this.tui.requestRender();
	}

	private syncTranscript(): void {
		if (this.work) return;
		const { job } = this.resolveSelection();
		if (!job || this.loadingTranscript || (this.loadedTranscriptFor === job.id && job.ready)) return;

		this.loadingTranscript = true;
		const requestedId = job.id;
		const needsMetricsBackfill =
			!job.entry.details?.metrics && Boolean(job.entry.details?.sessionFile) && !this.metricsCache.has(job.id);
		const metricsPromise = needsMetricsBackfill
			? readSessionMetrics(job.entry.details?.sessionFile)
			: Promise.resolve(undefined);

		const cached = this.transcriptCache.get(requestedId);
		void Promise.all([readTranscriptIfChanged(job.dir, cached?.lastStat, cached !== undefined), metricsPromise])
			.then(([transcriptRes, loadedMetrics]) => {
				if (needsMetricsBackfill) this.metricsCache.set(requestedId, loadedMetrics);
				const lines = transcriptRes.changed ? (transcriptRes.lines ?? []) : (cached?.lines ?? []);
				if (transcriptRes.changed) {
					this.transcriptCache.set(requestedId, { lines, lastStat: transcriptRes.stat });
				}
				if (this.selectedId !== requestedId) return;
				const switchedJob = this.loadedTranscriptFor !== requestedId;
				this.transcript = lines;
				this.loadedTranscriptFor = requestedId;
				if (transcriptRes.changed || switchedJob || needsMetricsBackfill) {
					this.tui.requestRender();
				}
			})
			.finally(() => {
				this.loadingTranscript = false;
			});
	}

	private handleSteerDraftInput(data: string): void {
		if (matchesKey(data, "escape")) {
			this.steerDraft = undefined;
		} else if (matchesKey(data, "enter")) {
			void this.submitSteer();
			return;
		} else if (matchesKey(data, "backspace")) {
			this.steerDraft = this.steerDraft?.slice(0, -1) ?? "";
		} else if (data.length >= 1 && !data.startsWith("\x1b") && !CONTROL_CHAR_RE.test(data)) {
			this.steerDraft = (this.steerDraft ?? "") + data;
		}
		this.tui.requestRender();
	}

	private async submitSteer(): Promise<void> {
		const text = this.steerDraft?.trim() ?? "";
		const { job } = this.resolveSelection();
		this.steerDraft = undefined;

		if (!job || !text) {
			this.tui.requestRender();
			return;
		}

		this.notice = `Steering ${displayAgentName(job.entry)}…`;
		this.tui.requestRender();
		this.notice = await this.host.steerJob(job, text).catch(errorMessage);
		this.syncTranscript();
		this.tui.requestRender();
	}

	private canReplyJob(job?: Job): boolean {
		if (!job || job.entry.approvedRepair) return false;
		return (!job.ready && job.entry.status === "blocked") || this.host.canResumeJob(job);
	}

	private canDenyJob(job?: Job): boolean {
		return this.canReplyJob(job);
	}

	private openDispatchDraft(): void {
		this.notice = "";
		this.dispatchDraft = { text: "", profileIndex: 0, worktree: false, fork: false };
	}

	private openReplyDraft(job: Job, mode: "reply" | "reject"): void {
		this.notice = "";
		const options = mode === "reply" && job.ready ? (job.entry.details?.handback?.attention?.options ?? []) : [];
		this.replyDraft = { mode, text: "", optionIndex: 0, options };
	}

	private handleDispatchDraftInput(data: string): void {
		const draft = this.dispatchDraft;
		if (!draft) return;
		if (isKeyRelease(data)) return;
		if (matchesKey(data, "escape")) {
			this.dispatchDraft = undefined;
		} else if (matchesKey(data, "enter")) {
			void this.submitDispatchDraft();
			return;
		} else if (matchesKey(data, "tab")) {
			const count = this.host.profiles().length + 1;
			draft.profileIndex = (draft.profileIndex + 1) % count;
		} else if (matchesKey(data, "ctrl+w")) {
			draft.worktree = !draft.worktree;
		} else if (matchesKey(data, "ctrl+f")) {
			if (this.host.canForkParent()) draft.fork = !draft.fork;
		} else if (matchesKey(data, "backspace")) {
			draft.text = draft.text.slice(0, -1);
		} else {
			const cleaned = sanitizeDraftInput(data);
			if (cleaned) draft.text += cleaned;
		}
		this.tui.requestRender();
	}

	private async submitDispatchDraft(): Promise<void> {
		const draft = this.dispatchDraft;
		this.dispatchDraft = undefined;
		if (!draft?.text.trim()) {
			this.tui.requestRender();
			return;
		}
		const profiles = this.host.profiles();
		const profile = draft.profileIndex > 0 ? profiles[draft.profileIndex - 1] : undefined;
		this.notice = "Dispatching background worker…";
		this.tui.requestRender();
		const res = await this.host
			.dispatchBackground({
				task: draft.text.trim(),
				...(profile ? { profile } : {}),
				...(draft.worktree ? { workspace: "worktree" as const } : {}),
				...(draft.fork ? { fork: true } : {}),
			})
			.catch((err) => ({ message: errorMessage(err), job: undefined }));
		if (res.job) {
			this.selectedId = res.job.id;
			this.scrollOffset = 0;
			this.syncTranscript();
		}
		this.notice = res.message;
		this.tui.requestRender();
	}

	private handleReplyDraftInput(data: string): void {
		const draft = this.replyDraft;
		if (!draft) return;
		if (isKeyRelease(data)) return;
		const hasOptions = draft.mode === "reply" && draft.options.length > 0;
		const totalSlots = draft.options.length + 1; // last slot is custom input
		if (matchesKey(data, "escape")) {
			this.replyDraft = undefined;
		} else if (matchesKey(data, "enter")) {
			void this.submitReplyDraft();
			return;
		} else if (hasOptions && draft.text === "" && (matchesKey(data, "tab") || matchesKey(data, "down"))) {
			draft.optionIndex = (draft.optionIndex + 1) % totalSlots;
		} else if (hasOptions && draft.text === "" && matchesKey(data, "up")) {
			draft.optionIndex = (draft.optionIndex - 1 + totalSlots) % totalSlots;
		} else if (hasOptions && draft.text === "" && draft.optionIndex < draft.options.length && /^[1-6]$/.test(data)) {
			const idx = Number(data) - 1;
			if (idx >= 0 && idx < draft.options.length) {
				draft.optionIndex = idx;
				void this.submitReplyDraft();
				return;
			}
		} else if (matchesKey(data, "backspace")) {
			draft.text = draft.text.slice(0, -1);
		} else {
			const cleaned = sanitizeDraftInput(data);
			if (cleaned) {
				if (hasOptions) draft.optionIndex = draft.options.length;
				draft.text += cleaned;
			}
		}
		this.tui.requestRender();
	}

	private async submitReplyDraft(): Promise<void> {
		const draft = this.replyDraft;
		const { job } = this.resolveSelection();
		this.replyDraft = undefined;
		if (!draft || !job) {
			this.tui.requestRender();
			return;
		}
		const chosen =
			draft.mode === "reply" && draft.text === "" && draft.optionIndex < draft.options.length
				? (draft.options[draft.optionIndex] ?? "")
				: draft.text.trim();
		const isLiveBlocked = !job.ready && job.entry.status === "blocked";
		if (!chosen && !(draft.mode === "reject" && isLiveBlocked)) {
			this.tui.requestRender();
			return;
		}
		this.notice = `${draft.mode === "reject" ? "Sending rejection" : "Sending reply"} to ${displayAgentName(job.entry)}…`;
		this.tui.requestRender();
		const res = await this.host
			.resolveInput(job, chosen, { reject: draft.mode === "reject" })
			.catch((err) => ({ message: errorMessage(err), resumedJob: undefined }));
		if (res.resumedJob) {
			this.selectedId = res.resumedJob.id;
			this.scrollOffset = 0;
			this.syncTranscript();
		}
		this.notice = res.message;
		this.tui.requestRender();
	}

	private canApplyOrDiscardWorktree(job?: Job): boolean {
		const state = job?.entry.details?.worktree?.state;
		return state === "ready" || (job?.entry.handoff === true && state === "active");
	}

	private canOpenWorktreeDiff(job?: Job): boolean {
		const state = job?.entry.details?.worktree?.state;
		return state === "ready" || state === "applied" || (job?.entry.handoff === true && state === "active");
	}

	private async runOpenDiff(job: Job): Promise<void> {
		this.notice = `Opening diff for ${displayAgentName(job.entry)}…`;
		this.tui.requestRender();
		const res = await this.host.openDiff(job).catch((err) => ({ opened: false, summary: errorMessage(err) }));
		this.notice = res.summary;
		this.tui.requestRender();
	}

	private async runWorkspaceAction(
		job: Job,
		action: "apply" | "apply-clean" | "discard" | "discard-siblings",
	): Promise<void> {
		const verb =
			action === "apply"
				? "Applying workspace"
				: action === "apply-clean"
					? "Applying winner & cleaning siblings"
					: action === "discard-siblings"
						? "Discarding sibling workspaces"
						: "Discarding workspace";
		this.notice = `${verb} for ${displayAgentName(job.entry)}…`;
		this.tui.requestRender();
		const promise =
			action === "apply"
				? this.host.applyWorkspace(job)
				: action === "apply-clean"
					? this.host.applyWorkspace(job, { discardOthers: true })
					: action === "discard-siblings"
						? this.host.discardSiblingWorkspaces(job)
						: this.host.discardWorkspace(job);
		this.notice = await promise.catch(errorMessage);
		this.tui.requestRender();
	}

	private renderJobList(
		list: Job[],
		maxRows: number,
		contentWidth: number,
	): { rows: string[]; rowTargets: Array<number | undefined> } {
		if (list.length === 0) {
			return {
				rows: [this.theme.fg("dim", "No Herald runs on this branch. Press n to dispatch a background worker.")],
				rowTargets: [undefined],
			};
		}

		const visibleCap = Math.min(Math.max(3, list.length), Math.max(3, Math.floor(maxRows * 0.34)));
		const selectedIndex = Math.max(
			0,
			list.findIndex((item) => item.id === this.selectedId),
		);
		const windowStart = Math.max(
			0,
			Math.min(selectedIndex - Math.floor(visibleCap / 2), Math.max(0, list.length - visibleCap)),
		);
		const attempts = computeAttemptNumbers(list);
		const frame = this.host.spinnerFrame();

		const slice = list.slice(windowStart, windowStart + visibleCap);
		const maxNameCap = Math.max(10, Math.min(26, Math.floor(contentWidth * 0.34)));
		let nameCol = 8;
		let profileCol = 0;
		for (const item of slice) {
			const attempt = attempts.get(item.id);
			const attemptSuffix = attempt !== undefined ? ` #${attempt}` : "";
			nameCol = Math.min(maxNameCap, Math.max(nameCol, visibleWidth(displayAgentName(item.entry) + attemptSuffix)));
			const rawProfile =
				item.entry.profile ??
				item.entry.details?.profile ??
				(contentWidth >= 64 && (item.entry.workId || item.entry.workspaceMode === "worktree")
					? currentChoice(item.entry)?.model
					: undefined);
			if (rawProfile && contentWidth >= 56) {
				profileCol = Math.min(12, Math.max(profileCol, visibleWidth(sanitizeInline(rawProfile))));
			}
		}
		const cols: OverlayColumnWidths = { nameCol, profileCol };

		const sliceBuckets = slice.map((item) => classifyInboxBucket(item, this.host.isLatestForAgent(item)));
		const distinctBuckets = new Set(sliceBuckets);
		const showSections = distinctBuckets.size >= 2 && maxRows >= 16;
		const totalCounts: Record<InboxBucket, number> = {
			"needs-input": 0,
			working: 0,
			ready: 0,
			settled: 0,
		};
		if (showSections) {
			for (const item of list) {
				totalCounts[classifyInboxBucket(item, this.host.isLatestForAgent(item))]++;
			}
		}

		const rows: string[] = [];
		const rowTargets: Array<number | undefined> = [];
		let activeBucket: InboxBucket | undefined;
		for (let offset = 0; offset < slice.length; offset++) {
			const item = slice[offset];
			const bucket = sliceBuckets[offset];
			if (!item || !bucket) continue;
			if (showSections && bucket !== activeBucket) {
				activeBucket = bucket;
				const label = `${inboxBucketLabel(bucket)} (${totalCounts[bucket]})`;
				rows.push(this.theme.fg(inboxBucketColor(bucket), `── ${label}`));
				rowTargets.push(undefined);
			}
			const absoluteIndex = windowStart + offset;
			rows.push(
				formatOverlayListRow(
					item,
					absoluteIndex,
					item.id === this.selectedId,
					attempts.get(item.id),
					cols,
					frame,
					this.theme,
					contentWidth,
					bucket,
				),
			);
			rowTargets.push(absoluteIndex);
		}

		return { rows, rowTargets };
	}

	private renderDetailBody(
		job: Job | undefined,
		contentWidth: number,
		bodyCap: number,
	): { tabBarLine: string; bodyRows: string[] } {
		this.tabHits = [];
		if (!job) {
			this.lastMaxScroll = 0;
			return {
				tabBarLine: this.theme.fg("dim", "─".repeat(Math.max(1, contentWidth))),
				bodyRows: Array.from({ length: Math.min(bodyCap, 4) }, () => ""),
			};
		}

		const activeTab = this.effectiveTab(job);
		const allLines =
			activeTab === "summary"
				? formatSummaryBodyLines(
						job,
						this.host.orderedJobs(),
						this.theme,
						contentWidth,
						this.host.isLatestForAgent(job),
					)
				: formatTranscriptBodyLines(job, this.transcript, this.theme, contentWidth);

		const maxScroll = Math.max(0, allLines.length - bodyCap);
		this.lastMaxScroll = maxScroll;
		this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxScroll));

		const visible = allLines.slice(this.scrollOffset, this.scrollOffset + bodyCap);
		const minRows = Math.min(bodyCap, 4);
		while (visible.length < minRows) visible.push("");

		const isLiveOnly = !isTerminal(job.entry.status) && !job.entry.details?.handback;
		const leadRule = "── ";
		let leftTabText: string;
		if (isLiveOnly) {
			leftTabText = `${this.theme.fg("dim", leadRule)}${this.theme.fg("accent", this.theme.bold("Activity & Transcript"))}`;
		} else {
			const summaryLabel = activeTab === "summary" ? "[Summary]" : "Summary";
			const transcriptLabel = activeTab === "transcript" ? "[Transcript]" : "Transcript";
			const summaryStyled =
				activeTab === "summary"
					? this.theme.fg("accent", this.theme.bold(summaryLabel))
					: this.theme.fg("dim", summaryLabel);
			const transcriptStyled =
				activeTab === "transcript"
					? this.theme.fg("accent", this.theme.bold(transcriptLabel))
					: this.theme.fg("dim", transcriptLabel);

			const tabs = layoutClickableSegments<"summary" | "transcript">(
				[
					{ label: summaryLabel, styled: summaryStyled, value: "summary" },
					{ label: transcriptLabel, styled: transcriptStyled, value: "transcript" },
				],
				contentWidth,
				{ separator: "  ", startX: 2 + leadRule.length },
			);
			this.tabHits = tabs.hits;
			leftTabText = `${this.theme.fg("dim", leadRule)}${tabs.text}`;
		}

		const rightLabel =
			allLines.length > bodyCap
				? ` lines ${this.scrollOffset + 1}–${Math.min(allLines.length, this.scrollOffset + bodyCap)} of ${allLines.length}`
				: "";
		const usedCols = visibleWidth(leftTabText) + visibleWidth(rightLabel) + 1;
		const ruleFill = Math.max(1, contentWidth - usedCols);
		const tabBarLine = truncateToWidth(
			`${leftTabText} ${this.theme.fg("dim", "─".repeat(ruleFill) + rightLabel)}`,
			contentWidth,
		);

		return { tabBarLine, bodyRows: visible };
	}

	private renderFooter(job: Job | undefined, contentWidth: number): string {
		this.footerHits = [];
		if (this.dispatchDraft !== undefined) {
			const profiles = this.host.profiles();
			const role =
				this.dispatchDraft.profileIndex > 0 ? (profiles[this.dispatchDraft.profileIndex - 1] ?? "default") : "default";
			const tags = [
				role,
				...(this.dispatchDraft.worktree ? ["wt"] : []),
				...(this.dispatchDraft.fork ? ["fork"] : []),
			].join(" · ");
			const hint = this.host.canForkParent()
				? "▏ [Enter · Tab Role · ^W Wt · ^F Fork · Esc]"
				: "▏ [Enter · Tab Role · ^W Wt · Esc]";
			return truncateToWidth(
				`${this.theme.fg("accent", `New [${tags}] > `)}${this.dispatchDraft.text}${this.theme.fg("dim", hint)}`,
				contentWidth,
			);
		}
		if (this.replyDraft !== undefined) {
			const { mode, text, optionIndex, options } = this.replyDraft;
			if (mode === "reject") {
				return truncateToWidth(
					`${this.theme.fg("warning", "Deny > ")}${text}${this.theme.fg("dim", "▏ [Enter · Esc]")}`,
					contentWidth,
				);
			}
			if (options.length > 0 && text === "" && optionIndex < options.length) {
				const selected = sanitizeInline(options[optionIndex] ?? "");
				return truncateToWidth(
					`${this.theme.fg("accent", `Reply [${optionIndex + 1}/${options.length}: ${selected}]`)}${this.theme.fg("dim", ` (Enter · 1-${options.length} · Tab · type custom · Esc)`)}`,
					contentWidth,
				);
			}
			const hint = options.length > 0 ? "▏ [Enter · Tab Opt · Esc]" : "▏ [Enter · Esc]";
			return truncateToWidth(
				`${this.theme.fg("accent", "Reply > ")}${text}${this.theme.fg("dim", hint)}`,
				contentWidth,
			);
		}
		if (this.steerDraft !== undefined) {
			return truncateToWidth(
				`${this.theme.fg("accent", "Steer > ")}${this.steerDraft}${this.theme.fg("dim", "▏ [Enter · Esc]")}`,
				contentWidth,
			);
		}
		if (this.notice) {
			return truncateToWidth(this.theme.fg("accent", sanitizeInline(this.notice)), contentWidth);
		}

		const segments: Array<ClickableSegment<() => void>> = [
			{ label: "↑↓/1-9 Select" },
			{ label: "PgUp/Dn Scroll" },
			{ label: "n New", value: () => this.openDispatchDraft() },
		];
		if (job && !job.ready) {
			segments.push({ label: "Enter Chat", value: () => this.enterChat(job) });
		}
		if (job && this.canReplyJob(job)) {
			segments.push({ label: "r Reply", value: () => this.openReplyDraft(job, "reply") });
		}
		if (job && this.canDenyJob(job)) {
			segments.push({ label: "R Deny", value: () => this.openReplyDraft(job, "reject") });
		}
		if (job && (isTerminal(job.entry.status) || job.entry.details?.handback)) {
			segments.push({ label: "t View", value: () => this.toggleDetailTab(job) });
		}
		if (job && !job.ready) {
			if (!job.entry.approvedRepair)
				segments.push({
					label: "s Steer",
					value: () => {
						if (job.entry.status !== "running") this.notice = `Cannot steer: ${job.entry.status}.`;
						else this.steerDraft = "";
					},
				});
			segments.push({
				label: "x Stop",
				value: () => {
					this.host.requestStop(job);
					this.notice = `Stop requested for ${displayAgentName(job.entry)}.`;
				},
			});
		}
		if (job && this.canOpenWorktreeDiff(job)) {
			segments.push({ label: "d Diff", value: () => void this.runOpenDiff(job) });
		}
		if (job && this.canApplyOrDiscardWorktree(job)) {
			segments.push({ label: "a Apply", value: () => void this.runWorkspaceAction(job, "apply") });
			if (job.entry.details?.worktree?.state === "ready" && this.host.siblingReadyCount(job) > 0) {
				segments.push({ label: "A Pick&Clean", value: () => void this.runWorkspaceAction(job, "apply-clean") });
			}
			segments.push({ label: "D Discard", value: () => void this.runWorkspaceAction(job, "discard") });
		} else if (job?.entry.details?.worktree?.state === "applied" && this.host.siblingReadyCount(job) > 0) {
			segments.push({ label: "C Clean Others", value: () => void this.runWorkspaceAction(job, "discard-siblings") });
		}
		if (job) {
			segments.push({ label: "c Copy", value: () => void this.copyJobReference(job) });
		}
		segments.push({ label: "g Settings", value: () => this.enterConfig("session", true) });
		segments.push({ label: "Esc Close", value: () => this.close() });

		return this.formatClickableFooter(segments, contentWidth);
	}

	private formatClickableFooter(segments: Array<ClickableSegment<() => void>>, contentWidth: number): string {
		const { text, hits } = layoutClickableSegments(segments, contentWidth, {
			trimOrder: ["PgUp/Dn Scroll", "↑↓/1-9 Select", "c Copy", "t View", "g Settings"],
			styleText: (joined) => this.theme.fg("dim", joined),
		});
		this.footerHits = hits;
		return text;
	}
}

// ---------------------------------------------------------------------------
// HeraldUI agents dock, shortcut coordinator & overlay
// ---------------------------------------------------------------------------

function isDownRebound(): boolean {
	const kb = getKeybindings();
	const resolved = kb.getResolvedBindings();
	for (const [action, binding] of Object.entries(resolved)) {
		if (ALLOWED_DOWN_ACTIONS.has(action)) continue;
		const keys = Array.isArray(binding) ? binding : binding ? [binding] : [];
		if (keys.some((key) => key.toLowerCase() === "down")) return true;
	}
	return false;
}

function dockSettledIndicator(entry: BatchEntry): StatusIndicator {
	if (entry.status === "failed") return { icon: "✗", color: "error" };
	if (entry.status === "stopped") return { icon: "■", color: "muted" };
	const outcome = entryOutcome(entry);
	const reviewFlagged = reviewNeedsAttention(entryReview(entry)?.verdict);
	const hasAttention = Boolean(entry.details?.handback?.attention);
	if (outcome === "done" && !reviewFlagged && !hasAttention) return { icon: "✓", color: "success" };
	return { icon: "!", color: "warning" };
}

export class HeraldUI {
	private readonly lifecycle = new AbortController();
	private readonly seenJobIds = new Set<string>();
	private readonly settledAt = new Map<string, number>();
	private readonly inputState = new WeakMap<object, "paste" | "jump">();
	private readonly conversations = new Map<string, LiveConversation>();
	private hostTui?: TUI & { getFocusedComponent?: () => Component | null };
	private widgetTui?: TUI;
	private widgetMounted = false;
	private animTimer?: ReturnType<typeof setInterval>;
	private lingerTimer?: ReturnType<typeof setTimeout>;
	private spinnerFrame = 0;
	private lastOverlayRefreshAt = 0;
	private lastDockRows: Array<Job | undefined> = [];
	private unsubscribeInput?: () => void;
	private overlayOpen = false;
	private overlayToken?: symbol;
	private activeOverlay?: AgentsOverlay;
	private closeOverlay?: () => void;
	private pendingBeforeFocus?: string[];

	constructor(
		readonly pi: ExtensionAPI,
		public ctx: ExtensionContext,
		readonly manager: HeraldManager,
		readonly policy: PolicyControl,
		private readonly onConfigUpdated?: (next: HeraldConfig) => void,
	) {
		if (typeof pi.registerShortcut === "function") {
			pi.registerShortcut("alt+h", {
				description: "Open Herald subagent progress & controls",
				handler: async () => this.open(undefined, "panel"),
			});
		}
		this.ctx.ui.setStatus?.("herald", undefined);
		this.seedExistingSettled();
		this.bindTerminalInput();
		this.changed();
		this.captureHostTui();
	}

	changed(): void {
		if (this.lifecycle.signal.aborted) return;

		const now = Date.now();
		const dock = this.dockJobs(now);
		const liveCount = dock.filter((job) => !job.ready).length;

		this.syncAgentsWidget(dock.length > 0);
		this.syncAnimTimer(liveCount > 0);
		this.syncLingerTimer(dock, now);
		this.activeOverlay?.refresh();
		this.widgetTui?.requestRender();
	}

	async switchBranch(ctx: ExtensionContext): Promise<void> {
		this.closeOverlay?.();
		this.clearConversations();
		this.pendingBeforeFocus = undefined;
		this.unbindTerminalInput();
		this.ctx = ctx;
		this.ctx.ui.setStatus?.("herald", undefined);
		await this.manager.selectBranch(ctx);
		this.seedExistingSettled();
		this.bindTerminalInput();
		this.changed();
		this.captureHostTui();
	}

	dispose(): void {
		this.lifecycle.abort();
		clearInterval(this.animTimer);
		this.animTimer = undefined;
		clearTimeout(this.lingerTimer);
		this.lingerTimer = undefined;
		this.unbindTerminalInput();
		this.closeOverlay?.();
		this.clearConversations();
		this.pendingBeforeFocus = undefined;
		this.widgetMounted = false;
		this.widgetTui = undefined;
		this.ctx.ui.setStatus?.("herald", undefined);
		this.ctx.ui.setWidget?.("herald:agents", undefined);
	}

	async open(
		initialJob?: Job,
		initialView: OverlayView = "panel",
		initialConfigScope: HeraldConfigScope = "session",
	): Promise<void> {
		if (this.lifecycle.signal.aborted || this.overlayOpen) return;
		if (this.ctx.mode !== "tui") {
			this.ctx.ui.notify("Herald progress overlay requires TUI mode.", "warning");
			return;
		}

		const token = Symbol("overlay");
		this.overlayToken = token;
		this.overlayOpen = true;
		try {
			await this.ctx.ui.custom<void>(
				(tui, theme, _keybindings, done) => {
					this.hostTui = tui;
					this.closeOverlay = done;
					const overlay = new AgentsOverlay(
						{
							workGroups: () => projectWorkGroups(this.manager.jobs().map((job) => job.entry)),
							openWork: (id, back, agent) =>
								new GroupDesk(tui, theme, id, this.manager, this.ctx, this.pi, back, agent, done),
							orderedJobs: () => this.orderedJobs(),
							liveJobs: () => this.liveJobs(),
							isLatestForAgent: (job) => this.manager.isLatestRunForAgent(job),
							queueReason: (job) => this.manager.queueReason(job),
							canResumeJob: (job) => this.manager.canResumeJob(job),
							profiles: () => Object.keys(this.manager.config.profiles),
							canForkParent: () => this.ctx.sessionManager.getBranch().length > 0,
							dispatchBackground: async (request) => {
								const batch = await this.manager.dispatch([request], true, this.ctx);
								const launched = batch.tasks[0];
								if (launched?.error) throw new Error(launched.error);
								const job = launched?.runId ? this.manager.lookup(launched.runId) : undefined;
								return {
									message: `Dispatched background worker ${launched?.name ?? "worker"}.`,
									job,
								};
							},
							resolveInput: (job, response, options) => this.manager.resolveJobInput(job, response, this.ctx, options),
							getConversation: (job, activeTui, activeTheme) => this.getConversation(job, activeTui, activeTheme),
							markSeen: (jobId) => this.markSeen(jobId),
							steerJob: (job, message) => this.manager.steer(job, message, this.lifecycle.signal),
							requestStop: (job) => this.manager.requestStop(job),
							applyWorkspace: (job, options) => this.manager.apply(job, options),
							discardWorkspace: (job) => this.manager.discard(job),
							discardSiblingWorkspaces: (job) => this.manager.discardSiblings(job),
							siblingReadyCount: (job) => this.manager.siblingReadyWorktrees(job).length,
							openDiff: (job) => this.manager.openDiffInEditor(job),
							mode: () => this.policy.mode(),
							configHost: () => ({
								configPath: () => this.manager.configPath,
								getConfig: () => this.manager.config,
								applyGlobalConfig: (next) => {
									if (this.onConfigUpdated) this.onConfigUpdated(next);
									else this.manager.reloadConfig(next);
								},
								mode: () => this.policy.mode(),
								setMode: (mode) => this.policy.setMode(mode),
								hasModeOverride: () => this.policy.hasOverride?.() ?? false,
								resetMode: () => this.policy.resetMode?.(),
								effectiveAgents: () => this.manager.effectiveAgents(),
								getBranchOverride: (profile) => this.manager.getBranchModelOverride(profile),
								setBranchOverride: (profile, choice) => this.manager.setBranchModelOverride(profile, choice),
								parentChoice: () => selectedChoice(this.pi, this.ctx),
								listCatalogModels: () => listAvailableCatalogModels(this.ctx),
								installedTools: () => this.pi.getAllTools(),
							}),
							spinnerFrame: () => this.spinnerFrame,
							onOverlayFocused: () => this.flushBeforeFocus(),
							onDispose: () => {
								if (this.overlayToken !== token) return;
								this.overlayOpen = false;
								this.activeOverlay = undefined;
								this.closeOverlay = undefined;
								this.pendingBeforeFocus = undefined;
							},
						},
						tui,
						theme,
						done,
						initialJob,
						initialView,
						initialConfigScope,
					);
					this.activeOverlay = overlay;
					return overlay;
				},
				{
					overlay: true,
					overlayOptions: () => this.activeOverlay?.overlayOptions() ?? defaultOverlayOptions(initialView),
					onHandle: () => this.flushBeforeFocus(),
				},
			);
		} finally {
			if (this.overlayToken === token) {
				this.overlayOpen = false;
				this.activeOverlay = undefined;
				this.closeOverlay = undefined;
				this.pendingBeforeFocus = undefined;
			}
			this.widgetTui?.requestRender();
		}
	}

	liveJobs(): Job[] {
		const all = this.manager.jobs();
		const seenAgents = new Set<string>();
		const blocked: Job[] = [];
		const active: Job[] = [];

		for (let index = all.length - 1; index >= 0; index--) {
			const job = all[index];
			if (!job || job.ready) continue;
			const agentKey = job.entry.agentId ?? job.id;
			if (seenAgents.has(agentKey)) continue;
			seenAgents.add(agentKey);
			if (job.entry.status === "blocked") blocked.push(job);
			else active.push(job);
		}

		return [...blocked, ...active];
	}

	dockJobs(now = Date.now()): Job[] {
		const all = this.manager.jobs();
		const seenAgents = new Set<string>();
		const blocked: Job[] = [];
		const live: Job[] = [];
		const settled: Job[] = [];

		for (let index = all.length - 1; index >= 0; index--) {
			const job = all[index];
			if (!job) continue;
			const agentKey = job.entry.agentId ?? job.id;
			if (seenAgents.has(agentKey)) continue;
			seenAgents.add(agentKey);

			if (!job.ready) {
				if (job.entry.status === "blocked") blocked.push(job);
				else live.push(job);
				continue;
			}

			const ts = this.settledTimestamp(job, now);
			const recentlyFinished = !this.seenJobIds.has(job.id) && now - ts < DOCK_LINGER_MS;
			if (this.isActionable(job) || recentlyFinished) {
				settled.push(job);
			}
		}

		return [...blocked, ...live, ...settled];
	}

	renderAgentsWidget(theme: Theme, width: number, now = Date.now()): string[] {
		if (this.lifecycle.signal.aborted || width < 30) {
			this.lastDockRows = [];
			return [];
		}
		const shown = this.dockJobs(now);
		if (shown.length === 0) {
			this.lastDockRows = [];
			return [];
		}

		let blocked = 0;
		let running = 0;
		let readyWt = 0;
		let done = 0;
		for (const job of shown) {
			if (!job.ready) {
				if (job.entry.status === "blocked") blocked++;
				else running++;
			} else if (job.entry.details?.worktree?.state === "ready") {
				readyWt++;
			} else {
				done++;
			}
		}

		const liveCount = blocked + running;
		const summaryParts: string[] = [];
		if (blocked > 0) summaryParts.push(`${blocked} blocked`);
		if (running > 0) summaryParts.push(`${running} running`);
		if (readyWt > 0) summaryParts.push(`${readyWt} ready`);
		if (done > 0) summaryParts.push(`${done} done`);

		const hasActive = liveCount > 0 || readyWt > 0;
		const bulletColor: DetailColor = blocked > 0 ? "warning" : hasActive ? "accent" : "dim";
		const bullet = hasActive ? "●" : "○";
		const hint = liveCount > 0 && this.downShortcutAvailable() ? " · ↓ switch · Alt+H panel" : " · Alt+H";
		const headerLine = `${theme.fg(bulletColor, bullet)} ${theme.fg(hasActive ? "text" : "muted", "Agents")} ${theme.fg("dim", `(${summaryParts.join(" · ")})`)}${theme.fg("dim", hint)}`;

		const lines = [truncateToWidth(headerLine, width)];
		const rowTargets: Array<Job | undefined> = [undefined];
		const visible = shown.slice(0, DOCK_MAX_ROWS);
		const overflow = Math.max(0, shown.length - DOCK_MAX_ROWS);

		for (let i = 0; i < visible.length; i++) {
			const job = visible[i];
			if (!job) continue;
			const isLast = i === visible.length - 1 && overflow === 0;
			const connector = theme.fg("dim", isLast ? "└─ " : "├─ ");
			lines.push(truncateToWidth(`${connector}${this.formatDockRow(job, theme, now)}`, width));
			rowTargets.push(job);
		}

		if (overflow > 0) {
			lines.push(truncateToWidth(theme.fg("dim", `└─ +${overflow} more · Alt+H`), width));
			rowTargets.push(undefined);
		}

		this.lastDockRows = rowTargets;
		return lines;
	}

	private formatDockRow(job: Job, theme: Theme, now: number): string {
		const { entry } = job;
		const details = entry.details;
		const name = displayAgentName(entry);
		const profile = entry.profile ?? details?.profile;
		const profilePart = profile ? ` ${theme.fg("muted", `[${sanitizeInline(profile)}]`)}` : "";

		if (!job.ready) {
			if (entry.status === "blocked") {
				const prompt = sanitizeInline(details?.prompt?.message ?? "Waiting for input");
				return `${theme.fg("warning", "!")} ${theme.fg("text", name)}${profilePart} ${theme.fg("warning", `· ${prompt}`)}`;
			}
			if (entry.status === "queued" || entry.status === "stopping") {
				const icon = entry.status === "queued" ? "○" : "■";
				return `${theme.fg("muted", icon)} ${theme.fg("text", name)}${profilePart} ${theme.fg("dim", `· ${entry.status}`)}`;
			}

			const frame = SPINNER[this.spinnerFrame % SPINNER.length] ?? "·";
			const duration = formatDuration(details?.startedAt, now);
			const durationPart = duration ? ` ${theme.fg("dim", `· ${duration}`)}` : "";
			const latestStep = details?.recentSteps?.at(-1);
			const stepPart = latestStep
				? ` ${theme.fg("dim", `│ ${sanitizeInline(latestStep.tool)}${latestStep.target ? ` ${sanitizeInline(latestStep.target)}` : ""}`)}`
				: "";
			return `${theme.fg("accent", frame)} ${theme.fg("text", name)}${profilePart}${durationPart}${stepPart}`;
		}

		const { icon, color } = dockSettledIndicator(entry);
		const label = conciseStatus(entry).text;
		const duration = formatDuration(details?.startedAt, details?.finishedAt);
		const durationPart = duration ? ` ${theme.fg("dim", `· ${duration}`)}` : "";
		const wt = details?.worktree;
		const wtPart = wt?.state === "ready" ? ` ${theme.fg("accent", `· wt:+${wt.additions} -${wt.deletions}`)}` : "";
		return `${theme.fg(color, icon)} ${theme.fg("muted", name)} ${theme.fg("dim", `· ${label}`)}${durationPart}${wtPart}`;
	}

	private orderedJobs(): Job[] {
		const all = this.manager.jobs();
		const needsInput: Job[] = [];
		const working: Job[] = [];
		const ready: Job[] = [];
		const settled: Job[] = [];
		for (let index = all.length - 1; index >= 0; index--) {
			const job = all[index];
			if (!job) continue;
			const bucket = classifyInboxBucket(job, this.manager.isLatestRunForAgent(job));
			if (bucket === "needs-input") needsInput.push(job);
			else if (bucket === "working") working.push(job);
			else if (bucket === "ready") ready.push(job);
			else settled.push(job);
		}
		return [...needsInput, ...working, ...ready, ...settled];
	}

	private markSeen(jobId: string): void {
		if (this.seenJobIds.has(jobId)) return;
		this.seenJobIds.add(jobId);
		this.changed();
	}

	private seedExistingSettled(): void {
		for (const job of this.manager.jobs()) {
			if (job.ready && !this.settledAt.has(job.id)) {
				this.settledAt.set(job.id, job.entry.details?.finishedAt ?? 0);
			}
		}
	}

	private isActionable(job: Job): boolean {
		return (
			!this.seenJobIds.has(job.id) &&
			(job.entry.details?.worktree?.state === "ready" || Boolean(job.entry.details?.handback?.attention))
		);
	}

	private settledTimestamp(job: Job, now: number): number {
		if (job.entry.details?.finishedAt !== undefined) return job.entry.details.finishedAt;
		const recorded = this.settledAt.get(job.id);
		if (recorded !== undefined) return recorded;
		this.settledAt.set(job.id, now);
		return now;
	}

	private downShortcutAvailable(): boolean {
		return typeof this.ctx.ui.onTerminalInput === "function" && !isDownRebound();
	}

	private bindTerminalInput(): void {
		this.unbindTerminalInput();
		if (this.ctx.mode !== "tui" || typeof this.ctx.ui.onTerminalInput !== "function") return;
		this.unsubscribeInput = this.ctx.ui.onTerminalInput((data) => this.handleTerminalInput(data));
	}

	private unbindTerminalInput(): void {
		this.unsubscribeInput?.();
		this.unsubscribeInput = undefined;
	}

	private captureHostTui(): void {
		if (this.ctx.mode !== "tui" || this.hostTui || this.widgetMounted || typeof this.ctx.ui.setWidget !== "function") {
			return;
		}
		this.ctx.ui.setWidget("herald:agents", (tui) => {
			this.hostTui = tui;
			return { render: () => [], invalidate() {} };
		});
		this.ctx.ui.setWidget("herald:agents", undefined);
	}

	private getConversation(job: Job, tui: TUI, theme: Theme): LiveConversation {
		const existing = this.conversations.get(job.id);
		if (existing) {
			existing.editor.borderColor = (s: string) => theme.fg("borderMuted", s);
			return existing;
		}
		const editor = new Editor(
			tui,
			{ borderColor: (s: string) => theme.fg("borderMuted", s), selectList: getSelectListTheme() },
			{ paddingX: 1, autocompleteMaxVisible: 4 },
		);
		editor.setAutocompleteProvider(new CombinedAutocompleteProvider([], job.entry.details?.cwd ?? this.ctx.cwd));
		const conv: LiveConversation = {
			jobId: job.id,
			editor,
			scrollOffset: 0,
			following: true,
			transcript: [],
			loadedTranscript: false,
			loadingTranscript: false,
			pendingSteers: [],
			statusLine: "",
			statusColor: "dim",
		};
		this.conversations.set(job.id, conv);
		return conv;
	}

	private clearConversations(): void {
		for (const conv of this.conversations.values()) {
			conv.editor.focused = false;
		}
		this.conversations.clear();
	}

	private flushBeforeFocus(): void {
		if (!this.pendingBeforeFocus || !this.activeOverlay?.focused) return;
		const queued = this.pendingBeforeFocus;
		this.pendingBeforeFocus = undefined;
		for (const key of queued) {
			if (!this.activeOverlay) break;
			this.activeOverlay.handleInput(key);
		}
	}

	private handleTerminalInput(data: string): { consume?: boolean } | undefined {
		if (this.pendingBeforeFocus !== undefined) {
			if (this.activeOverlay?.focused) {
				this.flushBeforeFocus();
			} else if (!this.lifecycle.signal.aborted && this.overlayOpen) {
				if (!isKeyRelease(data)) this.pendingBeforeFocus.push(data);
				return { consume: true };
			} else {
				this.pendingBeforeFocus = undefined;
			}
		}

		const focused = this.hostTui?.getFocusedComponent?.() ?? null;
		const stateKey: object = focused ?? this.ctx;

		if (data.includes(BRACKETED_PASTE_START)) {
			const startIdx = data.indexOf(BRACKETED_PASTE_START);
			if (data.indexOf(BRACKETED_PASTE_END, startIdx + BRACKETED_PASTE_START.length) === -1) {
				this.inputState.set(stateKey, "paste");
			} else {
				this.inputState.delete(stateKey);
			}
			return undefined;
		}
		if (this.inputState.get(stateKey) === "paste") {
			if (data.includes(BRACKETED_PASTE_END)) {
				this.inputState.delete(stateKey);
			}
			return undefined;
		}

		if (isKeyRelease(data) || isKeyRepeat(data)) return undefined;

		const kb = getKeybindings();
		if (this.inputState.get(stateKey) === "jump") {
			const isAppAction =
				focused instanceof CustomEditor &&
				Object.keys(kb.getResolvedBindings()).some(
					(action) => action.startsWith("app.") && kb.matches(data, action as Keybinding),
				);
			if (!isAppAction) this.inputState.delete(stateKey);
			return undefined;
		}
		if (kb.matches(data, "tui.editor.jumpForward") || kb.matches(data, "tui.editor.jumpBackward")) {
			this.inputState.set(stateKey, "jump");
			return undefined;
		}

		if (!matchesKey(data, "down")) return undefined;
		if (this.lifecycle.signal.aborted || this.overlayOpen) return undefined;
		if (this.liveJobs().length === 0) return undefined;
		if (isDownRebound()) return undefined;
		if ((this.ctx.ui.getEditorText?.() ?? "") !== "") return undefined;

		if (this.hostTui) {
			if (typeof this.hostTui.hasOverlay === "function" && this.hostTui.hasOverlay()) return undefined;
			if (focused) {
				const isMainEmptyEditor =
					focused instanceof CustomEditor &&
					focused.focused &&
					typeof focused.onCtrlD === "function" &&
					typeof focused.onSubmit === "function" &&
					!focused.isShowingAutocomplete() &&
					focused.getText() === "";
				if (!isMainEmptyEditor) return undefined;
			}
		}

		this.pendingBeforeFocus = [];
		void this.open(undefined, "switcher");
		return { consume: true };
	}

	private syncAgentsWidget(visible: boolean): void {
		if (visible && !this.widgetMounted) {
			this.widgetMounted = true;
			this.ctx.ui.setWidget?.("herald:agents", (tui, theme) => {
				this.widgetTui = tui;
				this.hostTui = tui;
				return {
					invalidate() {},
					render: (width: number) => this.renderAgentsWidget(theme, width),
					handleMouse: (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
						if (event.type !== "click" || event.button !== "left") return undefined;
						if (event.y < 0 || event.y >= this.lastDockRows.length) return undefined;
						const target = this.lastDockRows[event.y];
						void this.open(target, target && !target.ready ? "chat" : "panel");
						return { handled: true };
					},
					dispose: () => {
						if (this.widgetTui === tui) this.widgetTui = undefined;
					},
				};
			});
		} else if (!visible && this.widgetMounted) {
			this.widgetMounted = false;
			this.widgetTui = undefined;
			this.ctx.ui.setWidget?.("herald:agents", undefined);
		}
	}

	private syncAnimTimer(hasLiveJobs: boolean): void {
		if (hasLiveJobs && !this.animTimer) {
			this.lastOverlayRefreshAt = Date.now();
			this.animTimer = setInterval(() => {
				this.spinnerFrame = (this.spinnerFrame + 1) % SPINNER.length;
				this.widgetTui?.requestRender();
				const now = Date.now();
				if (this.activeOverlay) {
					if (now - this.lastOverlayRefreshAt >= 1_000) {
						this.lastOverlayRefreshAt = now;
						this.activeOverlay.refresh();
					} else {
						this.activeOverlay.requestRender();
					}
				}
			}, FRAME_MS);
			this.animTimer.unref?.();
		} else if (!hasLiveJobs && this.animTimer) {
			clearInterval(this.animTimer);
			this.animTimer = undefined;
		}
	}

	private syncLingerTimer(dock: Job[], now: number): void {
		clearTimeout(this.lingerTimer);
		this.lingerTimer = undefined;

		let nextExpiryMs = Number.POSITIVE_INFINITY;
		for (const job of dock) {
			if (!job.ready || this.isActionable(job)) continue;
			const ts = this.settledTimestamp(job, now);
			const remaining = Math.max(0, DOCK_LINGER_MS - (now - ts));
			if (remaining < nextExpiryMs) nextExpiryMs = remaining;
		}

		if (Number.isFinite(nextExpiryMs)) {
			this.lingerTimer = setTimeout(() => {
				this.lingerTimer = undefined;
				this.changed();
			}, nextExpiryMs + 50);
			this.lingerTimer.unref?.();
		}
	}
}

// ---------------------------------------------------------------------------
// Tool call & batch result renderers
// ---------------------------------------------------------------------------

export function renderHeraldCall(
	args: { tasks?: unknown[] },
	theme: Theme,
	ctx: { expanded: boolean; outputPad: number; state: Record<string, unknown> },
): Component {
	const count = args.tasks?.length ?? 0;
	const arrow = ctx.expanded ? "▾ " : "▸ ";
	const label = `${count} ${count === 1 ? "task" : "tasks"}`;
	const heading = new Text(
		`${theme.fg("dim", arrow)}${theme.fg("mdCode", theme.bold("∥ "))}${theme.fg("dim", label)}`,
		ctx.outputPad,
		0,
	);
	return {
		render: (width) => (ctx.state.heraldHasBatch ? [] : heading.render(width)),
		invalidate: () => heading.invalidate(),
	};
}

export function renderHeraldResult(
	result: AgentToolResult<BatchDetails | undefined>,
	options: { expanded: boolean; isPartial: boolean },
	theme: Theme,
	ctx: { outputPad: number; state: Record<string, unknown> },
): Component {
	const batch = result.details;
	if (!batch || !validBatchDetails(batch)) {
		const fallbackText = result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
		return new Text(displayText(fallbackText), ctx.outputPad, 0);
	}

	ctx.state.heraldHasBatch = true;
	const settledCount = batch.tasks.filter((task) => isTerminal(task.status)).length;
	const usage = formatUsage(sumUsage(batch.tasks.map((task) => task.details?.usage)).totals);
	const arrow = options.expanded ? "▾ " : "▸ ";
	const meta = ` · ${settledCount}/${batch.tasks.length} settled${batch.background ? " · bg" : ""}${usage ? ` · ${usage}` : ""}`;

	const lines = [`${theme.fg("dim", arrow)}${theme.fg("mdCode", theme.bold("∥ Herald"))}${theme.fg("dim", meta)}`];

	for (const entry of batch.tasks) {
		lines.push(`  ${formatTaskRow(entry, theme, true)}`);
		if (!options.expanded) continue;

		const review = entryReview(entry);
		if (review) {
			const headline = reviewText(review).split("\n", 1)[0] ?? "";
			lines.push(`    ${theme.fg("warning", sanitizeInline(headline))}`);
		}
		if (entry.details?.handback?.attention) {
			lines.push(`    ${theme.fg("warning", sanitizeInline(`? ${entry.details.handback.attention.question}`))}`);
		}
		if (entry.details?.attachCommand && !isTerminal(entry.status)) {
			lines.push(`    ${theme.fg("accent", entry.details.attachCommand)}`);
		}
	}

	const indent = " ".repeat(ctx.outputPad);
	let cachedWidth = -1;
	let cachedLines: string[] = [];

	return {
		invalidate() {
			cachedWidth = -1;
		},
		render(width: number) {
			if (width === cachedWidth) return cachedLines;
			const maxContentWidth = Math.max(10, width - ctx.outputPad);
			cachedWidth = width;
			cachedLines = lines.map((line) => `${indent}${truncateToWidth(line, maxContentWidth)}`);
			return cachedLines;
		},
	};
}

// ---------------------------------------------------------------------------
// Collapsible [herald:completion] notification card renderer
// ---------------------------------------------------------------------------

const notificationExpandState = new WeakMap<object, { expanded: boolean; baseExpanded: boolean }>();

function parseLegacyStatus(rawLabel: string): { status: RunStatus; outcome?: TaskOutcome; statusLabel: string } {
	const trimmed = rawLabel.trim();
	if (trimmed.startsWith("completed/")) {
		const sub = trimmed.slice("completed/".length);
		if (sub === "done" || sub === "partial" || sub === "blocked") {
			return { status: "completed", outcome: sub, statusLabel: sub };
		}
		return { status: "completed", outcome: "unknown", statusLabel: sub || "unconfirmed" };
	}
	if (trimmed === "stopped") return { status: "stopped", statusLabel: "stopped" };
	if (trimmed === "failed" || trimmed === "rejected" || trimmed.endsWith("failed") || trimmed === "exit unconfirmed") {
		return { status: "failed", statusLabel: trimmed };
	}
	if (trimmed === "completed") return { status: "completed", outcome: "done", statusLabel: "done" };
	return { status: "completed", statusLabel: trimmed || "settled" };
}

function parseLegacyNotificationItems(rawContent: string): NotificationCardItem[] {
	const rawLines = rawContent.split("\n");
	const lines = rawLines[0]?.startsWith("Herald background results") ? rawLines.slice(1) : rawLines;

	const items: NotificationCardItem[] = [];
	let current: { name: string; rawStatus: string; id: string; summaryLines: string[] } | undefined;

	const flush = () => {
		if (!current) return;
		const { status, outcome, statusLabel } = parseLegacyStatus(current.rawStatus);
		const summary = current.summaryLines.join("\n").trim();
		const firstLine = summary.split("\n", 1)[0] ?? "";
		const hasAttention = summary.startsWith("Settled worker question");
		const reviewVerdict = firstLine.startsWith("Proposed review: changes-requested")
			? ("changes-requested" as const)
			: firstLine.startsWith("Proposed review: inconclusive")
				? ("inconclusive" as const)
				: undefined;
		items.push({
			id: current.id,
			name: sanitizeInline(current.name),
			status,
			...(outcome ? { outcome } : {}),
			statusLabel,
			...(reviewVerdict ? { reviewVerdict } : {}),
			...(hasAttention ? { hasAttention: true } : {}),
			headline: textPrefix(sanitizeInline(firstLine), 160, 1),
			...(summary ? { summary } : {}),
		});
		current = undefined;
	};

	for (const line of lines) {
		const match = LEGACY_NOTIFICATION_HEADER_RE.exec(line.trim());
		if (match) {
			flush();
			current = {
				name: match[1] ?? "worker",
				rawStatus: match[2] ?? "completed",
				id: match[3] ?? "",
				summaryLines: [],
			};
		} else if (current) {
			if (line.trim().length > 0 || current.summaryLines.length > 0) {
				current.summaryLines.push(line);
			}
		}
	}
	flush();

	if (items.length > 0) return items;

	const fallback = lines.join("\n").trim();
	if (!fallback) return [];
	const firstLine = fallback.split("\n", 1)[0] ?? "";
	return [
		{
			id: "",
			name: "worker",
			status: "completed",
			outcome: "done",
			statusLabel: "settled",
			headline: textPrefix(sanitizeInline(firstLine), 160, 1),
			summary: fallback,
		},
	];
}

function notificationItemIndicator(item: NotificationCardItem): StatusIndicator {
	if (item.status === "failed") return { icon: "✗", color: "error" };
	if (item.status === "stopped") return { icon: "■", color: "muted" };
	if (
		reviewNeedsAttention(item.reviewVerdict) ||
		item.hasAttention ||
		item.outcome === "partial" ||
		item.outcome === "blocked" ||
		item.outcome === "unknown"
	) {
		return { icon: "!", color: "warning" };
	}
	return { icon: "✓", color: "success" };
}

function formatNotificationItemHeader(item: NotificationCardItem, theme: Theme, expanded: boolean): string {
	const { icon, color } = notificationItemIndicator(item);
	const profileBadge = item.profile ? theme.fg("accent", `[${sanitizeInline(item.profile)}] `) : "";
	const durationPart = item.duration ? theme.fg("dim", ` · ${sanitizeInline(item.duration)}`) : "";
	const wtPart = item.worktreeSummary ? theme.fg("accent", ` · ${sanitizeInline(item.worktreeSummary)}`) : "";
	const tailPart = expanded
		? item.id
			? theme.fg("dim", ` · ${item.id.slice(0, 8)}`)
			: ""
		: item.headline
			? theme.fg("dim", ` · ${sanitizeInline(item.headline)}`)
			: "";

	const label = item.reviewVerdict ? `review: ${item.reviewVerdict}` : item.statusLabel;
	return `  ${theme.fg(color, icon)} ${profileBadge}${theme.bold(sanitizeInline(item.name))} ${theme.fg("muted", sanitizeInline(label))}${durationPart}${wtPart}${tailPart}`;
}

export type HeraldNotificationMessage = Parameters<MessageRenderer<{ items?: NotificationCardItem[] }>>[0];

export function renderHeraldNotification(
	message: HeraldNotificationMessage,
	options: MessageRenderOptions,
	theme: Theme,
): Component {
	const rawItems = message.details?.items;
	const items =
		Array.isArray(rawItems) && rawItems.length > 0 ? rawItems : parseLegacyNotificationItems(messageText(message));

	let state = notificationExpandState.get(message);
	if (!state || state.baseExpanded !== options.expanded) {
		state = { expanded: options.expanded, baseExpanded: options.expanded };
		notificationExpandState.set(message, state);
	}

	let cachedWidth = -1;
	let cachedExpanded = !state.expanded;
	let cachedLines: string[] = [];

	const content: Component = {
		invalidate() {
			cachedWidth = -1;
		},
		render(width: number) {
			const isExpanded = state.expanded;
			if (width === cachedWidth && isExpanded === cachedExpanded) return cachedLines;

			const maxWidth = Math.max(10, width);
			const arrow = isExpanded ? "▾ " : "▸ ";
			const meta = ` · ${items.length} settled`;
			const lines = [
				truncateToWidth(
					`${theme.fg("dim", arrow)}${theme.fg("mdCode", theme.bold("∥ Herald"))}${theme.fg("dim", meta)}`,
					maxWidth,
				),
			];

			for (const item of items) {
				lines.push(truncateToWidth(formatNotificationItemHeader(item, theme, isExpanded), maxWidth));
				if (!isExpanded) continue;

				const body = item.summary ?? item.headline;
				if (body) {
					const wrapWidth = Math.max(10, maxWidth - 4);
					for (const wrapped of wrapTextWithAnsi(theme.fg("muted", displayText(body)), wrapWidth)) {
						lines.push(`    ${wrapped}`);
					}
				}
			}

			cachedWidth = width;
			cachedExpanded = isExpanded;
			cachedLines = lines;
			return cachedLines;
		},
	};

	const box = new Box(options.outputPad, 0);
	box.addChild(
		new MouseRegion(content, (event) => {
			if (event.type !== "click" || event.button !== "left") return undefined;
			state.expanded = !state.expanded;
			box.invalidate();
			return { handled: true };
		}),
	);
	return box;
}
