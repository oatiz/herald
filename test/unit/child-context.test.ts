import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerChildReporter } from "../../src/child.ts";
import {
	computeCodemodeOnlyHiddenTools,
	hasChildStrippedSections,
	mergeHiddenCodemodeSection,
	pruneChildSystemSections,
	renderHiddenCodemodeTools,
} from "../../src/child-context.ts";

test("pruneChildSystemSections and computeCodemodeOnlyHiddenTools enforce lean child loadout", () => {
	const sections: Record<string, unknown> = {
		preamble: "hi",
		english_coach: "coach",
		herald_lead: "lead",
		herald_policy: "policy",
		herald_strategy: "strategy",
		herald_detached: "detached",
		herald_role: "coder",
	};
	assert.equal(hasChildStrippedSections(sections), true);
	assert.equal(pruneChildSystemSections(sections), true);
	assert.deepEqual(Object.keys(sections).sort(), ["herald_role", "preamble"]);
	assert.equal(hasChildStrippedSections(sections), false);
	assert.equal(pruneChildSystemSections(sections), false);

	assert.equal(
		computeCodemodeOnlyHiddenTools(["read", "herald_report"], new Set(["codemode", "herald_report"])),
		undefined,
	);
	assert.deepEqual(
		computeCodemodeOnlyHiddenTools(
			["read", "ffgrep", "bash", "codemode", "herald_report"],
			new Set(["codemode", "herald_report"]),
		),
		["read", "ffgrep", "bash"],
	);
	assert.deepEqual(
		computeCodemodeOnlyHiddenTools(
			["read", "edit", "write", "bash", "fffind", "ffgrep", "fff-multi-grep", "grep", "find", "ls", "codemode"],
			new Set(["codemode", "herald_report", "load_skill", "smart_tools"]),
			"lookup",
		),
		["fffind", "ffgrep", "fff-multi-grep", "grep", "find", "ls"],
	);
	assert.equal(
		computeCodemodeOnlyHiddenTools(["read", "edit", "bash", "codemode"], new Set(["codemode"]), "lookup"),
		undefined,
	);
	assert.equal(computeCodemodeOnlyHiddenTools(["read", "ffgrep", "ls"], new Set(["codemode"]), "lookup"), undefined);
});

