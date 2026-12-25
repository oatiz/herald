import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ToolInfo } from "@earendil-works/pi-coding-agent";
import { registerHeraldToolPolicy } from "../../src/child.ts";
import {
	allowsMcpTools,
	defaultReadOnlyAllowedTools,
	type HeraldProfiles,
	loadHeraldConfig,
	resolveHeraldTask,
} from "../../src/config.ts";
import { profilePolicy } from "../../src/types.ts";

const loadHeraldProfiles = async (file: string) => (await loadHeraldConfig(file)).profiles;

async function writeTempConfig(content: unknown): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "herald-config-"));
	const filePath = join(dir, "config.json");
	await writeFile(filePath, JSON.stringify(content));
	return filePath;
}

test("loadHeraldConfig returns defaults for missing file and existing profiles-only config", async () => {
	const dir = await mkdtemp(join(tmpdir(), "herald-missing-"));
	const missingPath = join(dir, "config.json");
	assert.deepEqual(await loadHeraldConfig(missingPath), {
		profiles: {},
		mode: "auto",
		maxConcurrent: 3,
	});
	assert.deepEqual(await loadHeraldProfiles(missingPath), {});

	const legacyPath = await writeTempConfig({
		profiles: {
			coder: { description: "Coder" },
		},
	});
	assert.deepEqual(await loadHeraldConfig(legacyPath), {
		profiles: { coder: { description: "Coder" } },
		mode: "auto",
		maxConcurrent: 3,
	});
	assert.deepEqual(await loadHeraldProfiles(legacyPath), {
		coder: { description: "Coder" },
	});
});

test("loadHeraldConfig parses valid mode and maxConcurrent and rejects invalid root fields", async () => {
	const minConfig = await writeTempConfig({ mode: "solo", maxConcurrent: 1 });
	assert.deepEqual(await loadHeraldConfig(minConfig), {
		profiles: {},
		mode: "solo",
		maxConcurrent: 1,
	});

	const maxConfig = await writeTempConfig({ mode: "lead", maxConcurrent: 16, profiles: {} });
	assert.deepEqual(await loadHeraldConfig(maxConfig), {
		profiles: {},
		mode: "lead",
		maxConcurrent: 16,
	});

	for (const bad of [
		{ mode: "team" },
		{ mode: 123 },
		{ consultEnabled: "yes" },
		{ maxConcurrent: 0 },
		{ maxConcurrent: -1 },
		{ maxConcurrent: 17 },
		{ maxConcurrent: 2.5 },
		{ maxConcurrent: "3" },
		{ switcher: { down: 1 } },
		{ switcher: { alt: true } },
		{ locale: "fr" },
		{ switcher: { legacy: false } },
		{ profiles: { worker: { description: "Work", allowResume: "never" } } },
		{ profiles: { worker: { description: "Work", exclusiveGroup: "" } } },
		{ unknownRootField: true },
	]) {
		await assert.rejects(loadHeraldConfig(await writeTempConfig(bad)), /Invalid Herald config/);
	}
});

type PolicyTool = Pick<ToolInfo, "name" | "sourceInfo" | "namespace" | "exposure">;

function createPolicyHarness(tools: PolicyTool[], initialActive: string[], allow: string[]) {
	const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
	let activeTools = [...initialActive];
	const notifications: Array<{ message: string; level?: string }> = [];

	const pi = {
		getAllTools: () => tools,
		getActiveTools: () => activeTools,
		setActiveTools(next: string[]) {
			activeTools = [...next];
		},
		on(event: string, handler: (event: any, ctx: any) => any) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
	} as unknown as ExtensionAPI;

	const ctx = {
		ui: {
			notify(message: string, level?: string) {
				notifications.push({ message, level });
			},
		},
		shutdown() {},
	} as unknown as ExtensionContext;

	registerHeraldToolPolicy(pi, JSON.stringify(allow));

	const emit = (eventName: string, event: Record<string, unknown> = {}) => {
		let lastResult: any;
		for (const handler of handlers.get(eventName) ?? []) {
			lastResult = handler(event, ctx);
		}
		return lastResult;
	};

	return {
		emit,
		getActiveTools: () => activeTools,
		notifications,
	};
}

