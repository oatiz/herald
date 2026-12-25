import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { AgentDefinition } from "./agent-catalog.ts";
import { type HeraldConfig, type ModelPresetEntry, THINKING_LEVELS } from "./config.ts";
import { isPlainRecord } from "./io.ts";
import type {
	CapabilityTier,
	DiversityPolicy,
	HeraldConfigSource,
	ModelChoice,
	ModelPlan,
	ModelRequest,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Constants & types
// ---------------------------------------------------------------------------

export const DEFAULT_QUOTA_COOLDOWN_MS = 15 * 60_000;
const MAX_QUOTA_COOLDOWN_MS = 7 * 24 * 60 * 60_000;

export interface QuotaCooldownEntry {
	provider: string;
	model: string;
	untilMs: number;
	recordedAtMs: number;
	reason?: string;
}

interface QuotaCooldownStore {
	version: 1;
	entries: Record<string, QuotaCooldownEntry>;
}

export interface QuotaRetryContext {
	isFresh: boolean;
	exitConfirmed: boolean;
	startedToolCalls: number;
	retryCount: number;
}

export interface CatalogModel {
	provider: string;
	id: string;
	api?: string;
	reasoning?: boolean;
	cost?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
	contextWindow?: number;
	maxTokens?: number;
	authenticated?: boolean;
	supportedThinkingLevels?: readonly ModelThinkingLevel[];
}

export interface RouteTaskModelInput {
	request?: ModelRequest;
	agentDef?: Pick<AgentDefinition, "name" | "preset" | "model" | "thinking" | "tier" | "diversity">;
	config?: Pick<HeraldConfig, "modelPresets" | "allowCrossProviderResume">;
	parentModel: ModelChoice;
	catalogModels?: readonly CatalogModel[];
	breaker?: QuotaCircuitBreaker;
	isResumeOrFork?: boolean;
	priorProvider?: string;
	nowMs?: number;
}

export interface RoutedModelPlan extends ModelPlan {
	family: string;
	fallbackUsed: boolean;
	diversityDegraded: boolean;
	presetUsed?: string;
	reason?: string;
}

export interface PanelSeatSpec {
	id?: string;
	request?: ModelRequest;
	agentDef?: RouteTaskModelInput["agentDef"];
}

export interface RoutePanelModelsInput {
	seats: number | readonly PanelSeatSpec[];
	config?: Pick<HeraldConfig, "modelPresets" | "allowCrossProviderResume">;
	parentModel: ModelChoice;
	catalogModels?: readonly CatalogModel[];
	breaker?: QuotaCircuitBreaker;
	tier?: CapabilityTier;
	nowMs?: number;
}

export interface RoutedPanelSeat extends RoutedModelPlan {
	seatIndex: number;
	seatId?: string;
}

// ---------------------------------------------------------------------------
// Quota reset parser & auto-retry guard
// ---------------------------------------------------------------------------

const QUOTA_PHRASE_RE =
	/(?:resets?\s+in|try\s+again\s+in|retry\s+(?:after|in)|available\s+in|wait(?:\s+for)?)\s+((?:[0-9]+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?:\s*,?\s*|\s+and\s+)?)+)/i;