test("renderHiddenCodemodeTools and mergeHiddenCodemodeSection render TS declarations, guidelines, and idempotent XML", () => {
	assert.equal(renderHiddenCodemodeTools([]), undefined);

	const hugeProperties: Record<string, unknown> = {};
	for (let i = 0; i < 60; i++) {
		hugeProperties[`very_long_property_name_${i}`] = { type: "string" };
	}

	const block = renderHiddenCodemodeTools([
		{
			name: "fff-multi-grep",
			description: "Search across multiple patterns in parallel. Extra detail omitted.",
			parameters: {
				type: "object",
				required: ["patterns"],
				properties: {
					patterns: { type: "array", items: { type: "string" } },
					limit: { type: "integer" },
					mode: { enum: ["literal", "regex"] },
					flag: { const: true },
					extra: { anyOf: [{ type: "string" }, { type: "null" }] },
				},
			},
			guidelines: ["fff-multi-grep: prefer bare identifiers.", "Shared search guideline."],
		},
		{
			name: "bash",
			description: "Execute a shell command. Returns structured output.",
			parameters: {
				type: "object",
				required: ["command"],
				properties: {
					command: { type: "string" },
					timeout: { type: "number" },
				},
			},
			outputSchema: {
				type: "object",
				required: ["output", "exit_code"],
				properties: {
					output: { type: "string" },
					exit_code: { type: "integer" },
					truncated: { type: "boolean" },
				},
			},
			guidelines: ["Shared search guideline.", "  "],
		},
		{
			name: "2big",
			description: "Oversized schema falls back.",
			parameters: {
				type: "object",
				properties: hugeProperties,
			},
		},
	]);

	assert.ok(block);
	assert.ok(
		block.startsWith(
			"Tools routed through codemode (call via await tools.<name>(args)):\n```ts\ndeclare const tools: {\n",
		),
	);
	assert.ok(block.includes("  /** Search across multiple patterns in parallel. */\n"));
	assert.ok(
		block.includes(
			'  fff_multi_grep(args: { patterns: string[]; limit?: number; mode?: "literal" | "regex"; flag?: true; extra?: string | null }): Promise<string>;',
		),
	);
	assert.ok(
		block.includes(
			"  bash(args: { command: string; timeout?: number }): Promise<{ output: string; exit_code: number; truncated?: boolean }>;",
		),
	);
	assert.ok(block.includes("  _2big(args: Record<string, unknown>): Promise<string>;"));
	assert.ok(block.includes("\nGuidelines:\n- fff-multi-grep: prefer bare identifiers.\n- Shared search guideline."));
	assert.equal(block.match(/Shared search guideline\./g)?.length, 1);

	assert.equal(mergeHiddenCodemodeSection(undefined, undefined), undefined);
	assert.equal(
		mergeHiddenCodemodeSection("<codemode>\nexisting\n</codemode>", undefined),
		"<codemode>\nexisting\n</codemode>",
	);

	const wrapped = mergeHiddenCodemodeSection(undefined, block);
	assert.equal(wrapped, `<codemode>\n${block}\n</codemode>`);
	assert.equal(mergeHiddenCodemodeSection(wrapped, block), wrapped);

	const existingMcp = "<codemode>\nNamespaces:\n- mcp__github (3 tools)\n</codemode>";
	const mergedMcp = mergeHiddenCodemodeSection(existingMcp, block);
	assert.equal(mergedMcp, `<codemode>\n${block}\n\nNamespaces:\n- mcp__github (3 tools)\n</codemode>`);
	assert.equal(mergeHiddenCodemodeSection(mergedMcp, block), mergedMcp);

	const mergedRaw = mergeHiddenCodemodeSection("Namespaces:\n- mcp__docs", block);
	assert.equal(mergedRaw, `<codemode>\n${block}\n\nNamespaces:\n- mcp__docs\n</codemode>`);
});