test("herald_manage and herald_wait are excluded across all selectors and resolveHeraldTask", async () => {
	const dir = await mkdtemp(join(tmpdir(), "herald-excl-"));
	const pkgDir = join(dir, "pkg/herald");
	await mkdir(pkgDir, { recursive: true });
	await writeFile(join(pkgDir, "package.json"), JSON.stringify({ name: "herald" }));
	const entryPath = join(pkgDir, "index.ts");

	const tools: PolicyTool[] = [
		{
			name: "read",
			sourceInfo: { source: "builtin", path: "builtin:read", scope: "user", origin: "top-level" },
			exposure: "direct",
		},
		{
			name: "herald",
			sourceInfo: { source: pkgDir, path: entryPath, baseDir: pkgDir, scope: "user", origin: "package" },
			exposure: "direct",
		},
		{
			name: "herald_manage",
			sourceInfo: { source: pkgDir, path: entryPath, baseDir: pkgDir, scope: "user", origin: "package" },
			exposure: "direct",
		},
		{
			name: "herald_wait",
			sourceInfo: { source: pkgDir, path: entryPath, baseDir: pkgDir, scope: "user", origin: "package" },
			exposure: "direct",
		},
		{
			name: "herald_manage",
			sourceInfo: { source: "builtin", path: "builtin:mcp", scope: "user", origin: "top-level" },
			namespace: { name: "mcp__herald" },
			exposure: "codemode",
		},
		{
			name: "herald_report",
			sourceInfo: { source: pkgDir, path: entryPath, baseDir: pkgDir, scope: "user", origin: "package" },
			exposure: "direct",
		},
	];

	const selectors = [
		["*"],
		["herald*"],
		["herald_*"],
		["herald", "herald_manage", "herald_wait"],
		["package:herald"],
		["package:*"],
		[`extension:${entryPath}`],
		["extension:*"],
		["mcp:*"],
	];

	for (const allow of selectors) {
		const harness = createPolicyHarness(
			tools,
			tools.map((t) => t.name),
			allow,
		);
		harness.emit("session_start");
		const active = harness.getActiveTools();
		for (const forbidden of ["herald", "herald_manage", "herald_wait"]) {
			assert.equal(active.includes(forbidden), false, `selector ${allow.join(",")} must not activate ${forbidden}`);
			assert.equal(
				harness.emit("tool_call", { toolName: forbidden })?.block,
				true,
				`selector ${allow.join(",")} must block ${forbidden}`,
			);
		}
		assert.equal(active.includes("herald_report"), true);
		assert.equal(harness.emit("tool_call", { toolName: "herald_report" }), undefined);
	}

	const model: Model<"openai-responses"> = {
		id: "m1",
		name: "m1",
		api: "openai-responses",
		provider: "p1",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	};
	const ctx = {
		model,
		modelRegistry: { find: () => model },
	} as unknown as Pick<ExtensionContext, "model" | "modelRegistry">;

	for (const forbidden of ["herald_manage", "herald_wait"]) {
		const profiles: HeraldProfiles = {
			bad: { description: "Bad", tools: { allow: [forbidden] } },
		};
		assert.throws(
			() => resolveHeraldTask({ profile: "bad" }, profiles, ctx, "off", tools),
			new RegExp(`Unknown or unavailable Herald tools\\.allow entries: ${forbidden}`),
		);
	}
});

test("herald_report is explicitly enabled despite tools.allow without widening similar names or granting bash", () => {
	const tools: PolicyTool[] = [
		{
			name: "read",
			sourceInfo: { source: "builtin", path: "builtin:read", scope: "user", origin: "top-level" },
			exposure: "direct",
		},
		{
			name: "bash",
			sourceInfo: { source: "builtin", path: "builtin:bash", scope: "user", origin: "top-level" },
			exposure: "direct",
		},
		{
			name: "herald_report",
			sourceInfo: { source: "/ext/herald/index.ts", path: "/ext/herald/index.ts", scope: "user", origin: "top-level" },
			exposure: "direct",
		},
		{
			name: "herald_report_extra",
			sourceInfo: { source: "/ext/other.ts", path: "/ext/other.ts", scope: "user", origin: "top-level" },
			exposure: "direct",
		},
		{
			name: "herald_reporter",
			sourceInfo: { source: "/ext/other.ts", path: "/ext/other.ts", scope: "user", origin: "top-level" },
			exposure: "direct",
		},
		{
			name: "my_herald_report",
			sourceInfo: { source: "/ext/other.ts", path: "/ext/other.ts", scope: "user", origin: "top-level" },
			exposure: "direct",
		},
	];

	// herald_report starts inactive, tools.allow only permits "read".
	const harness = createPolicyHarness(tools, ["read", "bash"], ["read"]);
	harness.emit("session_start");
	assert.deepEqual(harness.getActiveTools().sort(), ["herald_report", "read"]);
	assert.equal(harness.emit("tool_call", { toolName: "herald_report" }), undefined);
	assert.equal(harness.emit("tool_call", { toolName: "read" }), undefined);
	assert.equal(harness.emit("tool_call", { toolName: "bash" })?.block, true);
	assert.equal(harness.emit("tool_call", { toolName: "herald_report_extra" })?.block, true);
	assert.equal(harness.emit("tool_call", { toolName: "herald_reporter" })?.block, true);
	assert.equal(harness.emit("tool_call", { toolName: "my_herald_report" })?.block, true);

	// Even with empty tools.allow: [], herald_report stays available and bash remains blocked.
	const emptyHarness = createPolicyHarness(tools, ["read", "bash"], []);
	emptyHarness.emit("before_agent_start");
	assert.deepEqual(emptyHarness.getActiveTools(), ["herald_report"]);
	assert.equal(emptyHarness.emit("tool_call", { toolName: "herald_report" }), undefined);
	assert.equal(emptyHarness.emit("tool_call", { toolName: "bash" })?.block, true);
});

