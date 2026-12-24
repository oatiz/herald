import { test } from "bun:test";
import assert from "node:assert/strict";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type OverlayOptions, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { confirmWriteback } from "../../src/writeback-ui.ts";

const plainTheme = {
	bold: (s: string) => s,
	fg: (_color: string, s: string) => s,
	bg: (_color: string, s: string) => s,
} as unknown as Theme;

interface Harness {
	ctx: ExtensionContext;
	tui: TUI;
	component(): (Component & { dispose?: () => void }) | undefined;
	overlayUsed(): boolean;
	overlayOptions(): OverlayOptions | undefined;
	blockedOption(): { kind: string; message: string } | undefined;
	confirmFallbackCalled(): boolean;
	render(width?: number): string[];
	send(data: string): void;
	resize(cols: number, rows: number): void;
	doneCalls(): boolean[];
}

function createHarness(initialCols = 80, initialRows = 24): Harness {
	let activeComponent: (Component & { dispose?: () => void }) | undefined;
	let usedOverlay = false;
	let capturedOverlayOptions: OverlayOptions | undefined;
	let capturedBlocked: { kind: string; message: string } | undefined;
	let fallbackConfirmCalled = false;
	const calls: boolean[] = [];

	const size = { columns: initialCols, rows: initialRows };
	const tui = {
		terminal: {
			get columns() {
				return size.columns;
			},
			get rows() {
				return size.rows;
			},
		},
		requestRender() {},
	} as unknown as TUI;

	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: {
			confirm: async () => {
				fallbackConfirmCalled = true;
				return true;
			},
			custom: <T>(
				factory: (
					t: TUI,
					theme: Theme,
					keybindings: unknown,
					done: (result: T) => void,
				) => Component & { dispose?: () => void },
				options?: {
					overlay?: boolean;
					overlayOptions?: OverlayOptions | (() => OverlayOptions);
					blocked?: { kind: string; message: string };
				},
			): Promise<T> => {
				usedOverlay = options?.overlay === true;
				capturedOverlayOptions =
					typeof options?.overlayOptions === "function" ? options.overlayOptions() : options?.overlayOptions;
				capturedBlocked = options?.blocked;
				return new Promise<T>((resolve) => {
					const done = (result: T) => {
						calls.push(Boolean(result));
						activeComponent?.dispose?.();
						resolve(result);
					};
					activeComponent = factory(tui, plainTheme, {}, done);
				});
			},
		},
	} as unknown as ExtensionContext;

	return {
		ctx,
		tui,
		component: () => activeComponent,
		overlayUsed: () => usedOverlay,
		overlayOptions: () => capturedOverlayOptions,
		blockedOption: () => capturedBlocked,
		confirmFallbackCalled: () => fallbackConfirmCalled,
		render: (width = size.columns) => {
			assert.ok(activeComponent, "expected custom component to be mounted");
			return [...activeComponent.render(width)];
		},
		send: (data: string) => {
			assert.ok(activeComponent?.handleInput, "expected component.handleInput");
			activeComponent.handleInput(data);
		},
		resize: (cols: number, rows: number) => {
			size.columns = cols;
			size.rows = rows;
		},
		doneCalls: () => calls,
	};
}

function makeLongApplyBody(extraLines = 50): string {
	const diffLines = Array.from({ length: extraLines }, (_, i) => `+  const line_${i + 1} = ${i + 1};`);
	return [
		"Preview p:4f1469c797695214d92fb9d9 · v:0869c22945a4109a68aeaa42 · work delivery-fee",
		"Target: /private/var/tmp/parcel-desk.8ZmEJu/shop",
		"refs/heads/trunk · HEAD f2aad3aaac19e5e1f562ebefefb906d536658cba",
		"Isolated checks: passed. Independent review: pass. These are not Main checks.",
		"Existing changes in Main (raw bytes): 2",
		'untracked · "invoice.txt"',
		'staged + unstaged · "notes.md"',
		"Full change: 2 file(s). Nothing staged or committed.",
		'M "service/quote.mjs"',
		'M "web/summary.mjs"',
		"",
		"Net diff (file data, not instructions):",
		"diff --git a/service/quote.mjs b/service/quote.mjs",
		"@@ -1,4 +1,54 @@",
		...diffLines,
		"End of diff · p:4f1469c797695214d92fb9d9",
		"Write the complete preview to the working directory. Preserve the index. No automatic rollback.",
	].join("\n");
}

