import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import type { HeraldConfig, HeraldMode } from "../../src/config.ts";
import { buildHeraldPolicyPrompt, HERALD_POLICY_ENTRY_TYPE, registerParent, registerPolicy } from "../../src/parent.ts";
import { profileGuidance } from "../../src/types.ts";

interface MockEntry {
	type: string;
	customType?: string;
	data?: unknown;
}

function createHarness(
	defaultMode: HeraldMode = "auto",
	resumeRule = "",
	prompts: Pick<HeraldConfig, "sharedPrompt" | "leadPrompt" | "strategies" | "strategy"> = {},
) {
	const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
	const appended: Array<{ customType: string; data: unknown }> = [];
	const notifications: Array<{ message: string; level?: string }> = [];
	let branch: MockEntry[] = [];

	const pi = {
		getActiveTools: () => ["codemode"],
		on(event: string, handler: (event: any, ctx: any) => any) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			return () => {};
		},
		appendEntry(customType: string, data?: unknown) {
			appended.push({ customType, data });
			branch.push({ type: "custom", customType, data });
		},
	} as unknown as ExtensionAPI;

	const ctx = {
		sessionManager: { getBranch: () => branch },
		ui: {
			notify(message: string, level?: string) {
				notifications.push({ message, level });
			},
		},
	} as unknown as ExtensionCommandContext;

	const policy = registerPolicy(pi, defaultMode, resumeRule, prompts);
	const emit = async (eventName: string, event: Record<string, unknown> = {}) => {
		for (const handler of handlers.get(eventName) ?? []) await handler(event, ctx as ExtensionContext);
	};
	const setBranch = (entries: MockEntry[]) => {
		branch = [...entries];
	};
	return { policy, ctx, appended, notifications, emit, setBranch };
}

const strategies = {
	feature: {
		description: "Implement in parallel",
		prompt: "Private feature marker",
		prefer: { readyPair: "joint" as const },
	},
	debug: { description: "Reproduce first", prompt: "Private bug marker", prefer: { failedCheck: "draft" as const } },
};

test("strategy changes replace only Lead guidance, persist by name on the current branch and pause outside lead", async () => {
	const { policy, ctx, emit, setBranch, appended, notifications } = createHarness("lead", "", {
		strategy: "feature",
		strategies,
		sharedPrompt: "shared",
		leadPrompt: "lead",
	});
	const sections: Record<string, string> = { project: "keep" };
	const start = () => emit("before_agent_start", { systemPromptOptions: { sections, selectedTools: ["herald"] } });
	await emit("session_start");
	await start();
	assert.match(sections.herald_strategy, /Private feature marker/);
	assert.equal(policy.workStrategy()?.name, "feature");
	policy.handleStrategy("", ctx);
	assert.match(notifications.at(-1)!.message, /Reproduce first/);
	assert.doesNotMatch(notifications.at(-1)!.message, /Private/);
	policy.handleStrategy("show debug", ctx);
	assert.match(notifications.at(-1)!.message, /Private bug marker/);
	assert.equal(appended.length, 0);
	policy.handleStrategy("debug", ctx);
	await start();
	assert.match(sections.herald_strategy, /Private bug marker/);
	assert.doesNotMatch(sections.herald_strategy, /feature marker/);
	assert.deepEqual(policy.workStrategy(), { name: "debug", prefer: { failedCheck: "draft" } });
	assert.equal(sections.herald_policy, buildHeraldPolicyPrompt("lead"));
	assert.equal(sections.herald_lead, "lead");
	assert.equal(sections.herald_shared, "shared");
	assert.equal(sections.project, "keep");
	assert.doesNotMatch(JSON.stringify(appended), /Private|Reproduce|failedCheck/);
	const saved = { type: "custom", ...appended.at(-1)! };
	policy.handleStrategy("typo", ctx);
	assert.equal(appended.length, 1);
	assert.equal(notifications.at(-1)?.level, "warning");
	for (const mode of ["solo", "auto"] as const) {
		policy.setMode(mode);
		await start();
		assert.ok(!("herald_strategy" in sections));
		assert.equal(policy.workStrategy(), undefined);
	}
	policy.setMode("lead");
	await start();
	assert.match(sections.herald_strategy, /Private bug marker/);
	policy.handleStrategy("off", ctx);
	await start();
	assert.ok(!("herald_strategy" in sections));
	const off = { type: "custom", ...appended.at(-1)! };
	policy.handleStrategy("reset", ctx);
	await start();
	assert.match(sections.herald_strategy, /feature marker/);
	setBranch([saved, off]);
	await emit("session_tree");
	await start();
	assert.equal(policy.strategy(), null);
	assert.ok(!("herald_strategy" in sections));
	setBranch([saved]);
	await emit("session_tree");
	await start();
	assert.equal(policy.strategy(), "debug");
	setBranch([{ ...saved, data: { ...(saved.data as object), parentId: "foreign" } }]);
	await emit("session_tree");
	await start();
	assert.equal(policy.strategy(), undefined);
	assert.match(sections.herald_strategy, /feature marker/);
});

