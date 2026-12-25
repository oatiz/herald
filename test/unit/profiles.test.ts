import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveConfigPath } from "../../index.ts";
import { registerHeraldToolPolicy } from "../../src/child.ts";
import {
	allowsSkillsForTask,
	allowsSkillTool,
	type HeraldProfiles,
	loadHeraldConfig,
	resolveHeraldTask,
} from "../../src/config.ts";

const loadHeraldProfiles = async (file: string) => (await loadHeraldConfig(file)).profiles;

async function setup(profile: object) {
	const dir = await mkdtemp(join(tmpdir(), "herald-profiles-"));
	await mkdir(join(dir, "dotfiles/prompts"), { recursive: true });
	await mkdir(join(dir, "agent"));
	await writeFile(join(dir, "dotfiles/prompts/role.md"), "# Role\n\nBe useful.\n");
	await writeFile(join(dir, "dotfiles/prompts/lead.md"), "Lead\n");
	await writeFile(join(dir, "dotfiles/prompts/empty.md"), " \n");
	await writeFile(
		join(dir, "dotfiles/config.json"),
		JSON.stringify({ profiles: { worker: { description: "Worker", ...profile } } }),
	);
	// Mirrors stow: the agent dir holds a symlink to the dotfiles config.
	await symlink(join(dir, "dotfiles/config.json"), join(dir, "agent/config.json"));
	return join(dir, "agent/config.json");
}

test("personal prompts are opt-in and resolve beside the real config", async () => {
	const file = await setup({});
	assert.deepEqual(await loadHeraldConfig(file), {
		profiles: { worker: { description: "Worker" } },
		mode: "auto",
		maxConcurrent: 3,
	});
	await writeFile(file, JSON.stringify({ sharedPromptFile: "prompts/role.md", leadPromptFile: "prompts/lead.md" }));
	assert.deepEqual(await loadHeraldConfig(file), {
		profiles: {},
		mode: "auto",
		maxConcurrent: 3,
		sharedPrompt: "# Role\n\nBe useful.\n",
		leadPrompt: "Lead\n",
	});
});

test("the packaged strategy examples work without model, profile or extension dependencies", async () => {
	const config = await loadHeraldConfig(join(import.meta.dir, "../../strategies.example.json"));
	assert.equal(config.mode, "lead");
	assert.equal(config.strategy, "feature");
	assert.deepEqual(Object.keys(config.strategies ?? {}), ["feature", "diagnose", "arena", "research"]);
	assert.deepEqual(config.profiles, {});
});

test("named Lead strategies resolve beside the real config and never become worker profiles", async () => {
	const file = await setup({});
	await writeFile(
		file,
		JSON.stringify({
			strategy: "careful",
			strategies: {
				careful: {
					description: "Inspect results first",
					promptFile: "prompts/lead.md",
					prefer: { readyPair: "manual", failedCheck: "draft", passedCheck: "inspect" },
				},
				fast: { description: "Coordinate contributors", prompt: "Use parallel slices." },
			},
		}),
	);
	const cfg = await loadHeraldConfig(file);
	assert.equal(cfg.strategy, "careful");
	assert.equal(cfg.strategies?.careful.prompt, "Lead\n");
	assert.equal(cfg.strategies?.fast.prompt, "Use parallel slices.");
	assert.deepEqual(cfg.strategies?.careful.prefer, {
		readyPair: "manual",
		failedCheck: "draft",
		passedCheck: "inspect",
	});
	assert.equal(cfg.mode, "auto");
	assert.deepEqual(cfg.profiles, {});
	assert.equal(cfg.sharedPrompt, undefined);
});

test("reject broken strategies rather than guessing an alternate name, prompt or operation", async () => {
	const file = await setup({});
	const valid = { description: "Coordinate contributors", prompt: "Private strategy body" };
	for (const bad of [
		{ strategy: "missing", strategies: { safe: valid } },
		{ strategy: "constructor" },
		...["off", "reset", "show", "bad name", "constructor"].map((name) => ({ strategies: { [name]: valid } })),
		...[
			{ description: "Missing body" },
			{ ...valid, promptFile: "prompts/lead.md" },
			{ ...valid, description: "first\nsecond" },
			{ description: "Empty", promptFile: "prompts/empty.md" },
			{ description: "Missing", promptFile: "missing.md" },
			{ ...valid, prefer: { readyPair: "apply" } },
			{ ...valid, prefer: { failedCheck: "retry" } },
			{ ...valid, prefer: { passedCheck: "preview" } },
			{ ...valid, prefer: { unknown: true } },
			{ ...valid, tools: { allow: ["bash"] } },
		].map((def) => ({ strategies: { safe: def } })),
	]) {
		await writeFile(file, JSON.stringify(bad));
		await assert.rejects(
			loadHeraldConfig(file),
			(error) => error instanceof Error && /strateg/i.test(error.message) && !error.message.includes(valid.prompt),
		);
	}
});

