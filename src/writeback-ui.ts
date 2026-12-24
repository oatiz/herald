import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	isKeyRelease,
	isKeyRepeat,
	matchesKey,
	type OverlayOptions,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { alignRight, createBoxFrame, sanitizeControlLines, sanitizeControlText } from "./tui-kit.ts";

type Decision = "cancel" | "approve";
type LineTone = "plain" | "added" | "removed" | "hunk" | "header";

const MIN_SAFE_COLS = 32;
const MIN_SAFE_ROWS = 9;
const CHROME_ROWS = 8;
const OVERLAY_OPTIONS: OverlayOptions = { anchor: "center", width: "100%", maxHeight: "100%" };

const RISK_BY_TITLE: Record<string, { text: string; short: string; color: "warning" | "muted" }> = {
	"Repair once and recheck?": {
		text: "Share code with one model and run local Bash. No write-back.",
		short: "Model access + local Bash.",
		color: "warning",
	},
	"Start joint check?": {
		text: "Keep source copies and run local Bash. Not a sandbox. No write-back.",
		short: "Local Bash. Not a sandbox.",
		color: "warning",
	},
	"Run these Bash commands in your checkout?": {
		text: "Commands run in Main and may change your files.",
		short: "Main files may change.",
		color: "warning",
	},
	"Check isolated candidate?": {
		text: "Local copy, not a sandbox. Commands can access other files.",
		short: "Not a sandbox.",
		color: "warning",
	},
	"Keep both complete Git trees?": {
		text: "Archives both trees, including uncommitted files.",
		short: "Archives private files.",
		color: "warning",
	},
	"Apply this exact preview to Main once?": {
		text: "Write to Main without staging. No automatic rollback.",
		short: "No automatic rollback.",
		color: "warning",
	},
	"Select this write-back preview?": {
		text: "Replaces the open preview in this session. Does not authorize a write.",
		short: "Does not authorize a write.",
		color: "muted",
	},
	"Accept the current files without certifying delivery?": {
		text: "Leaves files as-is and unblocks actions. Does not confirm who wrote them.",
		short: "Keep files, unblock writes.",
		color: "warning",
	},
	"Authorize bounded autonomous grant?": {
		text: "Auto-approves matching isolated checks, base repairs and reviews. Main write-back still asks.",
		short: "Auto-runs isolated checks/repairs.",
		color: "warning",
	},
	"Start detached background work?": {
		text: "Continues in herdr-core after Pi closes under the active grant. Main stays untouched.",
		short: "Runs in background via herdr-core.",
		color: "warning",
	},
};

function lineTone(line: string): LineTone {
	if (line.startsWith("diff --git ")) return "header";
	if (line.startsWith("@@")) return "hunk";
	if (line.startsWith("+") && !line.startsWith("+++")) return "added";
	if (line.startsWith("-") && !line.startsWith("---")) return "removed";
	return "plain";
}

function styleLine(theme: Theme, text: string, tone: LineTone): string {
	if (tone === "added") return theme.fg("success", text);
	if (tone === "removed") return theme.fg("error", text);
	if (tone === "hunk") return theme.fg("accent", text);
	if (tone === "header") return theme.bold(text);
	return text;
}

