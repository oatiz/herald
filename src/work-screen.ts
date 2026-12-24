import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	isKeyRelease,
	isKeyRepeat,
	matchesKey,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { alignRight, createBoxFrame, sanitizeControlLines, sanitizeControlText } from "./tui-kit.ts";

export interface WorkScreenPage {
	title: string;
	summary: string;
	tone: "text" | "warning" | "error" | "success";
	body: string;
	actions: readonly { label: string; run: () => void; recommended?: boolean }[];
	busy?: boolean;
}

const MIN_SAFE_WIDTH = 32;
const MIN_SAFE_ROWS = 10;
const CHROME_ROWS = 8;
const MAX_MENU_ROWS = 6;

export class WorkScreen implements Component {
	private page!: WorkScreenPage;
	private bodyLines: readonly string[] = [];
	private wrappedWidth = -1;
	private wrappedBody: string[] = [];
	private bodyScroll = 0;
	private bodyViewport = 1;
	private selected = 0;
	private actionScroll = 0;
	private menuViewport = 1;
	private menuStartY = -1;
	private menuTargets: number[] = [];
	private renderedSelection = -1;
	private lastWidth = 0;

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		page: WorkScreenPage,
		private readonly back: () => void,
	) {
		this.loadPage(page);
	}

	private loadPage(page: WorkScreenPage): void {
		this.page = page;
		this.bodyLines = sanitizeControlLines(page.body);
		this.bodyScroll = 0;
		this.selected = 0;
		this.actionScroll = 0;
		this.invalidate();
	}

	setPage(page: WorkScreenPage): void {
		this.loadPage(page);
		this.tui.requestRender();
	}

	invalidate(): void {
		this.wrappedWidth = -1;
		this.wrappedBody = [];
		this.menuStartY = -1;
		this.menuTargets = [];
		this.renderedSelection = -1;
	}

	private maxHeight(): number {
		return Math.floor(Math.max(1, this.tui.terminal.rows || 24) * 0.86);
	}

	private isSafe(width = this.lastWidth): boolean {
		const termCols = this.tui.terminal.columns || width || 80;
		const cols = width > 0 ? Math.min(width, termCols) : termCols;
		return cols >= MIN_SAFE_WIDTH && this.maxHeight() >= MIN_SAFE_ROWS;
	}

	private wrapBody(contentWidth: number): string[] {
		if (this.wrappedWidth === contentWidth) return this.wrappedBody;
		const lines = this.bodyLines.flatMap((raw) => (raw.length === 0 ? [""] : wrapTextWithAnsi(raw, contentWidth)));
		this.wrappedBody = lines.length > 0 ? lines : [""];
		this.wrappedWidth = contentWidth;
		return this.wrappedBody;
	}

	private scrollBody(delta: number): void {
		const max = Math.max(0, this.wrappedBody.length - this.bodyViewport);
		const next = Math.max(0, Math.min(max, this.bodyScroll + delta));
		if (next === this.bodyScroll) return;
		this.bodyScroll = next;
		this.tui.requestRender();
	}

	private moveSelection(delta: number): void {
		const count = this.page.actions.length;
		if (count === 0) return;
		const next = Math.max(0, Math.min(count - 1, this.selected + delta));
		if (next === this.selected) return;
		this.selected = next;
		if (next < this.actionScroll) this.actionScroll = next;
		else if (next >= this.actionScroll + this.menuViewport) this.actionScroll = next - this.menuViewport + 1;
		this.tui.requestRender();
	}

	handleInput(data: string): void {
		if (isKeyRelease(data)) return;
		if (matchesKey(data, "escape")) {
			if (!isKeyRepeat(data)) this.back();
			return;
		}
		if (matchesKey(data, "enter") || matchesKey(data, "return")) {
			if (isKeyRepeat(data) || this.page.busy || !this.isSafe()) return;
			if (this.renderedSelection === this.selected) this.page.actions[this.selected]?.run();
			return;
		}
		const step = Math.max(1, this.bodyViewport - 1);
		if (matchesKey(data, "up") || data === "k") this.moveSelection(-1);
		else if (matchesKey(data, "down") || data === "j") this.moveSelection(1);
		else if (matchesKey(data, "pageUp")) this.scrollBody(-step);
		else if (matchesKey(data, "pageDown")) this.scrollBody(step);
		else if (matchesKey(data, "home")) this.scrollBody(-this.bodyScroll);
		else if (matchesKey(data, "end")) this.scrollBody(this.wrappedBody.length);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const inMenu =
			this.menuStartY >= 0 && event.y >= this.menuStartY && event.y < this.menuStartY + this.menuTargets.length;
		if (event.type === "wheel") {
			const delta = event.wheelDelta ?? 0;
			if (delta !== 0) {
				if (inMenu && this.page.actions.length > 0) this.moveSelection(Math.sign(delta));
				else this.scrollBody(Math.sign(delta) * 3);
			}
			return { handled: true, focus: true };
		}
		if (event.type === "press" && event.button === "left") return { handled: true, focus: true };
		if (event.type === "click" && event.button === "left") {
			const idx = inMenu ? this.menuTargets[event.y - this.menuStartY] : undefined;
			if (idx !== undefined && idx !== this.selected) {
				this.selected = idx;
				this.tui.requestRender();
			}
			return { handled: true, focus: true };
		}
		return undefined;
	}

	render(width: number): string[] {
		this.lastWidth = width;
		const maxRows = this.maxHeight();
		if (width < MIN_SAFE_WIDTH || maxRows < MIN_SAFE_ROWS) {
			this.menuStartY = -1;
			this.menuTargets = [];
			this.renderedSelection = -1;
			const w = Math.max(1, width);
			return [
				this.theme.bold(sanitizeControlText(this.page.title) || "Work"),
				this.theme.fg("warning", `Terminal too small (${w}x${this.tui.terminal.rows || 0})`),
				this.theme.fg("dim", "Resize terminal or press Esc to go back."),
			]
				.slice(0, Math.max(0, maxRows))
				.map((line) => truncateToWidth(line, w));
		}

		const { contentWidth: contentW, borderLine: rule, frameRow: row } = createBoxFrame(this.theme, width);
		const innerRows = maxRows - CHROME_ROWS;
		const actionCount = this.page.actions.length;
		const menuRows =
			actionCount === 0 ? 1 : Math.min(actionCount, Math.min(MAX_MENU_ROWS, Math.max(1, Math.floor(innerRows * 0.45))));
		const wrapped = this.wrapBody(contentW);
		this.bodyViewport = Math.min(Math.max(1, innerRows - menuRows), wrapped.length);
		const maxBodyScroll = Math.max(0, wrapped.length - this.bodyViewport);
		this.bodyScroll = Math.min(this.bodyScroll, maxBodyScroll);

		this.menuViewport = menuRows;
		this.selected = actionCount > 0 ? Math.max(0, Math.min(actionCount - 1, this.selected)) : 0;
		this.actionScroll =
			actionCount > 0
				? Math.max(
						0,
						Math.min(
							Math.max(0, actionCount - menuRows),
							Math.max(this.selected - menuRows + 1, Math.min(this.actionScroll, this.selected)),
						),
					)
				: 0;

		const dir =
			this.bodyScroll > 0 && this.bodyScroll < maxBodyScroll
				? " ↑↓"
				: this.bodyScroll < maxBodyScroll
					? " ↓"
					: this.bodyScroll > 0
						? " ↑"
						: "";
		const pos =
			maxBodyScroll > 0
				? `${this.bodyScroll + 1}-${Math.min(wrapped.length, this.bodyScroll + this.bodyViewport)}/${wrapped.length}${dir}`
				: `${wrapped.length} line${wrapped.length === 1 ? "" : "s"}`;
		const headerRight = this.page.busy ? this.theme.fg("warning", `Busy · ${pos}`) : this.theme.fg("dim", pos);

		const out: string[] = [
			rule("╭", "╮"),
			row(alignRight(this.theme.bold(sanitizeControlText(this.page.title) || "Work"), headerRight, contentW)),
			row(this.theme.fg(this.page.tone, sanitizeControlText(this.page.summary))),
			rule("├", "┤"),
			...wrapped.slice(this.bodyScroll, this.bodyScroll + this.bodyViewport).map(row),
			rule("├", "┤", actionCount > menuRows ? ` Actions ${this.selected + 1}/${actionCount} ` : ""),
		];

		this.menuStartY = out.length;
		this.menuTargets = [];
		this.renderedSelection = -1;
		if (actionCount === 0) {
			out.push(row(this.theme.fg("dim", "No actions available.")));
		} else {
			for (let offset = 0; offset < menuRows; offset++) {
				const idx = this.actionScroll + offset;
				const action = this.page.actions[idx];
				if (!action) break;
				const focused = idx === this.selected;
				const name = sanitizeControlText(action.label);
				const label =
					action.recommended && visibleWidth(name) + 9 <= contentW
						? alignRight(name, this.theme.fg("accent", "Next"), contentW - 2)
						: name;
				const styled = this.page.busy
					? this.theme.fg("dim", label)
					: focused
						? this.theme.bold(label)
						: this.theme.fg("text", label);
				out.push(row(`${focused ? this.theme.fg("accent", "› ") : "  "}${styled}`));
				this.menuTargets.push(idx);
				if (focused) this.renderedSelection = idx;
			}
		}

		const hints = this.page.busy
			? contentW >= 60
				? "Busy · ↑↓/j k Select · PgUp/PgDn/Home/End Scroll · Esc Back"
				: "Busy · ↑↓ Select · PgUp/Dn · Esc Back"
			: contentW >= 74
				? "↑↓/j k Select · Enter Run · PgUp/PgDn/Home/End Scroll · r Refresh · Esc Back"
				: contentW >= 52
					? "↑↓/jk Select · Enter Run · PgUp/Dn Scroll · r Refresh · Esc Back"
					: "↑↓ Select · Enter · PgUp/Dn · Esc Back";

		out.push(rule("├", "┤"), row(this.theme.fg("dim", hints)), rule("╰", "╯"));
		return out;
	}
}