test("personal prompt errors identify the field for blank paths, missing files and empty text", async () => {
	const file = await setup({});
	for (const field of ["sharedPromptFile", "leadPromptFile"]) {
		for (const [path, reason] of [
			[" ", ""],
			["missing.md", "ENOENT"],
			["prompts/empty.md", "empty"],
		] as const) {
			await writeFile(file, JSON.stringify({ [field]: path }));
			await assert.rejects(loadHeraldConfig(file), new RegExp(`${field}.*${reason}`));
		}
	}
});

test("systemPromptFile loads relative to the real config directory", async () => {
	const profiles = await loadHeraldProfiles(await setup({ systemPromptFile: "prompts/role.md" }));
	assert.deepEqual(profiles.worker, { description: "Worker", systemPrompt: "# Role\n\nBe useful.\n" });
});

test("systemPromptFile rejects a conflicting inline prompt or a missing file", async () => {
	await assert.rejects(
		loadHeraldProfiles(await setup({ systemPrompt: "x", systemPromptFile: "prompts/role.md" })),
		/not both/,
	);
	await assert.rejects(loadHeraldProfiles(await setup({ systemPromptFile: "prompts/missing.md" })), /ENOENT/);
});

test("only the Herald configuration path is used", async () => {
	const dir = await mkdtemp(join(tmpdir(), "herald-config-path-"));
	await mkdir(join(dir, "subagent-herdr"));
	await writeFile(join(dir, "subagent-herdr/config.json"), "invalid");
	assert.equal(resolveConfigPath(dir), join(dir, "herald/config.json"));
	assert.deepEqual((await loadHeraldConfig(resolveConfigPath(dir))).profiles, {});
});

function chatModel(provider: string, id: string, reasoning = true): Model<"openai-responses"> {
	return {
		id,
		name: id,
		api: "openai-responses",
		provider,
		baseUrl: "https://example.invalid",
		reasoning,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	};
}

test("resolveHeraldTask supports inheriting the parent model and thinking with a profile", () => {
	const parentModel = chatModel("parent-provider", "parent-model");
	const profileModel = chatModel("role-provider", "role-model");
	const profiles: HeraldProfiles = {
		reviewer: {
			description: "Read-only review",
			model: "role-provider/role-model",
			thinking: "high",
			systemPrompt: "Review only.",
			tools: { allow: ["group:read", "bash"] },
		},
	};
	const catalog = new Map([
		[`${parentModel.provider}/${parentModel.id}`, parentModel],
		[`${profileModel.provider}/${profileModel.id}`, profileModel],
	]);
	const ctx = {
		model: parentModel,
		modelRegistry: { find: (provider: string, id: string) => catalog.get(`${provider}/${id}`) },
	} as Pick<ExtensionContext, "model" | "modelRegistry">;
	const tools = [
		{
			name: "read",
			sourceInfo: { source: "builtin", path: "builtin:read", scope: "user" as const, origin: "top-level" as const },
			exposure: "direct" as const,
		},
		{
			name: "bash",
			sourceInfo: { source: "builtin", path: "builtin:bash", scope: "user" as const, origin: "top-level" as const },
			exposure: "direct" as const,
		},
	];

	assert.deepEqual(resolveHeraldTask({ profile: "reviewer" }, profiles, ctx, "medium", tools), {
		provider: "role-provider",
		model: "role-model",
		thinking: "high",
		allowedTools: ["group:read", "bash"],
		disableSkills: false,
		systemPrompt: "Review only.",
		sources: { provider: "profile", model: "profile", thinking: "profile" },
	});

	assert.deepEqual(resolveHeraldTask({ profile: "reviewer", model: "inherit" }, profiles, ctx, "medium", tools), {
		provider: "parent-provider",
		model: "parent-model",
		thinking: "medium",
		allowedTools: ["group:read", "bash"],
		disableSkills: false,
		systemPrompt: "Review only.",
		sources: { provider: "parent", model: "parent", thinking: "parent" },
	});

	assert.deepEqual(
		resolveHeraldTask({ profile: "reviewer", model: "inherit", thinking: "low" }, profiles, ctx, "medium", tools),
		{
			provider: "parent-provider",
			model: "parent-model",
			thinking: "low",
			allowedTools: ["group:read", "bash"],
			disableSkills: false,
			systemPrompt: "Review only.",
			sources: { provider: "parent", model: "parent", thinking: "argument" },
		},
	);

	assert.deepEqual(resolveHeraldTask({ profile: "reviewer", thinking: "inherit" }, profiles, ctx, "medium", tools), {
		provider: "role-provider",
		model: "role-model",
		thinking: "medium",
		allowedTools: ["group:read", "bash"],
		disableSkills: false,
		systemPrompt: "Review only.",
		sources: { provider: "profile", model: "profile", thinking: "parent" },
	});

	assert.throws(
		() =>
			resolveHeraldTask(
				{ profile: "reviewer", provider: "role-provider", model: "inherit" },
				profiles,
				ctx,
				"medium",
				tools,
			),
		/Cannot combine provider override with model: "inherit"/,
	);
});