const DURATION_PART_RE = /(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/gi;

function parseDurationExpression(expr: string): number {
	let totalMs = 0;
	DURATION_PART_RE.lastIndex = 0;
	for (let match = DURATION_PART_RE.exec(expr); match !== null; match = DURATION_PART_RE.exec(expr)) {
		const amount = Number.parseInt(match[1] ?? "0", 10);
		if (!Number.isFinite(amount) || amount <= 0) continue;
		const unit = (match[2] ?? "").toLowerCase();
		if (unit.startsWith("d")) totalMs += amount * 86_400_000;
		else if (unit.startsWith("h")) totalMs += amount * 3_600_000;
		else if (unit.startsWith("m")) totalMs += amount * 60_000;
		else if (unit.startsWith("s")) totalMs += amount * 1_000;
	}
	return totalMs;
}

/**
 * Parses quota reset durations like "Resets in 9h31m51s", "Resets in 45m", or "try again in 30s".
 * Falls back to DEFAULT_QUOTA_COOLDOWN_MS (15 minutes) when absent or unparseable.
 */
export function parseQuotaResetMs(text?: string, _nowMs?: number): number {
	if (!text || text.trim().length === 0) return DEFAULT_QUOTA_COOLDOWN_MS;
	const phraseMatch = QUOTA_PHRASE_RE.exec(text);
	const parsed = phraseMatch?.[1] ? parseDurationExpression(phraseMatch[1]) : 0;
	if (parsed <= 0) return DEFAULT_QUOTA_COOLDOWN_MS;
	return Math.min(parsed, MAX_QUOTA_COOLDOWN_MS);
}

/**
 * Auto-retry after a quota failure is permitted ONLY when the task is fresh, process exit is
 * confirmed, zero tool calls started, and no prior retry has been attempted.
 */
export function canAutoRetryOnQuota(ctx: QuotaRetryContext): boolean {
	return ctx.isFresh === true && ctx.exitConfirmed === true && ctx.startedToolCalls === 0 && ctx.retryCount === 0;
}

// ---------------------------------------------------------------------------
// Cross-process persistent QuotaCircuitBreaker
// ---------------------------------------------------------------------------

export function defaultQuotaCooldownsPath(agentDir: string): string {
	return join(agentDir, "herald", "quota-cooldowns.json");
}

function modelKey(provider: string, model: string): string {
	return `${provider}/${model}`;
}

function isValidCooldownEntry(value: unknown): value is QuotaCooldownEntry {
	if (!isPlainRecord(value)) return false;
	return (
		typeof value.provider === "string" &&
		value.provider.length > 0 &&
		typeof value.model === "string" &&
		value.model.length > 0 &&
		typeof value.untilMs === "number" &&
		Number.isFinite(value.untilMs) &&
		typeof value.recordedAtMs === "number" &&
		Number.isFinite(value.recordedAtMs) &&
		(value.reason === undefined || typeof value.reason === "string")
	);
}

let tempWriteSeq = 0;

export class QuotaCircuitBreaker {
	readonly filePath: string;
	private entries = new Map<string, QuotaCooldownEntry>();
	private cachedStat?: { ino: number; mtimeMs: number; size: number };

	constructor(target: string | { agentDir?: string; filePath?: string }) {
		if (typeof target === "string") {
			this.filePath = target;
		} else if (target.filePath) {
			this.filePath = target.filePath;
		} else if (target.agentDir) {
			this.filePath = defaultQuotaCooldownsPath(target.agentDir);
		} else {
			throw new Error("QuotaCircuitBreaker requires either filePath or agentDir.");
		}
	}

	private readDiskEntries(): Map<string, QuotaCooldownEntry> {
		let info: ReturnType<typeof statSync>;
		try {
			info = statSync(this.filePath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				this.entries = new Map();
				this.cachedStat = undefined;
				return this.entries;
			}
			return new Map();
		}

		if (
			this.cachedStat &&
			this.cachedStat.ino === info.ino &&
			this.cachedStat.mtimeMs === info.mtimeMs &&
			this.cachedStat.size === info.size
		) {
			return this.entries;
		}

		const loaded = new Map<string, QuotaCooldownEntry>();
		try {
			const raw = readFileSync(this.filePath, "utf8");
			const parsed: unknown = JSON.parse(raw);
			if (isPlainRecord(parsed) && parsed.version === 1 && isPlainRecord(parsed.entries)) {
				for (const [key, entry] of Object.entries(parsed.entries)) {
					if (isValidCooldownEntry(entry)) {
						loaded.set(key, entry);
					}
				}
			}
		} catch {
			// Gracefully recover from corrupt or truncated files by treating store as empty.
		}

		this.entries = loaded;
		this.cachedStat = { ino: info.ino, mtimeMs: info.mtimeMs, size: info.size };
		return this.entries;
	}

	private withFileLock<T>(fn: () => T): T {
		mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
		const lockPath = `${this.filePath}.lock`;
		let acquired = false;
		const deadline = Date.now() + 2_000;
		const waitBuf = new Int32Array(new SharedArrayBuffer(4));
		while (!acquired) {
			try {
				const fd = openSync(lockPath, "wx", 0o600);
				try {
					writeFileSync(fd, `${process.pid}\n`, "utf8");
				} finally {
					closeSync(fd);
				}
				acquired = true;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException)?.code;
				if (code !== "EEXIST") break;
				try {
					const st = statSync(lockPath);
					if (Date.now() - st.mtimeMs > 5_000) {
						unlinkSync(lockPath);
						continue;
					}
				} catch {
					continue;
				}
				if (Date.now() >= deadline) break;
				Atomics.wait(waitBuf, 0, 0, 10);
			}
		}
		try {
			return fn();
		} finally {
			if (acquired) {
				try {
					unlinkSync(lockPath);
				} catch {
					// Ignore lock cleanup failure.
				}
			}
		}
	}

	private writeDiskEntries(
		nextEntries: Map<string, QuotaCooldownEntry>,
		options?: { mergeLatest?: boolean; nowMs?: number },
	): Map<string, QuotaCooldownEntry> {
		return this.withFileLock(() => {
			let finalEntries = nextEntries;
			if (options?.mergeLatest) {
				this.cachedStat = undefined;
				const disk = this.readDiskEntries();
				const combined = new Map<string, QuotaCooldownEntry>();
				const nowMs = options.nowMs;
				for (const [k, existing] of disk) {
					if (nowMs !== undefined && existing.untilMs <= nowMs) continue;
					combined.set(k, existing);
				}
				for (const [k, incoming] of nextEntries) {
					if (nowMs !== undefined && incoming.untilMs <= nowMs) continue;
					const prior = combined.get(k);
					if (!prior || incoming.untilMs >= prior.untilMs) {
						combined.set(k, {
							...incoming,
							untilMs: prior ? Math.max(prior.untilMs, incoming.untilMs) : incoming.untilMs,
						});
					} else {
						combined.set(k, {
							...prior,
							untilMs: Math.max(prior.untilMs, incoming.untilMs),
						});
					}
				}
				finalEntries = combined;
			}

			const record: Record<string, QuotaCooldownEntry> = Object.create(null);
			for (const key of [...finalEntries.keys()].sort()) {
				const entry = finalEntries.get(key);
				if (entry) record[key] = entry;
			}
			const payload: QuotaCooldownStore = { version: 1, entries: { ...record } };
			const serialized = `${JSON.stringify(payload, null, 2)}\n`;

			mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
			const tempPath = `${this.filePath}.${process.pid}.${++tempWriteSeq}.tmp`;
			let renamed = false;
			try {
				writeFileSync(tempPath, serialized, { encoding: "utf8", mode: 0o600 });
				renameSync(tempPath, this.filePath);
				renamed = true;
			} finally {
				if (!renamed) {
					try {
						unlinkSync(tempPath);
					} catch {
						// Ignore temp cleanup failure.
					}
				}
			}

			this.entries = finalEntries;
			try {
				const info = statSync(this.filePath);
				this.cachedStat = { ino: info.ino, mtimeMs: info.mtimeMs, size: info.size };
			} catch {
				this.cachedStat = undefined;
			}
			return finalEntries;
		});
	}

	recordQuotaFailure(provider: string, model: string, message?: string, nowMs = Date.now()): QuotaCooldownEntry {
		const ttlMs = parseQuotaResetMs(message, nowMs);
		const untilMs = nowMs + ttlMs;
		const key = modelKey(provider, model);

		const incoming = new Map<string, QuotaCooldownEntry>();
		const entry: QuotaCooldownEntry = {
			provider,
			model,
			untilMs,
			recordedAtMs: nowMs,
			...(message !== undefined && message.trim().length > 0 ? { reason: message.trim() } : {}),
		};
		incoming.set(key, entry);
		const written = this.writeDiskEntries(incoming, { mergeLatest: true, nowMs });
		return written.get(key) ?? entry;
	}

	getCooldown(provider: string, model: string, nowMs = Date.now()): QuotaCooldownEntry | undefined {
		const current = this.readDiskEntries();
		const entry = current.get(modelKey(provider, model));
		if (!entry || entry.untilMs <= nowMs) return undefined;
		return entry;
	}

	isCoolingDown(provider: string, model: string, nowMs = Date.now()): boolean {
		return this.getCooldown(provider, model, nowMs) !== undefined;
	}

	listCooldowns(nowMs = Date.now()): QuotaCooldownEntry[] {
		const current = this.readDiskEntries();
		const active: QuotaCooldownEntry[] = [];
		for (const entry of current.values()) {
			if (entry.untilMs > nowMs) active.push(entry);
		}
		return active.sort((a, b) => a.untilMs - b.untilMs || a.provider.localeCompare(b.provider));
	}

	pruneExpired(nowMs = Date.now()): number {
		this.cachedStat = undefined;
		const current = new Map(this.readDiskEntries());
		let removed = 0;
		for (const [key, entry] of current) {
			if (entry.untilMs <= nowMs) {
				current.delete(key);
				removed++;
			}
		}
		if (removed > 0) {
			this.writeDiskEntries(current);
		}
		return removed;
	}

	clear(provider: string, model: string): boolean {
		this.cachedStat = undefined;
		const current = new Map(this.readDiskEntries());
		const deleted = current.delete(modelKey(provider, model));
		if (deleted) this.writeDiskEntries(current);
		return deleted;
	}

	canAutoRetryOnQuota(ctx: QuotaRetryContext): boolean {
		return canAutoRetryOnQuota(ctx);
	}
}

