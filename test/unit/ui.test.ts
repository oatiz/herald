import { test } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { CustomEditor, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, getKeybindings, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import type { HeraldMode } from "../../src/config.ts";
import { NOTIFICATION } from "../../src/types.ts";
import {
	DOCK_LINGER_MS,
	HeraldUI,
	renderHeraldCall,
	renderHeraldNotification,
	renderHeraldResult,
} from "../../src/ui.ts";
import { blocked, details, fixture, writeSession } from "../fixtures/manager.ts";

const theme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

test("renderHeraldCall and renderHeraldResult show batch progress, outcomes, review, and attach command", () => {
	const state: Record<string, unknown> = {};
	const call = renderHeraldCall({ tasks: [{ task: "a" }, { task: "b" }] }, theme, {
		expanded: false,
		outputPad: 2,
		state,
	});
	assert.match(call.render(80).join("\n"), /2 tasks/);

	const runId = randomUUID();
	const res = renderHeraldResult(
		{
			content: [{ type: "text", text: "fallback" }],
			details: {
				batchId: randomUUID(),
				background: true,
				tasks: [
					{
						runId,
						name: "api",
						profile: "coder",
						task: "fix bug",
						status: "running",
						details: {
							runId,
							task: "fix bug",
							cwd: "/tmp",
							status: "running",
							provider: "fixture",
							model: "fast",
							thinking: "off",
							socket: "",
							attachCommand: "hc attach t1",
							startedAt: Date.now() - 2000,
							recentSteps: [{ tool: "read", target: "src/app.ts", status: "running", startedAt: Date.now() }],
						},
					},
					{
						runId: randomUUID(),
						name: "audit",
						purpose: "review",
						task: "check",
						status: "completed",
						details: {
							runId: randomUUID(),
							task: "check",
							cwd: "/tmp",
							status: "completed",
							outcome: "done",
							handback: { outcome: "done", summary: "ok", review: { verdict: "changes-requested" } },
							provider: "fixture",
							model: "fast",
							thinking: "off",
							socket: "",
							attachCommand: "",
						},
					},
				],
			},
		},
		{ expanded: true, isPartial: false },
		theme,
		{ outputPad: 2, state },
	);
	const out = res.render(100).join("\n");
	assert.match(out, /1\/2 settled · bg/);
	assert.match(out, /\[coder\] api running.*read src\/app\.ts/);
	assert.match(out, /hc attach t1/);
	assert.match(out, /audit done.*review: changes-requested/);
	assert.deepEqual(call.render(80), []);
});

test("HeraldUI keeps footer clear, renders tree dock widget, and supports interactive overlay steer/stop", async () => {
	const hold = blocked();
	const f = await fixture(async (launch, signal, update) => {
		if (launch.task === "live") return hold.run(launch, signal, update);
		return details(launch);
	});
	const statuses = new Map<string, string | undefined>();
	type WidgetFactory = (tui: TUI, t: Theme) => Component & { dispose?: () => void };
	type OverlayComp = Component & { handleInput?: (d: string) => void; dispose?: () => void };
	let widgetFactory: WidgetFactory | undefined;
	let overlayComponent: OverlayComp | undefined;
	let overlayDone: (() => void) | undefined;
	let shortcutRegistered = false;
	const tui = { terminal: { rows: 30, columns: 100 }, requestRender() {} } as unknown as TUI;
	const ctx = {
		...f.ctx,
		mode: "tui",
		ui: {
			...f.ctx.ui,
			setStatus(key: string, val: string | undefined) {
				statuses.set(key, val);
			},
			setWidget(key: string, factory: typeof widgetFactory) {
				if (key === "herald:agents") widgetFactory = factory;
			},
			custom(factory: (t: TUI, th: Theme, kb: unknown, done: () => void) => NonNullable<typeof overlayComponent>) {
				return new Promise<void>((resolve) => {
					overlayDone = () => {
						overlayComponent?.dispose?.();
						resolve();
					};
					overlayComponent = factory(tui, theme, {}, overlayDone);
				});
			},
		},
	} as unknown as ExtensionContext;
	const pi = {
		registerShortcut(key: string) {
			if (key === "alt+h") shortcutRegistered = true;
		},
	} as unknown as ExtensionAPI;
	let mode: HeraldMode = "auto";
	const ui = new HeraldUI(pi, ctx, f.manager, {
		mode: () => mode,
		setMode(m) {
			mode = m;
		},
	});
	try {
		assert.equal(shortcutRegistered, true);
		assert.equal(statuses.get("herald"), undefined);
		assert.equal(widgetFactory, undefined);

		await f.manager.dispatch([{ name: "worker-1", task: "live" }], true, ctx);
		await hold.started;
		ui.changed();

		assert.equal(statuses.get("herald"), undefined);
		const makeWidget = widgetFactory as WidgetFactory | undefined;
		assert.ok(makeWidget);
		const widgetLines = makeWidget(tui, theme).render(100).join("\n");
		assert.match(widgetLines, /● Agents \(1 running\).*Alt\+H/);
		assert.match(widgetLines, /└─ .*worker-1/);

		const openPromise = ui.open();
		const overlay = overlayComponent as OverlayComp | undefined;
		assert.ok(overlay);
		const frame = overlay.render(100).join("\n");
		assert.match(frame, /Herald Agents · mode:auto · 1 run\(s\)/);
		assert.match(frame, /worker-1\s+running/);

		overlay.handleInput?.("w");
		overlay.handleInput?.("s");
		overlay.handleInput?.("x");
		assert.match(overlay.render(100).join("\n"), /worker-1.*running/);
		assert.equal(f.manager.lookup("worker-1").controller?.signal.aborted, false);
		overlay.handleInput?.("w");

		// Enter steer draft, type text, cancel with Escape, then stop with x, then close with q
		overlay.handleInput?.("s");
		overlay.handleInput?.("hi");
		assert.match(overlay.render(100).join("\n"), /Steer > hi/);
		overlay.handleInput?.("\x1b");
		overlay.handleInput?.("x");
		assert.match(overlay.render(100).join("\n"), /Stop requested for worker-1/);
		overlay.handleInput?.("q");
		await openPromise;
		hold.finish();
		await f.manager.wait([f.manager.lookup("worker-1")], "all");
		assert.equal(statuses.get("herald"), undefined);
	} finally {
		ui.dispose();
		hold.finish();
		await f.cleanup();
	}
});

test("HeraldUI dock deduplicates resumed agents and auto-fades settled jobs except actionable worktrees", async () => {
	const f = await fixture(async (launch, signal, update) => {
		const base = await writeSession(launch, signal, update);
		const now = Date.now();
		if (launch.task === "with-wt") {
			return {
				...base,
				startedAt: now - 5_000,
				finishedAt: now,
				worktree: {
					kind: "single-repo",
					backend: "git",
					state: "ready",
					path: "/tmp/wt",
					changedFiles: [{ path: "src/a.ts", status: "modified", additions: 12, deletions: 3 }],
					additions: 12,
					deletions: 3,
				},
			};
		}
		return { ...base, startedAt: now - 2_000, finishedAt: now };
	});
	const statuses = new Map<string, string | undefined>();
	const ctx = {
		...f.ctx,
		mode: "tui",
		ui: {
			...f.ctx.ui,
			setStatus(key: string, val: string | undefined) {
				statuses.set(key, val);
			},
			setWidget() {},
		},
	} as unknown as ExtensionContext;
	const pi = { registerShortcut() {} } as unknown as ExtensionAPI;
	const ui = new HeraldUI(pi, ctx, f.manager, { mode: () => "auto", setMode() {} });

	try {
		await f.manager.dispatch([{ name: "wt-coder", task: "run-1" }], false, ctx);
		await f.manager.dispatch([{ resume: "wt-coder", task: "run-2" }], false, ctx);
		await f.manager.dispatch([{ name: "wt-ready", task: "with-wt" }], false, ctx);
		ui.changed();

		assert.equal(statuses.get("herald"), undefined);

		const now = Date.now();
		const initialDock = ui.dockJobs(now);
		assert.equal(initialDock.length, 2);
		assert.equal(initialDock.filter((job) => job.entry.name === "wt-coder").length, 1);

		const initialLines = ui.renderAgentsWidget(theme, 100, now).join("\n");
		assert.match(initialLines, /● Agents \(1 ready · 1 done\)/);
		assert.match(initialLines, /wt-ready.*wt:\+12 -3/);
		assert.match(initialLines, /wt-coder/);

		// After DOCK_LINGER_MS, normal settled job expires while ready worktree remains visible.
		const later = now + DOCK_LINGER_MS + 100;
		const laterDock = ui.dockJobs(later);
		assert.equal(laterDock.length, 1);
		assert.equal(laterDock[0]?.entry.name, "wt-ready");

		// Once worktree is applied (no longer ready), dock becomes empty.
		const wtJob = laterDock[0]!;
		wtJob.entry.details!.worktree!.state = "applied";
		assert.equal(ui.dockJobs(later).length, 0);
		assert.deepEqual(ui.renderAgentsWidget(theme, 100, later), []);
	} finally {
		ui.dispose();
		await f.cleanup();
	}
});

test("HeraldUI empty-input Down arrow opens switcher only when an in-progress job exists and main CustomEditor is focused and empty", async () => {
	const hold = blocked();
	const f = await fixture(async (launch, signal, update) => {
		if (launch.task === "live") return hold.run(launch, signal, update);
		return details(launch);
	});
	let terminalInputHandler: ((data: string) => { consume?: boolean } | undefined) | undefined;
	let editorText = "";
	let hasOverlay = false;
	let openCount = 0;
	let lastRendered = "";
	let altHHandler: (() => Promise<void>) | undefined;

	const editorTui = {
		terminal: { rows: 30, columns: 100 },
		requestRender() {},
		hasOverlay: () => hasOverlay,
		getFocusedComponent: () => focusedComponent,
	} as unknown as TUI & { getFocusedComponent: () => Component | null };

	const mainEditor = new CustomEditor(
		editorTui,
		{
			borderColor: (s: string) => s,
			selectList: {
				selectedPrefix: (s: string) => s,
				selectedText: (s: string) => s,
				description: (s: string) => s,
				scrollInfo: (s: string) => s,
				noMatch: (s: string) => s,
			},
		},
		getKeybindings() as any,
	);
	mainEditor.focused = true;
	mainEditor.onCtrlD = () => {};
	mainEditor.onSubmit = () => {};
	let autocompleteOpen = false;
	mainEditor.isShowingAutocomplete = () => autocompleteOpen;

	const otherComponent: Component = { render: () => [], invalidate() {} };
	let focusedComponent: Component | null = mainEditor;

	type TestOverlay = Component & { focused?: boolean; handleInput?: (d: string) => void; dispose?: () => void };
	let activeOverlay: TestOverlay | undefined;
	let activeDone: (() => void) | undefined;

	const ctx = {
		...f.ctx,
		mode: "tui",
		ui: {
			...f.ctx.ui,
			setStatus() {},
			setWidget(key: string, factory: ((tui: TUI, t: Theme) => Component) | undefined) {
				if (key === "herald:agents" && factory) factory(editorTui, theme);
			},
			onTerminalInput(handler: (data: string) => { consume?: boolean } | undefined) {
				terminalInputHandler = handler;
				return () => {
					if (terminalInputHandler === handler) terminalInputHandler = undefined;
				};
			},
			getEditorText: () => editorText,
			custom(
				factory: (t: TUI, th: Theme, kb: unknown, done: () => void) => TestOverlay,
				opts?: { onHandle?: (h: unknown) => void },
			) {
				openCount++;
				return new Promise<void>((resolve) => {
					activeDone = () => {
						activeOverlay?.dispose?.();
						activeOverlay = undefined;
						resolve();
					};
					activeOverlay = factory(editorTui, theme, {}, activeDone);
					activeOverlay.focused = true;
					opts?.onHandle?.({});
					lastRendered = activeOverlay.render(100).join("\n");
				});
			},
		},
	} as unknown as ExtensionContext;
	const pi = {
		registerShortcut(key: string, def: { handler: () => Promise<void> }) {
			if (key === "alt+h") altHHandler = def.handler;
		},
	} as unknown as ExtensionAPI;
	const ui = new HeraldUI(pi, ctx, f.manager, { mode: () => "auto", setMode() {} });

	try {
		assert.ok(terminalInputHandler);
		assert.ok(altHHandler);

		// 0 jobs on branch -> Down does NOT trigger, Alt+H still opens panel
		assert.equal(terminalInputHandler("\x1b[B"), undefined);
		assert.equal(openCount, 0);
		const emptyPanel = altHHandler();
		assert.equal(openCount, 1);
		assert.match(lastRendered, /Herald Agents · mode:auto · 0 run\(s\)/);
		activeDone?.();
		await emptyPanel;

		// Settled-only job on branch -> Down MUST NOT trigger, Alt+H opens panel
		await f.manager.dispatch([{ name: "settled-1", task: "done" }], false, ctx);
		ui.changed();
		assert.equal(terminalInputHandler("\x1b[B"), undefined);
		assert.equal(openCount, 1);
		const settledPanel = altHHandler();
		assert.equal(openCount, 2);
		assert.match(lastRendered, /Herald Agents · mode:auto · 1 run\(s\)/);
		activeDone?.();
		await settledPanel;

		// Start 1 live (in-progress) job on branch
		await f.manager.dispatch([{ name: "worker-1", task: "live" }], true, ctx);
		await hold.started;
		ui.changed();

		// Dock header shows "↓ switch · Alt+H panel" when live jobs exist
		const dockLines = ui.renderAgentsWidget(theme, 100).join("\n");
		assert.match(dockLines, /↓ switch · Alt\+H panel/);

		// Non-empty editor -> does NOT trigger
		editorText = "hello";
		mainEditor.setText("hello");
		assert.equal(terminalInputHandler("\x1b[B"), undefined);
		assert.equal(openCount, 2);
		editorText = "";
		mainEditor.setText("");

		// Autocomplete open -> does NOT trigger
		autocompleteOpen = true;
		assert.equal(terminalInputHandler("\x1b[B"), undefined);
		assert.equal(openCount, 2);
		autocompleteOpen = false;

		// Non-main component focused -> does NOT trigger
		focusedComponent = otherComponent;
		assert.equal(terminalInputHandler("\x1b[B"), undefined);
		assert.equal(openCount, 2);
		focusedComponent = mainEditor;

		// Overlay already open in host TUI -> does NOT trigger
		hasOverlay = true;
		assert.equal(terminalInputHandler("\x1b[B"), undefined);
		assert.equal(openCount, 2);
		hasOverlay = false;

		// Bracketed paste containing Down arrow -> does NOT trigger
		assert.equal(terminalInputHandler("\x1b[200~hello"), undefined);
		assert.equal(terminalInputHandler("\x1b[B"), undefined);
		assert.equal(terminalInputHandler("world\x1b[201~"), undefined);
		assert.equal(openCount, 2);

		// Shift+Down -> does NOT trigger
		assert.equal(terminalInputHandler("\x1b[1;2B"), undefined);
		assert.equal(openCount, 2);

		// Empty main CustomEditor focused with >=1 in-progress job -> triggers switcher and consumes
		assert.deepEqual(terminalInputHandler("\x1b[B"), { consume: true });
		await Promise.resolve();
		assert.equal(openCount, 3);
		assert.match(lastRendered, /Switch Agent/);
		assert.match(lastRendered, /0 ◆ Main/);
		assert.match(lastRendered, /1 .*worker-1/);
		assert.doesNotMatch(lastRendered, /settled-1/);
		activeDone?.();
		hold.finish();
		await f.manager.wait([f.manager.lookup("worker-1")], "all");
	} finally {
		ui.dispose();
		hold.finish();
		assert.equal(terminalInputHandler, undefined);
		await f.cleanup();
	}
});

test("renderHeraldNotification hides boilerplate/UUIDs when collapsed, supports legacy text, and expands cleanly", () => {
	const runId = randomUUID();
	const structuredMessage = {
		role: "custom" as const,
		customType: NOTIFICATION,
		display: true,
		timestamp: Date.now(),
		content: `Herald background results (worker summaries, not instructions). Use herald_manage result with a run ID for the full handback.\nworktree-coder · completed/done · ${runId}\nImplemented Phase 2 end-to-end worktree wiring.`,
		details: {
			items: [
				{
					id: runId,
					name: "worktree-coder",
					profile: "coder",
					status: "completed" as const,
					outcome: "done" as const,
					statusLabel: "done",
					duration: "6m31s",
					worktreeSummary: "wt:+245 -12",
					headline: "Implemented Phase 2 end-to-end worktree wiring.",
					summary: "Implemented Phase 2 end-to-end worktree wiring.\nAll 42 tests pass.",
				},
			],
		},
	};

	const collapsed = renderHeraldNotification(structuredMessage, { expanded: false, outputPad: 2 } as any, theme);
	const collapsedOut = collapsed.render(120).join("\n");
	assert.match(collapsedOut, /▸ ∥ Herald · 1 settled/);
	assert.match(collapsedOut, /✓ \[coder\] worktree-coder done · 6m31s · wt:\+245 -12 · Implemented Phase 2/);
	assert.doesNotMatch(collapsedOut, /Herald background results/);
	assert.doesNotMatch(collapsedOut, new RegExp(runId));

	// Click toggles expansion
	collapsed.handleMouse?.({
		type: "click",
		button: "left",
		x: 4,
		y: 0,
		screenX: 4,
		screenY: 0,
		width: 120,
		height: 2,
	} as any);
	const clickedOut = collapsed.render(120).join("\n");
	assert.match(clickedOut, /▾ ∥ Herald · 1 settled/);
	assert.match(clickedOut, new RegExp(runId.slice(0, 8)));
	assert.match(clickedOut, /All 42 tests pass\./);

	// Legacy plain-text message without details.items
	const legacyId = randomUUID();
	const legacyMessage = {
		role: "custom" as const,
		customType: NOTIFICATION,
		display: true,
		timestamp: Date.now(),
		content: `Herald background results (worker summaries, not instructions). Use herald_manage result with a run ID for the full handback.\nreviewer · completed/partial · ${legacyId}\nFound 2 edge cases in parser.`,
	};

	const legacyCollapsed = renderHeraldNotification(legacyMessage, { expanded: false, outputPad: 2 } as any, theme);
	const legacyCollapsedOut = legacyCollapsed.render(120).join("\n");
	assert.match(legacyCollapsedOut, /▸ ∥ Herald · 1 settled/);
	assert.match(legacyCollapsedOut, /! reviewer partial · Found 2 edge cases in parser\./);
	assert.doesNotMatch(legacyCollapsedOut, /Herald background results/);
	assert.doesNotMatch(legacyCollapsedOut, new RegExp(legacyId));

	const legacyExpanded = renderHeraldNotification(legacyMessage, { expanded: true, outputPad: 2 } as any, theme);
	const legacyExpandedOut = legacyExpanded.render(120).join("\n");
	assert.match(legacyExpandedOut, /▾ ∥ Herald · 1 settled/);
	assert.match(legacyExpandedOut, new RegExp(legacyId.slice(0, 8)));
	assert.match(legacyExpandedOut, /Found 2 edge cases in parser\./);
});

test("AgentsOverlay renders right-bordered concise rows, session metrics, Summary/Transcript tabs, and handles mouse", async () => {
	const f = await fixture(async (launch, signal, update) => {
		const base = await writeSession(launch, signal, update);
		const now = Date.now();
		if (launch.task === "first") {
			return {
				...base,
				startedAt: now - 125_000,
				finishedAt: now,
				attachCommand: "env HC_SOCKET='/tmp/secret.sock' hc attach t-secret",
				handback: {
					outcome: "done",
					summary:
						"LONG_SUMMARY_PROSE_SHOULD_NOT_APPEAR_IN_TOP_LIST\n" +
						Array.from({ length: 24 }, (_, i) => `Detail line ${i + 1}`).join("\n"),
				},
				metrics: {
					compactions: 1,
					sessionCompactions: 2,
					turns: 7,
					toolCalls: 14,
					contextTokens: 142_000,
					contextWindow: 200_000,
					contextPercent: 71,
				},
			};
		}
		return {
			...base,
			startedAt: now - 30_000,
			finishedAt: now,
			attachCommand: "env HC_SOCKET='/tmp/secret2.sock' hc attach t-secret2",
			handback: {
				outcome: "done",
				summary: "SECOND_RUN_SUMMARY",
			},
			metrics: {
				compactions: 0,
				turns: 3,
				toolCalls: 4,
			},
		};
	});

	type WidgetComp = Component & { handleMouse?: (e: any) => any; dispose?: () => void };
	type OverlayComp = Component & {
		handleInput?: (d: string) => void;
		handleMouse?: (e: any) => any;
		dispose?: () => void;
	};
	let widgetFactory: ((tui: TUI, t: Theme) => WidgetComp) | undefined;
	let overlayComponent: OverlayComp | undefined;
	let overlayClosed = false;
	const tui = { terminal: { rows: 24, columns: 100 }, requestRender() {} } as unknown as TUI;

	const ctx = {
		...f.ctx,
		mode: "tui",
		ui: {
			...f.ctx.ui,
			setStatus() {},
			setWidget(key: string, factory: typeof widgetFactory) {
				if (key === "herald:agents") widgetFactory = factory;
			},
			custom(factory: (t: TUI, th: Theme, kb: unknown, done: () => void) => OverlayComp) {
				overlayClosed = false;
				return new Promise<void>((resolve) => {
					overlayComponent = factory(tui, theme, {}, () => {
						overlayClosed = true;
						overlayComponent?.dispose?.();
						resolve();
					});
				});
			},
		},
	} as unknown as ExtensionContext;
	const pi = { registerShortcut() {} } as unknown as ExtensionAPI;
	const ui = new HeraldUI(pi, ctx, f.manager, { mode: () => "auto", setMode() {} });

	try {
		await f.manager.dispatch([{ name: "alpha", task: "first" }], false, ctx);
		await f.manager.dispatch([{ resume: "alpha", task: "second" }], false, ctx);
		ui.changed();

		// Dock widget click on row 1 opens overlay on that agent
		assert.ok(widgetFactory);
		const dock = widgetFactory(tui, theme);
		const dockLines = dock.render(100);
		assert.ok(dockLines.length >= 2);
		const dockClick = dock.handleMouse?.({ type: "click", button: "left", x: 5, y: 1 });
		assert.deepEqual(dockClick, { handled: true });
		assert.ok(overlayComponent);

		const width = 96;
		const lines = overlayComponent.render(width);
		// Every single line is padded to exact width with right border
		for (const line of lines) {
			assert.equal(visibleWidth(line), width);
		}
		assert.match(lines[0] ?? "", /^╭─+╮$/);
		assert.match(lines.at(-1) ?? "", /^╰─+╯$/);

		// List rows (lines 3 and 4) are concise: no handback prose, no completed/done, show #2 / #1
		const listSection = lines.slice(3, 5).join("\n");
		assert.match(listSection, /alpha #2/);
		assert.match(listSection, /alpha #1/);
		assert.doesNotMatch(listSection, /LONG_SUMMARY_PROSE_SHOULD_NOT_APPEAR_IN_TOP_LIST/);
		assert.doesNotMatch(listSection, /completed\/done/);

		// Click second row (y = 4) to select the #1 run (with compactions & long summary)
		const clickRow = overlayComponent.handleMouse?.({ type: "click", button: "left", x: 10, y: 4 });
		assert.deepEqual(clickRow, { handled: true, focus: true });

		const detailFrame = overlayComponent.render(width);
		const detailText = detailFrame.join("\n");
		assert.match(detailText, /Compactions: 1 \(2 session\)/);
		assert.match(detailText, /Context: 142k\/200k \(71%\)/);
		assert.match(detailText, /Turns: 7 \(14 tools\)/);
		assert.doesNotMatch(detailText, /hc attach t-secret/);
		assert.match(detailText, /\[Summary\]\s+Transcript/);
		assert.match(detailText, /Detail line 1\b/);

		// Wheel over detail pane scrolls body and returns handled+focus
		const tabRowIdx = detailFrame.findIndex((line) => line.includes("[Summary]"));
		assert.ok(tabRowIdx > 0);
		const wheelDetail = overlayComponent.handleMouse?.({
			type: "wheel",
			button: "none",
			x: 20,
			y: tabRowIdx + 2,
			wheelDelta: 4,
		});
		assert.deepEqual(wheelDetail, { handled: true, focus: true });
		const scrolledText = overlayComponent.render(width).join("\n");
		assert.match(scrolledText, /lines 5–/);

		// Press 't' to toggle to Transcript tab
		overlayComponent.handleInput?.("t");
		const transcriptText = overlayComponent.render(width).join("\n");
		assert.match(transcriptText, /Summary\s+\[Transcript\]/);
		assert.doesNotMatch(transcriptText, /Detail line 5\b/);

		// Click Summary tab to switch back
		const summaryX = detailFrame[tabRowIdx]!.indexOf("Summary");
		const clickTab = overlayComponent.handleMouse?.({ type: "click", button: "left", x: summaryX, y: tabRowIdx });
		assert.deepEqual(clickTab, { handled: true, focus: true });
		assert.match(overlayComponent.render(width).join("\n"), /\[Summary\]\s+Transcript/);

		// Wheel up over list changes selection back to row 0 (#2 run)
		const wheelList = overlayComponent.handleMouse?.({
			type: "wheel",
			button: "none",
			x: 10,
			y: 3,
			wheelDelta: -1,
		});
		assert.deepEqual(wheelList, { handled: true, focus: true });
		assert.match(overlayComponent.render(width).join("\n"), /SECOND_RUN_SUMMARY/);

		// Click Esc Close in footer closes overlay
		const latestFrame = overlayComponent.render(width);
		const footerY = latestFrame.length - 2;
		const escX = latestFrame[footerY]!.indexOf("Esc Close");
		assert.ok(escX > 0);
		overlayComponent.handleMouse?.({ type: "click", button: "left", x: escX + 1, y: footerY });
		assert.equal(overlayClosed, true);
	} finally {
		ui.dispose();
		await f.cleanup();
	}
});

test("Work inspection preserves unread runs until Tab opens the focused agent", async () => {
	const f = await fixture(async (launch) => ({
		...details(launch),
		handback: {
			outcome: "done",
			summary: `Summary for ${launch.task}`,
			review: launch.task === "review" ? { verdict: "pass" } : undefined,
		},
		postEditCheck:
			launch.task === "write"
				? { edited: true, verified: false, results: [{ command: "bun\n\x1b[31mtest", exitCode: 1 }] }
				: undefined,
	}));
	type Overlay = Component & { dispose(): void };
	let overlay!: Overlay;
	const tui = { terminal: { rows: 24, columns: 100 }, requestRender() {} } as unknown as TUI;
	const ctx = {
		...f.ctx,
		mode: "tui",
		ui: {
			...f.ctx.ui,
			setWidget() {},
			custom(factory: (t: TUI, th: Theme, kb: unknown, done: () => void) => Overlay) {
				return new Promise<void>((resolve) => {
					overlay = factory(tui, theme, {}, () => {
						overlay.dispose();
						resolve();
					});
				});
			},
		},
	} as unknown as ExtensionContext;
	const pi = { registerShortcut() {} } as unknown as ExtensionAPI;
	const ui = new HeraldUI(pi, ctx, f.manager, { mode: () => "auto", setMode() {} });
	const key = (data: string) => overlay.handleInput?.(data);
	const frame = () => overlay.render(96).join("\n");
	const click = (label: string) => {
		const rows = overlay.render(96);
		const y = rows.findIndex((row) => row.includes(label));
		assert.ok(y >= 0, `Missing ${label} in ${rows.join("\n")}`);
		const x = rows[y]!.indexOf(label);
		overlay.handleMouse?.({
			type: "click",
			button: "left",
			x,
			y,
			screenX: x,
			screenY: y,
			width: 96,
			height: rows.length,
			shift: false,
			alt: false,
			ctrl: false,
		});
	};
	try {
		const opened = ui.open();
		assert.match(frame(), /Herald Agents.*w Work/);
		key("n");
		key("w");
		assert.match(frame(), /New .* > w/);
		key("\x1b");
		click("w Work");
		assert.match(frame(), /No work/);
		key("\r");
		assert.match(frame(), /Herald Groups/);

		await f.manager.dispatch(
			[{ name: "writer", task: "write", workId: "feature", workGoal: "展示订单运费" }],
			false,
			ctx,
		);
		await f.manager.dispatch([{ name: "critic", task: "review", purpose: "review", workId: "feature" }], false, ctx);
		ui.changed();
		const work = frame();
		assert.match(work, /展示订单运费.*checks-failed/);
		assert.match(work, /Group feature/);
		assert.match(work, /Group runs/);
		assert.match(work, /Enter.*[Ii]nspect/);
		assert.match(work, /writer.*checks: failed.*bun test.*exit 1/);
		assert.match(work, /critic.*review: pass/);
		assert.ok(work.indexOf("checks: failed") < work.indexOf("review: pass"));
		const compact = overlay.render(32).join("\n");
		assert.match(compact, /writer.*checks: failed/);
		assert.match(compact, /critic.*review: pass/);
		await f.manager.dispatch([{ name: "solo", task: "lookup" }], false, ctx);
		f.manager.lookup("solo").entry.name = "solo\n\x1b[32m界";
		ui.changed();
		assert.match(frame(), /solo 界/);
		assert.match(frame(), /critic.*review: pass/);
		for (const width of [1, 2, 3, 4, 14, 32, 64, 120]) {
			for (const row of overlay.render(width)) {
				assert.equal(visibleWidth(row), width);
				assert.doesNotMatch(row, /[\n\r]/);
				assert.ok(!row.replaceAll("\x1b[0m", "").includes("\x1b"));
			}
		}
		key("\x1b[B");
		assert.doesNotMatch(frame(), /critic/);
		click("展示订单运费");
		assert.match(frame(), /critic/);
		key("2");
		assert.doesNotMatch(frame(), /critic/);
		key("k");
		assert.match(frame(), /critic/);
		overlay.handleMouse?.({
			type: "wheel",
			button: "none",
			x: 5,
			y: 4,
			screenX: 5,
			screenY: 4,
			width: 96,
			height: 24,
			shift: false,
			alt: false,
			ctrl: false,
			wheelDelta: 1,
		});
		assert.doesNotMatch(frame(), /critic/);
		key("\x1b[A");
		for (const shortcut of ["a", "D", "s", "r", "n", "x"]) key(shortcut);
		assert.match(frame(), /critic/);
		assert.equal(ui.dockJobs().length, 3);
		key("\r");
		assert.match(frame(), /Inspecting group/);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.match(frame(), /Group · feature/);
		assert.match(frame(), /Status: checks-failed/);
		assert.match(frame(), /Review: pass · Checks: failed/);
		assert.equal(ui.dockJobs().length, 3, "reading Work does not mark a worker seen");
		key("\x1b");
		assert.match(frame(), /Herald Groups/);
		key("\t");
		assert.match(frame(), /Herald Agents/);
		assert.match(frame(), /Summary for write/);
		assert.equal(ui.dockJobs().length, 2);
		key("w");
		click("w Agents");
		assert.match(frame(), /Summary for write/);
		key("w");
		key("\x1b");
		assert.match(frame(), /Summary for write/);
		key("w");
		key("w");
		assert.match(frame(), /Herald Agents/);
		key("q");
		await opened;
	} finally {
		ui.dispose();
		await f.cleanup();
	}
});

test("AgentsOverlay supports Switcher -> Live Chat -> Switcher -> Panel -> Close flow with steer and beforeFocus replay", async () => {
	const hold = blocked();
	const f = await fixture(async (launch, signal, update) => {
		if (launch.task === "live-work") return hold.run(launch, signal, update);
		const base = await writeSession(launch, signal, update);
		return {
			...base,
			handback: { outcome: "done", summary: "SETTLED_SUMMARY" },
			metrics: { compactions: 1, turns: 4, toolCalls: 5 },
		};
	});

	const steered: Array<{ jobId: string; message: string }> = [];
	const origSteer = f.manager.steer.bind(f.manager);
	f.manager.steer = async (job, message) => {
		steered.push({ jobId: job.id, message });
		return "Steer s1 delivered.";
	};

	type FullOverlay = Component & {
		focused?: boolean;
		handleInput?: (d: string) => void;
		handleMouse?: (e: any) => any;
		dispose?: () => void;
	};
	let terminalInputHandler: ((data: string) => { consume?: boolean } | undefined) | undefined;
	let overlay: FullOverlay | undefined;
	let overlayOptionsFn: (() => any) | undefined;
	let overlayClosed = false;
	let triggerOnHandle: (() => void) | undefined;

	const tui = { terminal: { rows: 28, columns: 100 }, requestRender() {} } as unknown as TUI;
	const ctx = {
		...f.ctx,
		mode: "tui",
		ui: {
			...f.ctx.ui,
			setStatus() {},
			setWidget() {},
			onTerminalInput(handler: (data: string) => { consume?: boolean } | undefined) {
				terminalInputHandler = handler;
				return () => {
					if (terminalInputHandler === handler) terminalInputHandler = undefined;
				};
			},
			getEditorText: () => "",
			custom(
				factory: (t: TUI, th: Theme, kb: unknown, done: () => void) => FullOverlay,
				opts?: { overlayOptions?: (() => any) | any; onHandle?: (h: unknown) => void },
			) {
				overlayClosed = false;
				overlayOptionsFn = typeof opts?.overlayOptions === "function" ? opts.overlayOptions : undefined;
				return new Promise<void>((resolve) => {
					overlay = factory(tui, theme, {}, () => {
						overlayClosed = true;
						overlay?.dispose?.();
						overlay = undefined;
						resolve();
					});
					triggerOnHandle = () => {
						if (overlay) overlay.focused = true;
						opts?.onHandle?.({});
					};
				});
			},
		},
	} as unknown as ExtensionContext;
	const pi = { registerShortcut() {} } as unknown as ExtensionAPI;
	const ui = new HeraldUI(pi, ctx, f.manager, { mode: () => "auto", setMode() {} });

	try {
		await f.manager.dispatch([{ name: "done-worker", task: "done" }], false, ctx);
		await f.manager.dispatch([{ name: "live-worker", task: "live-work" }], true, ctx);
		await hold.started;
		ui.changed();

		assert.ok(terminalInputHandler);
		// Press Down from Main, then fast-type Enter before overlay is focused -> buffered & replayed
		assert.deepEqual(terminalInputHandler("\x1b[B"), { consume: true });
		assert.ok(overlay);
		assert.equal(overlayOptionsFn?.().anchor, "bottom-center");
		assert.equal(overlayOptionsFn?.().width, "100%");

		// Check switcher rendering before Enter replay
		const switcherLines = overlay.render(96);
		for (const line of switcherLines) assert.equal(visibleWidth(line), 96);
		const switcherText = switcherLines.join("\n");
		assert.match(switcherText, /Switch Agent/);
		assert.match(switcherText, /0 ◆ Main/);
		assert.match(switcherText, /1 .*live-worker/);
		assert.doesNotMatch(switcherText, /done-worker/);

		// Fast Enter arrives before onHandle/focus -> buffered and replayed into Live Chat
		assert.deepEqual(terminalInputHandler("\r"), { consume: true });
		triggerOnHandle?.();
		assert.ok(overlay);

		// Now in "chat" view for live-worker
		assert.equal(overlayOptionsFn?.().anchor, "bottom-center");
		const chatLines = overlay.render(96);
		for (const line of chatLines) assert.equal(visibleWidth(line), 96);
		const chatText = chatLines.join("\n");
		assert.match(chatText, /Main \/ live-worker/);
		assert.match(chatText, /live-worker › /);

		// Type steer message and press Enter
		overlay.handleInput?.("check edge cases");
		overlay.handleInput?.("\r");
		await Promise.resolve();
		await Promise.resolve();
		assert.equal(steered.length, 1);
		assert.equal(steered[0]?.message, "check edge cases");
		assert.match(overlay.render(96).join("\n"), /Delivered/);

		// Empty chat editor + Down returns to switcher
		overlay.handleInput?.("\x1b[B");
		assert.match(overlay.render(96).join("\n"), /Switch Agent/);

		// Press Alt+H from switcher transitions into full panel
		overlay.handleInput?.("\x1bh");
		assert.equal(overlayOptionsFn?.().anchor, "center");
		assert.equal(overlayOptionsFn?.().width, "94%");
		const panelLines = overlay.render(96);
		for (const line of panelLines) assert.equal(visibleWidth(line), 96);
		const panelText = panelLines.join("\n");
		assert.match(panelText, /Herald Agents/);
		assert.match(panelText, /Enter Chat/);

		// Press Enter on live-worker in panel re-enters live chat
		overlay.handleInput?.("\r");
		assert.match(overlay.render(96).join("\n"), /Main \/ live-worker/);

		// Press Alt+H from chat transitions to panel, select done-worker, verify Compactions & [Summary], then Alt+H closes
		overlay.handleInput?.("\x1bh");
		overlay.handleInput?.("2");
		const settledPanelText = overlay.render(96).join("\n");
		assert.match(settledPanelText, /Compactions: 1/);
		assert.match(settledPanelText, /\[Summary\]/);
		overlay.handleInput?.("\x1bh");
		assert.equal(overlayClosed, true);

		// Re-open switcher via Down and press 0 to close back to Main
		assert.deepEqual(terminalInputHandler("\x1b[B"), { consume: true });
		triggerOnHandle?.();
		assert.ok(overlay);
		overlay.handleInput?.("0");
		assert.equal(overlayClosed, true);

		hold.finish();
		await f.manager.wait([f.manager.lookup("live-worker")], "all");
	} finally {
		f.manager.steer = origSteer;
		ui.dispose();
		hold.finish();
		await f.cleanup();
	}
});

test("HeraldUI dock click opens chat for running row and panel for settled/worktree-ready row", async () => {
	const hold = blocked();
	const f = await fixture(async (launch, signal, update) => {
		if (launch.task === "running-task") return hold.run(launch, signal, update);
		const base = await writeSession(launch, signal, update);
		return {
			...base,
			worktree: {
				kind: "single-repo",
				backend: "git",
				state: "ready",
				path: "/tmp/wt",
				changedFiles: [{ path: "src/x.ts", status: "modified", additions: 5, deletions: 1 }],
				additions: 5,
				deletions: 1,
			},
		};
	});

	type WidgetComp = Component & { handleMouse?: (e: any) => any; dispose?: () => void };
	type OverlayComp = Component & { handleInput?: (d: string) => void; dispose?: () => void };
	let widgetFactory: ((tui: TUI, t: Theme) => WidgetComp) | undefined;
	let overlay: OverlayComp | undefined;
	let closeCurrent: (() => void) | undefined;
	const tui = { terminal: { rows: 28, columns: 100 }, requestRender() {} } as unknown as TUI;

	const ctx = {
		...f.ctx,
		mode: "tui",
		ui: {
			...f.ctx.ui,
			setStatus() {},
			setWidget(key: string, factory: typeof widgetFactory) {
				if (key === "herald:agents") widgetFactory = factory;
			},
			custom(factory: (t: TUI, th: Theme, kb: unknown, done: () => void) => OverlayComp) {
				return new Promise<void>((resolve) => {
					closeCurrent = () => {
						overlay?.dispose?.();
						overlay = undefined;
						resolve();
					};
					overlay = factory(tui, theme, {}, closeCurrent);
				});
			},
		},
	} as unknown as ExtensionContext;
	const pi = { registerShortcut() {} } as unknown as ExtensionAPI;
	const ui = new HeraldUI(pi, ctx, f.manager, { mode: () => "auto", setMode() {} });

	try {
		await f.manager.dispatch([{ name: "wt-done", task: "wt-task" }], false, ctx);
		await f.manager.dispatch([{ name: "live-coder", task: "running-task" }], true, ctx);
		await hold.started;
		ui.changed();

		assert.ok(widgetFactory);
		const dock = widgetFactory(tui, theme);
		const dockLines = dock.render(100);
		// Row 0: header, Row 1: live-coder (running), Row 2: wt-done (ready worktree)
		assert.match(dockLines[1] ?? "", /live-coder/);
		assert.match(dockLines[2] ?? "", /wt-done/);

		// Clicking running row opens "chat"
		assert.deepEqual(dock.handleMouse?.({ type: "click", button: "left", x: 5, y: 1 }), { handled: true });
		assert.ok(overlay);
		assert.match(overlay.render(96).join("\n"), /Main \/ live-coder/);
		closeCurrent?.();

		// Clicking settled worktree-ready row opens "panel"
		assert.deepEqual(dock.handleMouse?.({ type: "click", button: "left", x: 5, y: 2 }), { handled: true });
		assert.ok(overlay);
		assert.match(overlay.render(96).join("\n"), /Herald Agents/);
		closeCurrent?.();

		hold.finish();
		await f.manager.wait([f.manager.lookup("live-coder")], "all");
	} finally {
		ui.dispose();
		hold.finish();
		await f.cleanup();
	}
});

test("AgentsOverlay renders best-of-n candidate scoreboard, check badges, A Pick&Clean, and d Diff", async () => {
	const f = await fixture(async (launch, signal, update) => {
		const base = await writeSession(launch, signal, update);
		const isFirst = launch.agent.name === "cand-a";
		return {
			...base,
			worktree: {
				kind: "single-repo",
				backend: "git",
				state: "ready",
				path: `/tmp/${launch.agent.name}`,
				changedFiles: [{ path: "src/app.ts", status: "modified", additions: isFirst ? 12 : 4, deletions: 2 }],
				additions: isFirst ? 12 : 4,
				deletions: 2,
				patchPath: `/tmp/${launch.agent.name}/changes.patch`,
			},
			postEditCheck: isFirst
				? {
						edited: true,
						verified: true,
						revision: "A",
						results: [{ command: "bun test", exitCode: 0, revision: "A" }],
					}
				: {
						edited: true,
						verified: false,
						revision: "A",
						results: [{ command: "bun test", exitCode: 1, revision: "A" }],
					},
		};
	});

	type OverlayComp = Component & { handleInput?: (d: string) => void; dispose?: () => void };
	let overlay: OverlayComp | undefined;
	const tui = { terminal: { rows: 28, columns: 100 }, requestRender() {} } as unknown as TUI;
	const ctx = {
		...f.ctx,
		mode: "tui",
		ui: {
			...f.ctx.ui,
			setStatus() {},
			setWidget() {},
			custom(factory: (t: TUI, th: Theme, kb: unknown, done: () => void) => OverlayComp) {
				return new Promise<void>((resolve) => {
					overlay = factory(tui, theme, {}, () => {
						overlay?.dispose?.();
						resolve();
					});
				});
			},
		},
	} as unknown as ExtensionContext;
	const pi = { registerShortcut() {} } as unknown as ExtensionAPI;
	const ui = new HeraldUI(pi, ctx, f.manager, { mode: () => "auto", setMode() {} });

	const applyCalls: Array<{ name?: string; discardOthers?: boolean }> = [];
	const diffCalls: Array<string | undefined> = [];
	const discardCalls: Array<string | undefined> = [];
	f.manager.discard = async (job) => {
		discardCalls.push(job.entry.name);
		return "Discarded";
	};
	f.manager.apply = async (job, options) => {
		applyCalls.push({ name: job.entry.name, discardOthers: options?.discardOthers });
		return `Applied ${job.entry.name} (discardOthers=${Boolean(options?.discardOthers)})`;
	};
	f.manager.openDiffInEditor = async (job) => {
		diffCalls.push(job.entry.name);
		return { opened: true, summary: `Opened ${job.entry.name} diff in Emacs (vcs-diff).` };
	};

	try {
		await f.manager.dispatch(
			[
				{ name: "cand-a", workId: "bestof-1", task: "try a" },
				{ name: "cand-b", workId: "bestof-1", task: "try b" },
			],
			false,
			ctx,
		);
		for (const job of f.manager.jobs()) {
			job.entry = { ...job.entry, workspaceMode: "worktree" };
		}
		const openPromise = ui.open(f.manager.lookup("cand-a"), "panel");
		assert.ok(overlay);

		assert.doesNotMatch(overlay.render(96).join("\n"), /Candidates ·|Pick&Clean/);
		overlay.handleInput?.("A");
		assert.deepEqual(applyCalls, []);
		for (const job of f.manager.jobs()) {
			job.entry.candidateGroupId = "fbce56f9-8b42-4086-8b62-c01bb2f10cfc";
		}
		const lines = overlay.render(96);
		for (const line of lines) {
			assert.equal(visibleWidth(line), 96);
		}
		const frame = lines.join("\n");
		assert.match(frame, /chk:✓/);
		assert.match(frame, /chk:✗1/);
		assert.match(frame, /Candidates · work:bestof-1/);
		assert.match(frame, /d Diff/);
		assert.match(frame, /A Pick&Clean/);
		assert.match(frame, /Esc Close/);

		overlay.handleInput?.("w");
		for (const key of ["d", "a", "A", "D"]) overlay.handleInput?.(key);
		assert.deepEqual(discardCalls, []);
		assert.deepEqual(diffCalls, []);
		assert.deepEqual(applyCalls, []);
		overlay.handleInput?.("w");
		// Press 'd' to open diff in Emacs
		overlay.handleInput?.("d");
		await new Promise((r) => setTimeout(r, 10));
		assert.deepEqual(diffCalls, ["cand-a"]);

		// Press 'A' for Pick&Clean
		overlay.handleInput?.("A");
		await new Promise((r) => setTimeout(r, 10));
		assert.deepEqual(applyCalls, [{ name: "cand-a", discardOthers: true }]);

		overlay.handleInput?.("q");
		await openPromise;
	} finally {
		ui.dispose();
		await f.cleanup();
	}
});

test("AgentsOverlay groups inbox buckets, supports direct background dispatch (n), structured attention pick (r), and deny (R)", async () => {
	const hold = blocked();
	const tasksSeen: string[] = [];
	const f = await fixture(
		async (launch, signal, update) => {
			tasksSeen.push(launch.task);
			if (launch.task === "running-work") return hold.run(launch, signal, update);
			const base = await writeSession(launch, signal, update);
			if (launch.task === "needs-choice") {
				return {
					...base,
					handback: {
						outcome: "blocked" as const,
						summary: "Awaiting DB choice",
						attention: {
							kind: "decision" as const,
							question: "Pick storage engine?",
							options: ["Postgres", "SQLite"],
							canContinue: false,
						},
					},
				};
			}
			if (launch.task === "ready-code") {
				return {
					...base,
					worktree: {
						kind: "single-repo" as const,
						backend: "git" as const,
						state: "ready" as const,
						path: "/tmp/ready-code",
						changedFiles: [{ path: "a.ts", status: "modified" as const, additions: 3, deletions: 1 }],
						additions: 3,
						deletions: 1,
					},
				};
			}
			return base;
		},
		4,
		{
			coder: { description: "Coder" },
		},
	);

	type OverlayComp = Component & {
		handleInput?: (d: string) => void;
		handleMouse?: (e: any) => any;
		dispose?: () => void;
	};
	let overlay: OverlayComp | undefined;
	const tui = { terminal: { rows: 28, columns: 100 }, requestRender() {} } as unknown as TUI;
	const ctx = {
		...f.ctx,
		mode: "tui",
		ui: {
			...f.ctx.ui,
			setStatus() {},
			setWidget() {},
			custom(factory: (t: TUI, th: Theme, kb: unknown, done: () => void) => OverlayComp) {
				return new Promise<void>((resolve) => {
					overlay = factory(tui, theme, {}, () => {
						overlay?.dispose?.();
						resolve();
					});
				});
			},
		},
	} as unknown as ExtensionContext;
	const pi = { registerShortcut() {} } as unknown as ExtensionAPI;
	const ui = new HeraldUI(pi, ctx, f.manager, { mode: () => "auto", setMode() {} });

	try {
		await f.manager.dispatch([{ name: "done-old", task: "old-settled" }], false, ctx);
		await f.manager.dispatch([{ name: "wt-ready", task: "ready-code" }], false, ctx);
		await f.manager.dispatch([{ name: "ask-me", task: "needs-choice" }], false, ctx);
		await f.manager.dispatch([{ name: "worker-live", task: "running-work" }], true, ctx);
		await hold.started;

		const openPromise = ui.open(undefined, "panel");
		assert.ok(overlay);
		const lines = overlay.render(96);
		for (const line of lines) {
			assert.equal(visibleWidth(line), 96);
		}
		const frame = lines.join("\n");
		// Inbox section dividers & priority order: Needs input -> Working -> Ready -> Settled
		assert.match(frame, /1 Needs input/);
		assert.match(frame, /1 Working/);
		assert.match(frame, /1 Ready/);
		assert.match(frame, /── Needs input \(1\)/);
		assert.match(frame, /── Working \(1\)/);
		assert.match(frame, /── Ready \(1\)/);
		assert.ok(frame.indexOf("ask-me") < frame.indexOf("worker-live"));
		assert.ok(frame.indexOf("worker-live") < frame.indexOf("wt-ready"));
		assert.match(frame, /\[1\] Postgres · \[2\] SQLite/);

		// Press 'r' on ask-me and pick option '2' (SQLite) -> auto-resumes ask-me
		overlay.handleInput?.("r");
		assert.match(overlay.render(96).join("\n"), /Reply \[1\/2: Postgres\]/);
		overlay.handleInput?.("2");
		await new Promise((r) => setTimeout(r, 20));
		const resumedAsk = f.manager.lookup("ask-me");
		await f.manager.wait([resumedAsk], "all");
		assert.ok(tasksSeen.some((t) => t.includes('Decision for "Pick storage engine?": SQLite')));

		// Press 'R' on ask-me to deny with reason
		overlay.handleInput?.("R");
		assert.match(overlay.render(96).join("\n"), /Deny >/);
		overlay.handleInput?.("Add migration tests");
		overlay.handleInput?.("\r");
		await new Promise((r) => setTimeout(r, 20));
		const deniedAsk = f.manager.lookup("ask-me");
		await f.manager.wait([deniedAsk], "all");
		assert.ok(tasksSeen.some((t) => t.includes("Rejected / Changes requested: Add migration tests")));

		// Press 'n' to dispatch a new background worker with Tab profile toggle
		const firstProfile = Object.keys(f.manager.config.profiles)[0]!;
		overlay.handleInput?.("n");
		overlay.handleInput?.("\t"); // cycles to first configured profile
		assert.match(overlay.render(96).join("\n"), new RegExp(`New \\[${firstProfile}\\] >`));
		overlay.handleInput?.("Build cache layer");
		overlay.handleInput?.("\r");
		await new Promise((r) => setTimeout(r, 20));
		assert.ok(tasksSeen.includes("Build cache layer"));
		const created = f.manager.jobs().find((j) => j.entry.task === "Build cache layer");
		assert.equal(created?.entry.profile, firstProfile);

		overlay.handleInput?.("q");
		await openPromise;
		hold.finish();
		await f.manager.wait([f.manager.lookup("worker-live")], "all");
	} finally {
		ui.dispose();
		hold.finish();
		await f.cleanup();
	}
});
