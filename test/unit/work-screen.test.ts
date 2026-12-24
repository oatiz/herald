import { test } from "bun:test";
import assert from "node:assert/strict";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type TUI, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { WorkScreen, type WorkScreenPage } from "../../src/work-screen.ts";

const theme = {
	bold: (s: string) => s,
	fg: (_color: string, s: string) => s,
	bg: (_color: string, s: string) => s,
} as unknown as Theme;

function makeTui(columns = 80, rows = 24) {
	const size = { columns, rows };
	let renders = 0;
	const tui = {
		terminal: {
			get columns() {
				return size.columns;
			},
			get rows() {
				return size.rows;
			},
		},
		requestRender() {
			renders++;
		},
	} as unknown as TUI;
	return {
		tui,
		size,
		renders: () => renders,
		resize(c: number, r: number) {
			size.columns = c;
			size.rows = r;
		},
	};
}

function makePage(overrides: Partial<WorkScreenPage> = {}, ran: string[] = []): WorkScreenPage {
	const labels = ["Inspect changes", "Check in isolation", "Review & apply p:12345678", "Open agent · api"];
	return {
		title: "Work · delivery-fee",
		summary: "Main checks passed · written to Main",
		tone: "success",
		body: [
			"v:0869c22945a4 · p:12345678",
			"Isolated checks: passed (bun test)",
			"Independent review: pass",
			"",
			"diff --git a/src/fee.ts b/src/fee.ts",
			"@@ -1,3 +1,4 @@",
			"   const base = 10;",
			"+  const fee = base * 0.1;",
			"-  const fee = 0;",
		].join("\n"),
		actions: labels.map((label) => ({ label, run: () => ran.push(label) })),
		...overrides,
	};
}

test("80x24 layout fits within 86% height with rounded frame, permanent header/menu, and footer hints", () => {
	const { tui } = makeTui(80, 24);
	const body = Array.from({ length: 40 }, (_, i) => `body line ${i + 1}`).join("\n");
	const actions = Array.from({ length: 12 }, (_, i) => ({ label: `Action ${i + 1}`, run: () => {} }));
	const screen = new WorkScreen(tui, theme, makePage({ body, actions }), () => {});

	const lines = screen.render(80);
	assert.ok(lines.length <= Math.floor(24 * 0.86));
	assert.ok(lines[0]?.startsWith("╭") && lines[0]?.endsWith("╮"));
	assert.ok(lines.at(-1)?.startsWith("╰") && lines.at(-1)?.endsWith("╯"));
	for (const line of lines) assert.ok(visibleWidth(line) <= 80);

	const joined = lines.join("\n");
	assert.match(joined, /Work · delivery-fee/);
	assert.match(joined, /Main checks passed · written to Main/);
	assert.match(joined, /body line 1/);
	assert.match(joined, /› Action 1/);
	assert.match(joined, /Esc Back/);
	assert.match(joined, /PgUp\/PgDn/);
});

test("navigates menu with arrows and j/k, executes only displayed selected action, and ignores repeat/release/r", () => {
	const { tui } = makeTui(80, 24);
	const ran: string[] = [];
	let backs = 0;
	const actions = Array.from({ length: 12 }, (_, i) => ({
		label: `Action ${i + 1}`,
		run: () => ran.push(`a${i + 1}`),
	}));
	const screen = new WorkScreen(tui, theme, makePage({ actions }), () => {
		backs++;
	});

	// Before first render, nothing is displayed so Enter must not run.
	screen.handleInput("\r");
	assert.deepEqual(ran, []);

	screen.render(80);
	// Key repeat and key release on Enter must not run.
	screen.handleInput("\x1b[13;1:2u");
	screen.handleInput("\x1b[13;1:3u");
	assert.deepEqual(ran, []);

	// r is left for outer panel and must not run or close.
	screen.handleInput("r");
	assert.deepEqual(ran, []);
	assert.equal(backs, 0);

	// Down / j moves selection; Enter before render must not run the unfocused selection.
	screen.handleInput("\x1b[B"); // down -> Action 2
	screen.handleInput("\r");
	assert.deepEqual(ran, []);
	screen.handleInput("j"); // down -> Action 3
	screen.handleInput("k"); // up -> Action 2
	screen.render(80);
	screen.handleInput("\r");
	assert.deepEqual(ran, ["a2"]);

	// Move to an off-screen action without rendering: Enter must not run undisplayed action.
	for (let i = 0; i < 10; i++) screen.handleInput("j");
	screen.handleInput("\r");
	assert.deepEqual(ran, ["a2"]);

	// Once rendered into view, Enter runs it.
	const scrolled = screen.render(80).join("\n");
	assert.match(scrolled, /› Action 12/);
	screen.handleInput("\r");
	assert.deepEqual(ran, ["a2", "a12"]);

	// Esc calls back; release/repeat ignored.
	screen.handleInput("\x1b[27;1:3u");
	screen.handleInput("\x1b[27;1:2u");
	assert.equal(backs, 0);
	screen.handleInput("\x1b");
	assert.equal(backs, 1);
});

