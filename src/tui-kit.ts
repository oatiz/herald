import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export const BRACKETED_PASTE_START = "\x1b[200~";
export const BRACKETED_PASTE_END = "\x1b[201~";

const CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const escapeControl = (ch: string) => `\\u{${(ch.codePointAt(0) ?? 0).toString(16)}}`;

export function alignRight(left: string, right: string, width: number, minGap = 1, minLeftReserve = 0): string {
	if (!right) return truncateToWidth(left, width);
	const rightWidth = visibleWidth(right);
	if (rightWidth >= width) return truncateToWidth(right, width);
	const maxLeft = Math.max(minLeftReserve, width - rightWidth - minGap);
	const clippedLeft = truncateToWidth(left, maxLeft);
	const gap = Math.max(1, width - visibleWidth(clippedLeft) - rightWidth);
	return `${clippedLeft}${" ".repeat(gap)}${right}`;
}

export function padVisible(styled: string, targetWidth: number): string {
	const clipped = truncateToWidth(styled, targetWidth);
	const pad = Math.max(0, targetWidth - visibleWidth(clipped));
	return `${clipped}${" ".repeat(pad)}`;
}

export interface BoxFrame {
	readonly innerWidth: number;
	readonly contentWidth: number;
	borderLine(left: string, right: string, label?: string): string;
	frameRow(content: string): string;
}

export function createBoxFrame(theme: Theme, width: number): BoxFrame {
	const innerWidth = Math.max(0, width - 2);
	const contentWidth = Math.max(1, width - 4);
	const borderV = theme.fg("border", "│");

	const borderLine = (left: string, right: string, label = ""): string => {
		if (width < 2) return theme.fg("border", left.slice(0, Math.max(0, width)));
		if (!label || visibleWidth(label) >= innerWidth - 2) {
			return theme.fg("border", `${left}${"─".repeat(innerWidth)}${right}`);
		}
		return theme.fg(
			"border",
			`${left}─${label}${"─".repeat(Math.max(0, innerWidth - 1 - visibleWidth(label)))}${right}`,
		);
	};

	const frameRow = (content: string): string => {
		if (width <= 4) return theme.fg("border", `│${" ".repeat(innerWidth)}│`.slice(0, Math.max(0, width)));
		return `${borderV} ${padVisible(content, contentWidth)} ${borderV}`;
	};

	return { innerWidth, contentWidth, borderLine, frameRow };
}

export function sanitizeDraftInput(data: string): string {
	const stripped = data
		.replaceAll(BRACKETED_PASTE_START, "")
		.replaceAll(BRACKETED_PASTE_END, "")
		.replace(/[\r\n]+/g, " ");
	let out = "";
	for (const ch of stripped) {
		const code = ch.charCodeAt(0);
		if (code >= 0x20 && code !== 0x7f) out += ch;
	}
	return out;
}

export function sanitizeControlText(raw: string): string {
	return stripTerminalSequences(raw)
		.replace(/\r\n|\r|\n|\t/g, " ")
		.replace(CONTROL_OR_FORMAT_RE, escapeControl)
		.trim();
}

export function sanitizeControlLines(raw: string): string[] {
	return stripTerminalSequences(raw)
		.replace(/\r\n|\r/g, "\n")
		.replace(/\t/g, "  ")
		.replace(CONTROL_OR_FORMAT_RE, (ch) => (ch === "\n" ? ch : escapeControl(ch)))
		.split("\n");
}

export interface ClickableSegment<T> {
	readonly label: string;
	readonly styled?: string;
	readonly value?: T;
}

export interface SegmentHit<T> {
	readonly startX: number;
	readonly endX: number;
	readonly value: T;
}

export interface ClickableSegmentsOptions {
	readonly separator?: string;
	readonly styledSeparator?: string;
	readonly startX?: number;
	readonly trimOrder?: readonly string[];
	readonly styleText?: (text: string) => string;
}

export function layoutClickableSegments<T>(
	segments: readonly ClickableSegment<T>[],
	contentWidth: number,
	options: ClickableSegmentsOptions = {},
): { text: string; hits: SegmentHit<T>[] } {
	const sep = options.separator ?? " · ";
	const sepWidth = visibleWidth(sep);
	let active = segments;
	if (options.trimOrder) {
		for (const label of options.trimOrder) {
			if (visibleWidth(active.map((seg) => seg.label).join(sep)) <= contentWidth) break;
			active = active.filter((seg) => seg.label !== label);
		}
	}

	let cursorX = options.startX ?? 2;
	const hits: SegmentHit<T>[] = [];
	const parts: string[] = [];
	const useStyled = active.some((seg) => seg.styled !== undefined);

	for (let i = 0; i < active.length; i++) {
		const seg = active[i];
		if (!seg) continue;
		if (i > 0) cursorX += sepWidth;
		const width = visibleWidth(seg.label);
		if (seg.value !== undefined) {
			hits.push({ startX: cursorX, endX: cursorX + width, value: seg.value });
		}
		cursorX += width;
		parts.push(useStyled ? (seg.styled ?? seg.label) : seg.label);
	}

	const joined = useStyled
		? parts.join(options.styledSeparator ?? sep)
		: options.styleText
			? options.styleText(parts.join(sep))
			: parts.join(sep);

	return { text: truncateToWidth(joined, contentWidth), hits };
}