test("package: selector matches package.json name across git, npm, and local package paths", async () => {
	const dir = await mkdtemp(join(tmpdir(), "herald-packages-"));
	const gitPkgDir = join(dir, "git/sample-tools");
	const localPkgDir = join(dir, "local/sample-tools");
	const scopedPkgDir = join(dir, "npm/@example/toolkit");
	const topLevelDir = join(dir, "agent");
	for (const d of [gitPkgDir, localPkgDir, scopedPkgDir, topLevelDir]) await mkdir(d, { recursive: true });
	await writeFile(join(gitPkgDir, "package.json"), JSON.stringify({ name: "sample-tools" }));
	await writeFile(join(localPkgDir, "package.json"), JSON.stringify({ name: "sample-tools" }));
	await writeFile(join(scopedPkgDir, "package.json"), JSON.stringify({ name: "@example/toolkit" }));
	// Even if a top-level baseDir has a package.json, origin: "top-level" must never match package:.
	await writeFile(join(topLevelDir, "package.json"), JSON.stringify({ name: "sample-tools" }));

	const tools = [
		{
			name: "task_git",
			sourceInfo: {
				source: "git:github.com/example/sample-tools",
				origin: "package" as const,
				scope: "user" as const,
				baseDir: gitPkgDir,
				path: join(gitPkgDir, "index.ts"),
			},
			exposure: "direct" as const,
		},
		{
			name: "task_local",
			sourceInfo: {
				source: localPkgDir,
				origin: "package" as const,
				scope: "user" as const,
				baseDir: localPkgDir,
				path: join(localPkgDir, "index.ts"),
			},
			exposure: "direct" as const,
		},
		{
			name: "sample_search",
			sourceInfo: {
				source: "npm:@example/toolkit",
				origin: "package" as const,
				scope: "user" as const,
				baseDir: scopedPkgDir,
				path: join(scopedPkgDir, "index.ts"),
			},
			exposure: "direct" as const,
		},
		{
			name: "top_level_tool",
			sourceInfo: {
				source: "auto",
				origin: "top-level" as const,
				scope: "user" as const,
				baseDir: topLevelDir,
				path: join(topLevelDir, "extensions/foo.ts"),
			},
			exposure: "direct" as const,
		},
		{
			name: "herald",
			sourceInfo: {
				source: localPkgDir,
				origin: "package" as const,
				scope: "user" as const,
				baseDir: localPkgDir,
				path: join(localPkgDir, "index.ts"),
			},
			exposure: "direct" as const,
		},
		{
			name: "subagent_herdr",
			sourceInfo: {
				source: localPkgDir,
				origin: "package" as const,
				scope: "user" as const,
				baseDir: localPkgDir,
				path: join(localPkgDir, "index.ts"),
			},
			exposure: "direct" as const,
		},
	];

	let toolCallHandler: ((event: { toolName: string }) => { block?: boolean; reason?: string } | undefined) | undefined;
	registerHeraldToolPolicy(
		{
			getAllTools: () => tools,
			getActiveTools: () => tools.map((tool) => tool.name),
			setActiveTools() {},
			on(event: string, fn: typeof toolCallHandler) {
				if (event === "tool_call") toolCallHandler = fn;
			},
		} as never,
		JSON.stringify(["package:sample-tools", "package:@example/*"]),
	);

	assert.equal(toolCallHandler!({ toolName: "task_git" }), undefined);
	assert.equal(toolCallHandler!({ toolName: "task_local" }), undefined);
	assert.equal(toolCallHandler!({ toolName: "sample_search" }), undefined);
	assert.equal(toolCallHandler!({ toolName: "top_level_tool" })?.block, true);
	for (const nestedName of ["herald", "subagent_herdr"]) {
		const nestedDecision = toolCallHandler!({ toolName: nestedName });
		assert.equal(nestedDecision?.block, true);
		assert.match(nestedDecision?.reason ?? "", /package: sample-tools/);
	}

	for (const bad of [
		"package:",
		"package:sample-tools@1.0.0",
		"package:../evil",
		"package:@scope",
		"package:foo/bar",
	]) {
		await assert.rejects(loadHeraldProfiles(await setup({ tools: { allow: [bad] } })), /Malformed package selector/);
	}
});