test("registerChildReporter prunes re-injected english_coach and parent sections in context_with_system", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-child-ctx-"));
	try {
		const handlers = new Map<string, Array<(event: unknown, ctx?: unknown) => unknown>>();
		const pi = {
			on(event: string, handler: (event: unknown, ctx?: unknown) => unknown) {
				const list = handlers.get(event) ?? [];
				list.push(handler);
				handlers.set(event, list);
			},
			registerTool() {},
		} as unknown as ExtensionAPI;

		registerChildReporter(pi, path.join(dir, "result.json"));

		assert.equal(handlers.has("tool_result"), false);
		assert.equal(handlers.has("context"), false);

		const contextWithSystem = handlers.get("context_with_system");
		assert.ok(contextWithSystem && contextWithSystem.length > 0);

		const originalSections: Record<string, string> = {
			preamble: "core",
			herald_handback: "handback",
			english_coach: "re-injected by later extension",
			herald_policy: "parent policy",
		};
		const systemMessage = { role: "system", sections: originalSections };
		for (const fn of contextWithSystem) {
			fn({ messages: [systemMessage, { role: "user", content: "hi" }] });
		}

		assert.notEqual(systemMessage.sections, originalSections);
		assert.equal(originalSections.english_coach, "re-injected by later extension");
		assert.deepEqual(Object.keys(systemMessage.sections).sort(), ["herald_handback", "preamble"]);

		const cleanSections = systemMessage.sections;
		for (const fn of contextWithSystem) {
			fn({ messages: [systemMessage, { role: "user", content: "next" }] });
		}
		assert.equal(systemMessage.sections, cleanSections);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("registerChildReporter injects hidden codemode declarations and guidelines into context_with_system", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "herald-child-cm-"));
	try {
		for (const mode of [true, "lookup"] as const) {
			const handlers = new Map<string, Array<(event: unknown, ctx?: unknown) => unknown>>();
			const registeredTools: Array<{
				name: string;
				prepareLoadout?: (loadout: {
					declared: ReadonlyArray<{
						name: string;
						description?: string;
						parameters?: unknown;
						outputSchema?: unknown;
					}>;
					getPromptGuidelines?: (name: string) => readonly string[];
				}) => { hiddenDeclarations?: readonly string[] } | undefined;
			}> = [];
			const pi = {
				on(event: string, handler: (event: unknown, ctx?: unknown) => unknown) {
					const list = handlers.get(event) ?? [];
					list.push(handler);
					handlers.set(event, list);
				},
				registerTool(tool: (typeof registeredTools)[number]) {
					registeredTools.push(tool);
				},
			} as unknown as ExtensionAPI;

			registerChildReporter(pi, path.join(dir, `result-${String(mode)}.json`), { codemodeOnly: mode });

			const reportTool = registeredTools.find((t) => t.name === "herald_report");
			assert.ok(reportTool?.prepareLoadout);

			const loadoutResult = reportTool.prepareLoadout({
				declared: [
					{
						name: "read",
						description: "Read a file from disk. Supports line slices.",
						parameters: {
							type: "object",
							required: ["path"],
							properties: { path: { type: "string" } },
						},
					},
					{
						name: "ffgrep",
						description: "Search file contents. Ranked by frecency.",
						parameters: {
							type: "object",
							required: ["pattern"],
							properties: { pattern: { type: "string" }, path: { type: "string" } },
						},
					},
					{ name: "load_skill", description: "Load a skill." },
					{ name: "smart_tools", description: "Load optional tool groups." },
					{ name: "codemode", description: "Run JS scripts." },
					{ name: "herald_report", description: "Submit final report." },
				],
				getPromptGuidelines(name: string) {
					if (name === "ffgrep") return ["ffgrep: prefer bare identifiers as patterns."];
					if (name === "read") return ["Use read instead of cat."];
					return [];
				},
			});

			if (mode === true) {
				assert.deepEqual(loadoutResult?.hiddenDeclarations, ["read", "ffgrep"]);
			} else {
				assert.deepEqual(loadoutResult?.hiddenDeclarations, ["ffgrep"]);
			}

			const contextWithSystem = handlers.get("context_with_system");
			assert.ok(contextWithSystem && contextWithSystem.length > 0);

			const systemMessage: { role: string; sections: Record<string, string | undefined> } = {
				role: "system",
				sections: { preamble: "core" },
			};
			for (const fn of contextWithSystem) {
				fn({ messages: [systemMessage, { role: "user", content: "hi" }] });
			}

			const injected = systemMessage.sections.codemode;
			assert.ok(injected?.startsWith("<codemode>\n"));
			assert.ok(injected?.endsWith("\n</codemode>"));
			assert.ok(injected?.includes("ffgrep(args: { pattern: string; path?: string }): Promise<string>;"));
			assert.ok(injected?.includes("- ffgrep: prefer bare identifiers as patterns."));
			if (mode === true) {
				assert.ok(injected?.includes("read(args: { path: string }): Promise<string>;"));
				assert.ok(injected?.includes("- Use read instead of cat."));
			} else {
				assert.equal(injected?.includes("read(args:"), false);
				assert.equal(injected?.includes("Use read instead of cat."), false);
			}

			const firstSections = systemMessage.sections;
			for (const fn of contextWithSystem) {
				fn({ messages: [systemMessage, { role: "user", content: "turn 2" }] });
			}
			assert.equal(systemMessage.sections, firstSections);

			systemMessage.sections = {
				preamble: "core",
				codemode: "<codemode>\nNamespaces:\n- mcp__repo\n</codemode>",
			};
			for (const fn of contextWithSystem) {
				fn({ messages: [systemMessage, { role: "user", content: "turn 3" }] });
			}
			assert.ok(systemMessage.sections.codemode?.includes("ffgrep(args:"));
			assert.ok(systemMessage.sections.codemode?.includes("Namespaces:\n- mcp__repo"));
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
