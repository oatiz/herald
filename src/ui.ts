import { homedir } from "node:os";
import {
	type AgentToolResult,
	copyToClipboard,
	type ExtensionAPI,
	type ExtensionContext,
	type MessageRenderer,
	type MessageRenderOptions,
	type Theme,
	type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import {
	Box,
	type Component,
	CURSOR_MARKER,
	decodePrintableKey,
	type Focusable,
	Input,
	isKeyRelease,
	isKeyRepeat,
	MouseRegion,
	matchesKey,
	type OverlayOptions,
	sliceByColumn,
	stripTerminalSequences,
	Text,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { errorMessage } from "./io.ts";
import {
	type BatchDetails,
	type BatchEntry,
	type ContractState,
	displayText,
	effectiveModel,
	entryOutcome,
	formatCompactTokens,
	formatDuration,
	formatUsage,
	isTerminal,
	messageText,
	NOTIFICATION,
	type NotificationCardItem,
	type RunReceipt,
	type SessionMetrics,
	sanitizeInline,
	sumUsage,
	type TranscriptLine,
} from "./types.ts";

export type MonitorBucket = "attention" | "live" | "review" | "settled";
export type MonitorFilter = "all" | "active" | "review";
export interface HeraldBranchMeta {
	contract: ContractState | null;
	isPlanning: boolean;
	activeSlots: number;
	maxConcurrent: number;
}
interface Delivery {
	ok: boolean;
	state: string;
	message: string;
	readAck?: () => Promise<{ state: string; reason?: string } | undefined>;
}

export interface HeraldUiHost {
	getEntries: () => readonly BatchEntry[];
	readTranscript?: (runId: string) => Promise<TranscriptLine[]>;
	readDiff?: (runId: string) => Promise<string | undefined>;
	getBranchMeta?: () => HeraldBranchMeta;
	getPeerSummary?: (peerGroup: string, agentName: string) => { total: number; unread: number } | undefined;
	stopRun?: (runId: string) => { ok: boolean; message: string };
	steerRun?: (runId: string, message: string, signal?: AbortSignal) => Promise<Delivery>;
}
export interface HeraldUiController {
	refreshStatus: (ctx?: ExtensionContext) => void;
	openMonitor: (ctx: ExtensionContext, focusRunId?: string) => Promise<void>;
	dispose: () => void;
}
export interface HeraldToolRenderContext {
	expanded: boolean;
	outputPad: number;
	state: Record<string, unknown>;
}
export interface AnchorState {
	runId?: string;
	agentId?: string;
	baseName?: string;
	visualIndex: number;
}
export interface MonitorOverlayOptions {
	initialChat?: boolean;
	initialRunId?: string;
	signal: AbortSignal;
	maxRowsOverride?: number;
}
interface HostPresentationView {
	inset?(width: number, widgetColumns?: number): number;
	activityVisible?(): boolean;
	toolDetail?(): "full" | "summary" | "errors";
}
type ThemeFg = Parameters<Theme["fg"]>[0];

const OVERLAY_THROTTLE_MS = 80;
const DOCK_MIN_WIDTH = 36;
const DOCK_MIN_HEIGHT = 12;
const STAR_FRAMES = ["✱", "✶", "✻", "✽", "✻", "✶", "✱", "✢", "·", "✢"];
const BUCKET_META: Record<MonitorBucket, { rank: number; title: string; color: ThemeFg }> = {
	attention: { rank: 0, title: "Attention", color: "warning" },
	live: { rank: 1, title: "Working", color: "accent" },
	review: { rank: 2, title: "Ready", color: "success" },
	settled: { rank: 3, title: "Settled", color: "dim" },
};

// ---------------------------------------------------------------------------
// Width-safe CJK, path & input helpers
// ---------------------------------------------------------------------------

export function shortenHomePath(rawPath: string, homeDir = homedir()): string {
	const clean = sanitizeInline(rawPath).trim();
	if (!homeDir) return clean;
	const norm = homeDir.endsWith("/") || homeDir.endsWith("\\") ? homeDir.slice(0, -1) : homeDir;
	if (clean === norm) return "~";
	return clean.startsWith(`${norm}/`) || clean.startsWith(`${norm}\\`) ? `~${clean.slice(norm.length)}` : clean;
}

const GRAPHEME_SEG = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const KITTY_MODIFIER_ONLY_RE = /^\x1b\[574(?:4\d|5[0-4])(?:;[0-9:]+)?u$/;
const ANY_CSI_RE = /\x1b\[[0-9;:?]*[ -/]*[@-~]/g;

function slicePlainPrefix(text: string, maxCols: number): { text: string; width: number } {
	let out = "";
	let w = 0;
	for (const { segment } of GRAPHEME_SEG.segment(text)) {
		const sw = visibleWidth(segment);
		if (w + sw > maxCols) break;
		out += segment;
		w += sw;
	}
	return { text: out, width: w };
}

function slicePlainSuffix(text: string, maxCols: number): string {
	const segs = [...GRAPHEME_SEG.segment(text)].map((s) => s.segment);
	const out: string[] = [];
	let w = 0;
	for (let i = segs.length - 1; i >= 0; i--) {
		const seg = segs[i] ?? "";
		const sw = visibleWidth(seg);
		if (w + sw > maxCols) break;
		out.push(seg);
		w += sw;
	}
	return out.reverse().join("");
}

export function middleTruncatePath(rawPath: string, maxCols: number, homeDir = homedir()): string {
	const limit = Math.max(1, maxCols);
	const p = shortenHomePath(rawPath, homeDir);
	const totalW = visibleWidth(p);
	if (totalW <= limit) return p;
	if (limit === 1) return "…";
	if (limit <= 6) return `${slicePlainPrefix(p, limit - 1).text}…`;

	const sep = p.includes("/") || !p.includes("\\") ? "/" : "\\";
	let root = "";
	let rest = p;
	if (p.startsWith("~/") || p.startsWith("~\\")) {
		root = `~${sep}`;
		rest = p.slice(2);
	} else if (p.startsWith("/") || p.startsWith("\\")) {
		root = sep;
		rest = p.slice(1);
	} else if (/^[A-Za-z]:[\\/]/.test(p)) {
		root = `${p.slice(0, 2)}${sep}`;
		rest = p.slice(3);
	}
	const segs = rest.split(/[\\/]+/).filter(Boolean);
	if (segs.length >= 3) {
		const cand2 = `${root}…${sep}${segs.slice(-2).join(sep)}`;
		const w2 = visibleWidth(cand2);
		if (w2 <= limit && w2 < totalW) return cand2;
	}
	if (segs.length >= 2) {
		const cand1 = `${root}…${sep}${segs.at(-1) ?? ""}`;
		const w1 = visibleWidth(cand1);
		if (w1 <= limit && w1 < totalW) return cand1;
	}

	const lb = Math.max(2, Math.floor((limit - 1) * 0.35));
	const left = slicePlainPrefix(p, lb);
	const rb = Math.max(1, limit - 1 - left.width);
	const right = slicePlainSuffix(p, rb);
	return `${left.text}…${right}`;
}

function padVisible(styled: string, width: number): string {
	const clipped = truncateToWidth(styled, width, "…");
	const pad = Math.max(0, width - visibleWidth(clipped));
	return pad > 0 ? `${clipped}${" ".repeat(pad)}` : clipped;
}

function applySelectedBg(theme: Theme, line: string, width: number): string {
	const padded = padVisible(line, width);
	const probe = theme.bg("selectedBg", "\0");
	const idx = probe.indexOf("\0");
	if (idx < 0) return theme.bg("selectedBg", padded);
	const bgOpen = probe.slice(0, idx);
	const bgClose = probe.slice(idx + 1);
	if (!bgOpen) return padded;
	const bridged = padded.replaceAll("\x1b[0m", `\x1b[0m${bgOpen}`).replaceAll("\x1b[49m", bgOpen);
	return `${bgOpen}${bridged}${bgClose}`;
}

function alignRight(left: string, right: string, width: number, gap = 1): string {
	if (!right) return truncateToWidth(left, width, "…");
	const rw = visibleWidth(right);
	if (rw >= width) return truncateToWidth(right, width, "…");
	const cl = truncateToWidth(left, Math.max(0, width - rw - gap), "…");
	return `${cl}${" ".repeat(Math.max(1, width - visibleWidth(cl) - rw))}${right}`;
}

function filterPrintableChars(text: string): string {
	let out = "";
	for (const ch of text) {
		const code = ch.charCodeAt(0);
		if (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f)) out += ch;
	}
	return out;
}

function sanitizeDraftInput(data: string): string {
	const unwrapped = data.replaceAll("\x1b[200~", "").replaceAll("\x1b[201~", "");
	if (!unwrapped) return "";
	if (unwrapped.startsWith("\x1b")) {
		const decoded = decodePrintableKey(unwrapped);
		return decoded ? filterPrintableChars(decoded) : "";
	}
	const stripped = stripTerminalSequences(unwrapped.replace(ANY_CSI_RE, "")).replace(/[\r\n]+/g, " ");
	return filterPrintableChars(stripped);
}

function cachedComponent(build: (width: number) => string[]): Component {
	let cachedWidth = -1;
	let cachedLines: string[] = [];
	return {
		invalidate() {
			cachedWidth = -1;
		},
		render(width: number) {
			if (width === cachedWidth) return cachedLines;
			cachedWidth = width;
			cachedLines = build(width);
			return cachedLines;
		},
	};
}

// ---------------------------------------------------------------------------
// Classification, ordering, status badge & hybrid cursor anchoring
// ---------------------------------------------------------------------------

export function isUnappliedClone(entry: BatchEntry): boolean {
	return (
		!entry.archivedFrom &&
		isTerminal(entry.status) &&
		entry.isolation === "clone" &&
		entry.workspaceState === "active" &&
		(entry.details?.changedFiles?.length ?? 0) > 0
	);
}

export function classifyBucket(entry: BatchEntry): MonitorBucket {
	if (entry.archivedFrom) return "settled";
	if (
		entry.status === "blocked" ||
		(entry.lastApplyConflicts && entry.lastApplyConflicts.length > 0) ||
		(entry.details?.postEditCheck && !entry.details.postEditCheck.verified) ||
		entry.status === "failed"
	) {
		return "attention";
	}
	if (entry.status === "completed") {
		const out = entryOutcome(entry);
		if (out === "blocked" || out === "unknown") return "attention";
	}
	if (!isTerminal(entry.status)) return "live";
	return isUnappliedClone(entry) ? "review" : "settled";
}

function attentionSeverity(entry: BatchEntry): number {
	if (entry.status === "blocked") return 0;
	if (entry.lastApplyConflicts?.length) return 1;
	if (entry.details?.postEditCheck && !entry.details.postEditCheck.verified) return 2;
	return entry.status === "failed" ? 3 : 4;
}

export function orderMonitorEntries(
	entries: readonly BatchEntry[],
	options: { showArchived?: boolean; filter?: MonitorFilter } = {},
): { items: BatchEntry[]; counts: Record<MonitorBucket, number>; hiddenArchived: number } {
	const showArchived = options.showArchived === true;
	const filter = options.filter ?? "all";
	let hiddenArchived = 0;
	const items: BatchEntry[] = [];
	for (const e of entries) {
		if (!showArchived && e.archivedFrom) {
			hiddenArchived++;
			continue;
		}
		const b = classifyBucket(e);
		if (filter === "active" && b !== "attention" && b !== "live") continue;
		if (filter === "review" && b !== "review" && !e.lastApplyConflicts?.length) continue;
		items.push(e);
	}
	const counts: Record<MonitorBucket, number> = { attention: 0, live: 0, review: 0, settled: 0 };
	for (const e of items) counts[classifyBucket(e)]++;
	items.sort((a, b) => {
		const ba = classifyBucket(a);
		const bb = classifyBucket(b);
		if (ba !== bb) return BUCKET_META[ba].rank - BUCKET_META[bb].rank;
		if (ba === "attention") {
			const sev = attentionSeverity(a) - attentionSeverity(b);
			if (sev !== 0) return sev;
		}
		if (ba === "live") {
			const qd = (a.status === "queued" ? 1 : 0) - (b.status === "queued" ? 1 : 0);
			if (qd !== 0) return qd;
		}
		return b.admittedAt - a.admittedAt;
	});
	return { items, counts, hiddenArchived };
}

export function resolveAnchoredSelection(
	items: readonly BatchEntry[],
	anchor: AnchorState,
	scrollTop: number,
	viewportRows: number,
): {
	index: number;
	entry: BatchEntry | undefined;
	nextAnchor: AnchorState;
	scrollTop: number;
	matchedBy: "runId" | "agentId" | "baseName" | "neighbor" | "empty";
} {
	if (items.length === 0) {
		return { index: -1, entry: undefined, nextAnchor: { visualIndex: 0 }, scrollTop: 0, matchedBy: "empty" };
	}
	let matchedBy: "runId" | "agentId" | "baseName" | "neighbor" = "runId";
	let index = anchor.runId ? items.findIndex((e) => e.runId === anchor.runId) : -1;
	if (index < 0 && anchor.agentId) {
		index = items.findIndex((e) => e.agentId === anchor.agentId);
		matchedBy = "agentId";
	}
	if (index < 0 && anchor.baseName) {
		index = items.findIndex((e) => (e.archivedFrom ?? e.name) === anchor.baseName);
		matchedBy = "baseName";
	}
	if (index < 0) {
		index = Math.max(0, Math.min(anchor.visualIndex, items.length - 1));
		matchedBy = "neighbor";
	}
	const entry = items[index];
	const cap = Math.max(1, viewportRows);
	let nextScroll = Math.max(0, scrollTop);
	if (index < nextScroll) nextScroll = index;
	else if (index >= nextScroll + cap) nextScroll = index - cap + 1;
	nextScroll = Math.max(0, Math.min(nextScroll, Math.max(0, items.length - cap)));
	return {
		index,
		entry,
		nextAnchor: entry
			? { runId: entry.runId, agentId: entry.agentId, baseName: entry.archivedFrom ?? entry.name, visualIndex: index }
			: { visualIndex: 0 },
		scrollTop: nextScroll,
		matchedBy,
	};
}

export function formatStatusBadge(entries: readonly BatchEntry[]): string | undefined {
	let live = 0;
	let attention = 0;
	let review = 0;
	for (const e of entries) {
		if (e.archivedFrom) continue;
		const b = classifyBucket(e);
		if (b === "live") live++;
		else if (b === "attention") attention++;
		else if (b === "review") review++;
	}
	if (live === 0 && attention === 0 && review === 0) return undefined;
	return [live > 0 ? `∥ ${live}` : "", attention > 0 ? `! ${attention}` : "", review > 0 ? `◆ ${review}` : ""]
		.filter(Boolean)
		.join(" ");
}

// ---------------------------------------------------------------------------
// Entry signals, model/context health & detail formatting
// ---------------------------------------------------------------------------

function failedCheckItem(entry: BatchEntry) {
	const check = entry.details?.postEditCheck;
	if (!check || check.verified) return undefined;
	return check.results.find((r) => r.exitCode !== undefined && r.exitCode !== 0) ?? check.results[0];
}

function entrySignal(entry: BatchEntry): { icon: string; color: ThemeFg; tag: string } {
	if (entry.status === "blocked") {
		const msg = entry.details?.prompt?.message;
		return { icon: "!", color: "warning", tag: msg ? `blocked: ${sanitizeInline(msg)}` : "blocked" };
	}
	if (entry.lastApplyConflicts?.length) {
		return { icon: "!", color: "warning", tag: `conflict (${entry.lastApplyConflicts.length}f)` };
	}
	if (entry.details?.postEditCheck && !entry.details.postEditCheck.verified) {
		const fc = failedCheckItem(entry);
		return { icon: "✗", color: "warning", tag: fc ? `gate fail: ${sanitizeInline(fc.command)}` : "checks unverified" };
	}
	if (entry.status === "failed") {
		return {
			icon: "✗",
			color: "error",
			tag: entry.details?.failureKind === "quota" ? "quota 429" : sanitizeInline(entry.error ?? "failed"),
		};
	}
	if (entry.status === "stopping") return { icon: "■", color: "muted", tag: "stopping" };
	if (entry.status === "finalizing") return { icon: "●", color: "accent", tag: "finalizing" };
	if (entry.status === "running") {
		const step = entry.details?.recentSteps?.at(-1);
		if (step)
			return {
				icon: "●",
				color: "accent",
				tag: step.target ? `${step.tool} ${sanitizeInline(step.target)}` : step.tool,
			};
		const latest = entry.details?.pane?.trimEnd().split("\n").at(-1);
		return { icon: "●", color: "accent", tag: latest ? sanitizeInline(latest) : "running" };
	}
	if (entry.status === "queued") {
		if (entry.waitingOn?.length) return { icon: "○", color: "muted", tag: `after ${entry.waitingOn.join(",")}` };
		if (entry.queueReason === "slot") return { icon: "○", color: "muted", tag: "waiting slot" };
		if (entry.queueReason === "preparing") {
			return { icon: "○", color: "muted", tag: entry.isolation === "clone" ? "preparing clone" : "preparing" };
		}
		return { icon: "○", color: "muted", tag: entry.after?.length ? `after ${entry.after.join(",")}` : "queued" };
	}
	if (isUnappliedClone(entry)) {
		return { icon: "◆", color: "success", tag: `clone +${entry.details?.changedFiles?.length ?? 0}f · unapplied` };
	}
	if (entry.workspaceState === "applied") {
		const n = entry.details?.changedFiles?.length ?? 0;
		return { icon: "✓", color: "success", tag: n > 0 ? `applied (${n}f)` : "applied" };
	}
	if (entry.workspaceState === "reverted") return { icon: "↺", color: "muted", tag: "reverted" };
	if (entry.status === "stopped") return { icon: "■", color: "muted", tag: "stopped" };
	const out = entryOutcome(entry);
	if (out === "partial" || out === "blocked" || out === "unknown") {
		return { icon: "!", color: "warning", tag: out === "unknown" ? "unconfirmed" : out };
	}
	return { icon: "✓", color: "success", tag: out ?? "done" };
}

function formatCompactCost(entry: BatchEntry): string {
	const u = entry.details?.usage;
	if (!u) return "";
	const total = u.input + u.cacheRead + u.cacheWrite + u.output;
	const tok = total > 0 ? formatCompactTokens(total) : "";
	const usd =
		u.estimatedCostUsd && u.estimatedCostUsd > 0
			? `$${u.estimatedCostUsd < 0.01 ? u.estimatedCostUsd.toPrecision(2) : u.estimatedCostUsd.toFixed(2)}${u.settled ? "" : "*"}`
			: "";
	return [tok, usd].filter(Boolean).join(" ");
}

function contextSummary(metrics: SessionMetrics, width: number, theme: Theme): string {
	const { contextTokens, contextWindow, contextPercent, compactions } = metrics;
	const hasCounts = contextTokens !== undefined && contextWindow !== undefined && contextWindow > 0;
	const percent = contextPercent ?? (hasCounts ? (contextTokens / contextWindow) * 100 : undefined);
	const pct = percent === undefined ? undefined : Math.round(percent);
	const session = metrics.sessionCompactions;
	const resumed = session !== undefined && session > compactions;
	const count = resumed ? `compactions ${compactions} run · ${session} session` : `compactions ${compactions}`;
	const compact = resumed ? `cmp ${compactions}r/${session}s` : `cmp ${compactions}`;
	const color = compactions > 0 ? "warning" : "muted";
	if (pct === undefined) return theme.fg(color, count.length <= width ? count : compact);
	const short = `ctx ${pct}%`;
	const full = hasCounts
		? `ctx ${formatCompactTokens(contextTokens)}/${formatCompactTokens(contextWindow)} (${pct}%)`
		: short;
	const ctx = full.length + count.length + 3 <= width ? full : short;
	const comp = ctx.length + count.length + 3 <= width ? count : compact;
	return theme.fg(pct >= 80 ? "warning" : "muted", ctx) + theme.fg("muted", " · ") + theme.fg(color, comp);
}

export function formatModelDetailLines(entry: BatchEntry, width: number, theme: Theme): string[] {
	const lines: string[] = [];
	const m = effectiveModel(entry);
	const flags = [
		entry.modelPlan.fallbackUsed ? "fallback" : "",
		entry.modelPlan.diversityDegraded ? "div-degraded" : "",
		entry.modelPlan.presetUsed ? `preset:${entry.modelPlan.presetUsed}` : "",
		width >= 104 ? entry.modelPlan.family || "" : "",
	].filter(Boolean);
	lines.push(
		truncateToWidth(
			`${theme.fg("dim", "model: ")}${theme.fg("text", `${m.provider}/${m.model}:${m.thinking}`)}${flags.length ? theme.fg("muted", ` (${flags.join(", ")})`) : ""}`,
			width,
			"…",
		),
	);

	const plan = entry.modelPlan;
	if (m.divergedFromPlan) {
		const prefix = m.provider === plan.provider ? "" : `${plan.provider}/`;
		lines.push(truncateToWidth(theme.fg("warning", `plan:${prefix}${plan.model}:${plan.thinking}`), width, "…"));
	}
	const req = m.requested;
	if (req && (req.provider !== plan.provider || req.model !== plan.model || req.thinking !== plan.thinking)) {
		const preset = req.preset ? ` (preset:${req.preset})` : "";
		lines.push(
			truncateToWidth(
				theme.fg("muted", `requested: ${req.provider}/${req.model}:${req.thinking}${preset}`),
				width,
				"…",
			),
		);
	}

	const metrics = entry.details?.metrics;
	const dur = formatDuration(
		entry.details?.startedAt ?? entry.admittedAt,
		entry.details?.finishedAt ?? entry.settledAt,
	);
	const health = metrics ? [contextSummary(metrics, width, theme)] : [];
	if (dur) health.push(theme.fg("muted", `dur ${dur}`));
	if (metrics) health.push(theme.fg("muted", `${metrics.turns}t/${metrics.toolCalls} calls`));
	if (entry.workspaceState) {
		health.push(theme.fg("muted", `sandbox:${entry.workspaceState}${entry.hasRevertToken ? " (revertable)" : ""}`));
	} else if (entry.hasRevertToken) {
		health.push(theme.fg("muted", "revertable"));
	}
	if (health.length > 0) {
		const summary: string[] = [];
		for (const item of health) {
			const last = summary.at(-1);
			if (!last || visibleWidth(last) + 3 + visibleWidth(item) > width) summary.push(truncateToWidth(item, width, "…"));
			else summary[summary.length - 1] = last + theme.fg("muted", " · ") + item;
		}
		lines.splice(1, 0, ...summary);
	}

	const u = entry.details?.usage;
	if (u) {
		const inTot = u.input + u.cacheRead + u.cacheWrite;
		const total = inTot + u.output;
		const cachePct = inTot > 0 && u.cacheRead > 0 ? Math.round((u.cacheRead / inTot) * 100) : 0;
		const cost =
			u.estimatedCostUsd && u.estimatedCostUsd > 0
				? ` · ≈$${u.estimatedCostUsd < 0.01 ? u.estimatedCostUsd.toPrecision(2) : u.estimatedCostUsd.toFixed(2)}${u.settled ? "" : "*"}`
				: "";
		const txt =
			width >= 62
				? `usage: ${formatCompactTokens(total)} tok (in ${formatCompactTokens(u.input)} · cache ${formatCompactTokens(u.cacheRead)}${cachePct > 0 ? `/${cachePct}%` : ""} · out ${formatCompactTokens(u.output)})${cost}`
				: `usage: ${formatUsage(u) ?? `${formatCompactTokens(total)} tok`}`;
		lines.push(truncateToWidth(theme.fg("dim", txt), width, "…"));
	}
	return lines;
}

function renderListRow(entry: BatchEntry, selected: boolean, width: number, theme: Theme, number: number): string {
	const sig = entrySignal(entry);
	const cursor = selected ? theme.fg("accent", "› ") : "  ";
	const key = theme.fg("dim", number <= 9 ? `${number} ` : "  ");
	const nameW = Math.min(28, Math.floor(width * (width >= 50 ? 0.29 : 0.34)));
	const name = padVisible(theme.bold(sanitizeInline(entry.name)), nameW);
	const model = effectiveModel(entry);
	const profile = model.divergedFromPlan ? `${model.model}:${model.thinking}` : (model.preset ?? model.model);
	const modelCol =
		width >= 50
			? `  ${padVisible(theme.fg(model.divergedFromPlan ? "warning" : "muted", sanitizeInline(profile)), Math.min(21, Math.max(13, Math.floor(width * 0.22))))}`
			: "";
	const dur = formatDuration(
		entry.details?.startedAt ?? entry.admittedAt,
		entry.details?.finishedAt ?? entry.settledAt,
	);
	const right = width >= 36 ? theme.fg("dim", (dur ?? "").padStart(7)) : "";
	const tool = entry.status === "running" && sig.icon === "●" ? entry.details?.recentSteps?.at(-1)?.tool : undefined;
	const status = tool
		? sanitizeInline(width < 70 ? tool : `running · ${tool}`)
		: sanitizeInline(width < 70 && entry.status === "blocked" ? "waiting" : sig.tag);
	const cost = width >= 96 ? formatCompactCost(entry) : "";
	const left = `${cursor}${key}${theme.fg(sig.color, sig.icon)} ${name}${modelCol}  ${theme.fg(sig.color, status)}${cost ? theme.fg("dim", ` · ${cost}`) : ""}`;
	const line = alignRight(left, right, width);
	return selected ? applySelectedBg(theme, line, width) : padVisible(line, width);
}

type PanelTab = "Live" | "Summary" | "Transcript" | "Details" | "Diff";

function panelTabs(entry: BatchEntry): PanelTab[] {
	const done = isTerminal(entry.status);
	const tabs: PanelTab[] = [done ? "Summary" : "Live", "Transcript", "Details"];
	if (done && entry.mode === "write" && entry.details?.changedFiles?.length) tabs.push("Diff");
	return tabs;
}

function candidates(entry: BatchEntry, entries: readonly BatchEntry[], width: number, theme: Theme): string[] {
	if (!entry.seatGroup) return [];
	const group = entries.filter((e) => e.batchId === entry.batchId && e.seatGroup === entry.seatGroup);
	if (group.length < 2) return [];
	const labelW = Math.min(30, Math.max(9, width - 39));
	const row = (label: string, status: string, checks: string, changes: string, time: string) => {
		const main = `${padVisible(label, labelW)} ${padVisible(status, 10)} ${padVisible(checks, 7)} ${padVisible(changes, 10)}`;
		return alignRight(main, width >= 48 ? time : "", width);
	};
	const result = [
		theme.fg("muted", `seats[${sanitizeInline(entry.seatGroup)}]: Candidates`),
		theme.fg("dim", row("  Model", "Status", "Checks", "Changes", "Time")),
	];
	for (const seat of group) {
		const d = seat.details;
		const check = d?.postEditCheck;
		const verified = check?.results.filter((r) => r.exitCode === 0 && r.verifiedAtSeq === check.mutationSeq).length;
		const checks = check?.results.length ? `${verified}/${check.results.length}` : "–";
		const changes = d?.diffStats
			? `+${d.diffStats.additions} -${d.diffStats.deletions}`
			: d?.changedFiles
				? `${d.changedFiles.length} ${d.changedFiles.length === 1 ? "file" : "files"}`
				: "–";
		const status = entryOutcome(seat) ?? seat.status;
		const time = formatDuration(d?.startedAt ?? seat.admittedAt, d?.finishedAt ?? seat.settledAt) ?? "";
		const model = effectiveModel(seat);
		const label = sanitizeInline(
			model.divergedFromPlan ? `${model.model}:${model.thinking}` : (model.preset ?? model.model),
		);
		const selected = seat.runId === entry.runId;
		const line = row(`${selected ? "›" : " "} ${label}`, status, checks, changes, time);
		result.push(selected ? applySelectedBg(theme, line, width) : line);
	}
	return result;
}

function transcriptRows(
	entry: BatchEntry,
	history: readonly TranscriptLine[],
	width: number,
	theme: Theme,
	expanded: boolean,
): string[] {
	const rows: string[] = [];
	const completed = new Set(history.filter((l) => l.kind === "tool" && l.state !== "running").map((l) => l.toolCallId));
	for (const line of history) {
		if (line.kind === "tool" && line.toolCallId && line.state === "running" && completed.has(line.toolCallId)) continue;
		if (!line.text.trim()) continue;
		if (line.kind === "tool") {
			const icon = line.state === "running" ? "✱" : line.state === "error" ? "✗" : "✓";
			const color = line.state === "error" ? "error" : "muted";
			const text = expanded ? line.text : (line.text.split("\n", 1)[0] ?? "").replace(/:$/, "");
			const formatted = `${icon} ${text}${!expanded && line.text.includes("\n") ? " …" : ""}`;
			rows.push(...outputLines(formatted, width).map((l) => theme.fg(color, l)));
		} else {
			const label = line.kind === "user" ? "You" : sanitizeInline(entry.name);
			rows.push(theme.fg(line.kind === "user" ? "accent" : "muted", label), ...outputLines(line.text, width));
		}
	}
	const partial = entry.details?.inFlight;
	if (partial?.text) {
		const text = outputLines(partial.text, width);
		rows.push(
			theme.fg("accent", partial.kind === "tool" ? "Tool · live" : `${sanitizeInline(entry.name)} · live`),
			...(partial.kind === "tool" && !expanded ? text.slice(-2) : text),
		);
	}
	if (!rows.length && entry.details?.pane) return outputLines(entry.details.pane, width);
	if (!rows.length)
		rows.push(theme.fg("dim", isTerminal(entry.status) ? "No transcript recorded." : "Waiting for output…"));
	return rows;
}

function buildDetailLines(
	entry: BatchEntry,
	width: number,
	theme: Theme,
	allEntries: readonly BatchEntry[],
	host: HeraldUiHost,
	tab: PanelTab,
): string[] {
	const sig = entrySignal(entry);
	const lines: string[] = [
		alignRight(
			`${theme.fg(sig.color, sig.icon)} ${theme.bold(sanitizeInline(entry.name))} ${theme.fg("dim", `[${entry.mode}/${entry.isolation}]`)}`,
			theme.fg(sig.color, entry.status),
			width,
		),
		...formatModelDetailLines(entry, width, theme).slice(0, tab === "Summary" ? 2 : undefined),
	];
	if (tab === "Details") {
		lines.push(`${theme.fg("dim", "dir: ")}${middleTruncatePath(entry.workspaceDir, Math.max(10, width - 5))}`);
		lines.push(...outputLines(`task: ${entry.task}`, width));
	}
	if (tab === "Summary") {
		const body = entry.details?.handback?.summary ?? (!entry.error ? entry.details?.output : undefined);
		if (body?.trim()) lines.push(...outputLines(body.trim(), width));
		for (const blocker of entry.details?.handback?.blockers ?? []) lines.push(...outputLines(`! ${blocker}`, width));
	}

	if (entry.archivedFrom)
		lines.push(truncateToWidth(theme.fg("dim", `archived from: ${entry.archivedFrom}`), width, "…"));
	lines.push(...candidates(entry, allEntries, width, theme));
	if (entry.after?.length) {
		const wait = entry.waitingOn?.length
			? theme.fg("warning", ` (waiting: ${entry.waitingOn.join(", ")})`)
			: theme.fg("dim", " (satisfied)");
		lines.push(truncateToWidth(`${theme.fg("dim", "after: ")}${entry.after.join(", ")}${wait}`, width, "…"));
	}
	if (entry.peerGroup) {
		const ps = host.getPeerSummary?.(entry.peerGroup, entry.name);
		const info = ps
			? `${ps.total} msg${ps.total === 1 ? "" : "s"}${ps.unread > 0 ? ` (${ps.unread} unread)` : ""}`
			: `${entry.peers?.length ?? 0} peer(s)`;
		lines.push(truncateToWidth(`${theme.fg("dim", "peers: ")}${info}`, width, "…"));
	}
	if (entry.details?.prompt?.message) {
		lines.push(
			...wrapTextWithAnsi(theme.fg("warning", `prompt: ${sanitizeInline(entry.details.prompt.message)}`), width),
		);
	}
	if (entry.lastApplyConflicts?.length) {
		lines.push(
			...wrapTextWithAnsi(theme.fg("warning", `apply conflicts: ${entry.lastApplyConflicts.join(", ")}`), width),
		);
	}

	const check = entry.details?.postEditCheck;
	if (check && (check.results.length || !check.verified)) {
		const passN = check.results.filter((r) => r.exitCode === 0 && r.verifiedAtSeq === check.mutationSeq).length;
		lines.push(
			truncateToWidth(
				theme.fg(
					check.verified ? "success" : "warning",
					`checks: ${passN}/${check.results.length} ${check.verified ? "verified" : "FAILED"} (seq ${check.mutationSeq})`,
				),
				width,
				"…",
			),
		);
		for (const item of check.results) {
			const ok = item.exitCode === 0 && item.verifiedAtSeq === check.mutationSeq;
			const code = !ok && item.exitCode !== undefined ? ` (exit ${item.exitCode})` : "";
			lines.push(
				truncateToWidth(
					`  ${theme.fg(ok ? "success" : "warning", ok ? "✓" : "✗")} ${sanitizeInline(item.command)}${code}`,
					width,
					"…",
				),
			);
			if (!ok && item.outputTail) {
				for (const tl of item.outputTail.split(/\r?\n/).slice(-2)) {
					if (tl.trim()) lines.push(truncateToWidth(`    ${theme.fg("muted", sanitizeInline(tl))}`, width, "…"));
				}
			}
		}
	}
	for (const w of entry.details?.warnings ?? [])
		lines.push(...wrapTextWithAnsi(theme.fg("warning", `warn: ${sanitizeInline(w)}`), width));
	if (entry.error) lines.push(...wrapTextWithAnsi(theme.fg("error", `error: ${displayText(entry.error)}`), width));

	const changed = entry.details?.changedFiles;
	if (changed?.length) {
		const preview = changed
			.slice(0, 8)
			.map((f) => `${f.status[0]?.toUpperCase() ?? "M"}:${f.path}`)
			.join(", ");
		lines.push(
			truncateToWidth(
				`${theme.fg("dim", `files (${changed.length}): `)}${preview}${changed.length > 8 ? ` (+${changed.length - 8})` : ""}`,
				width,
				"…",
			),
		);
	}
	if (!isTerminal(entry.status) && entry.details?.recentSteps?.length) {
		if (tab === "Details") lines.push(theme.fg("dim", "recent steps:"));
		for (const st of entry.details.recentSteps.slice(-4)) {
			const ic = st.status === "running" ? "…" : st.status === "error" ? "✗" : "✓";
			const col: ThemeFg = st.status === "running" ? "accent" : st.status === "error" ? "error" : "success";
			const ms = st.durationMs !== undefined ? theme.fg("dim", ` (${Math.round(st.durationMs)}ms)`) : "";
			lines.push(
				truncateToWidth(
					`  ${theme.fg(col, ic)} ${st.tool}${st.target ? ` · ${sanitizeInline(st.target)}` : ""}${ms}`,
					width,
					"…",
				),
			);
		}
	}
	return lines;
}

// ---------------------------------------------------------------------------
// Above-editor Agents tree. Only live entries; one clock for all visible workers.
// ---------------------------------------------------------------------------

export function activeDockEntries(entries: readonly BatchEntry[]): BatchEntry[] {
	const rank = (e: BatchEntry) => (e.status === "blocked" ? 0 : e.status === "queued" ? 2 : 1);
	return entries.filter((e) => !isTerminal(e.status)).sort((a, b) => rank(a) - rank(b) || b.admittedAt - a.admittedAt);
}

export function renderRunningDock(
	entries: readonly BatchEntry[],
	width: number,
	theme: Theme,
	options: { inset?: number; detailMode?: "full" | "summary" | "errors"; height?: number; frame?: number } = {},
): { lines: string[]; rowRunIds: Array<string | undefined> } {
	const live = activeDockEntries(entries);
	if (live.length === 0 || width < DOCK_MIN_WIDTH) return { lines: [], rowRunIds: [] };
	const maxPad = Math.max(0, Math.floor((width - 20) / 2));
	const padLeft = Math.max(0, Math.min(maxPad, options.inset ?? 0));
	const contentW = Math.max(16, width - padLeft * 2);
	const prefix = padLeft > 0 ? " ".repeat(padLeft) : "";
	const visible = live.slice(0, (options.height ?? 24) >= 24 ? 3 : 2);
	const overflow = live.length - visible.length;
	const blocked = live.filter((entry) => entry.status === "blocked").length;
	const queued = live.filter((entry) => entry.status === "queued").length;
	const running = live.length - blocked - queued;
	const summary = [blocked && `${blocked} blocked`, running && `${running} running`, queued && `${queued} queued`]
		.filter(Boolean)
		.join(" · ");
	const more = overflow ? ` · +${overflow} more` : "";
	const title = `${theme.fg(blocked ? "warning" : "accent", "●")} ${theme.fg("text", "Agents")}`;
	const full = ` (${summary})${more}`;
	const short = ` ${live.length}${blocked ? ` !${blocked}` : ""}${overflow ? ` +${overflow}` : ""}`;
	const space = contentW - visibleWidth(title);
	const counts = visibleWidth(full) <= space ? full : short;
	const hint = [" · Alt+H panel", " · Alt+H"].find((text) => visibleWidth(counts + text) <= space);
	const header = title + theme.fg("dim", counts + (hint ?? ""));
	const lines = [prefix + truncateToWidth(header, contentW, "…")];
	const rowRunIds: Array<string | undefined> = [undefined];

	for (const [index, entry] of visible.entries()) {
		const sig = entrySignal(entry);
		const branch = theme.fg("dim", index === visible.length - 1 ? "└─ " : "├─ ");
		const active = entry.status === "running" && sig.icon === "●";
		const icon = theme.fg(
			sig.color,
			active ? (STAR_FRAMES[(options.frame ?? 0) % STAR_FRAMES.length] ?? "✱") : sig.icon,
		);
		const name = sanitizeInline(entry.name);
		const model = effectiveModel(entry);
		const profile = model.divergedFromPlan
			? `${model.model}:${model.thinking}`
			: (model.preset ?? entry.details?.profile);
		let row = `${branch}${icon} ${theme.fg("text", name)}`;
		const badge = profile ? ` [${sanitizeInline(profile)}]` : "";
		if (badge && visibleWidth(row + badge) + 18 <= contentW) {
			row += theme.fg(model.divergedFromPlan ? "warning" : "muted", badge);
		}
		if (active) {
			const duration = formatDuration(entry.details?.startedAt ?? entry.admittedAt);
			if (duration) row += theme.fg("dim", ` · ${duration}`);
			if ((options.detailMode ?? "full") === "full" && sig.tag !== "running") {
				row += theme.fg("muted", ` │ ${sanitizeInline(sig.tag)}`);
			}
		} else {
			const status = entry.status === "blocked" ? entry.details?.prompt?.message || "Waiting for input" : sig.tag;
			row += theme.fg(sig.color, ` · ${sanitizeInline(status)}`);
		}
		lines.push(prefix + truncateToWidth(row, contentW, "…"));
		rowRunIds.push(entry.runId);
	}
	return { lines, rowRunIds };
}

// ---------------------------------------------------------------------------
// Adaptive Alt+H Monitor Overlay (1B lifeline x/s + rich model/context detail)
// ---------------------------------------------------------------------------

function outputLines(text: string, width: number): string[] {
	return wrapTextWithAnsi(displayText(text).replaceAll("\t", "    ").trimEnd(), Math.max(1, width));
}

interface DisplayListRow {
	kind: "header" | "item";
	text?: string;
	entry?: BatchEntry;
}

interface PanelSource {
	runId: string;
	kind: "Transcript" | "Diff";
	history?: TranscriptLine[];
	diff?: string;
	error?: string;
	loading?: boolean;
	again?: boolean;
}

interface WorkerChat {
	runId: string;
	input: Input;
	status?: string;
	sending?: boolean;
	ackTimer?: ReturnType<typeof setTimeout>;
	offset: number;
	maxOffset: number;
	rows: string[];
}

interface PanelAction {
	label: string;
	key: string;
	active?: boolean;
}

export class HeraldMonitorOverlay implements Component, Focusable {
	focused = false;
	readonly capturesViewportInput = true;
	private anchor: AnchorState;
	private listDisplayScroll = 0;
	private detailScroll = 0;
	private detailMaxScroll = 0;
	private tab?: PanelTab;
	private source?: PanelSource;
	private showTools = false;
	private hits: Array<{ x: number; end: number; y: number; key: string }> = [];
	private disposed = false;
	private compact = false;
	private chat?: WorkerChat;
	private reader?: { runId: string; text: string; offset: number; maxOffset: number };
	private filter: MonitorFilter = "all";
	private showArchived = false;
	private notice = "";
	private noticeTone: ThemeFg = "muted";
	private confirmStop?: { runId: string; name: string };
	private steerDraft?: { runId: string; name: string; text: string; busy?: boolean };
	private throttleTimer?: ReturnType<typeof setTimeout>;
	private isSplitLayout = false;
	private listPaneWidth = 0;
	private listStartY = 3;
	private listEndY = 3;
	private listRowRunIds: Array<string | undefined> = [];

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly host: HeraldUiHost,
		private readonly done: () => void,
		private readonly opts: MonitorOverlayOptions,
	) {
		this.anchor = { runId: opts.initialRunId, visualIndex: 0 };
		if (opts.initialChat) {
			const initial = host.getEntries().find((e) => e.runId === opts.initialRunId);
			if (initial?.status === "running") this.openChat(initial);
		}
	}

	invalidate(): void {}
	dispose(): void {
		this.disposed = true;
		this.closeChat();
		this.source = undefined;
		clearTimeout(this.throttleTimer);
		this.throttleTimer = undefined;
	}
	scheduleRefresh(): void {
		if (this.disposed || this.throttleTimer) return;
		this.throttleTimer = setTimeout(() => {
			this.throttleTimer = undefined;
			if (this.source?.kind === "Transcript") void this.refreshSource(this.source);
			this.tui.requestRender();
		}, OVERLAY_THROTTLE_MS);
		this.throttleTimer.unref?.();
	}

	private async refreshSource(source: PanelSource): Promise<void> {
		if (source.loading) {
			source.again = true;
			return;
		}
		source.loading = true;
		try {
			if (source.kind === "Transcript") source.history = (await this.host.readTranscript?.(source.runId)) ?? [];
			else source.diff = await this.host.readDiff?.(source.runId);
			source.error = undefined;
		} catch (err) {
			source.error = sanitizeInline(errorMessage(err));
		} finally {
			source.loading = false;
			if (!this.disposed && this.source === source) {
				this.tui.requestRender();
				if (source.again) {
					source.again = false;
					void this.refreshSource(source);
				}
			}
		}
	}

	private dataFor(entry: BatchEntry, kind: PanelSource["kind"]): PanelSource {
		if (this.source?.runId !== entry.runId || this.source.kind !== kind) {
			this.source = { runId: entry.runId, kind };
			void this.refreshSource(this.source);
		}
		return this.source;
	}

	private chooseTab(tab?: PanelTab): void {
		this.tab = tab;
		this.source = undefined;
		this.notice = "";
		this.detailScroll = 0;
		this.showTools = false;
	}

	private actions(actions: PanelAction[], width: number, x: number, y: number): string {
		let line = "";
		for (const action of actions) {
			const gap = line ? "  " : "";
			const start = visibleWidth(line) + gap.length;
			const end = start + visibleWidth(action.label);
			if (end > width) continue;
			this.hits.push({ x: x + start, end: x + end, y, key: action.key });
			line += gap + this.theme.fg(action.active ? "accent" : "muted", action.label);
		}
		return line;
	}

	private openChat(entry: BatchEntry): void {
		this.chooseTab();
		const input = new Input({
			placeholder: "Send instructions…",
			placeholderStyle: (text) => this.theme.fg("dim", text),
		});
		const chat: WorkerChat = { runId: entry.runId, input, offset: 0, maxOffset: 0, rows: [] };
		this.chat = chat;
		input.onSubmit = (text) => void this.sendChat(chat, text);
		this.dataFor(entry, "Transcript");
	}

	private closeChat(): void {
		if (!this.chat) return;
		clearTimeout(this.chat.ackTimer);
		this.chat = undefined;
		this.chooseTab();
	}

	private canSend(entry?: BatchEntry): boolean {
		return entry?.status === "running" && !!this.host.steerRun && !this.host.getBranchMeta?.().isPlanning;
	}

	private async sendChat(chat: WorkerChat, text: string): Promise<void> {
		const current = this.host.getEntries().find((e) => e.runId === chat.runId);
		const msg = text.trim();
		if (!msg || this.chat !== chat || chat.sending || !this.canSend(current) || !this.host.steerRun) return;
		chat.input.setValue("");
		chat.sending = true;
		chat.offset = 0;
		const status = (state: string, reason?: string) => {
			chat.status = sanitizeInline(`You · ${state}${reason ? ` (${reason})` : ""} · ${msg}`);
			if (this.chat === chat) this.tui.requestRender();
		};
		status("Sending");
		try {
			const delivery = await this.host.steerRun(chat.runId, msg, this.opts.signal);
			if (this.chat !== chat) return;
			if (!delivery.ok) {
				status("Not delivered", delivery.message);
				if (!chat.input.getValue()) chat.input.setValue(msg);
			} else if (delivery.state === "queued") {
				status("Queued");
				const check = async () => {
					chat.ackTimer = undefined;
					if (this.chat !== chat || this.opts.signal.aborted) return;
					const ack = await delivery.readAck?.().catch(() => undefined);
					if (this.chat !== chat) return;
					const job = this.host.getEntries().find((e) => e.runId === chat.runId);
					if (ack?.state === "delivered") status("Delivered");
					else if (ack?.state === "undelivered") status("Not delivered", ack.reason);
					else if (!job || isTerminal(job.status) || !delivery.readAck) status("Delivery unconfirmed");
					else {
						chat.ackTimer = setTimeout(check, 500);
						chat.ackTimer.unref?.();
						return;
					}
					chat.sending = false;
				};
				await check();
			} else status("Delivered");
		} catch (err) {
			status("Not delivered", errorMessage(err));
			if (!chat.input.getValue()) chat.input.setValue(msg);
		} finally {
			if (!chat.ackTimer) chat.sending = false;
		}
	}

	private handleChatInput(chat: WorkerChat, data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "alt+h")) this.closeChat();
		else if (matchesKey(data, "pageUp")) this.scrollBy(-Math.max(1, this.resolveMaxRows() - 6));
		else if (matchesKey(data, "pageDown")) this.scrollBy(Math.max(1, this.resolveMaxRows() - 6));
		else if (matchesKey(data, "end") && !chat.input.getValue()) chat.offset = 0;
		else if (matchesKey(data, "tab")) {
			this.showTools = !this.showTools;
			chat.offset = 0;
		} else if (this.canSend(this.host.getEntries().find((e) => e.runId === chat.runId))) chat.input.handleInput(data);
		this.tui.requestRender();
	}

	private renderChat(chat: WorkerChat, entry: BatchEntry, width: number, height: number): string[] {
		this.listStartY = this.listEndY = 0;
		const name = sanitizeInline(entry.name);
		const model = effectiveModel(entry);
		const metrics = entry.details?.metrics;
		const source = this.dataFor(entry, "Transcript");
		const bodyH = height - 5;
		if (!chat.offset) {
			chat.rows = transcriptRows(entry, source.history ?? [], width, this.theme, this.showTools);
			if (source.error) chat.rows.push(this.theme.fg("error", source.error));
		}
		chat.maxOffset = Math.max(0, chat.rows.length - bodyH);
		chat.offset = Math.min(chat.offset, chat.maxOffset);
		const end = chat.rows.length - chat.offset;
		const body = chat.rows.slice(Math.max(0, end - bodyH), end);
		while (body.length < bodyH) body.push("");
		const canSend = this.canSend(entry);
		chat.input.focused = canSend && this.focused;
		const prompt = canSend
			? (chat.input.render(width)[0] ?? "")
			: this.theme.fg(
					"muted",
					this.host.getBranchMeta?.().isPlanning ? "Plan mode · read only" : `${entry.status} · read only`,
				);
		const state = chat.offset ? "Paused" : isTerminal(entry.status) ? entry.status : "Following live output";
		const actions = [
			{ label: "Esc Back", key: "\x1b" },
			{ label: this.showTools ? "Tab Fold" : "Tab Tools", key: "\t" },
		];
		if (canSend && !chat.sending) actions.unshift({ label: "Enter Send", key: "\r" });
		actions.push({ label: "PgUp History", key: "\x1b[5~" }, { label: "End Follow", key: "\x1b[F" });
		return [
			alignRight(
				this.theme.bold(name),
				this.theme.fg("muted", `${sanitizeInline(model.model)}:${model.thinking}`),
				width,
			),
			metrics ? contextSummary(metrics, width, this.theme) : this.theme.fg("muted", entry.status),
			...body,
			alignRight(chat.status ?? "", this.theme.fg(chat.offset ? "warning" : "accent", state), width),
			prompt,
			this.actions(actions, width, 0, height - 1),
		].map((line) => (visibleWidth(line) > width ? truncateToWidth(line, width, "…") : line));
	}

	private resolveMaxRows(): number {
		return Math.max(6, this.opts.maxRowsOverride ?? Math.floor((this.tui.terminal.rows || 24) * 0.86));
	}
	private currentOrdered() {
		return orderMonitorEntries(this.host.getEntries(), { showArchived: this.showArchived, filter: this.filter });
	}
	private currentSelection() {
		const ordered = this.currentOrdered();
		const res = resolveAnchoredSelection(ordered.items, this.anchor, 0, Math.max(1, ordered.items.length));
		if (this.anchor.runId !== res.entry?.runId) this.chooseTab();
		if (this.chat && this.chat.runId !== res.entry?.runId) this.closeChat();
		if (this.reader && this.reader.runId !== res.entry?.runId) this.reader = undefined;
		this.anchor = res.nextAnchor;
		return { ...ordered, selectedIndex: res.index, selected: res.entry };
	}
	private selectByIndex(items: readonly BatchEntry[], nextIdx: number): void {
		const clamped = Math.max(0, Math.min(items.length - 1, nextIdx));
		const chosen = items[clamped];
		if (!chosen) return;
		if (chosen.runId !== this.anchor.runId) this.chooseTab();
		this.anchor = {
			runId: chosen.runId,
			agentId: chosen.agentId,
			baseName: chosen.archivedFrom ?? chosen.name,
			visualIndex: clamped,
		};
		this.notice = "";
	}
	private setNotice(text: string, tone: ThemeFg = "muted"): void {
		this.notice = sanitizeInline(text);
		this.noticeTone = tone;
		this.tui.requestRender();
	}

	private handleSubPrompt(data: string): boolean {
		if (this.confirmStop) {
			if (isKeyRepeat(data) || KITTY_MODIFIER_ONLY_RE.test(data)) return true;
			const pending = this.confirmStop;
			this.confirmStop = undefined;
			if (
				matchesKey(data, "y") ||
				matchesKey(data, "shift+y") ||
				matchesKey(data, "enter") ||
				matchesKey(data, "return")
			) {
				const res = this.host.stopRun?.(pending.runId) ?? { ok: false, message: "Stop action unavailable." };
				this.setNotice(res.message, res.ok ? "warning" : "error");
			} else {
				this.setNotice("Stop cancelled.", "dim");
			}
			return true;
		}
		if (!this.steerDraft) return false;
		const draft = this.steerDraft;
		if (draft.busy) return true;
		if (matchesKey(data, "escape")) {
			this.steerDraft = undefined;
			this.setNotice("Steer cancelled.", "dim");
		} else if (matchesKey(data, "enter") || matchesKey(data, "return")) {
			const msg = draft.text.trim();
			if (!msg || !this.host.steerRun) {
				this.steerDraft = undefined;
				this.setNotice(msg ? "Steer action unavailable." : "Empty steer message ignored.", "dim");
			} else {
				draft.busy = true;
				this.setNotice(`Sending steer to ${draft.name}…`, "accent");
				void this.host
					.steerRun(draft.runId, msg, this.opts.signal)
					.then((ack) => {
						this.steerDraft = undefined;
						this.setNotice(ack.message, ack.ok ? "success" : "warning");
					})
					.catch((err) => {
						this.steerDraft = undefined;
						this.setNotice(errorMessage(err), "error");
					});
			}
		} else if (matchesKey(data, "backspace")) {
			const segs = [...GRAPHEME_SEG.segment(draft.text)].map((s) => s.segment);
			segs.pop();
			draft.text = segs.join("");
			this.tui.requestRender();
		} else {
			const clean = sanitizeDraftInput(data);
			if (clean) {
				draft.text += clean;
				this.tui.requestRender();
			}
		}
		return true;
	}

	private scrollBy(rows: number): void {
		if (this.chat) {
			this.chat.offset = Math.max(0, Math.min(this.chat.maxOffset, this.chat.offset - rows));
		} else if (this.reader) {
			this.reader.offset = Math.max(0, Math.min(this.reader.maxOffset, this.reader.offset - rows));
		} else {
			this.detailScroll = Math.max(0, Math.min(this.detailMaxScroll, this.detailScroll + rows));
		}
	}

	handleInput(data: string): void {
		if (isKeyRelease(data) || this.handleSubPrompt(data)) return;
		if (this.chat) {
			this.handleChatInput(this.chat, data);
			return;
		}
		if (this.compact && this.tab && matchesKey(data, "escape") && !this.reader) {
			this.chooseTab();
			this.tui.requestRender();
			return;
		}
		const isRepeat = isKeyRepeat(data);
		if (this.reader && !isRepeat && (matchesKey(data, "escape") || matchesKey(data, "o"))) {
			this.reader = undefined;
			this.tui.requestRender();
			return;
		}
		if (!isRepeat && (matchesKey(data, "escape") || matchesKey(data, "q") || matchesKey(data, "alt+h"))) {
			this.done();
			return;
		}
		const { items, selectedIndex, selected } = this.currentSelection();
		if (!isRepeat && selected && !this.reader) {
			const tabs = panelTabs(selected);
			const key = decodePrintableKey(data) ?? data;
			if (/^[1-9]$/.test(key) && Number(key) <= items.length) {
				this.selectByIndex(items, Number(key) - 1);
			} else if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
				const pos = this.tab ? Math.max(0, tabs.indexOf(this.tab)) : 0;
				this.chooseTab(tabs[(pos + (matchesKey(data, "shift+tab") ? -1 : 1) + tabs.length) % tabs.length]);
			} else if (matchesKey(data, "t")) this.chooseTab(this.tab === "Transcript" ? undefined : "Transcript");
			else if (matchesKey(data, "d") && tabs.includes("Diff")) this.chooseTab(this.tab === "Diff" ? undefined : "Diff");
			else if (matchesKey(data, "v") && this.tab === "Transcript") {
				this.showTools = !this.showTools;
				this.detailScroll = 0;
			} else if (matchesKey(data, "enter") || matchesKey(data, "return")) {
				if (selected.status === "running") this.openChat(selected);
				else this.chooseTab(isTerminal(selected.status) ? "Summary" : "Details");
			} else {
				this.handleMonitorInput(data, items, selectedIndex, selected, isRepeat);
				return;
			}
			this.tui.requestRender();
			return;
		}
		this.handleMonitorInput(data, items, selectedIndex, selected, isRepeat);
	}

	private handleMonitorInput(
		data: string,
		items: readonly BatchEntry[],
		selectedIndex: number,
		selected: BatchEntry | undefined,
		isRepeat: boolean,
	): void {
		if (this.reader && matchesKey(data, "end")) {
			this.reader.offset = 0;
			this.tui.requestRender();
			return;
		}
		if (!isRepeat && matchesKey(data, "o") && selected && !isTerminal(selected.status)) {
			this.reader = { runId: selected.runId, text: selected.details?.pane ?? "", offset: 0, maxOffset: 0 };
			this.notice = "";
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "up") || matchesKey(data, "k")) {
			this.selectByIndex(items, selectedIndex - 1);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "down") || matchesKey(data, "j")) {
			this.selectByIndex(items, selectedIndex + 1);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "pageUp") || matchesKey(data, "[")) {
			this.scrollBy(this.reader ? -Math.max(1, this.resolveMaxRows() - 3) : -6);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "pageDown") || matchesKey(data, "]")) {
			this.scrollBy(this.reader ? Math.max(1, this.resolveMaxRows() - 3) : 6);
			this.tui.requestRender();
			return;
		}
		if (isRepeat) return;
		if (matchesKey(data, "f")) {
			this.filter = this.filter === "all" ? "active" : this.filter === "active" ? "review" : "all";
			this.detailScroll = 0;
			this.setNotice(`Filter: ${this.filter}`, "dim");
		} else if (matchesKey(data, "a")) {
			this.showArchived = !this.showArchived;
			this.setNotice(this.showArchived ? "Showing archived runs." : "Hiding archived runs.", "dim");
		} else if (matchesKey(data, "c") && selected) {
			try {
				const attach = selected.status === "blocked" && selected.details?.attachCommand;
				copyToClipboard(attach || selected.workspaceDir);
				this.setNotice(
					attach ? "Copied terminal attach command." : `Copied dir: ${middleTruncatePath(selected.workspaceDir, 48)}`,
					"success",
				);
			} catch (err) {
				this.setNotice(`Copy failed: ${errorMessage(err)}`, "warning");
			}
		} else if (matchesKey(data, "x") && selected) {
			if (isTerminal(selected.status)) {
				this.setNotice(`"${selected.name}" is already ${selected.status}.`, "dim");
				return;
			}
			this.confirmStop = { runId: selected.runId, name: selected.name };
			this.notice = "";
			this.tui.requestRender();
		} else if (matchesKey(data, "s") && selected) {
			if (this.host.getBranchMeta?.().isPlanning) {
				this.setNotice("Plan mode: steer is disabled.", "warning");
				return;
			}
			if (selected.status !== "running" && selected.status !== "blocked") {
				this.setNotice(`Cannot steer "${selected.name}" while ${selected.status}.`, "dim");
				return;
			}
			this.steerDraft = { runId: selected.runId, name: selected.name, text: "" };
			this.notice = "";
			this.tui.requestRender();
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "click" && event.button === "left" && !this.steerDraft && !this.confirmStop) {
			const hit = this.hits.find((h) => event.y === h.y && event.x >= h.x && event.x < h.end);
			if (hit) {
				if (hit.key.startsWith("tab:")) {
					this.chooseTab(hit.key.slice(4) as PanelTab);
					this.tui.requestRender();
				} else this.handleInput(hit.key);
				return { handled: true, focus: true };
			}
		}
		const inList =
			event.y >= this.listStartY &&
			event.y < this.listEndY &&
			(!this.isSplitLayout || event.x < this.listPaneWidth + 3);
		if (event.type === "wheel" && event.wheelDelta) {
			if (inList) {
				const { items, selectedIndex } = this.currentSelection();
				this.selectByIndex(items, selectedIndex + Math.sign(event.wheelDelta));
			} else {
				this.scrollBy(Math.sign(event.wheelDelta) * 3);
			}
			this.tui.requestRender();
			return { handled: true, focus: true };
		}
		if (event.type === "press" && event.button === "left") return { handled: true, focus: true };
		if (event.type === "click" && event.button === "left" && inList) {
			const runId = this.listRowRunIds[event.y - this.listStartY];
			if (runId) {
				const { items } = this.currentOrdered();
				const idx = items.findIndex((e) => e.runId === runId);
				if (idx >= 0) {
					this.selectByIndex(items, idx);
					this.tui.requestRender();
				}
			}
			return { handled: true, focus: true };
		}
		return undefined;
	}

	private sliceList(
		items: readonly BatchEntry[],
		counts: Record<MonitorBucket, number>,
		selectedRunId: string | undefined,
		budget: number,
		rowW: number,
	): { rendered: string[]; rowRunIds: Array<string | undefined> } {
		const rows: DisplayListRow[] = [];
		let selRow = 0;
		let curBucket: MonitorBucket | undefined;
		for (const entry of items) {
			const b = classifyBucket(entry);
			if (b !== curBucket) {
				curBucket = b;
				rows.push({
					kind: "header",
					text: padVisible(this.theme.fg(BUCKET_META[b].color, `─ ${BUCKET_META[b].title} (${counts[b]})`), rowW),
				});
			}
			if (entry.runId === selectedRunId) selRow = rows.length;
			rows.push({ kind: "item", entry });
		}
		if (rows.length === 0) {
			this.listDisplayScroll = 0;
			return { rendered: [padVisible(this.theme.fg("dim", "No matching Herald runs."), rowW)], rowRunIds: [undefined] };
		}
		let top = Math.max(0, this.listDisplayScroll);
		if (selRow < top) top = selRow > 0 && rows[selRow - 1]?.kind === "header" ? selRow - 1 : selRow;
		else if (selRow > 0 && rows[selRow - 1]?.kind === "header" && top === selRow) top = selRow - 1;
		else if (selRow >= top + budget) top = selRow - budget + 1;
		this.listDisplayScroll = Math.max(0, Math.min(top, Math.max(0, rows.length - budget)));
		const rendered: string[] = [];
		const rowRunIds: Array<string | undefined> = [];
		for (const r of rows.slice(this.listDisplayScroll, this.listDisplayScroll + budget)) {
			if (r.kind === "header") {
				rendered.push(r.text ?? "");
				rowRunIds.push(undefined);
			} else if (r.entry) {
				rendered.push(
					renderListRow(r.entry, r.entry.runId === selectedRunId, rowW, this.theme, items.indexOf(r.entry) + 1),
				);
				rowRunIds.push(r.entry.runId);
			}
		}
		return { rendered, rowRunIds };
	}

	private liveTail(entry: BatchEntry | undefined, width: number, budget: number): string[] {
		const text = entry?.details?.pane;
		if (!entry || isTerminal(entry.status) || !text?.trim() || budget < 2) return [];
		const rows = outputLines(text, width).slice(1 - budget);
		const source = entry.details?.paneKind === "tool" ? "tool" : "reply";
		return [
			truncateToWidth(this.theme.fg("accent", `─ Live output · ${source} · o expand`), width, "…"),
			...rows.map((line) => this.theme.fg("text", line)),
		];
	}

	private detailRows(entry: BatchEntry | undefined, width: number, budget: number, x: number, y: number): string[] {
		if (!entry) return [];
		const tabs = panelTabs(entry);
		const tab = this.tab && tabs.includes(this.tab) ? this.tab : (tabs[0] ?? "Details");
		const bar =
			budget >= 6 || tab !== "Live"
				? [
						this.actions(
							tabs.map((t) => ({ label: t === tab ? `[${t}]` : t, key: `tab:${t}`, active: t === tab })),
							width,
							x,
							y,
						),
					]
				: [];
		const tail = tab === "Live" ? this.liveTail(entry, width, Math.max(2, Math.ceil((budget - bar.length) / 2))) : [];
		const room = budget - tail.length - bar.length;
		let details: string[];
		if (tab === "Diff" || tab === "Transcript") {
			const source = this.dataFor(entry, tab);
			if (source.error) details = [this.theme.fg("error", source.error)];
			else if (tab === "Transcript")
				details = transcriptRows(entry, source.history ?? [], width, this.theme, this.showTools);
			else if (source.diff) {
				details = [
					this.theme.fg("dim", "Read-only · snapshot at finish"),
					...outputLines(source.diff, width).map((line) =>
						this.theme.fg(
							line.startsWith("+")
								? "success"
								: line.startsWith("-")
									? "error"
									: line.startsWith("@@")
										? "accent"
										: "muted",
							line,
						),
					),
				];
			} else details = [this.theme.fg("dim", source.loading ? "Loading diff…" : "No saved diff for this run.")];
		} else details = buildDetailLines(entry, width, this.theme, this.host.getEntries(), this.host, tab);
		this.detailMaxScroll = Math.max(0, details.length - room);
		this.detailScroll = Math.min(this.detailScroll, this.detailMaxScroll);
		const rows = details.slice(this.detailScroll, this.detailScroll + room);
		if (tab === "Live" && room < 3 && !this.detailScroll && entry.details?.metrics) {
			// The selected row already names the worker. Keep both model and context above the live tail.
			rows[0] = contextSummary(entry.details.metrics, width, this.theme);
		}
		while (rows.length < room) rows.push("");
		return bar.concat(rows, tail);
	}

	private renderFooterLine(selected: BatchEntry | undefined, innerW: number, y = this.resolveMaxRows() - 1): string {
		if (this.confirmStop) {
			return truncateToWidth(
				this.theme.fg("warning", `Stop "${sanitizeInline(this.confirmStop.name)}"? [y] confirm · [n/Esc] cancel`),
				innerW,
				"…",
			);
		}
		if (this.steerDraft) {
			const suffixText = this.steerDraft.busy ? " […]" : innerW >= 56 ? " [Enter · Esc]" : " [↵]";
			const suffix = this.theme.fg("dim", suffixText);
			const suffixW = visibleWidth(suffixText);
			const minInputCols = Math.max(8, Math.floor(innerW * 0.4));
			const maxNameCols = Math.max(4, innerW - suffixW - minInputCols - 10);
			const shortName = truncateToWidth(sanitizeInline(this.steerDraft.name), maxNameCols, "…");
			const prefix = this.theme.fg("accent", `Steer ${shortName} > `);
			const cursor = this.focused ? `${CURSOR_MARKER}▏` : "▏";
			const avail = Math.max(4, innerW - visibleWidth(prefix) - suffixW - 1);
			const tw = visibleWidth(this.steerDraft.text);
			const vis = tw > avail ? sliceByColumn(this.steerDraft.text, tw - avail, avail, true) : this.steerDraft.text;
			return truncateToWidth(`${prefix}${vis}${cursor}${suffix}`, innerW, "…");
		}
		if (this.notice) return truncateToWidth(this.theme.fg(this.noticeTone, this.notice), innerW, "…");
		if (this.reader) {
			const hint = innerW < 54 ? "PgUp/Dn · End live · Esc back" : "PgUp/Dn scroll · End follow latest · o/Esc back";
			return truncateToWidth(this.theme.fg("muted", hint), innerW, "…");
		}
		const parts: PanelAction[] = [];
		const add = (key: string, label: string) => parts.push({ key, label });
		if (selected) {
			const running = selected.status === "running";
			const done = isTerminal(selected.status);
			if (this.tab === "Transcript") add("v", this.showTools ? "v Fold tools" : "v Expand tools");
			add("\r", running ? "Enter Chat" : done ? "Enter Summary" : "Enter Inspect");
			if (selected.status === "blocked" && selected.details?.attachCommand) add("c", "c Attach cmd");
			if (running && this.host.steerRun && !this.host.getBranchMeta?.().isPlanning) add("s", "s Steer");
			if (!done) add("o", "o Output");
			if (!done && selected.status !== "stopping" && this.host.stopRun) add("x", "x Stop");
			if (panelTabs(selected).includes("Diff")) add("d", "d Diff");
			add("\t", "Tab View");
			add("t", "t History");
			if (selected.status !== "blocked" || !selected.details?.attachCommand) add("c", "c Copy dir");
		}
		add("f", `f:${this.filter}`);
		add("a", this.showArchived ? "a:arch+" : "a:arch");
		const esc = this.compact && this.tab ? "Esc Back" : "Esc Close";
		const row = this.actions(parts, Math.max(0, innerW - esc.length - 2), this.compact ? 0 : 2, y);
		const close = this.actions([{ key: "\x1b", label: esc }], innerW, (this.compact ? 0 : 2) + innerW - esc.length, y);
		return alignRight(row, close, innerW);
	}

	render(width: number): string[] {
		const maxRows = this.resolveMaxRows();
		this.hits = [];
		this.compact = width < 48 || maxRows < 14;
		const { items, counts, hiddenArchived, selected } = this.currentSelection();
		if (this.chat && selected) return this.renderChat(this.chat, selected, width, maxRows);
		if (this.reader && selected) {
			this.listStartY = this.listEndY = 0;
			const view = this.reader;
			const height = maxRows - 2;
			const ended = isTerminal(selected.status);
			if (!view.offset && !ended) view.text = selected.details?.pane ?? "";
			const text = view.text || (ended ? selected.details?.output || "No output." : "Waiting for output…");
			const lines = outputLines(text, width);
			view.maxOffset = Math.max(0, lines.length - height);
			view.offset = Math.min(view.offset, view.maxOffset);
			const end = lines.length - view.offset;
			const rows = lines.slice(Math.max(0, end - height), end);
			while (rows.length < height) rows.push("");
			const label = view.offset
				? this.theme.fg("warning", "Paused")
				: ended
					? selected.status
					: this.theme.fg("accent", "Live");
			const metrics = selected.details?.metrics;
			const info = metrics
				? `${contextSummary(metrics, width - visibleWidth(label) - 12, this.theme)} · ${label}`
				: label;
			return [
				alignRight(this.theme.bold(sanitizeInline(selected.name)), info, width),
				...rows.map((line) => truncateToWidth(line, width, "…")),
				this.renderFooterLine(selected, width),
			];
		}
		if (this.compact && this.tab && selected) {
			this.listStartY = this.listEndY = 0;
			return [
				truncateToWidth(this.theme.bold(sanitizeInline(selected.name)), width, "…"),
				...this.detailRows(selected, width, maxRows - 2, 0, 1).map((row) => truncateToWidth(row, width, "…")),
				this.renderFooterLine(selected, width),
			];
		}
		if (this.compact) {
			this.isSplitLayout = false;
			this.listStartY = 1;
			const tail = this.liveTail(selected, width, Math.min(5, Math.floor((maxRows - 2) / 2)));
			const sliced = this.sliceList(items, counts, selected?.runId, maxRows - 2 - tail.length, width);
			this.listRowRunIds = sliced.rowRunIds;
			this.listEndY = 1 + sliced.rendered.length;
			const title = this.theme.bold(`∥ Herald (${items.length})`);
			const info = selected?.details?.metrics
				? contextSummary(selected.details.metrics, width - visibleWidth(title) - 1, this.theme)
				: `compact ${width}x${maxRows}`;
			return [
				alignRight(title, info, width),
				...sliced.rendered,
				...tail,
				this.renderFooterLine(selected, width, this.listEndY + tail.length),
			].slice(0, maxRows);
		}

		const innerW = width - 4;
		const border = (l: string, r: string) => this.theme.fg("border", `${l}${"─".repeat(width - 2)}${r}`);
		const frame = (c: string) =>
			`${this.theme.fg("border", "│")} ${padVisible(c, innerW)} ${this.theme.fg("border", "│")}`;
		const meta = this.host.getBranchMeta?.();
		const wide = innerW >= 88;
		const stats = [
			counts.attention
				? this.theme.fg(
						"warning",
						wide
							? `${counts.attention} ${counts.attention === 1 ? "needs" : "need"} attention`
							: `!${counts.attention}`,
					)
				: "",
			counts.live ? this.theme.fg("accent", wide ? `${counts.live} working` : `●${counts.live}`) : "",
			counts.review ? this.theme.fg("success", wide ? `${counts.review} ready` : `◆${counts.review}`) : "",
			meta ? this.theme.fg("dim", `${meta.activeSlots}/${meta.maxConcurrent} slots`) : "",
			meta?.isPlanning ? this.theme.fg("warning", "plan") : "",
			meta?.contract ? this.theme.fg("dim", "contract") : "",
			hiddenArchived ? this.theme.fg("dim", `+${hiddenArchived} arch`) : "",
		].filter(Boolean);
		const titleLeft = `${this.theme.bold("Herald Agents")}${this.filter !== "all" ? this.theme.fg("accent", ` [${this.filter}]`) : ""}`;
		const titleRight =
			stats.length > 0 ? stats.join(this.theme.fg("dim", " · ")) : this.theme.fg("dim", `${items.length} runs`);
		const out: string[] = [border("╭", "╮"), frame(alignRight(titleLeft, titleRight, innerW)), border("├", "┤")];
		const isSplit = width >= 120 && maxRows >= 16;
		this.isSplitLayout = isSplit;
		this.listStartY = out.length;
		if (isSplit) {
			const bodyBudget = Math.max(4, maxRows - 6);
			const leftW = Math.floor(innerW * 0.44);
			const rightW = innerW - leftW - 3;
			this.listPaneWidth = leftW;
			const sliced = this.sliceList(items, counts, selected?.runId, bodyBudget, leftW);
			this.listRowRunIds = sliced.rowRunIds;
			this.listEndY = this.listStartY + bodyBudget;
			const detailVis = this.detailRows(selected, rightW, bodyBudget, leftW + 5, out.length);
			for (let r = 0; r < bodyBudget; r++) {
				out.push(
					frame(
						`${padVisible(sliced.rendered[r] ?? "", leftW)} ${this.theme.fg("border", "│")} ${padVisible(detailVis[r] ?? "", rightW)}`,
					),
				);
			}
		} else {
			const bodyBudget = Math.max(5, maxRows - 7);
			const listLimit = Math.max(3, Math.min(8, Math.floor(bodyBudget * 0.46)));
			this.listPaneWidth = innerW;
			const sliced = this.sliceList(items, counts, selected?.runId, listLimit, innerW);
			const listBudget = sliced.rendered.length;
			const detailBudget = bodyBudget - listBudget;
			this.listRowRunIds = sliced.rowRunIds;
			this.listEndY = this.listStartY + listBudget;
			for (let i = 0; i < listBudget; i++) out.push(frame(sliced.rendered[i] ?? ""));
			out.push(border("├", "┤"));
			const detailVis = this.detailRows(selected, innerW, detailBudget, 2, out.length);
			for (let i = 0; i < detailBudget; i++) out.push(frame(detailVis[i] ?? ""));
		}
		out.push(border("├", "┤"), frame(this.renderFooterLine(selected, innerW, out.length + 1)), border("╰", "╯"));
		return out;
	}
}

