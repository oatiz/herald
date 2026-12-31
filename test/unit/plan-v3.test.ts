import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { isQuotaFailure, loadHeraldConfigSync, loadTrustedRootsSync } from "../../src/config.ts";
import {
	type BatchPlanContext,
	clampThinkingForModel,
	classifyModelFamily,
	parseQuotaResetMs,
	planBatch,
	QuotaCircuitBreaker,
	routeTaskModel,
} from "../../src/plan.ts";
import type { BatchEntry } from "../../src/types.ts";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
	const d = mkdtempSync(path.join(tmpdir(), prefix));
	tempDirs.push(d);
	return d;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function baseCtx(root: string, overrides: Partial<BatchPlanContext> = {}): BatchPlanContext {
	const agentDir = path.join(root, "agent");
	const projectA = path.join(root, "code", "project-a");
	const projectB = path.join(root, "code", "project-b");
	mkdirSync(path.join(agentDir, "herald"), { recursive: true });
	mkdirSync(projectA, { recursive: true });
	mkdirSync(projectB, { recursive: true });
	writeFileSync(path.join(agentDir, "trust.json"), JSON.stringify({ [path.join(root, "code")]: true }));
	const cfgPath = path.join(agentDir, "herald", "config.json");
	writeFileSync(
		cfgPath,
		JSON.stringify({
			mode: "auto",
			maxConcurrent: 5,
			legacyIgnoredField: { ok: true },
			modelPresets: {
				"neon-high": { model: "antigravity/gemini-4-neon", thinking: "high", fallback: ["astra-high"] },
				"astra-high": { model: "openai-codex/gpt-6.3-astra", thinking: "high" },
				"opus-medium": { model: "antigravity/claude-opus-5-5", thinking: "medium" },
			},
		}),
	);
	const config = loadHeraldConfigSync(cfgPath);
	const trustedRoots = loadTrustedRootsSync(agentDir, projectA, true);
	return {
		parentCwd: projectA,
		isParentTrusted: true,
		trustedRoots,
		isPlanning: false,
		config,
		parentModel: { provider: "antigravity", model: "gemini-4-carbon", thinking: "medium" },
		existingEntries: [],
		...overrides,
	};
}