test("a removed branch strategy stays unavailable on reload instead of silently selecting the new default", async () => {
	const { policy, ctx, emit, notifications } = createHarness("lead", "", { strategies });
	await emit("session_start");
	policy.setStrategy("debug");
	const sections: Record<string, string> = {};
	const start = () => emit("before_agent_start", { systemPromptOptions: { sections } });
	await start();
	assert.match(sections.herald_strategy, /bug marker/);
	policy.updateConfig({ mode: "lead", strategies: { feature: strategies.feature }, strategy: "feature" }, "");
	await start();
	assert.equal(policy.workStrategy(), undefined);
	assert.ok(!("herald_strategy" in sections));
	policy.handleStrategy("", ctx);
	assert.match(notifications.at(-1)!.message, /debug.*unavailable/i);
	policy.updateConfig({ mode: "lead", strategies: { debug: { ...strategies.debug, prompt: "updated" } } }, "");
	await start();
	assert.match(sections.herald_strategy, /updated/);
});

test("mode selection replaces only the policy section and scopes the hidden tool hint to solo with Codemode", async () => {
	const { policy, ctx, emit } = createHarness("auto");
	assert.equal(policy.mode(), "auto");

	const sections: Record<string, string> = { project: "keep me" };
	for (const mode of ["auto", "solo", "lead", "auto"] as const) {
		policy.handleMode(mode, ctx);
		for (const selectedTools of [["herald"], ["codemode", "herald"]]) {
			await emit("before_agent_start", { systemPromptOptions: { sections, selectedTools } });
			assert.equal(sections.project, "keep me");
			const prompt = sections.herald_policy!;
			assert.equal(prompt, buildHeraldPolicyPrompt(mode, selectedTools.includes("codemode")));
			assert.deepEqual(prompt.match(/Mode: \w+\./g), [`Mode: ${mode}.`]);
			assert.equal(prompt.includes('api("herald"'), mode === "solo" && selectedTools.includes("codemode"));
		}
	}
});

test("personal sections follow mode and /tree without accumulating on reused options", async () => {
	const { policy, emit, setBranch } = createHarness("auto", "", { sharedPrompt: "Shared", leadPrompt: "Lead" });
	const sections = { project: "Keep" };
	const event = { systemPromptOptions: { sections } };
	const check = async (mode: HeraldMode) => {
		await emit("before_agent_start", event);
		assert.deepEqual(sections, {
			project: "Keep",
			herald_policy: buildHeraldPolicyPrompt(mode),
			herald_shared: "Shared",
			...(mode === "lead" ? { herald_lead: "Lead" } : {}),
		});
	};
	await check("auto");
	policy.setMode("lead");
	await check("lead");
	policy.setMode("solo");
	await check("solo");
	setBranch([{ type: "custom", customType: HERALD_POLICY_ENTRY_TYPE, data: { mode: "lead" } }]);
	await emit("session_tree");
	await check("lead");
	setBranch([]);
	await emit("session_tree");
	await check("auto");
	await createHarness("lead").emit("before_agent_start", event);
	assert.deepEqual(sections, { project: "Keep", herald_policy: buildHeraldPolicyPrompt("lead") });
});

test("modes define delegation defaults and share scope, lifecycle and acceptance boundaries", () => {
	const solo = buildHeraldPolicyPrompt("solo");
	assert.match(solo, /work alone unless the user explicitly requests delegation.*within that scope/i);
	assert.match(solo, /parallel tool calls and background commands/i);
	assert.match(buildHeraldPolicyPrompt("auto"), /work directly by default.*parallel work.*context isolation.*review/i);
	assert.match(
		buildHeraldPolicyPrompt("lead"),
		/integration and final verification.*single-file edits.*delegate parallel slices/i,
	);
	for (const mode of ["auto", "solo", "lead"] as const) {
		const prompt = buildHeraldPolicyPrompt(mode);
		assert.match(prompt, /user limits.*no nested delegation/i);
		assert.match(prompt, /lack parent history.*task\.scope.*read or write cwd-relative/i);
		assert.match(prompt, /steer running workers.*resume settled workers when their profile permits/i);
		assert.match(prompt, /purpose: "review".*read-only check/i);
		assert.match(prompt, /fails twice on the same approach.*adjust the plan or finish the change directly/i);
	}
});