test("filtering child tools does not rewrite another extension's instructions", () => {
	const tools = ["bash", "task_input", "herald_report"].map((name) => ({
		name,
		exposure: "direct",
		sourceInfo: { source: "npm:realtasks", origin: "package", path: name },
	}));
	let active = tools.map((tool) => tool.name);
	const handlers = new Map<string, (event: unknown) => { block?: boolean } | undefined>();
	registerHeraldToolPolicy(
		{
			getAllTools: () => tools,
			getActiveTools: () => active,
			setActiveTools(names: string[]) {
				active = names;
			},
			on(name: string, handler: (event: unknown) => undefined) {
				handlers.set(name, handler);
			},
		} as never,
		JSON.stringify(["bash"]),
	);
	const rule = "Read task output with task_output; drive interactive tasks with task_input.";
	const toolGuidelines = { bash: [rule] };
	handlers.get("before_agent_start")!({ systemPromptOptions: { toolGuidelines } });
	assert.deepEqual(active, ["bash", "herald_report"]);
	assert.deepEqual(toolGuidelines.bash, [rule]);
	assert.equal(handlers.has("context_with_system"), false);
	assert.equal(handlers.get("tool_call")!({ toolName: "task_input" })?.block, true);
});

test("the public template needs only a parent model and built-in tools", async () => {
	const profiles = await loadHeraldProfiles(join(import.meta.dir, "../../profiles.example.json"));
	const model = chatModel("fixture", "local");
	const ctx = { model, modelRegistry: { find: () => undefined } } as unknown as Pick<
		ExtensionContext,
		"model" | "modelRegistry"
	>;
	const tools = ["read", "bash", "write", "edit"].map((name) => ({
		name,
		exposure: "direct" as const,
		sourceInfo: { source: "builtin", path: `builtin:${name}`, origin: "top-level" as const, scope: "user" as const },
	}));
	assert.ok(profiles.coder && profiles.auditor);
	for (const profile of Object.keys(profiles)) {
		const resolved = resolveHeraldTask({ profile }, profiles, ctx, "off", tools);
		assert.deepEqual(resolved.sources, { provider: "parent", model: "parent", thinking: "parent" });
		assert.ok(resolved.allowedTools?.every((t) => ["group:read", "group:write", "bash"].includes(t)));
	}
	assert.deepEqual(profiles.auditor.tools?.allow, ["group:read"]);
});

