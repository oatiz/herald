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

test("mode selection replaces only the policy section and keeps herald directly visible without solo codemode hint", async () => {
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
			assert.equal(prompt.includes('api("herald"'), false);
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
		assert.match(prompt, /lack parent history.*authority: read, artifact.*verify.*write/i);
		assert.match(prompt, /Steer running workers, reply\/deny blocked prompts, or resume eligible workers/i);
		assert.match(
			prompt,
			/independent read\/verify reviews.*Read and artifact authorities disable shell and write tools/i,
		);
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
		assert.deepEqual(prepare({ declared: [] })?.hiddenDeclarations, ["herald_ctl", "herald_space"]);
		assert.deepEqual(prepare({ declared: [{ name: "codemode" }] })?.hiddenDeclarations, ["herald_ctl", "herald_space"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