test("scrolls body with PgDn, PgUp, End, Home while keeping title and actions visible", () => {
	const { tui } = makeTui(80, 24);
	const body = Array.from({ length: 40 }, (_, i) => `line-${String(i + 1).padStart(2, "0")}`).join("\n");
	const screen = new WorkScreen(tui, theme, makePage({ body }), () => {});

	let text = screen.render(80).join("\n");
	assert.match(text, /line-01/);
	assert.doesNotMatch(text, /line-40/);

	screen.handleInput("\x1b[6~"); // PageDown
	text = screen.render(80).join("\n");
	assert.doesNotMatch(text, /line-01/);
	assert.match(text, /Work · delivery-fee/);
	assert.match(text, /Inspect changes/);

	screen.handleInput("\x1b[F"); // End
	text = screen.render(80).join("\n");
	assert.match(text, /line-40/);

	screen.handleInput("\x1b[5~"); // PageUp
	text = screen.render(80).join("\n");
	assert.doesNotMatch(text, /line-40/);

	screen.handleInput("\x1b[H"); // Home
	text = screen.render(80).join("\n");
	assert.match(text, /line-01/);
});

test("busy=true disables execution but still allows Esc back", () => {
	const { tui } = makeTui(80, 24);
	const ran: string[] = [];
	let backs = 0;
	const screen = new WorkScreen(tui, theme, makePage({ busy: true }, ran), () => {
		backs++;
	});
	const out = screen.render(80).join("\n");
	assert.match(out, /Busy/);

	screen.handleInput("\r");
	assert.deepEqual(ran, []);

	screen.handleInput("\x1b");
	assert.equal(backs, 1);
});

test("mouse click selects menu row without executing; wheel scrolls body or menu", () => {
	const { tui } = makeTui(80, 24);
	const ran: string[] = [];
	const body = Array.from({ length: 30 }, (_, i) => `row-${i + 1}`).join("\n");
	const screen = new WorkScreen(tui, theme, makePage({ body }, ran), () => {});

	const lines = screen.render(80);
	const thirdActionY = lines.findIndex((line) => line.includes("Review & apply p:12345678"));
	assert.ok(thirdActionY >= 0);

	const clickEvent = { type: "click", button: "left", x: 10, y: thirdActionY } as TuiMouseEvent;
	const clickRes = screen.handleMouse(clickEvent);
	assert.equal(clickRes?.handled, true);
	assert.deepEqual(ran, []);

	// Enter before next render must not run the newly clicked action.
	screen.handleInput("\r");
	assert.deepEqual(ran, []);

	const afterClick = screen.render(80).join("\n");
	assert.match(afterClick, /› Review & apply p:12345678/);
	screen.handleInput("\r");
	assert.deepEqual(ran, ["Review & apply p:12345678"]);

	// Wheel over body scrolls body.
	const bodyY = lines.findIndex((line) => line.includes("row-1"));
	assert.ok(bodyY >= 0);
	screen.handleMouse({ type: "wheel", wheelDelta: 1, x: 10, y: bodyY } as TuiMouseEvent);
	const afterBodyWheel = screen.render(80).join("\n");
	assert.doesNotMatch(afterBodyWheel, /row-1\b/);

	// Wheel over menu moves selection.
	screen.handleMouse({ type: "wheel", wheelDelta: 1, x: 10, y: thirdActionY } as TuiMouseEvent);
	const afterMenuWheel = screen.render(80).join("\n");
	assert.match(afterMenuWheel, /› Open agent · api/);
});