test("before_agent_start aligns selectedTools in place without turn_start desync or deferred activation", () => {
	const tools = [
		{ name: "read", exposure: "direct", sourceInfo: { source: "builtin", path: "builtin:read", origin: "top-level" } },
		{
			name: "ask_user_question",
			exposure: "direct",
			sourceInfo: { source: "npm:ext", path: "/ext/ask.ts", origin: "package" },
		},
		{
			name: "web_enable",
			exposure: "direct",
			sourceInfo: { source: "npm:web", path: "/ext/web.ts", origin: "package" },
		},
		{
			name: "codemode",
			exposure: "direct",
			sourceInfo: { source: "builtin", path: "builtin:codemode", origin: "top-level" },
		},
		{
			name: "mcp__srv__query",
			exposure: "deferred",
			namespace: { name: "mcp__srv" },
			sourceInfo: { source: "builtin", path: "builtin:mcp", origin: "top-level" },
		},
		{
			name: "herald_report",
			exposure: "direct",
			sourceInfo: { source: "/ext/herald/index.ts", path: "/ext/herald/index.ts", origin: "top-level" },
		},
	];
	let active = ["read", "herald_report", "ask_user_question", "web_enable", "codemode"];
	const handlers = new Map<string, (event: unknown, ctx?: unknown) => { block?: boolean } | undefined>();
	registerHeraldToolPolicy(
		{
			getAllTools: () => tools,
			getActiveTools: () => active,
			setActiveTools(names: string[]) {
				active = names;
			},
			on(name: string, handler: (event: unknown, ctx?: unknown) => undefined) {
				handlers.set(name, handler);
			},
		} as never,
		JSON.stringify(["read", "mcp:srv"]),
	);
	const selectedTools = [...active];
	handlers.get("before_agent_start")!({ systemPromptOptions: { selectedTools } });
	assert.deepEqual(active, ["read", "herald_report"]);
	assert.deepEqual(selectedTools, ["read", "herald_report"]);
	assert.equal(handlers.has("turn_start"), false);
	assert.equal(handlers.has("context_with_system"), false);
	// Deferred MCP tool remains callable through tool_call without being eagerly declared.
	assert.equal(handlers.get("tool_call")!({ toolName: "mcp__srv__query" }), undefined);
	assert.equal(handlers.get("tool_call")!({ toolName: "codemode" })?.block, true);
});

test("resolveHeraldTask computes CLI excludedTools, codemodeOnly, and writable preflightChecks", async () => {
	const file = await setup({
		codemodeOnly: true,
		preflightChecks: ["bun run lint"],
		tools: { allow: ["group:read", "codemode", "bash"] },
	});
	const profiles = await loadHeraldProfiles(file);
	const model = chatModel("fixture", "local");
	const ctx = { model, modelRegistry: { find: () => undefined } } as unknown as Pick<
		ExtensionContext,
		"model" | "modelRegistry"
	>;
	const tools = ["read", "bash", "write", "edit", "codemode", "ask_user_question", "visual_explainer"].map((name) => ({
		name,
		exposure: "direct" as const,
		sourceInfo: { source: "builtin", path: `builtin:${name}`, origin: "top-level" as const, scope: "user" as const },
	}));

	const writable = resolveHeraldTask({ profile: "worker" }, profiles, ctx, "off", tools);
	assert.equal(writable.codemodeOnly, true);
	assert.deepEqual(writable.preflightChecks, ["bun run lint"]);
	assert.ok(writable.excludedTools?.includes("write"));
	assert.ok(writable.excludedTools?.includes("edit"));
	assert.equal(writable.excludedTools?.includes("ask_user_question"), false);
	assert.equal(writable.excludedTools?.includes("visual_explainer"), false);
	assert.equal(writable.excludedTools?.includes("codemode"), false);
	assert.equal(writable.excludedTools?.includes("read"), false);

	const review = resolveHeraldTask({ profile: "worker", purpose: "review" }, profiles, ctx, "off", tools);
	assert.equal(review.codemodeOnly, undefined);
	assert.equal(review.preflightChecks, undefined);
	assert.ok(review.excludedTools?.includes("codemode"));
	assert.ok(review.excludedTools?.includes("bash"));
});

test('resolveHeraldTask preserves codemodeOnly: "lookup" when codemode is allowed and strips it on read-only tasks', async () => {
	const file = await setup({
		codemodeOnly: "lookup",
		tools: { allow: ["group:read", "read", "edit", "write", "bash", "codemode"] },
	});
	const profiles = await loadHeraldProfiles(file);
	const model = chatModel("fixture", "local");
	const ctx = { model, modelRegistry: { find: () => undefined } } as unknown as Pick<
		ExtensionContext,
		"model" | "modelRegistry"
	>;
	const tools = ["read", "edit", "write", "bash", "ffgrep", "codemode"].map((name) => ({
		name,
		exposure: "direct" as const,
		sourceInfo: { source: "builtin", path: `builtin:${name}`, origin: "top-level" as const, scope: "user" as const },
	}));

	const writable = resolveHeraldTask({ profile: "worker" }, profiles, ctx, "off", tools);
	assert.equal(writable.codemodeOnly, "lookup");

	const review = resolveHeraldTask({ profile: "worker", purpose: "review" }, profiles, ctx, "off", tools);
	assert.equal(review.codemodeOnly, undefined);
	assert.ok(review.excludedTools?.includes("codemode"));

	const readScoped = resolveHeraldTask({ profile: "worker", scope: { access: "read" } }, profiles, ctx, "off", tools);
	assert.equal(readScoped.codemodeOnly, undefined);
});