test("registerHeraldToolPolicy handles missing or hidden herald_report cleanly", () => {
	const withoutReport: PolicyTool[] = [
		{
			name: "read",
			sourceInfo: { source: "builtin", path: "builtin:read", scope: "user", origin: "top-level" },
			exposure: "direct",
		},
		{
			name: "bash",
			sourceInfo: { source: "builtin", path: "builtin:bash", scope: "user", origin: "top-level" },
			exposure: "direct",
		},
	];

	const harness = createPolicyHarness(withoutReport, ["read", "bash"], ["read"]);
	harness.emit("session_start");
	assert.deepEqual(harness.getActiveTools(), ["read"]);
	assert.equal(harness.notifications.length, 0);
	assert.equal(harness.emit("tool_call", { toolName: "herald_report" })?.block, true);

	const withHiddenReport: PolicyTool[] = [
		...withoutReport,
		{
			name: "herald_report",
			sourceInfo: { source: "/ext/herald/index.ts", path: "/ext/herald/index.ts", scope: "user", origin: "top-level" },
			exposure: "hidden",
		},
	];
	const hiddenHarness = createPolicyHarness(withHiddenReport, ["read"], ["read"]);
	hiddenHarness.emit("session_start");
	assert.deepEqual(hiddenHarness.getActiveTools(), ["read"]);
	assert.equal(hiddenHarness.emit("tool_call", { toolName: "herald_report" })?.block, true);
});

test("profile names do not affect resume or exclusivity", async () => {
	const configPath = await writeTempConfig({
		profiles: {
			operator: { description: "Non-exclusive", exclusiveGroup: false },
			reviewer: { description: "Resumable", allowResume: true },
			auditor: { description: "One-shot", allowResume: false, exclusiveGroup: "lab" },
		},
	});
	const config = await loadHeraldConfig(configPath);
	assert.equal(profilePolicy({}, "operator").exclusiveGroup, undefined);
	assert.equal(profilePolicy({}, "reviewer").allowResume, true);
	assert.equal(profilePolicy(config.profiles, "operator").exclusiveGroup, undefined);
	assert.equal(profilePolicy(config.profiles, "reviewer").allowResume, true);
	assert.deepEqual(profilePolicy(config.profiles, "auditor"), { allowResume: false, exclusiveGroup: "lab" });
	for (const name of ["operator", "reviewer", "custom"]) {
		assert.deepEqual(profilePolicy({ [name]: { description: "Work" } }, name), {
			allowResume: true,
			exclusiveGroup: undefined,
		});
		assert.deepEqual(
			profilePolicy({ [name]: config.profiles.auditor! }, name),
			profilePolicy(config.profiles, "auditor"),
		);
	}
});

function readPolicyFixture() {
	const model: Model<"openai-responses"> = {
		id: "m1",
		name: "m1",
		api: "openai-responses",
		provider: "p1",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	};
	const ctx = {
		model,
		modelRegistry: { find: () => model },
	} as unknown as Pick<ExtensionContext, "model" | "modelRegistry">;

	const builtinTools = ["read", "grep", "bash", "edit", "write", "codemode"].map<PolicyTool>((name) => ({
		name,
		sourceInfo: { source: "builtin", path: `builtin:${name}`, scope: "user", origin: "top-level" },
		exposure: "direct",
	}));
	const withSearchTools: PolicyTool[] = [
		...builtinTools,
		...["fffind", "ffgrep", "ff_action"].map<PolicyTool>((name) => ({
			name,
			sourceInfo: { source: "npm:@ff-labs/pi-fff", path: "/pkg/fff/index.ts", scope: "user", origin: "package" },
			exposure: "direct",
		})),
		{
			name: "load_skill",
			sourceInfo: {
				source: "/ext/skill-folio/index.ts",
				path: "/ext/skill-folio/index.ts",
				scope: "user",
				origin: "top-level",
			},
			exposure: "direct",
		},
	];

	return { ctx, builtinTools, withSearchTools };
}