class WritebackConfirmOverlay implements Component {
	private readonly sourceLines: readonly string[];
	private readonly risk: (typeof RISK_BY_TITLE)[string];
	private approvalVisible = false;
	private readonly shown?: Set<number>;
	private choice: Decision = "cancel";
	private scrollOffset = 0;
	private settled = false;
	private cachedWidth = -1;
	private wrapped: Array<{ text: string; tone: LineTone }> = [];
	private lastWidth = 0;
	private lastViewportRows = 1;

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly title: string,
		body: string,
		private readonly finish: (approved: boolean) => void,
		mode?: "joint" | "repair",
	) {
		if (mode) this.shown = new Set<number>();
		this.sourceLines = sanitizeControlLines(body);
		this.risk = RISK_BY_TITLE[title] ?? {
			text: "Review full details before approving.",
			short: "Review before approving.",
			color: "warning",
		};
	}

	invalidate(): void {
		this.approvalVisible = false;
		this.cachedWidth = -1;
		this.wrapped = [];
	}

	dispose(): void {
		this.settled = true;
	}

	private currentRows(): number {
		return Math.max(1, this.tui.terminal.rows || 24);
	}

	private isSafe(width = this.lastWidth): boolean {
		const rows = this.currentRows();
		const termCols = this.tui.terminal.columns || width || 80;
		const cols = width > 0 ? Math.min(width, termCols) : termCols;
		return cols >= MIN_SAFE_COLS && rows >= MIN_SAFE_ROWS;
	}

	private ensureWrapped(contentWidth: number) {
		if (this.cachedWidth === contentWidth) return this.wrapped;
		if (this.shown) {
			this.shown.clear();
			this.choice = "cancel";
		}
		const next: Array<{ text: string; tone: LineTone }> = [];
		for (const raw of this.sourceLines) {
			const tone = lineTone(raw);
			for (const chunk of raw.length === 0 ? [""] : wrapTextWithAnsi(raw, contentWidth)) {
				next.push({ text: chunk, tone });
			}
		}
		this.wrapped = next.length > 0 ? next : [{ text: "", tone: "plain" }];
		this.cachedWidth = contentWidth;
		return this.wrapped;
	}

	private maxScroll(): number {
		return Math.max(0, this.wrapped.length - this.lastViewportRows);
	}

	private scrollBy(delta: number): void {
		const next = Math.max(0, Math.min(this.maxScroll(), this.scrollOffset + delta));
		if (next !== this.scrollOffset) {
			this.scrollOffset = next;
			this.tui.requestRender();
		}
	}

	private settle(approved: boolean): void {
		if (this.settled) return;
		this.settled = true;
		this.finish(approved);
	}

	handleInput(data: string): void {
		if (this.settled || isKeyRelease(data)) return;

		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.settle(false);
			return;
		}

		const isEnter = matchesKey(data, "enter") || matchesKey(data, "return");
		if (!this.isSafe()) {
			this.choice = "cancel";
			if (isEnter && !isKeyRepeat(data)) this.settle(false);
			return;
		}

		if (isEnter) {
			if (!isKeyRepeat(data) && (this.choice === "cancel" || this.approvalVisible))
				this.settle(this.choice === "approve");
			return;
		}

		if (matchesKey(data, "left") || matchesKey(data, "right")) {
			if (isKeyRepeat(data)) return;
			const next: Decision = matchesKey(data, "right") ? "approve" : "cancel";
			if (next === "approve" && this.shown && (!this.wrapped.length || this.shown.size < this.wrapped.length)) return;
			if (this.choice !== next) {
				this.approvalVisible = false;
				this.choice = next;
				this.tui.requestRender();
			}
			return;
		}

		const pageStep = Math.max(1, this.lastViewportRows - 1);
		if (matchesKey(data, "up")) this.scrollBy(-1);
		else if (matchesKey(data, "down")) this.scrollBy(1);
		else if (matchesKey(data, "pageUp")) this.scrollBy(-pageStep);
		else if (matchesKey(data, "pageDown")) this.scrollBy(pageStep);
		else if (matchesKey(data, "home")) this.scrollBy(-this.scrollOffset);
		else if (matchesKey(data, "end")) this.scrollBy(this.maxScroll() - this.scrollOffset);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.settled || event.type !== "wheel") return undefined;
		const delta = event.wheelDelta ?? 0;
		if (delta !== 0) this.scrollBy(Math.sign(delta) * 3);
		return { handled: true, focus: true };
	}

	render(width: number): string[] {
		const maxRows = this.currentRows();
		this.lastWidth = width;
		if (width < MIN_SAFE_COLS || maxRows < MIN_SAFE_ROWS) {
			this.approvalVisible = false;
			this.choice = "cancel";
			const w = Math.max(1, width);
			return [
				this.theme.fg("warning", this.theme.bold(`Terminal too small (${w}x${maxRows})`)),
				this.theme.fg("muted", `Need >=${MIN_SAFE_COLS}x${MIN_SAFE_ROWS} to approve safely.`),
				this.theme.fg("dim", "Resize terminal or press Esc/Enter to cancel."),
			]
				.slice(0, maxRows)
				.map((line) => truncateToWidth(line, w));
		}

		const { contentWidth, borderLine, frameRow } = createBoxFrame(this.theme, width);
		const entries = this.ensureWrapped(contentWidth);
		const viewportRows = Math.min(Math.max(1, maxRows - CHROME_ROWS), entries.length);
		this.lastViewportRows = viewportRows;
		const maxScroll = Math.max(0, entries.length - viewportRows);
		if (this.scrollOffset > maxScroll) this.scrollOffset = maxScroll;
		if (this.shown) for (let i = 0; i < viewportRows; i++) this.shown.add(this.scrollOffset + i);
		const unseen = this.shown ? entries.length - this.shown.size : 0;

		const dir =
			this.scrollOffset > 0 && this.scrollOffset < maxScroll
				? " ↑↓"
				: this.scrollOffset < maxScroll
					? " ↓"
					: this.scrollOffset > 0
						? " ↑"
						: "";
		const posText =
			maxScroll > 0
				? `${this.scrollOffset + 1}-${Math.min(entries.length, this.scrollOffset + viewportRows)}/${entries.length}${dir}`
				: `${entries.length} line${entries.length === 1 ? "" : "s"}`;

		const isCancel = this.choice === "cancel";
		this.approvalVisible = !isCancel;
		const buttons = `${
			isCancel ? this.theme.fg("accent", this.theme.bold("› [Cancel]")) : this.theme.fg("muted", "  Cancel  ")
		}  ${!isCancel ? this.theme.fg("warning", this.theme.bold("› [Approve]")) : this.theme.fg("muted", "  Approve  ")}`;
		const status = unseen
			? this.theme.fg(
					"warning",
					contentWidth >= 45 ? `Scroll to enable approval · ${unseen} unseen` : `Scroll · ${unseen} left`,
				)
			: contentWidth >= 58
				? isCancel
					? this.theme.fg("dim", "Selected: Cancel · Enter cancels")
					: this.theme.fg("warning", "Selected: Approve · Enter proceeds")
				: contentWidth >= 38
					? isCancel
						? this.theme.fg("dim", "Enter: cancel")
						: this.theme.fg("warning", "Enter: approve")
					: "";
		const hints =
			contentWidth >= 76
				? "←→ Choose · ↑↓/PgUp/PgDn/Home/End Scroll · Enter Confirm · Esc/Ctrl+C Cancel"
				: contentWidth >= 56
					? "←→ Choose · ↑↓/PgUp/PgDn/Home/End Scroll · Enter · Esc"
					: contentWidth >= 38
						? "←→ Choose · ↑↓/PgUp/Dn Scroll · Esc"
						: "←→ Choose · ↑↓ Scroll · Esc";

		return [
			borderLine("╭", "╮"),
			frameRow(
				alignRight(this.theme.fg("warning", this.theme.bold(this.title)), this.theme.fg("dim", posText), contentWidth),
			),
			borderLine("├", "┤"),
			...entries
				.slice(this.scrollOffset, this.scrollOffset + viewportRows)
				.map((e) => frameRow(styleLine(this.theme, e.text, e.tone))),
			borderLine("├", "┤"),
			frameRow(
				this.theme.fg(this.risk.color, visibleWidth(this.risk.text) <= contentWidth ? this.risk.text : this.risk.short),
			),
			frameRow(alignRight(unseen ? this.theme.fg("accent", "› [Cancel]") : buttons, status, contentWidth)),
			frameRow(this.theme.fg("dim", hints)),
			borderLine("╰", "╯"),
		];
	}
}