// ---------------------------------------------------------------------------
// Canonical model family classification
// ---------------------------------------------------------------------------

const OPENAI_O_SERIES_RE = /^o[1-9](?:$|[-._])/;

/**
 * Normalizes a model ID (with or without a provider prefix) into its canonical vendor family
 * so two providers serving the same family (e.g. antigravity/gemini-4-neon and
 * google-ai-ultra/gemini-4-neon) are recognized as the same family.
 */
export function classifyModelFamily(modelId: string): string {
	const trimmed = modelId.trim().toLowerCase();
	if (!trimmed) return "unknown";

	const lastSlash = trimmed.lastIndexOf("/");
	const bare = lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed;
	const withoutVendorDot =
		bare.includes(".") && /^[a-z]+\./.test(bare) && !/^\d/.test(bare) ? bare.replace(/^[a-z]+\./, "") : bare;

	if (bare.includes("gemini")) return "gemini";
	if (bare.includes("claude") || bare.includes("anthropic")) return "claude";
	if (
		bare.startsWith("gpt") ||
		bare.includes("gpt-") ||
		bare.includes("chatgpt") ||
		bare.includes("codex") ||
		OPENAI_O_SERIES_RE.test(bare) ||
		OPENAI_O_SERIES_RE.test(withoutVendorDot)
	) {
		return "gpt";
	}
	if (bare.includes("qwen") || bare.includes("qwq")) return "qwen";
	if (bare.includes("deepseek")) return "deepseek";
	if (bare.includes("grok")) return "grok";
	if (bare.includes("llama")) return "llama";
	if (bare.includes("mistral") || bare.includes("mixtral") || bare.includes("codestral")) return "mistral";
	if (bare.includes("kimi") || bare.includes("moonshot")) return "kimi";
	if (bare.includes("glm")) return "glm";

	const dashIdx = bare.indexOf("-");
	if (dashIdx > 0) return bare.slice(0, dashIdx);
	const sepIdx = bare.search(/[_.]/);
	if (sepIdx > 0) return bare.slice(0, sepIdx);
	return bare || "unknown";
}

// ---------------------------------------------------------------------------
// Candidate scoring & routing helpers
// ---------------------------------------------------------------------------

function splitModelSpec(spec: string): { provider: string; model: string } | undefined {
	const slashIndex = spec.indexOf("/");
	if (slashIndex <= 0 || slashIndex >= spec.length - 1) return undefined;
	return { provider: spec.slice(0, slashIndex), model: spec.slice(slashIndex + 1) };
}

function defaultThinkingForTier(tier: CapabilityTier | undefined, fallback: ModelThinkingLevel): ModelThinkingLevel {
	if (tier === "deep") return "high";
	if (tier === "balanced") return "medium";
	if (tier === "fast") return "low";
	return fallback;
}

function clampThinking(desired: ModelThinkingLevel, catalogEntry?: CatalogModel): ModelThinkingLevel {
	if (!catalogEntry) return desired;
	const supported =
		catalogEntry.supportedThinkingLevels ?? (catalogEntry.reasoning === false ? (["off"] as const) : THINKING_LEVELS);
	if (supported.includes(desired)) return desired;
	if (supported.length === 0) return "off";

	const firstSupported = supported[0];
	if (!firstSupported) return "off";
	const desiredIdx = THINKING_LEVELS.indexOf(desired);
	let best = firstSupported;
	let bestDist = Number.POSITIVE_INFINITY;
	for (const level of supported) {
		const dist = Math.abs(THINKING_LEVELS.indexOf(level) - desiredIdx);
		if (dist < bestDist) {
			bestDist = dist;
			best = level;
		}
	}
	return best;
}

function isCatalogAuthenticated(
	provider: string,
	model: string,
	catalogIndex: ReadonlyMap<string, CatalogModel>,
	hasCatalog: boolean,
): { ok: boolean; entry?: CatalogModel } {
	const entry = catalogIndex.get(modelKey(provider, model));
	if (entry) {
		if (entry.api === "pi-virtual" || entry.authenticated === false) {
			return { ok: false, entry };
		}
		return { ok: true, entry };
	}
	// If a catalog was explicitly provided, require fallback candidates to exist in it.
	return { ok: !hasCatalog, entry: undefined };
}

function isFastModelId(id: string): boolean {
	return /(?:^|[-._])(?:flash|haiku|mini|nano|lite|fast|small|instant|turbo)(?:$|[-._])/i.test(id);
}

function isFlagshipModelId(id: string): boolean {
	return /(?:^|[-._])(?:opus|pro|astra|neon|fable|max|ultra|r1|o3|o1|sonnet|gpt-6|gpt-5)(?:$|[-._])/i.test(id);
}

function scoreModelForTier(
	provider: string,
	model: string,
	tier: CapabilityTier,
	catalogEntry?: CatalogModel,
	fromPreset?: boolean,
): number {
	const lower = model.toLowerCase();
	let score = 0;

	if (fromPreset) score += 25;
	const fast = isFastModelId(lower);
	const flagship = isFlagshipModelId(lower);
	const reasoning = catalogEntry?.reasoning !== false;
	const outputCost = catalogEntry?.cost?.output ?? 0;
	const contextBonus = Math.min(10, Math.floor((catalogEntry?.contextWindow ?? 0) / 100_000));

	if (tier === "deep") {
		if (reasoning) score += 40;
		if (flagship) score += 35;
		if (/(?:opus|astra|neon|fable|r1|o3|max|ultra)/i.test(lower)) score += 20;
		if (fast) score -= 45;
		score += Math.min(20, outputCost * 1.5);
		score += contextBonus;
	} else if (tier === "fast") {
		if (fast) score += 60;
		if (/(?:opus|ultra|fable|o1)/i.test(lower)) score -= 25;
		if (outputCost > 0) score += Math.max(0, 20 - outputCost * 2);
		score += Math.min(5, contextBonus);
	} else {
		// balanced
		if (/(?:sonnet|pro|balanced|plus|gpt-4o|gpt-5|neon)/i.test(lower)) score += 35;
		if (reasoning) score += 20;
		if (fast) score -= 10;
		if (/(?:opus|ultra)/i.test(lower)) score += 10;
		score += contextBonus;
	}

	// Deterministic tiny tie-breaker on provider/model so ordering is reproducible.
	score -= provider.length * 0.0001;
	return score;
}

