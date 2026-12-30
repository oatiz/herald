import type {
	ExtensionAPI,
	ExtensionContext,
	MessageRenderer,
	MessageRenderOptions,
	Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Box,
	type Component,
	MouseRegion,
	matchesKey,
	truncateToWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { errorMessage } from "./io.ts";
import {
	type BatchEntry,
	displayText,
	entryOutcome,
	formatDuration,
	formatUsage,
	isTerminal,
	messageText,
	NOTIFICATION,
	type NotificationCardItem,
	runLabel,
	sanitizeInline,
} from "./types.ts";

export type OpenEmacsObserver = (terminalId: string) => Promise<void>;

interface ObserverRegistration {
	register(prepare: (signal: AbortSignal) => Promise<OpenEmacsObserver | undefined>): void;
}

const notificationExpandState = new WeakMap<object, { expanded: boolean; baseExpanded: boolean }>();

function itemIndicator(item: NotificationCardItem): { icon: string; color: "success" | "warning" | "error" | "muted" } {
	if (item.status === "failed") return { icon: "✗", color: "error" };
	if (item.status === "stopped") return { icon: "■", color: "muted" };
	if (item.outcome === "partial" || item.outcome === "blocked" || item.outcome === "unknown") {
		return { icon: "!", color: "warning" };
	}
	return { icon: "✓", color: "success" };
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
			const isExpanded = state.expanded;
			if (width === cachedWidth && isExpanded === cachedExpanded) return cachedLines;

			const maxWidth = Math.max(12, width);
			const arrow = isExpanded ? "▾ " : "▸ ";
			const countLabel = items.length > 0 ? ` · ${items.length} settled` : "";
			const lines = [
				truncateToWidth(
					`${theme.fg("dim", arrow)}${theme.fg("mdCode", theme.bold("∥ Herald"))}${theme.fg("dim", countLabel)}`,
					maxWidth,
				),
			];

			if (items.length === 0 && rawText) {
				for (const l of rawText.split(/\r?\n/).slice(0, isExpanded ? 60 : 3)) {
					lines.push(truncateToWidth(`  ${theme.fg("muted", sanitizeInline(l))}`, maxWidth));
				}
			}

			for (const item of items) {
				const { icon, color } = itemIndicator(item);
				const modeBadge = theme.fg("accent", `[${item.mode}] `);
				const dur = item.duration ? theme.fg("dim", ` · ${sanitizeInline(item.duration)}`) : "";
				const files =
					item.changedCount && item.changedCount > 0 ? theme.fg("accent", ` · ${item.changedCount} file(s)`) : "";
				const tail = !isExpanded && item.headline ? theme.fg("dim", ` · ${sanitizeInline(item.headline)}`) : "";
				lines.push(
					truncateToWidth(
						`  ${theme.fg(color, icon)} ${modeBadge}${theme.bold(sanitizeInline(item.name))} ${theme.fg("muted", sanitizeInline(item.statusLabel))}${dur}${files}${tail}`,
						maxWidth,
					),
				);
				if (isExpanded) {
					if (item.workspaceDir) {
						lines.push(truncateToWidth(`    ${theme.fg("dim", `dir: ${item.workspaceDir}`)}`, maxWidth));
					}
					const body = item.summary ?? item.headline;
					if (body) {
						for (const w of wrapTextWithAnsi(theme.fg("muted", displayText(body)), Math.max(10, maxWidth - 4))) {
							lines.push(`    ${w}`);
						}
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

export function setupHeraldObserverUi(
	pi: ExtensionAPI,
	getEntries: () => readonly BatchEntry[],
): {
	refreshStatus: (ctx?: ExtensionContext) => void;
	dispose: () => void;
} {
	pi.registerMessageRenderer(NOTIFICATION, renderHeraldNotification);

	const lifetime = new AbortController();
	let activeCtx: ExtensionContext | undefined;
	let prepareEmacsObserver: ((signal: AbortSignal) => Promise<OpenEmacsObserver | undefined>) | undefined;

	const observerRequest: ObserverRegistration = {
		register(prepare) {
			prepareEmacsObserver = prepare;
		},
	};
	pi.events?.emit?.("herald:observer:v1", observerRequest);

	const openMonitorOverlay = async (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		const entries = getEntries().slice().reverse();
		if (entries.length === 0) {
			ctx.ui.notify("No Herald runs on this branch.", "info");
			return;
		}

		let selectedIdx = 0;
		await ctx.ui.custom<void>((tui, theme, _kb, done) => {
			const comp: Component = {
				invalidate() {},
				render(width: number) {
					const w = Math.max(24, width - 4);
					const current = getEntries().slice().reverse();
					if (selectedIdx >= current.length) selectedIdx = Math.max(0, current.length - 1);
					const out: string[] = [
						truncateToWidth(
							`${theme.bold("∥ Herald Monitor")} ${theme.fg("dim", "(↑/↓ select · o open in Emacs · Esc/q close)")}`,
							w,
						),
						"",
					];
					current.slice(0, 16).forEach((e, idx) => {
						const cursor = idx === selectedIdx ? theme.fg("accent", "› ") : "  ";
						const dur = formatDuration(e.details?.startedAt ?? e.admittedAt, e.details?.finishedAt ?? e.settledAt);
						const usage = formatUsage(e.details?.usage);
						out.push(
							truncateToWidth(
								`${cursor}${theme.bold(e.name)} [${e.mode}/${e.isolation}] · ${runLabel(e)}${dur ? ` · ${dur}` : ""}${usage ? ` · ${usage}` : ""}`,
								w,
							),
						);
						if (idx === selectedIdx) {
							out.push(truncateToWidth(`    dir: ${e.workspaceDir}`, w));
							if (e.details?.pane) {
								const previewLine = sanitizeInline(e.details.pane).slice(0, w - 6);
								out.push(truncateToWidth(`    live: ${theme.fg("muted", previewLine)}`, w));
							} else if (e.details?.handback?.summary) {
								const sumLine = sanitizeInline(e.details.handback.summary).slice(0, w - 6);
								out.push(truncateToWidth(`    summary: ${theme.fg("muted", sumLine)}`, w));
							}
						}
					});
					return out;
				},
				handleInput(data: string) {
					const current = getEntries().slice().reverse();
					if (matchesKey(data, "escape") || data === "q") {
						done();
						return;
					}
					if (matchesKey(data, "up") || data === "k") {
						selectedIdx = Math.max(0, selectedIdx - 1);
						tui.requestRender();
						return;
					}
					if (matchesKey(data, "down") || data === "j") {
						selectedIdx = Math.min(Math.max(0, current.length - 1), selectedIdx + 1);
						tui.requestRender();
						return;
					}
					if (data === "o") {
						const chosen = current[selectedIdx];
						const termId = chosen?.details?.terminalId;
						if (termId && prepareEmacsObserver) {
							void prepareEmacsObserver(lifetime.signal)
								.then((open) => open?.(termId))
								.catch((err) => ctx.ui.notify(errorMessage(err), "warning"));
						} else {
							ctx.ui.notify("No live hc terminal available to observe.", "info");
						}
					}
				},
			};
			return comp;
		});
	};

	const emitUiConnection = () => {
		pi.events?.emit?.("herald:ui:v1", {
			signal: lifetime.signal,
			compact: () => false,
			focus: () => {
				if (activeCtx) void openMonitorOverlay(activeCtx);
			},
			connect: () => {},
		});
	};
	emitUiConnection();

	pi.registerShortcut("alt+h", {
		description: "Open Herald live worker monitor",
		handler: async (ctx) => {
			activeCtx = ctx;
			await openMonitorOverlay(ctx);
		},
	});

	const refreshStatus = (ctx?: ExtensionContext) => {
		if (ctx) activeCtx = ctx;
		const target = ctx ?? activeCtx;
		if (!target?.hasUI) return;
		const entries = getEntries();
		const running = entries.filter((e) => !isTerminal(e.status)).length;
		const blocked = entries.filter((e) => e.status === "blocked" || entryOutcome(e) === "blocked").length;
		if (running === 0 && blocked === 0) {
			target.ui.setStatus("herald", undefined);
		} else {
			const badge = [running > 0 ? `∥ ${running}` : "", blocked > 0 ? `! ${blocked}` : ""].filter(Boolean).join("  ");
			target.ui.setStatus("herald", badge);
		}
	};

	return {
		refreshStatus,
		dispose() {
			lifetime.abort();
		},
	};
}