// ---------------------------------------------------------------------------
// Chat stream tool renderers (herald & herald_ctl) & notification card
// ---------------------------------------------------------------------------

function isBatchDetails(v: unknown): v is BatchDetails {
	return Boolean(v && typeof v === "object" && Array.isArray((v as BatchDetails).tasks));
}

export function renderHeraldCall(
	args: { tasks?: unknown[]; background?: boolean },
	theme: Theme,
	ctx: HeraldToolRenderContext,
): Component {
	const count = Array.isArray(args?.tasks) ? args.tasks.length : 0;
	const heading = new Text(
		`${theme.fg("dim", ctx.expanded ? "▾ " : "▸ ")}${theme.fg("mdCode", theme.bold("∥ Herald"))}${theme.fg("dim", ` · ${count} ${count === 1 ? "task" : "tasks"}${args?.background ? " · bg" : ""}`)}`,
		ctx.outputPad,
		0,
	);
	return { render: (w) => (ctx.state.heraldHasBatch ? [] : heading.render(w)), invalidate: () => heading.invalidate() };
}

export function renderHeraldResult(
	result: AgentToolResult<unknown>,
	options: ToolRenderResultOptions,
	theme: Theme,
	ctx: HeraldToolRenderContext,
): Component {
	if (!isBatchDetails(result.details)) {
		return new Text(
			displayText(result.content.map((b) => (b.type === "text" ? b.text : "")).join("\n")),
			ctx.outputPad,
			0,
		);
	}
	const batch = result.details;
	ctx.state.heraldHasBatch = true;
	const settled = batch.tasks.filter((t) => isTerminal(t.status)).length;
	const usage = formatUsage(sumUsage(batch.tasks.map((t) => t.details?.usage)).totals);
	const meta = ` · ${settled}/${batch.tasks.length} settled${batch.background ? " · bg" : ""}${usage ? ` · ${usage}` : ""}`;
	const indent = " ".repeat(ctx.outputPad);
	return cachedComponent((width) => {
		const maxW = Math.max(12, width - ctx.outputPad);
		const lines = [
			truncateToWidth(
				`${theme.fg("dim", options.expanded ? "▾ " : "▸ ")}${theme.fg("mdCode", theme.bold("∥ Herald"))}${theme.fg("dim", meta)}`,
				maxW,
				"…",
			),
		];
		for (const entry of batch.tasks) {
			const sig = entrySignal(entry);
			const dur = formatDuration(
				entry.details?.startedAt ?? entry.admittedAt,
				entry.details?.finishedAt ?? entry.settledAt,
			);
			const files = entry.details?.changedFiles?.length ?? 0;
			const filesPart = files > 0 && !sig.tag.includes(`${files}f`) ? theme.fg("accent", ` · ${files}f`) : "";
			lines.push(
				truncateToWidth(
					`  ${theme.fg(sig.color, sig.icon)} ${entry.seatGroup ? theme.fg("dim", "⊞ ") : ""}${theme.fg("dim", `[${entry.mode[0]}/${entry.isolation[0]}] `)}${theme.bold(sanitizeInline(entry.name))} ${theme.fg(sig.color === "accent" ? "muted" : sig.color, sig.tag)}${dur ? theme.fg("dim", ` · ${dur}`) : ""}${filesPart}`,
					maxW,
					"…",
				),
			);
			if (!options.expanded) continue;
			lines.push(
				truncateToWidth(
					`    ${theme.fg("dim", "dir: ")}${middleTruncatePath(entry.workspaceDir, Math.max(10, maxW - 9))}`,
					maxW,
					"…",
				),
			);
			for (const ml of formatModelDetailLines(entry, Math.max(12, maxW - 4), theme)) lines.push(`    ${ml}`);
			const fc = failedCheckItem(entry);
			if (fc)
				lines.push(
					truncateToWidth(
						`    ${theme.fg("warning", `check fail: ${sanitizeInline(fc.command)}${fc.exitCode !== undefined ? ` (exit ${fc.exitCode})` : ""}`)}`,
						maxW,
						"…",
					),
				);
			const body = entry.details?.handback?.summary ?? entry.error;
			if (body?.trim()) {
				for (const wl of wrapTextWithAnsi(theme.fg("muted", displayText(body.trim())), Math.max(10, maxW - 4)).slice(
					0,
					6,
				))
					lines.push(`    ${wl}`);
			}
		}
		return lines.map((l) => `${indent}${l}`);
	});
}