interface CandidateChoice {
	provider: string;
	model: string;
	thinking: ModelThinkingLevel;
	source: HeraldConfigSource;
	presetName?: string;
	catalogEntry?: CatalogModel;
	family: string;
}

function normalizeFallbackList(fallback: ModelPresetEntry["fallback"]): string[] {
	if (fallback === undefined) return [];
	return typeof fallback === "string" ? [fallback] : [...fallback];
}

function expandPresetFallbackChain(
	startPresetName: string | undefined,
	presets: Record<string, ModelPresetEntry> | undefined,
	defaultThinking: ModelThinkingLevel,
	catalogIndex: ReadonlyMap<string, CatalogModel>,
): CandidateChoice[] {
	if (!startPresetName || !presets || !Object.hasOwn(presets, startPresetName)) return [];
	const results: CandidateChoice[] = [];
	const startPreset = presets[startPresetName];
	if (!startPreset) return [];
	const visitedPresets = new Set<string>([startPresetName]);
	const seenModels = new Set<string>();
	const queue = normalizeFallbackList(startPreset.fallback);

	while (queue.length > 0) {
		const ref = queue.shift();
		if (ref === undefined) break;
		if (Object.hasOwn(presets, ref)) {
			if (visitedPresets.has(ref)) continue;
			visitedPresets.add(ref);
			const preset = presets[ref];
			if (!preset) continue;
			const parsed = splitModelSpec(preset.model);
			if (parsed) {
				const key = modelKey(parsed.provider, parsed.model);
				if (!seenModels.has(key)) {
					seenModels.add(key);
					const entry = catalogIndex.get(key);
					results.push({
						provider: parsed.provider,
						model: parsed.model,
						thinking: clampThinking(preset.thinking, entry),
						source: "preset",
						presetName: ref,
						catalogEntry: entry,
						family: classifyModelFamily(parsed.model),
					});
				}
			}
			for (const nested of normalizeFallbackList(preset.fallback)) {
				queue.push(nested);
			}
			continue;
		}

		const parsed = splitModelSpec(ref);
		if (parsed) {
			const key = modelKey(parsed.provider, parsed.model);
			if (!seenModels.has(key)) {
				seenModels.add(key);
				const entry = catalogIndex.get(key);
				results.push({
					provider: parsed.provider,
					model: parsed.model,
					thinking: clampThinking(defaultThinking, entry),
					source: "preset",
					catalogEntry: entry,
					family: classifyModelFamily(parsed.model),
				});
			}
		}
	}

	return results;
}

function collectPoolCandidates(
	presets: Record<string, ModelPresetEntry> | undefined,
	catalogModels: readonly CatalogModel[] | undefined,
	tier: CapabilityTier,
	fallbackThinking: ModelThinkingLevel,
	catalogIndex: ReadonlyMap<string, CatalogModel>,
	hasCatalog: boolean,
): CandidateChoice[] {
	const byModel = new Map<string, { candidate: CandidateChoice; score: number }>();

	if (presets) {
		for (const [presetName, preset] of Object.entries(presets)) {
			const parsed = splitModelSpec(preset.model);
			if (!parsed) continue;
			const auth = isCatalogAuthenticated(parsed.provider, parsed.model, catalogIndex, hasCatalog);
			if (!auth.ok) continue;
			const key = modelKey(parsed.provider, parsed.model);
			const tierBoost = presetName === tier ? 40 : 0;
			const score = scoreModelForTier(parsed.provider, parsed.model, tier, auth.entry, true) + tierBoost;
			const existing = byModel.get(key);
			if (!existing || score > existing.score) {
				byModel.set(key, {
					score,
					candidate: {
						provider: parsed.provider,
						model: parsed.model,
						thinking: clampThinking(preset.thinking, auth.entry),
						source: "preset",
						presetName,
						catalogEntry: auth.entry,
						family: classifyModelFamily(parsed.model),
					},
				});
			}
		}
	}

	if (catalogModels) {
		for (const entry of catalogModels) {
			if (!entry.provider || !entry.id) continue;
			if (entry.api === "pi-virtual" || entry.authenticated === false) continue;
			const key = modelKey(entry.provider, entry.id);
			const desiredThinking = clampThinking(defaultThinkingForTier(tier, fallbackThinking), entry);
			const score = scoreModelForTier(entry.provider, entry.id, tier, entry, false);
			const existing = byModel.get(key);
			if (!existing || score > existing.score) {
				byModel.set(key, {
					score,
					candidate: {
						provider: entry.provider,
						model: entry.id,
						thinking: desiredThinking,
						source: "baseline",
						catalogEntry: entry,
						family: classifyModelFamily(entry.id),
					},
				});
			}
		}
	}

	return [...byModel.values()]
		.sort((a, b) => b.score - a.score || a.candidate.model.localeCompare(b.candidate.model))
		.map((item) => item.candidate);
}

function buildPlan(
	choice: { provider: string; model: string; thinking: ModelThinkingLevel },
	sources: ModelPlan["sources"],
	extras: { fallbackUsed: boolean; diversityDegraded: boolean; presetUsed?: string; reason?: string },
): RoutedModelPlan {
	return {
		provider: choice.provider,
		model: choice.model,
		thinking: choice.thinking,
		sources,
		family: classifyModelFamily(choice.model),
		fallbackUsed: extras.fallbackUsed,
		diversityDegraded: extras.diversityDegraded,
		...(extras.presetUsed ? { presetUsed: extras.presetUsed } : {}),
		...(extras.reason ? { reason: extras.reason } : {}),
	};
}

// ---------------------------------------------------------------------------
// Task model routing
// ---------------------------------------------------------------------------

/**
 * Routes a single task to a concrete (provider, model, thinking) plan honoring:
 * - Precedence: request (preset/model/tier/diversity) > agentDef > parentModel
 * - Canonical family diversity ("cross-family" with explicit diversityDegraded fallback)
 * - Persistent QuotaCircuitBreaker cooldown avoidance & preset fallback chain traversal
 * - Strict cross-provider resume/fork protection unless config.allowCrossProviderResume === true
 */