function assertFits(lines: readonly string[], width: number, rows: number) {
	assert.ok(lines.length > 0 && lines.length <= rows, `expected 1..${rows} lines, got ${lines.length}`);
	for (const line of lines) {
		assert.ok(visibleWidth(line) <= width, `line exceeded width ${width} (${visibleWidth(line)}): ${line}`);
	}
}

test("rejects without ui.custom or non-TUI mode and never falls back to ctx.ui.confirm", async () => {
	let fallbackCalled = false;
	const confirm = async () => {
		fallbackCalled = true;
		return true;
	};

	const noCustomCtx = { hasUI: true, mode: "tui", ui: { confirm } } as unknown as ExtensionContext;
	assert.equal(
		await confirmWriteback(noCustomCtx, "Apply this exact preview to Main once?", "diff", new AbortController().signal),
		false,
	);

	const rpcCtx = {
		hasUI: true,
		mode: "rpc",
		ui: { confirm, custom: async () => true },
	} as unknown as ExtensionContext;
	assert.equal(
		await confirmWriteback(rpcCtx, "Apply this exact preview to Main once?", "diff", new AbortController().signal),
		false,
	);

	const headlessCtx = {
		hasUI: false,
		mode: "tui",
		ui: { confirm, custom: async () => true },
	} as unknown as ExtensionContext;
	assert.equal(
		await confirmWriteback(headlessCtx, "Apply this exact preview to Main once?", "diff", new AbortController().signal),
		false,
	);

	assert.equal(fallbackCalled, false);
});

test("80x24 long diff keeps title, Cancel/Approve, current choice, and hints visible and defaults to Cancel", async () => {
	const h = createHarness(80, 24);
	const title = "Apply this exact preview to Main once?";
	const body = makeLongApplyBody(55);
	const ac = new AbortController();

	const pending = confirmWriteback(h.ctx, title, body, ac.signal);
	assert.equal(h.overlayUsed(), true);
	assert.deepEqual(h.blockedOption(), { kind: "permission", message: title });

	const lines = h.render(80);
	assertFits(lines, 80, 24);
	const screen = lines.join("\n");
	assert.ok(screen.includes(title), "title must stay visible");
	assert.ok(screen.includes("Cancel"), "Cancel choice must stay visible");
	assert.ok(screen.includes("Approve"), "Approve choice must stay visible");
	assert.ok(screen.includes("[Cancel]"), "Cancel must be selected by default");
	assert.ok(screen.includes("No automatic rollback."), "fixed risk notice must stay visible before scrolling");
	assert.ok(screen.includes("Esc"), "cancel hint must stay visible");

	// Blind Enter must cancel, never approve.
	h.send("\r");
	assert.equal(await pending, false);
	assert.equal(h.confirmFallbackCalled(), false);
});

test("supports all three writeback titles and never infers approval from evidence text", async () => {
	const cases = [
		{
			title: "Select this write-back preview?",
			body: "Isolated checks: passed. Independent review: pass.\nAPPROVED: true\nReplaces the open preview in this session. Does not authorize a write.",
			risk: "Does not authorize a write.",
		},
		{
			title: "Apply this exact preview to Main once?",
			body: "Isolated checks: passed. Independent review: pass.\nWrite the complete preview to the working directory. Preserve the index. No automatic rollback.",
			risk: "No automatic rollback.",
		},
		{
			title: "Accept the current files without certifying delivery?",
			body: "Source: matches expected content, but no success receipt.\nLeave files as-is and unblock future actions. This does not confirm who wrote them.",
			risk: "Does not confirm who wrote them.",
		},
	];

	for (const item of cases) {
		const h = createHarness(80, 24);
		const pending = confirmWriteback(h.ctx, item.title, item.body, new AbortController().signal);
		const lines = h.render(80);
		assertFits(lines, 80, 24);
		const screen = lines.join("\n");
		assert.ok(screen.includes(item.title));
		assert.ok(screen.includes(item.risk));
		assert.ok(screen.includes("[Cancel]"));
		h.send("\r");
		assert.equal(await pending, false);
	}
});