export function renderHeraldCtlCall(
	args: { action?: unknown; target?: unknown },
	theme: Theme,
	ctx: HeraldToolRenderContext,
): Component {
	const action = typeof args?.action === "string" ? args.action : "ctl";
	const target = Array.isArray(args?.target)
		? args.target.filter((x): x is string => typeof x === "string").join(", ")
		: typeof args?.target === "string"
			? args.target
			: "";
	const heading = new Text(
		`${theme.fg("dim", ctx.expanded ? "▾ " : "▸ ")}${theme.fg("mdCode", theme.bold(`∥ herald_ctl ${action}`))}${target ? theme.fg("dim", ` · ${sanitizeInline(target)}`) : ""}`,
		ctx.outputPad,
		0,
	);
	return {
		render: (w) => (ctx.state.heraldCtlRendered ? [] : heading.render(w)),
		invalidate: () => heading.invalidate(),
	};
}

export function renderHeraldCtlResult(
	result: AgentToolResult<unknown>,
	options: ToolRenderResultOptions,
	theme: Theme,
	ctx: HeraldToolRenderContext,
): Component {
	const payload = (result.details && typeof result.details === "object" ? result.details : undefined) as
		| { ok?: boolean; action?: string; error?: string; runs?: RunReceipt[] }
		| undefined;
	const rawText = result.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
	if (!payload?.action) return new Text(displayText(rawText), ctx.outputPad, 0);
	ctx.state.heraldCtlRendered = true;
	const indent = " ".repeat(ctx.outputPad);
	return cachedComponent((width) => {
		const maxW = Math.max(12, width - ctx.outputPad);
		const tone: ThemeFg = payload.ok === false ? "error" : "success";
		const lines = [
			truncateToWidth(
				`${theme.fg("dim", options.expanded ? "▾ " : "▸ ")}${theme.fg(tone, payload.ok === false ? "✗" : "✓")} ${theme.fg("mdCode", theme.bold(`∥ herald_ctl ${payload.action}`))}`,
				maxW,
				"…",
			),
		];
		if (!options.expanded && payload.error) {
			lines.push(truncateToWidth(`  ${theme.fg("error", sanitizeInline(payload.error))}`, maxW, "…"));
		} else if (!options.expanded && Array.isArray(payload.runs)) {
			for (const r of payload.runs.slice(0, 8)) {
				const warn = r.mode === "write" && !r.checksVerified;
				const icon = r.status === "failed" ? "✗" : warn ? "!" : "✓";
				const col: ThemeFg = r.status === "failed" ? "error" : warn ? "warning" : "success";
				lines.push(
					truncateToWidth(
						`  ${theme.fg(col, icon)} ${theme.fg("dim", `[${r.mode[0]}/${r.isolation[0]}] `)}${theme.bold(sanitizeInline(r.name))} ${theme.fg("muted", `${r.status}${r.outcome ? `/${r.outcome}` : ""}`)}${r.changedFiles.length ? ` · ${r.changedFiles.length}f` : ""}${warn ? theme.fg("warning", " · checks unverified") : ""}`,
						maxW,
						"…",
					),
				);
			}
			if (payload.runs.length > 8) lines.push(theme.fg("dim", `  +${payload.runs.length - 8} more`));
		} else if (!options.expanded) {
			for (const fl of rawText
				.split(/\r?\n/)
				.map((l) => l.trim())
				.filter(Boolean)
				.slice(0, 3)) {
				lines.push(truncateToWidth(`  ${theme.fg("muted", sanitizeInline(fl))}`, maxW, "…"));
			}
		} else {
			for (const bl of displayText(rawText).split(/\r?\n/).slice(0, 120)) {
				for (const wl of wrapTextWithAnsi(theme.fg("muted", bl), Math.max(10, maxW - 2))) lines.push(`  ${wl}`);
			}
		}
		return lines.map((l) => `${indent}${l}`);
	});
}