export function routeTaskModel(input: RouteTaskModelInput): RoutedModelPlan {
	const {
		request,
		agentDef,
		config,
		parentModel,
		catalogModels,
		breaker,
		isResumeOrFork = false,
		priorProvider,
		nowMs = Date.now(),
	} = input;

	const presets = config?.modelPresets;
	const allowCrossProviderResume = config?.allowCrossProviderResume === true;
	const lockedProvider = priorProvider ?? parentModel.provider;
	const parentFamily = classifyModelFamily(parentModel.model);

	const hasCatalog = Array.isArray(catalogModels) && catalogModels.length > 0;
	const catalogIndex = new Map<string, CatalogModel>();
	if (catalogModels) {
		for (const item of catalogModels) {
			catalogIndex.set(modelKey(item.provider, item.id), item);
		}
	}

	// Validate request preset exclusivity
	if (
		request?.preset !== undefined &&
		(request.model !== undefined || request.provider !== undefined || request.thinking !== undefined)
	) {
		throw new Error("A preset supplies both model and thinking. Do not combine it with manual model fields.");
	}

	const effectiveTier: CapabilityTier | undefined = request?.tier ?? agentDef?.tier;
	const effectiveDiversity: DiversityPolicy = request?.diversity ?? agentDef?.diversity ?? "inherit";

	const isHealthy = (provider: string, model: string): boolean => !breaker?.isCoolingDown(provider, model, nowMs);
	const isVirtual = (provider: string, model: string): boolean =>
		catalogIndex.get(modelKey(provider, model))?.api === "pi-virtual";

	// Helper to validate resume/fork safety
	const assertResumeAllowed = (provider: string, model: string): void => {
		if (!isResumeOrFork) return;
		if (isVirtual(provider, model)) {
			throw new Error(
				`Refusing resume/fork onto virtual model ${provider}/${model} to prevent leaking session history.`,
			);
		}
		if (!allowCrossProviderResume && provider !== lockedProvider) {
			throw new Error(
				`Refusing cross-provider resume/fork from "${lockedProvider}" to "${provider}". Start a fresh task or enable allowCrossProviderResume.`,
			);
		}
	};

	// Step 1: Check for explicit preset or model specification (request > agentDef)
	let explicitPrimary:
		| {
				provider: string;
				model: string;
				thinking: ModelThinkingLevel;
				sources: ModelPlan["sources"];
				presetName?: string;
				pinnedByRequest: boolean;
		  }
		| undefined;

	if (request?.preset !== undefined) {
		const preset = presets && Object.hasOwn(presets, request.preset) ? presets[request.preset] : undefined;
		if (!preset) {
			throw new Error(`Unknown Herald model preset: ${request.preset}.`);
		}
		const parsed = splitModelSpec(preset.model);
		if (!parsed) throw new Error(`Invalid model in preset "${request.preset}": ${preset.model}`);
		explicitPrimary = {
			provider: parsed.provider,
			model: parsed.model,
			thinking: clampThinking(preset.thinking, catalogIndex.get(modelKey(parsed.provider, parsed.model))),
			sources: { provider: "preset", model: "preset", thinking: "preset" },
			presetName: request.preset,
			pinnedByRequest: true,
		};
	} else if (request?.model !== undefined || request?.provider !== undefined) {
		const reqModel = request.model?.trim();
		const reqProvider = request.provider?.trim();
		if (reqModel === "" || reqProvider === "") {
			throw new Error("Model and provider must not be empty.");
		}
		if (reqModel === "inherit") {
			if (reqProvider) throw new Error('Cannot combine provider override with model: "inherit".');
			const thinking = request.thinking ?? parentModel.thinking;
			explicitPrimary = {
				provider: parentModel.provider,
				model: parentModel.model,
				thinking: clampThinking(thinking, catalogIndex.get(modelKey(parentModel.provider, parentModel.model))),
				sources: {
					provider: "parent",
					model: "parent",
					thinking: request.thinking ? "argument" : "parent",
				},
				pinnedByRequest: true,
			};
		} else {
			const split = reqModel ? splitModelSpec(reqModel) : undefined;
			const provider = reqProvider ?? split?.provider ?? parentModel.provider;
			const model = split
				? reqProvider && reqProvider !== split.provider
					? (reqModel ?? split.model)
					: split.model
				: (reqModel ?? parentModel.model);
			const thinking = request.thinking ?? agentDef?.thinking ?? parentModel.thinking;
			explicitPrimary = {
				provider,
				model,
				thinking: clampThinking(thinking, catalogIndex.get(modelKey(provider, model))),
				sources: {
					provider: reqProvider || split ? "argument" : "parent",
					model: reqModel ? "argument" : "parent",
					thinking: request.thinking ? "argument" : agentDef?.thinking ? "profile" : "parent",
				},
				pinnedByRequest: true,
			};
		}
	} else if (agentDef?.preset !== undefined) {
		const preset = presets && Object.hasOwn(presets, agentDef.preset) ? presets[agentDef.preset] : undefined;
		if (!preset) {
			throw new Error(`Unknown Herald model preset "${agentDef.preset}" referenced by agent "${agentDef.name}".`);
		}
		const parsed = splitModelSpec(preset.model);
		if (!parsed) throw new Error(`Invalid model in preset "${agentDef.preset}": ${preset.model}`);
		const thinking = request?.thinking ?? preset.thinking;
		explicitPrimary = {
			provider: parsed.provider,
			model: parsed.model,
			thinking: clampThinking(thinking, catalogIndex.get(modelKey(parsed.provider, parsed.model))),
			sources: {
				provider: "preset",
				model: "preset",
				thinking: request?.thinking ? "argument" : "preset",
			},
			presetName: agentDef.preset,
			pinnedByRequest: false,
		};
	} else if (agentDef?.model !== undefined) {
		const parsed = splitModelSpec(agentDef.model);
		if (!parsed) throw new Error(`Invalid model on agent "${agentDef.name}": ${agentDef.model}`);
		const thinking = request?.thinking ?? agentDef.thinking ?? parentModel.thinking;
		explicitPrimary = {
			provider: parsed.provider,
			model: parsed.model,
			thinking: clampThinking(thinking, catalogIndex.get(modelKey(parsed.provider, parsed.model))),
			sources: {
				provider: "profile",
				model: "profile",
				thinking: request?.thinking ? "argument" : agentDef.thinking ? "profile" : "parent",
			},
			pinnedByRequest: false,
		};
	} else if (
		effectiveDiversity === "inherit" &&
		effectiveTier !== undefined &&
		presets &&
		Object.hasOwn(presets, effectiveTier)
	) {
		const preset = presets[effectiveTier];
		const parsed = preset ? splitModelSpec(preset.model) : undefined;
		if (preset && parsed) {
			const thinking = request?.thinking ?? preset.thinking;
			explicitPrimary = {
				provider: parsed.provider,
				model: parsed.model,
				thinking: clampThinking(thinking, catalogIndex.get(modelKey(parsed.provider, parsed.model))),
				sources: {
					provider: "preset",
					model: "preset",
					thinking: request?.thinking ? "argument" : "preset",
				},
				presetName: effectiveTier,
				pinnedByRequest: false,
			};
		}
	}

	// Find any matching preset for explicitPrimary so we can walk its fallback chain if cooling down.
	if (explicitPrimary) {
		const primarySpec = `${explicitPrimary.provider}/${explicitPrimary.model}`;
		const presetName =
			explicitPrimary.presetName ??
			(presets ? Object.entries(presets).find(([, entry]) => entry.model === primarySpec)?.[0] : undefined);

		const primaryHealthy = isHealthy(explicitPrimary.provider, explicitPrimary.model);
		if (primaryHealthy) {
			assertResumeAllowed(explicitPrimary.provider, explicitPrimary.model);
			const degraded =
				effectiveDiversity === "cross-family" && classifyModelFamily(explicitPrimary.model) === parentFamily;
			return buildPlan(explicitPrimary, explicitPrimary.sources, {
				fallbackUsed: false,
				diversityDegraded: degraded,
				presetUsed: explicitPrimary.presetName,
			});
		}

		// Primary is cooling down: walk fallback chain!
		const fallbacks = expandPresetFallbackChain(presetName, presets, explicitPrimary.thinking, catalogIndex);

		const eligibleFallbacks = fallbacks.filter((candidate) => {
			if (!isHealthy(candidate.provider, candidate.model)) return false;
			if (isVirtual(candidate.provider, candidate.model)) return false;
			const auth = isCatalogAuthenticated(candidate.provider, candidate.model, catalogIndex, hasCatalog);
			if (!auth.ok) return false;
			if (isResumeOrFork && !allowCrossProviderResume && candidate.provider !== lockedProvider) {
				return false;
			}
			return true;
		});

		const firstEligibleFallback = eligibleFallbacks[0];
		if (firstEligibleFallback) {
			// If cross-family diversity is requested, prefer a cross-family fallback first.
			const picked =
				effectiveDiversity === "cross-family"
					? (eligibleFallbacks.find((c) => c.family !== parentFamily) ?? firstEligibleFallback)
					: firstEligibleFallback;
			const degraded = effectiveDiversity === "cross-family" && picked.family === parentFamily;
			const thinking = request?.thinking ? clampThinking(request.thinking, picked.catalogEntry) : picked.thinking;
			return buildPlan(
				{ provider: picked.provider, model: picked.model, thinking },
				{
					provider: picked.source,
					model: picked.source,
					thinking: request?.thinking ? "argument" : picked.source,
				},
				{
					fallbackUsed: true,
					diversityDegraded: degraded,
					presetUsed: picked.presetName,
					reason: `${explicitPrimary.provider}/${explicitPrimary.model} is cooling down; fell back to ${picked.provider}/${picked.model}.`,
				},
			);
		}

		if (isResumeOrFork && !allowCrossProviderResume) {
			throw new Error(
				`${explicitPrimary.provider}/${explicitPrimary.model} is cooling down and no same-provider non-virtual fallback exists for "${lockedProvider}". Start a fresh task or enable allowCrossProviderResume.`,
			);
		}

		throw new Error(
			`${explicitPrimary.provider}/${explicitPrimary.model} is cooling down and no healthy authenticated fallback model is available.`,
		);
	}

	// Step 2: Zero-config tier & diversity synthesis (no explicit preset/model pinned)
	const tier: CapabilityTier = effectiveTier ?? "balanced";
	const pool = collectPoolCandidates(presets, catalogModels, tier, parentModel.thinking, catalogIndex, hasCatalog);

	if (isResumeOrFork) {
		const resumeThinking = request?.thinking ?? agentDef?.thinking ?? parentModel.thinking;
		const resumePrimary = {
			provider: parentModel.provider,
			model: parentModel.model,
			thinking: clampThinking(resumeThinking, catalogIndex.get(modelKey(parentModel.provider, parentModel.model))),
		};
		if (isHealthy(resumePrimary.provider, resumePrimary.model)) {
			assertResumeAllowed(resumePrimary.provider, resumePrimary.model);
			return buildPlan(
				resumePrimary,
				{
					provider: "parent",
					model: "parent",
					thinking: request?.thinking ? "argument" : agentDef?.thinking ? "profile" : "parent",
				},
				{
					fallbackUsed: false,
					diversityDegraded: effectiveDiversity === "cross-family",
				},
			);
		}

		const sameProviderAlternative = pool.find(
			(candidate) =>
				isHealthy(candidate.provider, candidate.model) &&
				!isVirtual(candidate.provider, candidate.model) &&
				(allowCrossProviderResume || candidate.provider === lockedProvider),
		);
		if (sameProviderAlternative) {
			const thinking = request?.thinking
				? clampThinking(request.thinking, sameProviderAlternative.catalogEntry)
				: sameProviderAlternative.thinking;
			return buildPlan(
				{ provider: sameProviderAlternative.provider, model: sameProviderAlternative.model, thinking },
				{
					provider: sameProviderAlternative.source,
					model: sameProviderAlternative.source,
					thinking: request?.thinking ? "argument" : sameProviderAlternative.source,
				},
				{
					fallbackUsed: true,
					diversityDegraded: effectiveDiversity === "cross-family" && sameProviderAlternative.family === parentFamily,
					presetUsed: sameProviderAlternative.presetName,
				},
			);
		}

		throw new Error(
			`${resumePrimary.provider}/${resumePrimary.model} is cooling down and cross-provider resume is disabled for "${lockedProvider}".`,
		);
	}

	// Cross-family routing
	if (effectiveDiversity === "cross-family") {
		const allCrossFamily = pool.filter((candidate) => candidate.family !== parentFamily);
		const healthyCrossFamily = allCrossFamily.filter((candidate) => isHealthy(candidate.provider, candidate.model));
		const hadCoolingCrossFamily = allCrossFamily.length > healthyCrossFamily.length;

		const pickedCross = healthyCrossFamily[0];
		if (pickedCross) {
			const picked = pickedCross;
			const topCrossWasCooling = allCrossFamily[0] !== undefined && allCrossFamily[0] !== picked;
			const thinking = request?.thinking
				? clampThinking(request.thinking, picked.catalogEntry)
				: agentDef?.thinking
					? clampThinking(agentDef.thinking, picked.catalogEntry)
					: picked.thinking;
			return buildPlan(
				{ provider: picked.provider, model: picked.model, thinking },
				{
					provider: picked.source,
					model: picked.source,
					thinking: request?.thinking ? "argument" : agentDef?.thinking ? "profile" : picked.source,
				},
				{
					fallbackUsed: topCrossWasCooling,
					diversityDegraded: false,
					presetUsed: picked.presetName,
				},
			);
		}

		// No healthy cross-family candidate exists: degrade cleanly to the best healthy model.
		const healthySameFamily = pool.filter((candidate) => isHealthy(candidate.provider, candidate.model));
		const pickedSame = healthySameFamily[0];
		if (pickedSame) {
			const picked = pickedSame;
			const thinking = request?.thinking
				? clampThinking(request.thinking, picked.catalogEntry)
				: agentDef?.thinking
					? clampThinking(agentDef.thinking, picked.catalogEntry)
					: picked.thinking;
			return buildPlan(
				{ provider: picked.provider, model: picked.model, thinking },
				{
					provider: picked.source,
					model: picked.source,
					thinking: request?.thinking ? "argument" : agentDef?.thinking ? "profile" : picked.source,
				},
				{
					fallbackUsed: hadCoolingCrossFamily,
					diversityDegraded: true,
					presetUsed: picked.presetName,
					reason: hadCoolingCrossFamily
						? "All cross-family models are cooling down; degraded to same-family model."
						: `Only "${parentFamily}" family models are available; degraded cross-family diversity.`,
				},
			);
		}

		if (isHealthy(parentModel.provider, parentModel.model)) {
			const thinking = request?.thinking ?? agentDef?.thinking ?? parentModel.thinking;
			return buildPlan(
				{ provider: parentModel.provider, model: parentModel.model, thinking },
				{
					provider: "parent",
					model: "parent",
					thinking: request?.thinking ? "argument" : agentDef?.thinking ? "profile" : "parent",
				},
				{
					fallbackUsed: hadCoolingCrossFamily,
					diversityDegraded: true,
					reason: `No healthy cross-family model available; fell back to parent (${parentFamily}).`,
				},
			);
		}

		throw new Error("All candidate models including parent are cooling down.");
	}

	// diversity === "inherit"
	if (effectiveTier === "fast" && pool.length > 0) {
		const healthyFast = pool.find(
			(candidate) =>
				isHealthy(candidate.provider, candidate.model) &&
				isFastModelId(candidate.model) &&
				(candidate.family === parentFamily || candidate.provider === parentModel.provider),
		);
		if (healthyFast) {
			const thinking = request?.thinking
				? clampThinking(request.thinking, healthyFast.catalogEntry)
				: agentDef?.thinking
					? clampThinking(agentDef.thinking, healthyFast.catalogEntry)
					: healthyFast.thinking;
			return buildPlan(
				{ provider: healthyFast.provider, model: healthyFast.model, thinking },
				{
					provider: healthyFast.source,
					model: healthyFast.source,
					thinking: request?.thinking ? "argument" : agentDef?.thinking ? "profile" : healthyFast.source,
				},
				{
					fallbackUsed: false,
					diversityDegraded: false,
					presetUsed: healthyFast.presetName,
				},
			);
		}
	}

	// Inherit parent model if healthy
	if (isHealthy(parentModel.provider, parentModel.model)) {
		const thinking = request?.thinking ?? agentDef?.thinking ?? parentModel.thinking;
		const entry = catalogIndex.get(modelKey(parentModel.provider, parentModel.model));
		return buildPlan(
			{
				provider: parentModel.provider,
				model: parentModel.model,
				thinking: clampThinking(thinking, entry),
			},
			{
				provider: "parent",
				model: "parent",
				thinking: request?.thinking ? "argument" : agentDef?.thinking ? "profile" : "parent",
			},
			{
				fallbackUsed: false,
				diversityDegraded: false,
			},
		);
	}

	// Parent model itself is cooling down: check if parent matches a preset with fallback, else pick healthiest pool model
	const parentPreset = presets
		? Object.entries(presets).find(([, entry]) => entry.model === `${parentModel.provider}/${parentModel.model}`)?.[0]
		: undefined;
	if (parentPreset) {
		const fallbacks = expandPresetFallbackChain(parentPreset, presets, parentModel.thinking, catalogIndex).filter(
			(candidate) =>
				isHealthy(candidate.provider, candidate.model) &&
				isCatalogAuthenticated(candidate.provider, candidate.model, catalogIndex, hasCatalog).ok,
		);
		const pickedFallback = fallbacks[0];
		if (pickedFallback) {
			const picked = pickedFallback;
			return buildPlan(
				{ provider: picked.provider, model: picked.model, thinking: request?.thinking ?? picked.thinking },
				{ provider: picked.source, model: picked.source, thinking: request?.thinking ? "argument" : picked.source },
				{ fallbackUsed: true, diversityDegraded: false, presetUsed: picked.presetName },
			);
		}
	}

	const healthyPool = pool.find((candidate) => isHealthy(candidate.provider, candidate.model));
	if (healthyPool) {
		const thinking = request?.thinking
			? clampThinking(request.thinking, healthyPool.catalogEntry)
			: healthyPool.thinking;
		return buildPlan(
			{ provider: healthyPool.provider, model: healthyPool.model, thinking },
			{
				provider: healthyPool.source,
				model: healthyPool.source,
				thinking: request?.thinking ? "argument" : healthyPool.source,
			},
			{ fallbackUsed: true, diversityDegraded: false, presetUsed: healthyPool.presetName },
		);
	}

	throw new Error(
		`Parent model ${parentModel.provider}/${parentModel.model} is cooling down and no healthy fallback is available.`,
	);
}