test("read-only tasks default to installed read tools and respect narrower profiles", () => {
	const { ctx, builtinTools, withSearchTools } = readPolicyFixture();
	assert.deepEqual(defaultReadOnlyAllowedTools(builtinTools), ["group:read"]);
	assert.deepEqual(defaultReadOnlyAllowedTools(withSearchTools), ["group:read", "fffind", "ffgrep", "load_skill"]);

	const reviewNoConfig = resolveHeraldTask({ purpose: "review" }, {}, ctx, "off", withSearchTools);
	assert.deepEqual(reviewNoConfig.allowedTools, ["group:read", "fffind", "ffgrep", "load_skill"]);

	const readScopeNoConfig = resolveHeraldTask({ scope: { access: "read" } }, {}, ctx, "off", builtinTools);
	assert.deepEqual(readScopeNoConfig.allowedTools, ["group:read"]);

	const unrestrictedWrite = resolveHeraldTask({ scope: { access: "write" } }, {}, ctx, "off", withSearchTools);
	assert.equal(unrestrictedWrite.allowedTools, undefined);

	const profiles: HeraldProfiles = {
		reviewerWithBash: { description: "Custom reviewer", tools: { allow: ["read", "bash"] } },
		modelOnly: { description: "Model-only role" },
	};
	assert.deepEqual(
		resolveHeraldTask({ profile: "reviewerWithBash", purpose: "review" }, profiles, ctx, "off", withSearchTools)
			.allowedTools,
		["read"],
	);
	assert.deepEqual(
		resolveHeraldTask({ profile: "modelOnly", purpose: "review" }, profiles, ctx, "off", builtinTools).allowedTools,
		["group:read"],
	);
});

test("resumed read tasks restrict active and nested calls even with broad profile selectors", () => {
	const { ctx, withSearchTools } = readPolicyFixture();
	const tools: PolicyTool[] = [
		...withSearchTools,
		{
			name: "herald_report",
			sourceInfo: { source: "npm:herald", path: "/pkg/herald/index.ts", scope: "user", origin: "package" },
			exposure: "direct",
		},
		{
			name: "mcp__server__action",
			sourceInfo: { source: "builtin", path: "builtin:mcp", scope: "user", origin: "top-level" },
			namespace: { name: "mcp__server" },
			exposure: "codemode",
		},
	];
	const resume = { base: { provider: "p1", model: "m1", thinking: "off" }, source: "baseline" } as const;
	const params = { profile: "worker", scope: { access: "read" } } as const;
	const names = tools.map((tool) => tool.name);
	for (const { allow, expected } of [
		{ allow: ["*"], expected: ["read", "grep", "fffind", "ffgrep", "load_skill"] },
		{ allow: ["package:*", "mcp:*", "group:write", "codemode"], expected: ["fffind", "ffgrep"] },
		{ allow: ["group:read", "bash"], expected: ["read", "grep"] },
		{ allow: ["extension:*", "ff*"], expected: ["fffind", "ffgrep", "load_skill"] },
		{ allow: ["bash", "group:write"], expected: [] },
		{ allow: [], expected: [] },
	]) {
		const profiles = { worker: { description: "Worker", tools: { allow } } };
		const read = resolveHeraldTask(params, profiles, ctx, "off", tools, resume);
		assert.ok(read.allowedTools);
		assert.equal(allowsMcpTools(read.allowedTools), false);
		const harness = createPolicyHarness(tools, names, read.allowedTools);
		harness.emit("session_start");
		const permitted = [...expected, "herald_report"];
		assert.deepEqual(harness.getActiveTools(), permitted);
		for (const toolName of names) {
			const decision = harness.emit("tool_call", { toolName });
			assert.equal(decision?.block, permitted.includes(toolName) ? undefined : true, toolName);
		}
	}
});

test("allowsMcpTools detects whether an allowlist can permit any MCP tool", () => {
	assert.equal(allowsMcpTools(undefined), true);
	assert.equal(allowsMcpTools([]), false);
	assert.equal(allowsMcpTools(["group:read"]), false);
	assert.equal(
		allowsMcpTools([
			"read",
			"group:write",
			"codemode",
			"bash",
			"load_skill",
			"package:example-tasks",
			"package:@ff-labs/pi-fff",
		]),
		false,
	);
	assert.equal(allowsMcpTools(["extension:*", "package:*", "task_*", "ff*"]), false);
	assert.equal(allowsMcpTools(["codemode", "mcp:example-gui"]), true);
	assert.equal(allowsMcpTools(["mcp:*"]), true);
	assert.equal(allowsMcpTools(["mcp__rea__inspect_macho"]), true);
	assert.equal(allowsMcpTools(["mcp__*"]), true);
	assert.equal(allowsMcpTools(["*"]), true);
	assert.equal(allowsMcpTools(["read_mcp_resource"]), true);
	assert.equal(allowsMcpTools(["*_mcp_resource*"]), true);
});