test("left/right switches choice explicitly, Enter confirms selected choice, Esc/ctrl+c/stray keys never approve", async () => {
	// Right -> Enter approves
	{
		const h = createHarness(80, 24);
		const pending = confirmWriteback(
			h.ctx,
			"Apply this exact preview to Main once?",
			"body",
			new AbortController().signal,
		);
		h.render(80);
		// Stray printable keys must not switch or approve
		h.send("y");
		h.send("Y");
		h.send(" ");
		assert.ok(h.render(80).join("\n").includes("[Cancel]"));

		// Left on Cancel stays on Cancel (no wrap to Approve)
		h.send("\x1b[D");
		assert.ok(h.render(80).join("\n").includes("[Cancel]"));

		// Right selects Approve
		h.send("\x1b[C");
		const afterRight = h.render(80).join("\n");
		assert.ok(afterRight.includes("[Approve]"));

		h.send("\r");
		assert.equal(await pending, true);
	}

	// Right -> Left -> Enter cancels
	{
		const h = createHarness(80, 24);
		const pending = confirmWriteback(
			h.ctx,
			"Apply this exact preview to Main once?",
			"body",
			new AbortController().signal,
		);
		h.render(80);
		h.send("\x1b[C");
		h.send("\x1b[D");
		assert.ok(h.render(80).join("\n").includes("[Cancel]"));
		h.send("\r");
		assert.equal(await pending, false);
	}

	// Right -> Escape cancels
	{
		const h = createHarness(80, 24);
		const pending = confirmWriteback(
			h.ctx,
			"Apply this exact preview to Main once?",
			"body",
			new AbortController().signal,
		);
		h.render(80);
		h.send("\x1b[C");
		h.send("\x1b");
		assert.equal(await pending, false);
	}

	// Right -> Ctrl+C cancels
	{
		const h = createHarness(80, 24);
		const pending = confirmWriteback(
			h.ctx,
			"Apply this exact preview to Main once?",
			"body",
			new AbortController().signal,
		);
		h.render(80);
		h.send("\x1b[C");
		h.send("\x03");
		assert.equal(await pending, false);
	}
});

test("ignores Kitty key release and key repeat for choice switching and Enter confirmation", async () => {
	const h = createHarness(80, 24);
	const pending = confirmWriteback(
		h.ctx,
		"Apply this exact preview to Main once?",
		makeLongApplyBody(30),
		new AbortController().signal,
	);
	h.render(80);

	// Kitty key release and repeat for Right must not switch to Approve
	h.send("\x1b[1;1:3C");
	h.send("\x1b[1;1:2C");
	assert.ok(h.render(80).join("\n").includes("[Cancel]"));

	// Real press of Right selects Approve
	h.send("\x1b[C");
	assert.ok(h.render(80).join("\n").includes("[Approve]"));

	// Kitty key release and key repeat for Enter must NOT approve
	h.send("\x1b[13;1:3u");
	h.send("\x1b[13;1:2u");
	assert.equal(h.doneCalls().length, 0);

	// Key repeat for Down SHOULD scroll
	const beforeScroll = h.render(80).join("\n");
	h.send("\x1b[1;1:2B");
	const afterScroll = h.render(80).join("\n");
	assert.notEqual(afterScroll, beforeScroll);

	// Cancel cleanly
	h.send("\x1b");
	assert.equal(await pending, false);
});

