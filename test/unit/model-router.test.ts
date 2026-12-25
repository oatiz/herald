import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelPresets } from "../../src/config.ts";
import {
	type CatalogModel,
	canAutoRetryOnQuota,
	classifyModelFamily,
	DEFAULT_QUOTA_COOLDOWN_MS,
	defaultQuotaCooldownsPath,
	parseQuotaResetMs,
	QuotaCircuitBreaker,
	routePanelModels,
	routeTaskModel,
} from "../../src/model-router.ts";
import type { ModelChoice } from "../../src/types.ts";

const tempDirs: string[] = [];
afterEach(async () => {
	for (const dir of tempDirs.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
});

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeModel(provider: string, id: string, overrides: Partial<CatalogModel> = {}): CatalogModel {
	return {
		provider,
		id,
		api: "openai-responses",
		reasoning: true,
		cost: { input: 5, output: 15 },
		contextWindow: 200_000,
		authenticated: true,
		...overrides,
	};
}

test("parseQuotaResetMs parses compound, single-unit, and phrase durations with 15m default fallback", () => {
	assert.equal(
		parseQuotaResetMs("⚠ Third-party quota reached. Please switch to Gemini models. Resets in 9h31m51s."),
		(9 * 3600 + 31 * 60 + 51) * 1_000,
	);
	assert.equal(parseQuotaResetMs("Resets in 45m"), 45 * 60_000);
	assert.equal(parseQuotaResetMs("Rate limit exceeded, try again in 30s."), 30_000);
	assert.equal(parseQuotaResetMs("Please retry after 2 hours 15 minutes"), 135 * 60_000);
	assert.equal(parseQuotaResetMs("Resets in 1d 2h"), (24 + 2) * 3_600_000);
	assert.equal(parseQuotaResetMs("RESOURCE_EXHAUSTED without reset hint"), DEFAULT_QUOTA_COOLDOWN_MS);
	assert.equal(parseQuotaResetMs(undefined), DEFAULT_QUOTA_COOLDOWN_MS);
});

test("QuotaCircuitBreaker persists atomically at mode 0o600, shares across processes, prunes, and recovers from corruption", async () => {
	const agentDir = await makeTempDir("herald-quota-");
	const cooldownPath = defaultQuotaCooldownsPath(agentDir);
	const processA = new QuotaCircuitBreaker({ agentDir });
	const processB = new QuotaCircuitBreaker(cooldownPath);

	const t0 = 1_700_000_000_000;
	assert.equal(processA.isCoolingDown("antigravity", "claude-opus-5-5", t0), false);

	const entry = processA.recordQuotaFailure(
		"antigravity",
		"claude-opus-5-5",
		"Third-party quota reached. Resets in 45m",
		t0,
	);
	assert.equal(entry.untilMs, t0 + 45 * 60_000);

	// File permissions are 0o600 and no leftover temp files exist
	const fileInfo = await stat(cooldownPath);
	assert.equal(fileInfo.mode & 0o777, 0o600);
	const dirFiles = await readdir(join(agentDir, "herald"));
	assert.deepEqual(dirFiles, ["quota-cooldowns.json"]);

	// Separate process B observes cooldown immediately
	assert.equal(processB.isCoolingDown("antigravity", "claude-opus-5-5", t0 + 1_000), true);

	// Process B records another model without clobbering process A's entry
	processB.recordQuotaFailure("openai-codex", "gpt-6.3-astra", "try again in 30s", t0 + 1_000);
	assert.equal(processA.isCoolingDown("antigravity", "claude-opus-5-5", t0 + 2_000), true);
	assert.equal(processA.isCoolingDown("openai-codex", "gpt-6.3-astra", t0 + 2_000), true);
	assert.equal(processA.listCooldowns(t0 + 2_000).length, 2);

	// After 35s, gpt expires while claude remains active
	assert.equal(processA.isCoolingDown("openai-codex", "gpt-6.3-astra", t0 + 35_000), false);
	assert.equal(processA.pruneExpired(t0 + 35_000), 1);
	assert.equal(processB.listCooldowns(t0 + 35_000).length, 1);

	// Corrupt file recovers gracefully without throwing
	await writeFile(cooldownPath, "{not-valid-json");
	const processC = new QuotaCircuitBreaker(cooldownPath);
	assert.equal(processC.isCoolingDown("antigravity", "claude-opus-5-5", t0 + 40_000), false);
	assert.deepEqual(processC.listCooldowns(t0 + 40_000), []);
});

test("canAutoRetryOnQuota allows retry ONLY for fresh, exit-confirmed, zero-tool-call, first-attempt failures", () => {
	assert.equal(canAutoRetryOnQuota({ isFresh: true, exitConfirmed: true, startedToolCalls: 0, retryCount: 0 }), true);
	assert.equal(canAutoRetryOnQuota({ isFresh: false, exitConfirmed: true, startedToolCalls: 0, retryCount: 0 }), false);
	assert.equal(canAutoRetryOnQuota({ isFresh: true, exitConfirmed: false, startedToolCalls: 0, retryCount: 0 }), false);
	assert.equal(canAutoRetryOnQuota({ isFresh: true, exitConfirmed: true, startedToolCalls: 1, retryCount: 0 }), false);
	assert.equal(canAutoRetryOnQuota({ isFresh: true, exitConfirmed: true, startedToolCalls: 0, retryCount: 1 }), false);
});

test("classifyModelFamily normalizes provider prefixes into canonical vendor families", () => {
	// Same family across distinct providers (prevents fake cross-family diversity)
	assert.equal(classifyModelFamily("antigravity/gemini-4-neon"), "gemini");
	assert.equal(classifyModelFamily("google-ai-ultra/gemini-4-neon"), "gemini");
	assert.equal(classifyModelFamily("google/gemini-2.5-pro"), "gemini");

	assert.equal(classifyModelFamily("antigravity/claude-opus-5-5"), "claude");
	assert.equal(classifyModelFamily("anthropic/claude-sonnet-4"), "claude");

	assert.equal(classifyModelFamily("openai-codex/gpt-6.3-astra"), "gpt");
	assert.equal(classifyModelFamily("openai/gpt-5.4"), "gpt");
	assert.equal(classifyModelFamily("openai/o3-mini"), "gpt");

	assert.equal(classifyModelFamily("alibaba/qwen3-coder"), "qwen");
	assert.equal(classifyModelFamily("deepseek/deepseek-r1"), "deepseek");
	assert.equal(classifyModelFamily("xai/grok-4"), "grok");
	assert.equal(classifyModelFamily("acme/nova-pro"), "nova");
});

test("routeTaskModel enforces request > agentDef > parentModel precedence and cross-family diversity", async () => {
	const agentDir = await makeTempDir("herald-route-");
	const breaker = new QuotaCircuitBreaker({ agentDir });
	const now = 1_700_000_000_000;

	const parentModel: ModelChoice = {
		provider: "antigravity",
		model: "claude-opus-5-5",
		thinking: "medium",
	};

	const catalogModels: CatalogModel[] = [
		makeModel("antigravity", "claude-opus-5-5", { cost: { input: 15, output: 75 } }),
		makeModel("openai-codex", "gpt-6.3-astra", { cost: { input: 10, output: 30 } }),
		makeModel("antigravity", "gemini-4-neon", { cost: { input: 4, output: 12 } }),
		makeModel("antigravity", "claude-haiku-4-5", { cost: { input: 1, output: 3 } }),
	];

	// Default coder (inherit) stays on parentModel
	const coderPlan = routeTaskModel({
		agentDef: { name: "coder", tier: "deep", diversity: "inherit" },
		parentModel,
		catalogModels,
		breaker,
		nowMs: now,
	});
	assert.equal(coderPlan.provider, "antigravity");
	assert.equal(coderPlan.model, "claude-opus-5-5");
	assert.equal(coderPlan.diversityDegraded, false);
	assert.equal(coderPlan.fallbackUsed, false);

	// Reviewer (cross-family) picks non-claude model
	const reviewPlan = routeTaskModel({
		agentDef: { name: "reviewer", tier: "deep", diversity: "cross-family" },
		parentModel,
		catalogModels,
		breaker,
		nowMs: now,
	});
	assert.notEqual(reviewPlan.family, "claude");
	assert.equal(reviewPlan.diversityDegraded, false);
	assert.equal(reviewPlan.fallbackUsed, false);

	// Explicit request overrides agentDef
	const explicitOverride = routeTaskModel({
		request: { model: "antigravity/gemini-4-neon", thinking: "xhigh" },
		agentDef: { name: "coder", model: "openai-codex/gpt-6.3-astra", thinking: "low" },
		parentModel,
		catalogModels,
		breaker,
		nowMs: now,
	});
	assert.equal(explicitOverride.provider, "antigravity");
	assert.equal(explicitOverride.model, "gemini-4-neon");
	assert.equal(explicitOverride.thinking, "xhigh");
	assert.equal(explicitOverride.sources.model, "argument");

	// Single-family catalog across two providers (antigravity/gemini-4-neon + google-ai-ultra/gemini-4-neon)
	// MUST recognize same canonical family and mark diversityDegraded: true!
	const geminiParent: ModelChoice = {
		provider: "antigravity",
		model: "gemini-4-neon",
		thinking: "high",
	};
	const geminiOnlyCatalog = [makeModel("antigravity", "gemini-4-neon"), makeModel("google-ai-ultra", "gemini-4-neon")];
	const degradedReview = routeTaskModel({
		agentDef: { name: "reviewer", tier: "deep", diversity: "cross-family" },
		parentModel: geminiParent,
		catalogModels: geminiOnlyCatalog,
		breaker,
		nowMs: now,
	});
	assert.equal(degradedReview.family, "gemini");
	assert.equal(degradedReview.diversityDegraded, true);
});

test("routeTaskModel walks preset fallback chain on cooldown, skipping unauthenticated and virtual models", async () => {
	const agentDir = await makeTempDir("herald-fallback-");
	const breaker = new QuotaCircuitBreaker({ agentDir });
	const now = 1_700_000_000_000;

	const modelPresets: ModelPresets = {
		opus: {
			model: "antigravity/claude-opus-5-5",
			thinking: "high",
			fallback: ["unauth-gpt", "virtual-router", "astra", "google-ai-ultra/gemini-4-neon"],
		},
		"unauth-gpt": {
			model: "openai/gpt-5.4",
			thinking: "high",
		},
		"virtual-router": {
			model: "antigravity/auto-virtual",
			thinking: "medium",
		},
		astra: {
			model: "openai-codex/gpt-6.3-astra",
			thinking: "high",
			fallback: "opus", // cyclic fallback reference must not infinite-loop
		},
	};

	const catalogModels: CatalogModel[] = [
		makeModel("antigravity", "claude-opus-5-5"),
		makeModel("openai", "gpt-5.4", { authenticated: false }),
		makeModel("antigravity", "auto-virtual", { api: "pi-virtual" }),
		makeModel("openai-codex", "gpt-6.3-astra"),
		makeModel("google-ai-ultra", "gemini-4-neon"),
	];

	const parentModel: ModelChoice = { provider: "antigravity", model: "claude-opus-5-5", thinking: "medium" };

	// Record cooldown on primary opus
	breaker.recordQuotaFailure("antigravity", "claude-opus-5-5", "Resets in 2h", now);

	// Skips unauth-gpt (unauthenticated) and virtual-router (pi-virtual), lands on astra
	const firstFallback = routeTaskModel({
		request: { preset: "opus" },
		config: { modelPresets },
		parentModel,
		catalogModels,
		breaker,
		nowMs: now + 1_000,
	});
	assert.equal(firstFallback.provider, "openai-codex");
	assert.equal(firstFallback.model, "gpt-6.3-astra");
	assert.equal(firstFallback.thinking, "high");
	assert.equal(firstFallback.fallbackUsed, true);
	assert.equal(firstFallback.presetUsed, "astra");

	// Now astra also hits quota -> falls through to google-ai-ultra/gemini-4-neon without looping on cycle
	breaker.recordQuotaFailure("openai-codex", "gpt-6.3-astra", "Resets in 1h", now + 1_000);
	const secondFallback = routeTaskModel({
		request: { preset: "opus" },
		config: { modelPresets },
		parentModel,
		catalogModels,
		breaker,
		nowMs: now + 2_000,
	});
	assert.equal(secondFallback.provider, "google-ai-ultra");
	assert.equal(secondFallback.model, "gemini-4-neon");
	assert.equal(secondFallback.fallbackUsed, true);
});

test("routeTaskModel blocks cross-provider resume fallback unless allowCrossProviderResume is enabled", async () => {
	const agentDir = await makeTempDir("herald-resume-");
	const breaker = new QuotaCircuitBreaker({ agentDir });
	const now = 1_700_000_000_000;

	const parentModel: ModelChoice = { provider: "antigravity", model: "claude-opus-5-5", thinking: "high" };
	const catalogModels: CatalogModel[] = [
		makeModel("antigravity", "claude-opus-5-5"),
		makeModel("antigravity", "gemini-4-neon"),
		makeModel("antigravity", "virtual-proxy", { api: "pi-virtual" }),
		makeModel("openai-codex", "gpt-6.3-astra"),
	];

	breaker.recordQuotaFailure("antigravity", "claude-opus-5-5", "Resets in 1h", now);

	// Only cross-provider fallback configured -> resume MUST throw
	assert.throws(
		() =>
			routeTaskModel({
				request: { preset: "opus" },
				config: {
					modelPresets: {
						opus: {
							model: "antigravity/claude-opus-5-5",
							thinking: "high",
							fallback: ["openai-codex/gpt-6.3-astra", "antigravity/virtual-proxy"],
						},
					},
					allowCrossProviderResume: false,
				},
				parentModel,
				catalogModels,
				breaker,
				isResumeOrFork: true,
				priorProvider: "antigravity",
				nowMs: now + 500,
			}),
		/no same-provider non-virtual fallback/,
	);

	// Same-provider non-virtual fallback IS allowed on resume
	const sameProviderResume = routeTaskModel({
		request: { preset: "opus" },
		config: {
			modelPresets: {
				opus: {
					model: "antigravity/claude-opus-5-5",
					thinking: "high",
					fallback: ["openai-codex/gpt-6.3-astra", "antigravity/virtual-proxy", "antigravity/gemini-4-neon"],
				},
			},
			allowCrossProviderResume: false,
		},
		parentModel,
		catalogModels,
		breaker,
		isResumeOrFork: true,
		priorProvider: "antigravity",
		nowMs: now + 500,
	});
	assert.equal(sameProviderResume.provider, "antigravity");
	assert.equal(sameProviderResume.model, "gemini-4-neon");
	assert.equal(sameProviderResume.fallbackUsed, true);

	// Explicit allowCrossProviderResume: true unlocks cross-provider fallback
	const crossProviderAllowed = routeTaskModel({
		request: { preset: "opus" },
		config: {
			modelPresets: {
				opus: {
					model: "antigravity/claude-opus-5-5",
					thinking: "high",
					fallback: ["openai-codex/gpt-6.3-astra"],
				},
			},
			allowCrossProviderResume: true,
		},
		parentModel,
		catalogModels,
		breaker,
		isResumeOrFork: true,
		priorProvider: "antigravity",
		nowMs: now + 500,
	});
	assert.equal(crossProviderAllowed.provider, "openai-codex");
	assert.equal(crossProviderAllowed.model, "gpt-6.3-astra");
	assert.equal(crossProviderAllowed.fallbackUsed, true);
});

test("routePanelModels maximizes distinct families across 2..6 seats and marks diversityDegraded on cooldown or single-family catalog", async () => {
	const agentDir = await makeTempDir("herald-panel-");
	const breaker = new QuotaCircuitBreaker({ agentDir });
	const now = 1_700_000_000_000;
	const parentModel: ModelChoice = { provider: "antigravity", model: "claude-opus-5-5", thinking: "high" };

	const multiFamilyCatalog: CatalogModel[] = [
		makeModel("antigravity", "claude-opus-5-5", { cost: { input: 15, output: 75 } }),
		makeModel("openai-codex", "gpt-6.3-astra", { cost: { input: 10, output: 30 } }),
		makeModel("antigravity", "gemini-4-neon", { cost: { input: 4, output: 12 } }),
		makeModel("google-ai-ultra", "gemini-4-neon", { cost: { input: 4, output: 12 } }),
	];

	// Invalid seat bounds rejected
	assert.throws(
		() => routePanelModels({ seats: 1, parentModel, catalogModels: multiFamilyCatalog }),
		/between 2 and 6/,
	);
	assert.throws(
		() => routePanelModels({ seats: 7, parentModel, catalogModels: multiFamilyCatalog }),
		/between 2 and 6/,
	);

	// 3 seats across 3 canonical families -> 3 distinct families, zero degradation
	const threeSeats = routePanelModels({
		seats: 3,
		parentModel,
		catalogModels: multiFamilyCatalog,
		breaker,
		nowMs: now,
	});
	assert.equal(threeSeats.length, 3);
	assert.equal(new Set(threeSeats.map((s) => s.family)).size, 3);
	assert.equal(
		threeSeats.every((s) => s.diversityDegraded === false),
		true,
	);

	// Cooldown knocks out gpt family -> 3rd seat forced onto duplicate family with diversityDegraded: true & fallbackUsed: true
	breaker.recordQuotaFailure("openai-codex", "gpt-6.3-astra", "Resets in 1h", now);
	const degradedPanel = routePanelModels({
		seats: 3,
		parentModel,
		catalogModels: multiFamilyCatalog,
		breaker,
		nowMs: now + 1_000,
	});
	assert.equal(degradedPanel.length, 3);
	assert.equal(new Set(degradedPanel.map((s) => s.family)).size, 2);
	assert.equal(degradedPanel[0]?.diversityDegraded, false);
	assert.equal(degradedPanel[1]?.diversityDegraded, false);
	assert.equal(degradedPanel[2]?.diversityDegraded, true);
	assert.equal(degradedPanel[2]?.fallbackUsed, true);

	// Single-family catalog across two Gemini providers -> 2nd seat MUST be marked diversityDegraded: true
	const singleFamilyPanel = routePanelModels({
		seats: 2,
		parentModel: { provider: "antigravity", model: "gemini-4-neon", thinking: "high" },
		catalogModels: [makeModel("antigravity", "gemini-4-neon"), makeModel("google-ai-ultra", "gemini-4-neon")],
		nowMs: now,
	});
	assert.equal(singleFamilyPanel.length, 2);
	assert.equal(singleFamilyPanel[0]?.family, "gemini");
	assert.equal(singleFamilyPanel[0]?.diversityDegraded, false);
	assert.equal(singleFamilyPanel[1]?.family, "gemini");
	assert.equal(singleFamilyPanel[1]?.diversityDegraded, true);
});