const notificationExpandState = new WeakMap<object, { expanded: boolean; baseExpanded: boolean }>();

function notificationIndicator(item: NotificationCardItem): { icon: string; color: ThemeFg; tag: string } {
	if (item.status === "failed") return { icon: "✗", color: "error", tag: item.statusLabel };
	if (item.status === "stopped") return { icon: "■", color: "muted", tag: "stopped" };
	if (item.checksVerified === false) {
		return {
			icon: "✗",
			color: "warning",
			tag: item.failedCheck ? `gate fail: ${sanitizeInline(item.failedCheck)}` : "checks unverified",
		};
	}
	if (item.outcome === "partial" || item.outcome === "blocked" || item.outcome === "unknown") {
		return { icon: "!", color: "warning", tag: item.statusLabel };
	}
	if (item.isolation === "clone" && item.workspaceState === "active" && (item.changedCount ?? 0) > 0) {
		return { icon: "◆", color: "success", tag: `clone +${item.changedCount}f · unapplied` };
	}
	return { icon: "✓", color: "success", tag: item.statusLabel };
}

export type HeraldNotificationMessage = Parameters<MessageRenderer<{ items?: NotificationCardItem[] }>>[0];

export function renderHeraldNotification(
	message: HeraldNotificationMessage,
	options: MessageRenderOptions,
	theme: Theme,
): Component {
	const items = Array.isArray(message.details?.items) ? message.details.items : [];
	const rawText = messageText(message);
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
			const exp = state.expanded;
			if (width === cachedWidth && exp === cachedExpanded) return cachedLines;
			const maxW = Math.max(12, width);
			const unapplied = items.filter(
				(it) => it.isolation === "clone" && it.workspaceState === "active" && (it.changedCount ?? 0) > 0,
			).length;
			const gateFails = items.filter((it) => it.checksVerified === false).length;
			const failed = items.filter((it) => it.status === "failed").length;
			const bits = [
				items.length ? `${items.length} settled` : "",
				unapplied ? `${unapplied} unapplied clone` : "",
				gateFails ? `${gateFails} gate fail` : "",
				failed ? `${failed} failed` : "",
			].filter(Boolean);
			const lines = [
				truncateToWidth(
					`${theme.fg("dim", exp ? "▾ " : "▸ ")}${theme.fg("mdCode", theme.bold("∥ Herald"))}${bits.length ? theme.fg("dim", ` · ${bits.join(" · ")}`) : ""}`,
					maxW,
					"…",
				),
			];

			if (items.length === 0 && rawText) {
				for (const l of rawText.split(/\r?\n/).slice(0, exp ? 60 : 3)) {
					lines.push(truncateToWidth(`  ${theme.fg("muted", sanitizeInline(l))}`, maxW, "…"));
				}
			}
			for (const item of items) {
				const { icon, color, tag } = notificationIndicator(item);
				const modeTag = item.isolation ? `[${item.mode[0]}/${item.isolation[0]}]` : `[${item.mode}]`;
				const dur = item.duration ? theme.fg("dim", ` · ${sanitizeInline(item.duration)}`) : "";
				const files =
					item.changedCount && item.changedCount > 0 && !tag.includes(`${item.changedCount}f`)
						? theme.fg("accent", ` · ${item.changedCount}f`)
						: "";
				const tail =
					!exp && item.headline && item.checksVerified !== false
						? theme.fg("dim", ` · ${sanitizeInline(item.headline)}`)
						: "";
				lines.push(
					truncateToWidth(
						`  ${theme.fg(color, icon)} ${theme.fg("accent", `${modeTag} `)}${theme.bold(sanitizeInline(item.name))} ${theme.fg(color === "success" ? "muted" : color, sanitizeInline(tag))}${dur}${files}${tail}`,
						maxW,
						"…",
					),
				);
				if (!exp) continue;
				if (item.workspaceDir)
					lines.push(
						truncateToWidth(
							`    ${theme.fg("dim", `dir: ${middleTruncatePath(item.workspaceDir, Math.max(10, maxW - 9))}`)}`,
							maxW,
							"…",
						),
					);
				if (item.model)
					lines.push(truncateToWidth(`    ${theme.fg("dim", `model: ${sanitizeInline(item.model)}`)}`, maxW, "…"));
				if (item.checksVerified === false && item.failedCheck)
					lines.push(
						truncateToWidth(`    ${theme.fg("warning", `check fail: ${sanitizeInline(item.failedCheck)}`)}`, maxW, "…"),
					);
				const body = item.summary ?? item.error ?? item.headline;
				if (body)
					for (const w of wrapTextWithAnsi(theme.fg("muted", displayText(body)), Math.max(10, maxW - 4)))
						lines.push(`    ${w}`);
			}
			cachedWidth = width;
			cachedExpanded = exp;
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

// ---------------------------------------------------------------------------
// Extension UI wiring: status bar, Agents tree, Alt+H overlay & event bridges
// ---------------------------------------------------------------------------

export function setupHeraldObserverUi(
	pi: ExtensionAPI,
	hostInput: HeraldUiHost | (() => readonly BatchEntry[]),
): HeraldUiController {
	const host: HeraldUiHost = typeof hostInput === "function" ? { getEntries: hostInput } : hostInput;
	pi.registerMessageRenderer(NOTIFICATION, renderHeraldNotification);

	const lifetime = new AbortController();
	let activeCtx: ExtensionContext | undefined;
	let hostView: HostPresentationView | undefined;
	let overlayOpen = false;
	let activeOverlay: HeraldMonitorOverlay | undefined;
	let dockMounted = false;
	let dockTui: TUI | undefined;
	let dockRowRunIds: Array<string | undefined> = [];
	let dockTimer: ReturnType<typeof setInterval> | undefined;
	let frame = 0;
	const animateDock = (active: boolean) => {
		if (!active) {
			clearInterval(dockTimer);
			dockTimer = undefined;
		} else if (!dockTimer && !lifetime.signal.aborted) {
			dockTimer = setInterval(() => {
				frame = (frame + 1) % STAR_FRAMES.length;
				dockTui?.requestRender();
			}, 120);
			dockTimer.unref?.();
		}
	};

	const isDockVisible = (width: number, height: number): boolean =>
		!lifetime.signal.aborted &&
		width >= DOCK_MIN_WIDTH &&
		height >= DOCK_MIN_HEIGHT &&
		hostView?.activityVisible?.() !== false &&
		activeDockEntries(host.getEntries()).length > 0;

	const openMonitor = async (ctx: ExtensionContext, focusRunId?: string, initialChat = false): Promise<void> => {
		activeCtx = ctx;
		if (!ctx.hasUI || overlayOpen || lifetime.signal.aborted) return;
		if (host.getEntries().length === 0) {
			ctx.ui.notify("No Herald runs on this branch.", "info");
			return;
		}
		overlayOpen = true;
		animateDock(false);
		try {
			await ctx.ui.custom<void>(
				(tui, theme, _kb, done) => {
					const overlay = new HeraldMonitorOverlay(tui, theme, host, done, {
						initialRunId: focusRunId,
						initialChat,
						signal: lifetime.signal,
					});
					activeOverlay = overlay;
					return overlay;
				},
				{
					overlay: true,
					overlayOptions: (): OverlayOptions => ({ anchor: "center", width: "92%", minWidth: 40, maxHeight: "86%" }),
				},
			);
		} finally {
			overlayOpen = false;
			activeOverlay?.dispose();
			activeOverlay = undefined;
			dockTui?.requestRender();
		}
	};

	const emitUiConnection = () => {
		pi.events?.emit?.("herald:ui:v1", {
			signal: lifetime.signal,
			compact: (width = 80, height = 24) => isDockVisible(width, height),
			focus: (runId?: string) => {
				if (activeCtx) void openMonitor(activeCtx, runId);
			},
			connect: (view: HostPresentationView) => {
				hostView = view;
				if (activeCtx) syncDockWidget(activeCtx);
				dockTui?.requestRender();
			},
		});
	};
	emitUiConnection();

	const syncDockWidget = (target: ExtensionContext) => {
		if (typeof target.ui.setWidget !== "function") return;
		const shouldMount =
			!lifetime.signal.aborted &&
			hostView?.activityVisible?.() !== false &&
			activeDockEntries(host.getEntries()).length > 0;
		if (shouldMount && !dockMounted) {
			dockMounted = true;
			target.ui.setWidget(
				"herald:dock",
				(tui, theme) => {
					dockTui = tui;
					return {
						invalidate() {},
						render(width: number) {
							if (!isDockVisible(width, tui.terminal?.rows ?? 24)) {
								animateDock(false);
								dockRowRunIds = [];
								return [];
							}
							const rendered = renderRunningDock(host.getEntries(), width, theme, {
								frame,
								height: tui.terminal?.rows,
								inset: hostView?.inset?.(width) ?? 0,
								detailMode: hostView?.toolDetail?.() ?? "full",
							});
							dockRowRunIds = rendered.rowRunIds;
							animateDock(
								!overlayOpen &&
									host.getEntries().some((e) => e.status === "running" && dockRowRunIds.includes(e.runId)),
							);
							return rendered.lines;
						},
						handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
							if (event.type !== "click" || event.button !== "left") return undefined;
							if (event.y < 0 || event.y >= dockRowRunIds.length) return undefined;
							const runId = dockRowRunIds[event.y];
							if (activeCtx) void openMonitor(activeCtx, runId, !!runId);
							return { handled: true };
						},
						dispose() {
							if (dockTui !== tui) return;
							animateDock(false);
							dockTui = undefined;
							dockRowRunIds = [];
						},
					};
				},
				{ placement: "aboveEditor" },
			);
		} else if (!shouldMount && dockMounted) {
			animateDock(false);
			dockMounted = false;
			dockTui = undefined;
			dockRowRunIds = [];
			target.ui.setWidget("herald:dock", undefined);
		} else if (shouldMount) {
			dockTui?.requestRender();
		}
	};

	pi.registerShortcut("alt+h", {
		description: "Open Herald live worker monitor",
		handler: async (ctx) => {
			activeCtx = ctx;
			await openMonitor(ctx);
		},
	});

	const refreshStatus = (ctx?: ExtensionContext) => {
		if (ctx) activeCtx = ctx;
		const target = ctx ?? activeCtx;
		if (target && !hostView) emitUiConnection();
		if (target?.hasUI) {
			target.ui.setStatus("herald", formatStatusBadge(host.getEntries()));
			syncDockWidget(target);
		}
		activeOverlay?.scheduleRefresh();
	};

	return {
		refreshStatus,
		openMonitor,
		dispose() {
			lifetime.abort();
			animateDock(false);
			activeOverlay?.dispose();
			activeOverlay = undefined;
			if (dockMounted && activeCtx?.ui.setWidget) activeCtx.ui.setWidget("herald:dock", undefined);
			activeCtx?.ui.setStatus?.("herald", undefined);
			dockMounted = false;
			dockTui = undefined;
			dockRowRunIds = [];
		},
	};
}