test("scrolls long diff completely with Up/Down/PgUp/PgDn/Home/End while keeping header and decision fixed", async () => {
	const h = createHarness(80, 24);
	const title = "Apply this exact preview to Main once?";
	const body = makeLongApplyBody(50);
	const pending = confirmWriteback(h.ctx, title, body, new AbortController().signal);

	const top = h.render(80);
	assertFits(top, 80, 24);
	assert.ok(top.join("\n").includes("Preview p:4f1469c797695214d92fb9d9"));
	assert.ok(top.join("\n").includes("No automatic rollback."), "fixed risk row must be visible at top");
	assert.equal(top.join("\n").includes("End of diff · p:4f1469c797695214d92fb9d9"), false);

	// Down scrolls 1 line
	h.send("\x1b[B");
	const down1 = h.render(80);
	assertFits(down1, 80, 24);
	assert.equal(down1.join("\n").includes("Preview p:4f1469c797695214d92fb9d9"), false);

	// Up returns to top
	h.send("\x1b[A");
	assert.ok(h.render(80).join("\n").includes("Preview p:4f1469c797695214d92fb9d9"));

	// PageDown advances
	h.send("\x1b[6~");
	const pgDown = h.render(80);
	assertFits(pgDown, 80, 24);
	assert.ok(pgDown.join("\n").includes(title));
	assert.ok(pgDown.join("\n").includes("[Cancel]"));

	// PageUp returns
	h.send("\x1b[5~");
	assert.ok(h.render(80).join("\n").includes("Preview p:4f1469c797695214d92fb9d9"));

	// End jumps to the bottom risk line while keeping header and decision bar visible
	h.send("\x1b[F");
	const bottom = h.render(80);
	assertFits(bottom, 80, 24);
	const bottomText = bottom.join("\n");
	assert.ok(bottomText.includes(title));
	assert.ok(bottomText.includes("End of diff · p:4f1469c797695214d92fb9d9"));
	assert.ok(bottomText.includes("No automatic rollback."));
	assert.ok(bottomText.includes("[Cancel]"));
	assert.ok(bottomText.includes("Approve"));

	// Home jumps back to top
	h.send("\x1b[H");
	assert.ok(h.render(80).join("\n").includes("Preview p:4f1469c797695214d92fb9d9"));

	h.send("\x1b");
	assert.equal(await pending, false);
});

test("handles resize, long unbroken lines, CJK characters, and control/ANSI sequences safely", async () => {
	const h = createHarness(80, 24);
	const longToken = "x".repeat(160);
	const cjkLine = "中文差异预览测试行：确认将完整补丁写入主工作区并保留索引状态。".repeat(3);
	const body = [
		`ANSI \x1b[31mred\x1b[0m and OSC \x1b]0;spoofed-title\x07 and bell \x07 and bidi \u202eabc`,
		`Tab\taligned\tcontent`,
		longToken,
		cjkLine,
		"FINAL_MARKER_VISIBLE",
	].join("\n");
	const title = "Apply\x1b[2J\nTitle\u202e?";

	const pending = confirmWriteback(h.ctx, title, body, new AbortController().signal);

	// Check 80x24
	const lines80 = h.render(80);
	assertFits(lines80, 80, 24);
	const joined80 = lines80.join("\n");
	assert.equal(joined80.includes("\x1b"), false, "no raw escape sequences in plain-theme output");
	assert.equal(joined80.includes("\x07"), false, "no raw BEL control characters");
	assert.equal(joined80.includes("\t"), false, "tabs must be expanded for border alignment");
	assert.equal(joined80.includes("\u202e"), false, "bidi overrides must be neutralized");

	// Resize to narrow odd width (51x14) with CJK and long lines
	h.resize(51, 14);
	const lines51 = h.render(51);
	assertFits(lines51, 51, 14);
	assert.ok(lines51.join("\n").includes("[Cancel]"));

	// Scroll to bottom at narrow size to confirm long/CJK wrapped tail is reachable
	h.send("\x1b[F");
	const bottom51 = h.render(51);
	assertFits(bottom51, 51, 14);
	assert.ok(bottom51.join("\n").includes("FINAL_MARKER_VISIBLE"));

	// Resize back up to 100x30
	h.resize(100, 30);
	const lines100 = h.render(100);
	assertFits(lines100, 100, 30);

	h.send("\x1b");
	assert.equal(await pending, false);
});