test("setPage resets scroll, selection, and stale hit targets and requests render", () => {
	const { tui, renders } = makeTui(80, 24);
	const ran: string[] = [];
	const body = Array.from({ length: 30 }, (_, i) => `old-${i + 1}`).join("\n");
	const screen = new WorkScreen(tui, theme, makePage({ body }, ran), () => {});

	const lines = screen.render(80);
	const secondActionY = lines.findIndex((line) => line.includes("Check in isolation"));
	screen.handleInput("j");
	screen.handleInput("\x1b[F"); // End
	screen.render(80);

	const beforeRenders = renders();
	const nextRan: string[] = [];
	screen.setPage(
		makePage(
			{
				title: "Work · next",
				body: Array.from({ length: 30 }, (_, i) => `new-${i + 1}`).join("\n"),
				actions: [
					{ label: "First new", run: () => nextRan.push("first") },
					{ label: "Second new", run: () => nextRan.push("second") },
				],
			},
			nextRan,
		),
	);
	assert.ok(renders() > beforeRenders);

	// Stale Enter and stale click before render must have no effect.
	screen.handleInput("\r");
	screen.handleMouse({ type: "click", button: "left", x: 10, y: secondActionY } as TuiMouseEvent);
	assert.deepEqual(nextRan, []);

	const nextText = screen.render(80).join("\n");
	assert.match(nextText, /Work · next/);
	assert.match(nextText, /new-1\b/);
	assert.match(nextText, /› First new/);
});

test("sanitizes ANSI and control chars, preserves diff indentation, and wraps long lines and CJK", () => {
	const { tui } = makeTui(60, 24);
	const screen = new WorkScreen(
		tui,
		theme,
		makePage({
			title: "\x1b[31mWork\x1b[0m\x07 · 配送费\u202e",
			summary: "ok\x1b]8;;https://bad\x07link\x1b]8;;\x07\nnext",
			body: [
				"   const keepIndent = true;",
				`+  const longToken = "${"x".repeat(90)}";`,
				"中文长行测试内容用于验证宽度折行不会超出终端边框限制并且保持可读性",
				"\x1b[32mgreen\x1b[0m\u0000null\u202ebidi",
			].join("\n"),
			actions: [{ label: "\x1b[1mApply\x1b[0m\tnow\x07", run: () => {} }],
		}),
		() => {},
	);

	const lines = screen.render(60);
	for (const line of lines) {
		assert.ok(visibleWidth(line) <= 60, `line overflowed width 60: ${line}`);
		assert.ok(!line.replaceAll("\x1b[0m", "").includes("\x1b"), "untrusted ANSI escape leaked");
		assert.ok(!line.includes("https://bad"), "OSC hyperlink payload leaked");
		assert.ok(!line.includes("\x07"), "raw BEL leaked");
		assert.ok(!line.includes("\u0000"), "raw NUL leaked");
		assert.ok(!line.includes("\u202e"), "raw bidi override leaked");
	}
	const joined = lines.join("\n");
	assert.match(joined, /│ {4}const keepIndent = true;/);
	assert.match(joined, /\\u\{7\}/);
	assert.match(joined, /\\u\{202e\}/);
});

test("small terminal refuses hidden action execution, respects height cap, and still allows Esc", () => {
	const { tui, resize } = makeTui(24, 10);
	const ran: string[] = [];
	let backs = 0;
	const screen = new WorkScreen(tui, theme, makePage({}, ran), () => {
		backs++;
	});

	const narrow = screen.render(24);
	assert.ok(narrow.length <= Math.floor(10 * 0.86));
	for (const line of narrow) assert.ok(visibleWidth(line) <= 24);

	screen.handleInput("\r");
	assert.deepEqual(ran, []);

	// Also check short height with normal width.
	resize(80, 9);
	const short = screen.render(80);
	assert.ok(short.length <= Math.floor(9 * 0.86));
	screen.handleInput("\r");
	assert.deepEqual(ran, []);

	screen.handleInput("\x1b");
	assert.equal(backs, 1);
});