describe("Pure atomic planBatch & model router (src/plan.ts)", () => {
	test("atomically rejects entire multi-task batch if any single task is invalid", () => {
		const root = makeTmp("herald-plan-");
		const ctx = baseCtx(root);
		const res = planBatch(
			{
				background: true,
				tasks: [
					{ name: "t1", mode: "write", task: "valid 1" },
					{ name: "t2", mode: "write", task: "valid 2" },
					{ name: "t3", mode: "read", checks: ["bun test"], task: "invalid checks on read" },
				],
			},
			ctx,
		);
		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.error.includes('mode "read" disables shell')).toBe(true);
		}
	});

	test("admits sibling trusted repo via trust.json and enforces mode: exec -> clone", () => {
		const root = makeTmp("herald-plan-trust-");
		const ctx = baseCtx(root);
		const siblingB = path.join(root, "code", "project-b");
		const res = planBatch(
			{
				tasks: [
					{
						name: "skeptic",
						mode: "exec",
						cwd: siblingB,
						checks: ["git status"],
						diversity: "cross-family",
						task: "Run adversarial repro in disposable clone",
					},
				],
			},
			ctx,
		);
		expect(res.ok).toBe(true);
		if (res.ok) {
			const run = res.runs[0]!;
			expect(run.mode).toBe("exec");
			expect(run.isolation).toBe("clone");
			expect(run.modelPlan.family).not.toBe(classifyModelFamily("antigravity", "gemini-4-carbon"));
		}
	});

	test("auto-promotes overlapping concurrent shared writers to clone while keeping disjoint scopes shared", () => {
		const root = makeTmp("herald-plan-collision-");
		const ctx = baseCtx(root);

		const disjoint = planBatch(
			{
				tasks: [
					{ name: "w1", mode: "write", scope: ["src/a"], task: "edit a" },
					{ name: "w2", mode: "write", scope: ["src/b"], task: "edit b" },
				],
			},
			ctx,
		);
		expect(disjoint.ok).toBe(true);
		if (disjoint.ok) {
			expect(disjoint.runs.map((r) => r.isolation)).toEqual(["shared", "shared"]);
		}

		const overlapping = planBatch(
			{
				tasks: [
					{ name: "w1", mode: "write", scope: ["src"], task: "edit src 1" },
					{ name: "w2", mode: "write", scope: ["src/sub"], task: "edit src 2" },
				],
			},
			ctx,
		);
		expect(overlapping.ok).toBe(true);
		if (overlapping.ok) {
			expect(overlapping.runs.map((r) => r.isolation)).toEqual(["clone", "clone"]);
		}
	});

	test("expands multi-model seats into isolated clone candidates and wires peers: true automatically", () => {
		const root = makeTmp("herald-plan-seats-");
		const ctx = baseCtx(root);
		const res = planBatch(
			{
				background: true,
				tasks: [
					{
						name: "arena-cache",
						mode: "write",
						seats: [{ preset: "astra-high" }, { preset: "opus-medium" }],
						peers: true,
						task: "Implement verified cache",
					},
				],
			},
			ctx,
		);
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.runs.length).toBe(2);
			expect(res.runs[0]!.name).toBe("arena-cache-1-astra-high");
			expect(res.runs[1]!.name).toBe("arena-cache-2-opus-medium");
			expect(res.runs[0]!.isolation).toBe("clone");
			expect(res.runs[1]!.isolation).toBe("clone");
			expect(res.runs[0]!.peers).toEqual(["arena-cache-2-opus-medium"]);
			expect(res.runs[1]!.peers).toEqual(["arena-cache-1-astra-high"]);
		}
	});

	test("archives settled same-name worker as name#1 by default, and resumes cleanly on explicit resume", () => {
		const root = makeTmp("herald-plan-resume-");
		const ctx = baseCtx(root);
		const priorEntry: BatchEntry = {
			runId: "11111111-1111-4111-8111-111111111111",
			batchId: "22222222-2222-4222-8222-222222222222",
			agentId: "33333333-3333-4333-8333-333333333333",
			name: "coder",
			task: "first turn",
			mode: "write",
			isolation: "shared",
			status: "completed",
			originCwd: ctx.parentCwd,
			workspaceDir: ctx.parentCwd,
			admittedAt: 1000,
			settledAt: 2000,
			modelPlan: {
				provider: "antigravity",
				model: "gemini-4-neon",
				thinking: "high",
				family: "google",
				fallbackUsed: false,
				diversityDegraded: false,
			},
			details: {
				status: "completed",
				task: "first turn",
				cwd: ctx.parentCwd,
				runId: "11111111-1111-4111-8111-111111111111",
				socket: "/tmp/hc.sock",
				attachCommand: "hc attach t1",
				captureCommand: "hc capture t1",
				killCommand: "hc kill t1",
				provider: "antigravity",
				model: "gemini-4-neon",
				thinking: "high",
				sessionFile: "/tmp/prior-session.jsonl",
			},
		};

		const freshSameName = planBatch(
			{ tasks: [{ name: "coder", mode: "write", task: "fresh clean task" }] },
			{ ...ctx, existingEntries: [priorEntry] },
		);
		expect(freshSameName.ok).toBe(true);
		if (freshSameName.ok) {
			expect(freshSameName.runs[0]!.agentId).not.toBe(priorEntry.agentId);
			expect(freshSameName.runs[0]!.archivedExistingAgent).toEqual({
				agentId: priorEntry.agentId,
				oldName: "coder",
				archivedName: "coder#1",
			});
		}

		// Explicit resume tolerates redundant cwd/name without throwing
		const resumed = planBatch(
			{ tasks: [{ resume: "coder", name: "coder", cwd: ctx.parentCwd, task: "follow up" }] },
			{ ...ctx, existingEntries: [priorEntry] },
		);
		expect(resumed.ok).toBe(true);
		if (resumed.ok) {
			expect(resumed.runs[0]!.isResume).toBe(true);
			expect(resumed.runs[0]!.agentId).toBe(priorEntry.agentId);
			expect(resumed.runs[0]!.priorSessionFile).toBe("/tmp/prior-session.jsonl");
		}
	});

	test("resolves bare model IDs, thinking clamps, and cross-family discovery against full availableModels catalog (not scoped enabledModels)", () => {
		const root = makeTmp("herald-plan-catalog-");
		const ctx = baseCtx(root);
		const fullCatalog = [
			{ provider: "antigravity", id: "gemini-4-carbon", reasoning: true },
			{ provider: "antigravity", id: "gemini-helium", reasoning: true },
			{
				provider: "deepseek",
				id: "deepseek-v4-pro",
				reasoning: true,
				thinkingLevelMap: { minimal: null, low: null, medium: null, high: "high", max: "max" } as const,
			},
			{ provider: "openai-codex", id: "gpt-6.3-astra", reasoning: true },
		];

		// 1. Bare model ID (`gemini-helium` or `gpt-6.3-astra`) resolves across full availableModels catalog
		const bareCrossProvider = routeTaskModel({
			model: "gpt-6.3-astra",
			config: ctx.config,
			parentModel: ctx.parentModel,
			availableModels: fullCatalog,
		});
		expect(bareCrossProvider.provider).toBe("openai-codex");
		expect(bareCrossProvider.model).toBe("gpt-6.3-astra");

		const bareSameProvider = routeTaskModel({
			model: "gemini-helium",
			config: ctx.config,
			parentModel: ctx.parentModel,
			availableModels: fullCatalog,
		});
		expect(bareSameProvider.provider).toBe("antigravity");
		expect(bareSameProvider.model).toBe("gemini-helium");

		// 2. Clamps unsupported thinking level (`medium: null` on deepseek-v4-pro -> `high`)
		const clamped = routeTaskModel({
			model: "deepseek/deepseek-v4-pro",
			thinking: "medium",
			config: ctx.config,
			parentModel: ctx.parentModel,
			availableModels: fullCatalog,
		});
		expect(clamped.thinking).toBe("high");

		// 3. Zero-preset cross-family discovery finds cross-family model directly from full availableModels catalog
		const zeroPresetCross = routeTaskModel({
			diversity: "cross-family",
			config: { ...ctx.config, modelPresets: {} },
			parentModel: ctx.parentModel,
			availableModels: fullCatalog,
		});
		expect(zeroPresetCross.family).not.toBe("google");
		expect(zeroPresetCross.diversityDegraded).toBe(false);

		// 4. Suggests available provider when wrong provider prefix is given
		expect(() =>
			routeTaskModel({
				model: "antigravity/gpt-6.3-astra",
				config: ctx.config,
				parentModel: ctx.parentModel,
				availableModels: fullCatalog,
			}),
		).toThrow(/Available under: openai-codex\/gpt-6\.3-astra/);
	});

	test("keeps standard Pi levels on sparse Neon maps and respects unsupported tiers", () => {
		const neon = {
			provider: "antigravity",
			id: "gemini-4-neon",
			reasoning: true,
			thinkingLevelMap: { off: null, minimal: null, xhigh: "xhigh" },
		};
		const ctx = baseCtx(makeTmp("herald-neon-"), { availableModels: [neon] });
		for (const thinking of ["low", "medium", "high", "xhigh"] as const) {
			const preset = `neon-${thinking}`;
			ctx.config.modelPresets[preset] = { model: "antigravity/gemini-4-neon", thinking };
			expect(routeTaskModel({ ...ctx, preset }).thinking).toBe(thinking);
			expect(routeTaskModel({ ...ctx, model: neon.id, thinking }).thinking).toBe(thinking);
		}
		expect(clampThinkingForModel("off", neon)).toBe("low");
		expect(clampThinkingForModel("max", neon)).toBe("xhigh");
		expect(clampThinkingForModel("xhigh", { ...neon, thinkingLevelMap: {} })).toBe("high");
		expect(clampThinkingForModel("high", { ...neon, reasoning: false })).toBe("off");
		expect(clampThinkingForModel("xhigh")).toBe("xhigh");
		const inherited = routeTaskModel({
			...ctx,
			parentModel: { provider: neon.provider, model: neon.id, thinking: "max" },
			model: "inherit",
			diversity: "cross-family",
		});
		expect(inherited).toMatchObject({ model: neon.id, thinking: "xhigh", requested: { thinking: "max" } });
	});

	test("resume preserves the selected preset unless a new selection is requested", () => {
		const ctx = baseCtx(makeTmp("herald-resume-thinking-"));
		const first = planBatch({ tasks: [{ name: "worker", task: "first", preset: "neon-high" }] }, ctx);
		if (!first.ok) throw new Error(first.error);
		ctx.existingEntries = [{ ...first.runs[0]!, status: "completed", workspaceDir: ctx.parentCwd, admittedAt: 1 }];
		for (const preset of ["opus-medium", undefined]) {
			const next = planBatch({ tasks: [{ resume: "worker", task: "continue", preset }] }, ctx);
			if (!next.ok) throw new Error(next.error);
			expect(next.runs[0]!.modelPlan).toMatchObject({
				presetUsed: preset ?? "neon-high",
				thinking: preset ? "medium" : "high",
			});
		}
	});

	test("honors absolute provider reset times and never returns an exhausted preset chain", () => {
		const root = makeTmp("herald-reset-");
		const ctx = baseCtx(root);
		const nowMs = Date.UTC(2026, 11, 31);
		const breaker = new QuotaCircuitBreaker(path.join(root, "cooldowns.json"));
		const until = nowMs + 150 * 60_000;
		const error = `Antigravity quota exhausted for gemini-4-neon. Resets at ${new Date(until).toISOString()}.`;
		expect(isQuotaFailure(error)).toBe(true);
		expect(isQuotaFailure("Error opening quota settings")).toBe(false);
		expect(parseQuotaResetMs(error, until + 1)).toBe(0);
		breaker.recordQuotaFailure("antigravity", "gemini-4-neon", error, nowMs);
		expect(breaker.isCoolingDown("antigravity", "gemini-4-neon", until - 1)).toBe(true);
		expect(breaker.isCoolingDown("antigravity", "gemini-4-neon", until)).toBe(false);
		breaker.recordQuotaFailure("openai-codex", "gpt-6.3-astra", "429", nowMs);
		ctx.config.modelPresets["astra-high"]!.fallback = ["neon-high"];
		expect(() => routeTaskModel({ ...ctx, preset: "neon-high", breaker, nowMs })).toThrow(/cooling down/i);
	});

	test("retry continues the original chain after a cold primary, including duplicate aliases", () => {
		const root = makeTmp("herald-retry-chain-");
		const ctx = baseCtx(root);
		ctx.config.modelPresets["neon-high"]!.fallback = ["astra-high", "astra-copy", "opus-medium"];
		ctx.config.modelPresets["astra-copy"] = { ...ctx.config.modelPresets["astra-high"]! };
		const breaker = new QuotaCircuitBreaker(path.join(root, "cooldowns.json"));
		breaker.recordQuotaFailure("antigravity", "gemini-4-neon", "429", 1000);
		const initial = routeTaskModel({ ...ctx, preset: "neon-high", breaker, nowMs: 1000 });
		expect(initial.presetUsed).toBe("astra-high");
		// Even if the cooldown file goes missing, do not repeat or rewind the failed attempt.
		const next = routeTaskModel({ ...ctx, preset: "neon-high", retryAfter: initial });
		expect(next).toMatchObject({ presetUsed: "opus-medium", thinking: "medium", fallbackUsed: true });
		expect(next.requested).toEqual(initial.requested);
	});

	test("blocks non-read tasks during Plan Mode and fails over presets on quota cooldown", () => {
		const root = makeTmp("herald-plan-quota-");
		const ctx = baseCtx(root, { isPlanning: true });
		const blocked = planBatch({ tasks: [{ mode: "exec", task: "run tests" }] }, ctx);
		expect(blocked.ok).toBe(false);

		const allowedRead = planBatch({ tasks: [{ mode: "read", task: "inspect code" }] }, ctx);
		expect(allowedRead.ok).toBe(true);

		expect(parseQuotaResetMs("Quota exhausted. Resets in 1h30m.")).toBe(90 * 60_000);
		const breaker = new QuotaCircuitBreaker(path.join(root, "cooldowns.json"));
		breaker.recordQuotaFailure("antigravity", "gemini-4-neon", "429 Resets in 30m", 10_000);
		const routed = routeTaskModel({
			preset: "neon-high",
			config: ctx.config,
			parentModel: ctx.parentModel,
			breaker,
			nowMs: 20_000,
		});
		expect(routed.provider).toBe("openai-codex");
		expect(routed.model).toBe("gpt-6.3-astra");
		expect(routed.fallbackUsed).toBe(true);
	});
});