test("allowsSkillTool, allowsSkillsForTask, and resolveHeraldTask handle load_skill hosts, read fallback, and profile skills override", async () => {
	assert.equal(allowsSkillTool(undefined), true);
	assert.equal(allowsSkillTool(["group:read", "read", "fffind"]), false);
	assert.equal(allowsSkillTool(["group:read", "load_skill"]), true);
	assert.equal(allowsSkillTool(["load_*"]), true);
	assert.equal(allowsSkillTool(["extension:*"]), true);
	assert.equal(allowsSkillTool(["package:skills"]), true);

	const builtin = (name: string) => ({
		name,
		exposure: "direct" as const,
		sourceInfo: { source: "builtin", path: `builtin:${name}`, origin: "top-level" as const, scope: "user" as const },
	});
	const withLoadSkill = [
		builtin("read"),
		builtin("bash"),
		{
			name: "load_skill",
			exposure: "direct" as const,
			sourceInfo: {
				source: "npm:pi-skills",
				path: "/pkg/skills/index.ts",
				origin: "package" as const,
				scope: "user" as const,
			},
		},
	];
	const withoutLoadSkill = [builtin("read"), builtin("bash")];

	assert.equal(allowsSkillsForTask(["group:read", "bash"], withLoadSkill), false);
	assert.equal(allowsSkillsForTask(["group:read", "load_skill"], withLoadSkill), true);
	assert.equal(allowsSkillsForTask(["group:read", "bash"], withLoadSkill, true), true);
	assert.equal(allowsSkillsForTask(["group:read", "load_skill"], withLoadSkill, false), false);

	assert.equal(allowsSkillsForTask(["group:read", "bash"], withoutLoadSkill), true);
	assert.equal(allowsSkillsForTask(["bash"], withoutLoadSkill), false);
	assert.equal(allowsSkillsForTask(["group:read", "bash"], withoutLoadSkill, false), false);
	assert.equal(allowsSkillsForTask(["bash"], withoutLoadSkill, true), true);

	const file = await setup({
		tools: { allow: ["group:read", "bash"] },
	});
	const profiles = await loadHeraldProfiles(file);
	const model = chatModel("fixture", "local");
	const ctx = { model, modelRegistry: { find: () => undefined } } as unknown as Pick<
		ExtensionContext,
		"model" | "modelRegistry"
	>;

	assert.equal(resolveHeraldTask({ profile: "worker" }, profiles, ctx, "off", withLoadSkill).disableSkills, true);
	assert.equal(resolveHeraldTask({ profile: "worker" }, profiles, ctx, "off", withoutLoadSkill).disableSkills, false);

	const optInFile = await setup({ skills: true, tools: { allow: ["group:read", "bash"] } });
	const optInProfiles = await loadHeraldProfiles(optInFile);
	assert.equal(resolveHeraldTask({ profile: "worker" }, optInProfiles, ctx, "off", withLoadSkill).disableSkills, false);

	const optOutWithLoadSkillFile = await setup({ skills: false, tools: { allow: ["group:read", "load_skill"] } });
	const optOutWithLoadSkillProfiles = await loadHeraldProfiles(optOutWithLoadSkillFile);
	assert.equal(
		resolveHeraldTask({ profile: "worker" }, optOutWithLoadSkillProfiles, ctx, "off", withLoadSkill).disableSkills,
		true,
	);

	const optOutReadFile = await setup({ skills: false, tools: { allow: ["group:read"] } });
	const optOutReadProfiles = await loadHeraldProfiles(optOutReadFile);
	assert.equal(
		resolveHeraldTask({ profile: "worker" }, optOutReadProfiles, ctx, "off", withoutLoadSkill).disableSkills,
		true,
	);
});