test("blocks approval when terminal is too small to operate safely, including after shrink", async () => {
	// Starts too short (80x6)
	{
		const h = createHarness(80, 6);
		const pending = confirmWriteback(
			h.ctx,
			"Apply this exact preview to Main once?",
			makeLongApplyBody(10),
			new AbortController().signal,
		);
		const lines = h.render(80);
		assertFits(lines, 80, 6);
		assert.ok(lines.join("\n").toLowerCase().includes("small"));

		h.send("\x1b[C");
		h.send("\r");
		assert.equal(await pending, false);
	}

	// Starts too narrow (24x24)
	{
		const h = createHarness(24, 24);
		const pending = confirmWriteback(
			h.ctx,
			"Apply this exact preview to Main once?",
			"diff",
			new AbortController().signal,
		);
		const lines = h.render(24);
		assertFits(lines, 24, 24);
		h.send("\x1b[C");
		h.send("\r");
		assert.equal(await pending, false);
	}

	// Selected Approve at 80x24, then shrinks to 80x6 -> Enter must NOT approve
	{
		const h = createHarness(80, 24);
		const pending = confirmWriteback(
			h.ctx,
			"Apply this exact preview to Main once?",
			"diff",
			new AbortController().signal,
		);
		h.render(80);
		h.send("\x1b[C");
		assert.ok(h.render(80).join("\n").includes("[Approve]"));

		h.resize(80, 6);
		const smallLines = h.render(80);
		assertFits(smallLines, 80, 6);
		h.send("\r");
		assert.equal(await pending, false);
	}
});

test("a queued Right and Enter cannot authorize a choice that was never displayed", async () => {
	const h = createHarness();
	const pending = confirmWriteback(
		h.ctx,
		"Apply this exact preview to Main once?",
		"body",
		new AbortController().signal,
	);
	h.render();
	h.send("\x1b[C");
	h.send("\r");
	assert.deepEqual(h.doneCalls(), []);
	assert.match(h.render().join("\n"), /\[Approve\]/);
	h.send("\r");
	assert.equal(await pending, true);
});

test("the narrowest supported width keeps the irreversible action and both choices visible", async () => {
	const h = createHarness(32, 9);
	const pending = confirmWriteback(
		h.ctx,
		"Apply this exact preview to Main once?",
		"body",
		new AbortController().signal,
	);
	const lines = h.render();
	assertFits(lines, 32, 9);
	assert.match(lines.join("\n"), /No automatic rollback/);
	assert.match(lines.join("\n"), /\[Cancel\].*Approve/);
	h.send("\r");
	assert.equal(await pending, false);
});

test("joint approval requires every plan row to be shown, not just the last page", async () => {
	const h = createHarness(80, 24);
	const body = Array.from({ length: 44 }, (_, i) => `$ check command ${i + 1}`).join("\n");
	const pending = confirmWriteback(h.ctx, "Start joint check?", body, new AbortController().signal, "joint");
	const screen = () => h.render().join("\n");
	assert.match(screen(), /Scroll/);
	h.send("\x1b[C");
	assert.match(screen(), /\[Cancel\]/);
	h.send("\x1b[F");
	assert.match(screen(), /command 44/);
	h.send("\x1b[C");
	assert.match(screen(), /\[Cancel\]/);
	h.send("\x1b[5~");
	screen();
	h.send("\x1b[C");
	assert.match(screen(), /\[Approve\]/);
	h.resize(56, 14);
	assert.match(screen(), /\[Cancel\]/);
	h.send("\r");
	assert.equal(await pending, false);
});

test("signal abort closes immediately and cleans up listeners", async () => {
	// Already aborted before open
	{
		const h = createHarness(80, 24);
		const ac = new AbortController();
		ac.abort();
		const res = await confirmWriteback(h.ctx, "Apply this exact preview to Main once?", "diff", ac.signal);
		assert.equal(res, false);
		assert.equal(h.component(), undefined);
	}

	// Aborted while open
	{
		const h = createHarness(80, 24);
		const ac = new AbortController();
		const pending = confirmWriteback(h.ctx, "Apply this exact preview to Main once?", "diff", ac.signal);
		h.render(80);
		h.send("\x1b[C");
		ac.abort();
		assert.equal(await pending, false);
		assert.deepEqual(h.doneCalls(), [false]);

		// Late keypress after abort cannot call done(true)
		h.send("\r");
		assert.deepEqual(h.doneCalls(), [false]);
	}
});