// ---------------------------------------------------------------------------
// Multi-seat panel model routing (2..6 seats, maximizing distinct families)
// ---------------------------------------------------------------------------

/**
 * Assigns models to 2..6 panel seats while maximizing distinct canonical model families
 * across seats. Any seat forced onto a duplicate family due to cooldown or a single-family
 * catalog is explicitly marked with `diversityDegraded: true`.
 */
export function routePanelModels(input: RoutePanelModelsInput): RoutedPanelSeat[] {
	const { seats, config, parentModel, catalogModels, breaker, tier = "deep", nowMs = Date.now() } = input;

	const seatSpecs: readonly PanelSeatSpec[] =
		typeof seats === "number" ? Array.from({ length: seats }, (_, idx) => ({ id: `seat-${idx + 1}` })) : seats;

	if (!Number.isInteger(seatSpecs.length) || seatSpecs.length < 2 || seatSpecs.length > 6) {
		throw new Error(`Panel requires between 2 and 6 seats (received ${seatSpecs.length}).`);
	}

	const hasCatalog = Array.isArray(catalogModels) && catalogModels.length > 0;
	const catalogIndex = new Map<string, CatalogModel>();
	if (catalogModels) {
		for (const item of catalogModels) {
			catalogIndex.set(modelKey(item.provider, item.id), item);
		}
	}

	const isHealthy = (provider: string, model: string): boolean => !breaker?.isCoolingDown(provider, model, nowMs);

	const pool = collectPoolCandidates(
		config?.modelPresets,
		catalogModels,
		tier,
		parentModel.thinking,
		catalogIndex,
		hasCatalog,
	);

	// Ensure parentModel is included as a candidate if healthy and not already in pool.
	const parentKey = modelKey(parentModel.provider, parentModel.model);
	if (!pool.some((c) => modelKey(c.provider, c.model) === parentKey)) {
		const entry = catalogIndex.get(parentKey);
		if (!entry || (entry.api !== "pi-virtual" && entry.authenticated !== false)) {
			pool.push({
				provider: parentModel.provider,
				model: parentModel.model,
				thinking: clampThinking(parentModel.thinking, entry),
				source: "parent",
				catalogEntry: entry,
				family: classifyModelFamily(parentModel.model),
			});
		}
	}

	const totalCatalogFamilies = new Set(pool.map((c) => c.family));
	const healthyPool = pool.filter((c) => isHealthy(c.provider, c.model));
	if (healthyPool.length === 0) {
		throw new Error("No healthy authenticated models available for panel routing.");
	}
	const healthyFamilies = new Set(healthyPool.map((c) => c.family));
	const someFamilyCoolingDown = totalCatalogFamilies.size > healthyFamilies.size;

	const usedFamilies = new Set<string>();
	const usedModelKeys = new Set<string>();
	const routed: RoutedPanelSeat[] = [];

	for (let seatIndex = 0; seatIndex < seatSpecs.length; seatIndex++) {
		const spec = seatSpecs[seatIndex];
		if (!spec) continue;
		const hasExplicitModel =
			spec.request?.preset !== undefined ||
			spec.request?.model !== undefined ||
			spec.request?.provider !== undefined ||
			spec.agentDef?.preset !== undefined ||
			spec.agentDef?.model !== undefined;

		if (hasExplicitModel) {
			const plan = routeTaskModel({
				request: spec.request,
				agentDef: spec.agentDef,
				config,
				parentModel,
				catalogModels,
				breaker,
				nowMs,
			});
			const duplicateFamily = usedFamilies.has(plan.family);
			usedFamilies.add(plan.family);
			usedModelKeys.add(modelKey(plan.provider, plan.model));
			routed.push({
				...plan,
				diversityDegraded: plan.diversityDegraded || duplicateFamily,
				seatIndex,
				...(spec.id ? { seatId: spec.id } : {}),
			});
			continue;
		}

		// Pick the strongest healthy candidate from an unused family first.
		const unusedFamilyCandidate = healthyPool.find((c) => !usedFamilies.has(c.family));
		if (unusedFamilyCandidate) {
			const seatTier = spec.request?.tier ?? spec.agentDef?.tier ?? tier;
			const desiredThinking =
				spec.request?.thinking ??
				spec.agentDef?.thinking ??
				(seatTier !== tier
					? defaultThinkingForTier(seatTier, unusedFamilyCandidate.thinking)
					: unusedFamilyCandidate.thinking);
			const thinking = clampThinking(desiredThinking, unusedFamilyCandidate.catalogEntry);
			usedFamilies.add(unusedFamilyCandidate.family);
			usedModelKeys.add(modelKey(unusedFamilyCandidate.provider, unusedFamilyCandidate.model));
			routed.push({
				...buildPlan(
					{ provider: unusedFamilyCandidate.provider, model: unusedFamilyCandidate.model, thinking },
					{
						provider: unusedFamilyCandidate.source,
						model: unusedFamilyCandidate.source,
						thinking: spec.request?.thinking ? "argument" : unusedFamilyCandidate.source,
					},
					{
						fallbackUsed: false,
						diversityDegraded: false,
						presetUsed: unusedFamilyCandidate.presetName,
					},
				),
				seatIndex,
				...(spec.id ? { seatId: spec.id } : {}),
			});
			continue;
		}

		// Forced onto a duplicate family: prefer a distinct provider/model if available, else cycle healthyPool.
		const duplicateCandidate =
			healthyPool.find((c) => !usedModelKeys.has(modelKey(c.provider, c.model))) ??
			healthyPool[seatIndex % healthyPool.length] ??
			healthyPool[0];
		if (!duplicateCandidate) {
			throw new Error("No healthy authenticated models available for panel routing.");
		}
		const thinking = clampThinking(
			spec.request?.thinking ?? spec.agentDef?.thinking ?? duplicateCandidate.thinking,
			duplicateCandidate.catalogEntry,
		);
		usedFamilies.add(duplicateCandidate.family);
		usedModelKeys.add(modelKey(duplicateCandidate.provider, duplicateCandidate.model));
		routed.push({
			...buildPlan(
				{ provider: duplicateCandidate.provider, model: duplicateCandidate.model, thinking },
				{
					provider: duplicateCandidate.source,
					model: duplicateCandidate.source,
					thinking: spec.request?.thinking ? "argument" : duplicateCandidate.source,
				},
				{
					fallbackUsed: someFamilyCoolingDown,
					diversityDegraded: true,
					presetUsed: duplicateCandidate.presetName,
					reason: someFamilyCoolingDown
						? `Distinct family cooling down; seat ${seatIndex + 1} degraded onto "${duplicateCandidate.family}".`
						: `Insufficient distinct model families; seat ${seatIndex + 1} degraded onto "${duplicateCandidate.family}".`,
				},
			),
			seatIndex,
			...(spec.id ? { seatId: spec.id } : {}),
		});
	}

	return routed;
}