export async function confirmWriteback(
	ctx: ExtensionContext,
	title: string,
	body: string,
	signal: AbortSignal,
	mode?: "joint" | "repair",
): Promise<boolean> {
	if (signal.aborted) return false;
	if (!ctx.hasUI || ctx.mode !== "tui" || typeof ctx.ui?.custom !== "function") return false;

	const safeTitle = sanitizeControlText(title) || "Confirm write-back?";
	let settled = false;
	let finishCustom: ((approved: boolean) => void) | undefined;
	const onAbort = () => {
		finishCustom?.(false);
	};

	signal.addEventListener("abort", onAbort, { once: true });
	try {
		const result = await ctx.ui.custom<boolean>(
			(tui, theme, _keybindings, done) => {
				const finish = (approved: boolean) => {
					if (settled) return;
					settled = true;
					signal.removeEventListener("abort", onAbort);
					done(approved);
				};
				finishCustom = finish;
				const overlay = new WritebackConfirmOverlay(tui, theme, safeTitle, body, finish, mode);
				if (signal.aborted) finish(false);
				return overlay;
			},
			{
				overlay: true,
				overlayOptions: OVERLAY_OPTIONS,
				blocked: { kind: "permission", message: safeTitle },
			},
		);
		return !signal.aborted && result === true;
	} finally {
		signal.removeEventListener("abort", onAbort);
		finishCustom = undefined;
	}
}