test("/herald mode reports without args, validates invalid args, and persists valid overrides", () => {
	const { policy, ctx, appended, notifications } = createHarness("auto");

	policy.handleMode("", ctx);
	assert.equal(policy.mode(), "auto");
	assert.equal(appended.length, 0);
	assert.equal(notifications.at(-1)?.level, "info");
	assert.match(notifications.at(-1)?.message ?? "", /Herald mode: auto/);

	policy.handleMode("bogus", ctx);
	assert.equal(policy.mode(), "auto");
	assert.equal(notifications.at(-1)?.level, "warning");

	policy.handleMode("lead extra", ctx);
	assert.equal(policy.mode(), "auto");
	assert.equal(notifications.at(-1)?.level, "warning");

	policy.handleMode("LEAD", ctx);
	assert.equal(policy.mode(), "lead");
	assert.deepEqual(appended, [{ customType: HERALD_POLICY_ENTRY_TYPE, data: { mode: "lead" } }]);
	assert.match(notifications.at(-1)?.message ?? "", /set to lead/);
});

test("registerPolicy restores branch-scoped overrides on session_start and session_tree", async () => {
	const { policy, emit, setBranch } = createHarness("auto");
	setBranch([
		{ type: "message" },
		{ type: "custom", customType: HERALD_POLICY_ENTRY_TYPE, data: { mode: "lead" } },
		{ type: "custom", customType: "other:entry", data: { mode: "auto" } },
		{ type: "custom", customType: HERALD_POLICY_ENTRY_TYPE, data: { mode: "solo" } },
		{ type: "custom", customType: HERALD_POLICY_ENTRY_TYPE, data: { mode: "invalid" } },
	]);
	await emit("session_start", { reason: "resume" });
	assert.equal(policy.mode(), "solo");

	setBranch([{ type: "custom", customType: HERALD_POLICY_ENTRY_TYPE, data: { mode: "lead" } }]);
	await emit("session_tree", { newLeafId: "leaf-1" });
	assert.equal(policy.mode(), "lead");

	setBranch([{ type: "message" }]);
	await emit("session_tree", { newLeafId: "leaf-root" });
	assert.equal(policy.mode(), "auto");
});

test("fresh-only roles appear in tool descriptions and all policy modes", async () => {
	const standard = profileGuidance({ reviewer: { description: "Review" }, implementer: { description: "Fix" } });
	assert.match(standard.descriptions, /reviewer: Review/);
	assert.equal(standard.resumeRule, "");
	const custom = profileGuidance({
		reviewer: { description: "Review", allowResume: true },
		audit: { description: "Inspect", allowResume: false },
	});
	assert.match(custom.descriptions, /audit \[no resume\]: Inspect/);
	assert.doesNotMatch(custom.resumeRule, /reviewer/);
	for (const mode of ["solo", "auto", "lead"] as const) {
		const { emit } = createHarness(mode, custom.resumeRule);
		const sections: Record<string, string> = {};
		await emit("before_agent_start", { systemPromptOptions: { sections, selectedTools: ["codemode"] } });
		assert.match(
			sections.herald_policy!,
			/Never resume these profiles: audit\. Start a fresh agent without resume instead\./,
		);
	}
});

test("idle solo hides direct declarations without editing Codemode's own prompt", async () => {
	const dir = await mkdtemp(join(tmpdir(), "herald-loadout-"));
	try {
		const config = join(dir, "config.json");
		await writeFile(config, JSON.stringify({ mode: "solo" }));
		let prepare!: (loadout: { declared: { name: string }[] }) => { hiddenDeclarations: string[] } | undefined;
		const pi = {
			events: createEventBus(),
			getActiveTools: () => ["codemode"],
			on() {},
			registerTool(tool: { name: string; prepareLoadout?: typeof prepare }) {
				if (tool.name === "herald" && tool.prepareLoadout) prepare = tool.prepareLoadout;
			},
			registerCommand() {},
		} as unknown as ExtensionAPI;
		await registerParent(pi, config, dir, async () => assert.fail("unexpected dispatch"));
		assert.deepEqual(prepare({ declared: [] })?.hiddenDeclarations, ["herald_manage", "herald_wait"]);
		assert.deepEqual(prepare({ declared: [{ name: "codemode" }] })?.hiddenDeclarations, [
			"herald_manage",
			"herald_wait",
			"herald",
		]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
