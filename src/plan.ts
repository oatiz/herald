import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { type Api, clampThinkingLevel, type Model, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	type HeraldConfig,
	isTrustedDirectory,
	type ModelPresetEntry,
	splitProviderModel,
	THINKING_LEVEL_SET,
} from "./config.ts";
import { isPlainRecord } from "./io.ts";
import {
	AGENT_NAME_RE,
	type BatchEntry,
	type DiversityPolicy,
	type HeraldInput,
	type HeraldTaskInput,
	type IsolationMode,
	isTerminal,
	type ModelChoice,
	type RoutedModelChoice,
	type TaskMode,
} from "./types.ts";

export const DEFAULT_QUOTA_COOLDOWN_MS = 15 * 60_000;
const MAX_QUOTA_COOLDOWN_MS = 7 * 24 * 60 * 60_000;

export interface QuotaCooldownEntry {
	provider: string;
	model: string;
	untilMs: number;
	recordedAtMs: number;
	reason?: string;
}

interface QuotaStoreFile {
	version: 1;
	entries: Record<string, QuotaCooldownEntry>;
}

const QUOTA_PHRASE_RE =
	/(?:resets?\s+in|try\s+again\s+in|retry\s+(?:after|in)|available\s+in|wait(?:\s+for)?)\s+((?:[0-9]+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?:\s*,?\s*|\s+and\s+)?)+)/i;
const DURATION_PART_RE = /(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/gi;

export function parseQuotaResetMs(text?: string, nowMs = Date.now()): number {
	if (!text?.trim()) return DEFAULT_QUOTA_COOLDOWN_MS;
	const absolute = /\bresets?\s+at\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/i.exec(text);
	if (absolute) {
		const remaining = Date.parse(absolute[1]) - nowMs;
		if (Number.isFinite(remaining)) return Math.max(0, Math.min(remaining, MAX_QUOTA_COOLDOWN_MS));
	}
	const m = QUOTA_PHRASE_RE.exec(text);
	if (!m?.[1]) return DEFAULT_QUOTA_COOLDOWN_MS;
	let total = 0;
	DURATION_PART_RE.lastIndex = 0;
	for (let part = DURATION_PART_RE.exec(m[1]); part !== null; part = DURATION_PART_RE.exec(m[1])) {
		const n = Number.parseInt(part[1] ?? "0", 10);
		if (!Number.isFinite(n) || n <= 0) continue;
		const u = (part[2] ?? "").toLowerCase();
		if (u.startsWith("d")) total += n * 86_400_000;
		else if (u.startsWith("h")) total += n * 3_600_000;
		else if (u.startsWith("m")) total += n * 60_000;
		else if (u.startsWith("s")) total += n * 1_000;
	}
	return total > 0 ? Math.min(total, MAX_QUOTA_COOLDOWN_MS) : DEFAULT_QUOTA_COOLDOWN_MS;
}

export class QuotaCircuitBreaker {
	constructor(private readonly filePath: string) {}

	private load(nowMs = Date.now()): Record<string, QuotaCooldownEntry> {
		if (!existsSync(this.filePath)) return {};
		try {
			const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as QuotaStoreFile;
			if (!isPlainRecord(raw) || !isPlainRecord(raw.entries)) return {};
			const active: Record<string, QuotaCooldownEntry> = {};
			for (const [k, v] of Object.entries(raw.entries)) {
				if (v && typeof v.untilMs === "number" && v.untilMs > nowMs) {
					active[k] = v;
				}
			}
			return active;
		} catch {
			return {};
		}
	}

	isCoolingDown(provider: string, model: string, nowMs = Date.now()): boolean {
		const entries = this.load(nowMs);
		const hit = entries[`${provider}/${model}`];
		return Boolean(hit && hit.untilMs > nowMs);
	}

	recordQuotaFailure(provider: string, model: string, errorText?: string, nowMs = Date.now()): void {
		const entries = this.load(nowMs);
		const duration = parseQuotaResetMs(errorText, nowMs);
		entries[`${provider}/${model}`] = {
			provider,
			model,
			recordedAtMs: nowMs,
			untilMs: nowMs + duration,
			...(errorText ? { reason: errorText.slice(0, 200) } : {}),
		};
		try {
			mkdirSync(path.dirname(this.filePath), { recursive: true });
			const tmp = `${this.filePath}.${process.pid}.tmp`;
			writeFileSync(tmp, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`, { mode: 0o600 });
			renameSync(tmp, this.filePath);
		} catch {}
	}
}

export interface AvailableModelInfo {
	provider: string;
	id: string;
	api?: string;
	reasoning?: boolean;
	thinkingLevelMap?: Partial<Record<ModelThinkingLevel, string | null>>;
}

export function clampThinkingForModel(requested: ModelThinkingLevel, info?: AvailableModelInfo): ModelThinkingLevel {
	if (!info || (info.reasoning === undefined && !info.thinkingLevelMap)) return requested;
	// Pi's clamp reads only these capabilities. Omitted standard tiers are supported, extended ones opt in.
	return clampThinkingLevel(
		{ reasoning: info.reasoning ?? true, thinkingLevelMap: info.thinkingLevelMap } as Model<Api>,
		requested,
	);
}

export function classifyModelFamily(provider: string, model: string): string {
	const slug = `${provider}/${model}`.toLowerCase();
	if (/(?:claude|anthropic|opus|sonnet|haiku|fable)/.test(slug)) return "anthropic";
	if (/(?:gemini|google|neon|carbon)/.test(slug)) return "google";
	if (/(?:gpt|openai|codex|astra|\bo[134]\b)/.test(slug)) return "openai";
	if (/grok|xai/.test(slug)) return "xai";
	if (/deepseek/.test(slug)) return "deepseek";
	return provider.toLowerCase();
}

function resolvePresetChain(
	presetName: string,
	presets: Readonly<Record<string, ModelPresetEntry>>,
	fallbackProvider: string,
): Array<{ preset: string; provider: string; model: string; thinking?: ModelThinkingLevel }> {
	const out: Array<{ preset: string; provider: string; model: string; thinking?: ModelThinkingLevel }> = [];
	const visited = new Set<string>();
	const queue = [presetName];

	for (let cur = queue.shift(); cur !== undefined; cur = queue.shift()) {
		if (visited.has(cur)) continue;
		visited.add(cur);
		const entry = presets[cur];
		if (entry) {
			const pm = splitProviderModel(entry.model, fallbackProvider);
			out.push({ preset: cur, provider: pm.provider, model: pm.model, thinking: entry.thinking });
			for (const fb of entry.fallback ?? []) {
				if (!visited.has(fb)) queue.push(fb);
			}
		} else if (cur.includes("/")) {
			const pm = splitProviderModel(cur, fallbackProvider);
			out.push({ preset: presetName, provider: pm.provider, model: pm.model });
		}
	}
	return out;
}

export class PresetUnavailableError extends Error {}

export function routeTaskModel(options: {
	/** When retrying, advance within the original chain, even if cooldown persistence failed. */
	retryAfter?: RoutedModelChoice;
	preset?: string;
	model?: string;
	thinking?: ModelThinkingLevel | "inherit";
	diversity?: DiversityPolicy;
	config: HeraldConfig;
	parentModel: ModelChoice;
	availableModels?: readonly AvailableModelInfo[];
	breaker?: QuotaCircuitBreaker;
	nowMs?: number;
}): RoutedModelChoice {
	const {
		preset,
		model,
		thinking,
		diversity = "inherit",
		config,
		parentModel,
		availableModels,
		breaker,
		nowMs,
	} = options;
	const parentFamily = classifyModelFamily(parentModel.provider, parentModel.model);

	const hasCatalog = Array.isArray(availableModels) && availableModels.length > 0;
	const byFull = new Map<string, AvailableModelInfo>();
	const byId = new Map<string, AvailableModelInfo[]>();
	if (hasCatalog) {
		for (const item of availableModels) {
			if (item.api === "pi-virtual" || item.id.toLowerCase().includes("orchestrator")) continue;
			byFull.set(`${item.provider}/${item.id}`, item);
			const list = byId.get(item.id) ?? [];
			list.push(item);
			byId.set(item.id, list);
		}
	}
	const enforceCatalog = byFull.size > 0;

	const requestedThinking = (fallback?: ModelThinkingLevel) =>
		thinking && thinking !== "inherit" && THINKING_LEVEL_SET.has(thinking)
			? thinking
			: (fallback ?? parentModel.thinking);
	const select = (provider: string, id: string, level?: ModelThinkingLevel, alias?: string): RoutedModelChoice => {
		const family = classifyModelFamily(provider, id);
		const raw = requestedThinking(level);
		return {
			provider,
			model: id,
			family,
			thinking: clampThinkingForModel(raw, byFull.get(`${provider}/${id}`)),
			requested: { provider, model: id, thinking: raw, ...(alias ? { preset: alias } : {}) },
			...(alias ? { presetUsed: alias } : {}),
			fallbackUsed: false,
			diversityDegraded: diversity === "cross-family" && family === parentFamily,
		};
	};

	if (preset) {
		if (!Object.hasOwn(config.modelPresets, preset)) {
			const known = Object.keys(config.modelPresets);
			const hint = known.length > 0 ? ` Available presets: ${known.join(", ")}.` : "";
			throw new Error(`Unknown Herald model preset "${preset}".${hint}`);
		}
		const chain = resolvePresetChain(preset, config.modelPresets, parentModel.provider);
		const first = chain[0];
		const previous = options.retryAfter;
		const after = previous
			? chain.findIndex((c) => c.provider === previous.provider && c.model === previous.model)
			: -1;
		const validChain = chain.filter((c, i) => i > after && (!enforceCatalog || byFull.has(`${c.provider}/${c.model}`)));
		if (!first || !validChain.length || (previous && after < 0)) {
			const tried = chain.map((c) => `${c.provider}/${c.model}`).join(", ");
			throw new PresetUnavailableError(
				`Preset "${preset}" has no available model in Pi's full model registry (tried: ${tried}).`,
			);
		}
		for (const cand of validChain) {
			if (previous && previous.provider === cand.provider && previous.model === cand.model) continue;
			if (breaker?.isCoolingDown(cand.provider, cand.model, nowMs)) continue;
			return {
				...select(cand.provider, cand.model, cand.thinking, cand.preset),
				requested: previous?.requested ?? { ...first, thinking: requestedThinking(first.thinking) },
				fallbackUsed: cand !== first,
			};
		}
		throw new PresetUnavailableError(`All available models for preset "${preset}" are cooling down.`);
	}

	if (model && model !== "inherit") {
		const trimmed = model.trim();
		let resolvedProvider: string;
		let resolvedId: string;

		if (trimmed.includes("/")) {
			const pm = splitProviderModel(trimmed, parentModel.provider);
			resolvedProvider = pm.provider;
			resolvedId = pm.model;
			if (enforceCatalog && !byFull.has(`${resolvedProvider}/${resolvedId}`)) {
				const sameIdAlts = (byId.get(resolvedId) ?? []).map((m) => `${m.provider}/${m.id}`);
				const hint = sameIdAlts.length > 0 ? ` Available under: ${sameIdAlts.join(", ")}.` : "";
				throw new Error(`Model "${resolvedProvider}/${resolvedId}" is not in Pi's available model registry.${hint}`);
			}
		} else if (enforceCatalog) {
			const matches = byId.get(trimmed) ?? [];
			const picked = matches.find((m) => m.provider === parentModel.provider) ?? matches[0];
			if (!picked) {
				throw new Error(`Model "${trimmed}" is not in Pi's available model registry.`);
			}
			resolvedProvider = picked.provider;
			resolvedId = picked.id;
		} else {
			resolvedProvider = parentModel.provider;
			resolvedId = trimmed;
		}

		return select(resolvedProvider, resolvedId);
	}

	if (model !== "inherit" && diversity === "cross-family") {
		for (const [alias, entry] of Object.entries(config.modelPresets)) {
			const pm = splitProviderModel(entry.model, parentModel.provider);
			const info = byFull.get(`${pm.provider}/${pm.model}`);
			if (enforceCatalog && !info) continue;
			const fam = classifyModelFamily(pm.provider, pm.model);
			if (fam !== parentFamily && !(breaker?.isCoolingDown(pm.provider, pm.model, nowMs) ?? false)) {
				return select(pm.provider, pm.model, entry.thinking, alias);
			}
		}
		if (enforceCatalog) {
			const candidates = [...byFull.values()].sort(
				(a, b) => Number(b.reasoning !== false) - Number(a.reasoning !== false),
			);
			for (const cand of candidates) {
				const fam = classifyModelFamily(cand.provider, cand.id);
				if (fam !== parentFamily && !(breaker?.isCoolingDown(cand.provider, cand.id, nowMs) ?? false)) {
					return select(cand.provider, cand.id);
				}
			}
		}
	}

	return select(parentModel.provider, parentModel.model);
}

export interface PlannedRunSpec {
	runId: string;
	batchId: string;
	agentId: string;
	name: string;
	archivedExistingAgent?: { agentId: string; oldName: string; archivedName: string };
	seatGroup?: string;
	isResume: boolean;
	priorSessionFile?: string;
	task: string;
	mode: TaskMode;
	isolation: IsolationMode;
	originCwd: string;
	scope?: string[];
	checks?: string[];
	peers?: string[];
	peerGroup?: string;
	after?: string[];
	preamble?: string;
	contractHash?: string;
	modelPlan: RoutedModelChoice;
}

export interface BatchPlanContext {
	parentCwd: string;
	isParentTrusted: boolean;
	trustedRoots: readonly string[];
	isPlanning: boolean;
	contractHash?: string;
	config: HeraldConfig;
	parentModel: ModelChoice;
	availableModels?: readonly AvailableModelInfo[];
	existingEntries: readonly BatchEntry[];
	breaker?: QuotaCircuitBreaker;
	nowMs?: number;
}

export type PlanBatchResult =
	| { ok: true; batchId: string; background: boolean; runs: PlannedRunSpec[] }
	| { ok: false; errors: string[]; error: string };

function normalizeScopeList(rawScope?: readonly string[]): string[] | undefined {
	if (!rawScope || rawScope.length === 0) return undefined;
	const out: string[] = [];
	for (const item of rawScope) {
		const clean = item
			.trim()
			.replace(/\\/g, "/")
			.replace(/^\.\/+|\/+$/g, "");
		if (!clean) continue;
		if (clean === ".." || clean.startsWith("../") || clean.includes("/../") || path.isAbsolute(item)) {
			throw new Error(`Invalid scope path "${item}": scope paths must be relative and stay within cwd.`);
		}
		if (!out.includes(clean)) out.push(clean);
	}
	return out.length > 0 ? out : undefined;
}

function scopesOverlap(a?: readonly string[], b?: readonly string[]): boolean {
	if (!a || !b || a.length === 0 || b.length === 0) return true;
	for (const pa of a) {
		for (const pb of b) {
			if (pa === "." || pb === "." || pa === pb || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`)) {
				return true;
			}
		}
	}
	return false;
}

function dirsOverlap(dirA: string, dirB: string): boolean {
	return dirA === dirB || dirA.startsWith(`${dirB}${path.sep}`) || dirB.startsWith(`${dirA}${path.sep}`);
}

function allocateArchiveAlias(baseName: string, takenNames: ReadonlySet<string>): string {
	let n = 1;
	while (takenNames.has(`${baseName}#${n}`)) {
		n++;
	}
	return `${baseName}#${n}`;
}

function slugifyName(raw: string, fallback: string): string {
	const cleaned = raw
		.trim()
		.replace(/[^a-zA-Z0-9._-]+/g, "-")
		.replace(/^[^a-zA-Z0-9]+|[-_.]+$/g, "")
		.slice(0, 48);
	return cleaned && AGENT_NAME_RE.test(cleaned) ? cleaned : fallback;
}

export function isEntryResumable(
	entry: BatchEntry,
	ctx: Pick<BatchPlanContext, "contractHash">,
	latestByAgent: ReadonlyMap<string, BatchEntry>,
): { resumable: boolean; reason?: string } {
	if (!isTerminal(entry.status)) {
		return { resumable: false, reason: `Agent "${entry.name}" is still ${entry.status}.` };
	}
	const latest = latestByAgent.get(entry.agentId);
	if (latest && latest.runId !== entry.runId) {
		return { resumable: false, reason: `Run ${entry.runId} was superseded by a newer run on "${latest.name}".` };
	}
	if (entry.mode === "exec") {
		return {
			resumable: false,
			reason: `mode "exec" runs use disposable sandboxes and cannot be resumed; spawn a fresh worker.`,
		};
	}
	if (entry.isolation === "clone" && !existsSync(entry.workspaceDir)) {
		return {
			resumable: false,
			reason: `Sandbox for "${entry.name}" has already been applied or cleaned; spawn a fresh worker.`,
		};
	}
	if ((entry.contractHash ?? undefined) !== (ctx.contractHash ?? undefined)) {
		return {
			resumable: false,
			reason: "Active branch worker contract changed since this agent started; spawn a fresh worker.",
		};
	}
	return { resumable: true };
}

export function planBatch(input: HeraldInput, ctx: BatchPlanContext): PlanBatchResult {
	const errors: string[] = [];
	if (!input || !Array.isArray(input.tasks) || input.tasks.length === 0) {
		return {
			ok: false,
			errors: ["herald requires a non-empty tasks array."],
			error: "herald requires a non-empty tasks array.",
		};
	}
	if (input.tasks.length > 32) {
		const msg = `herald accepts at most 32 tasks per batch (received ${input.tasks.length}).`;
		return { ok: false, errors: [msg], error: msg };
	}

	const batchId = randomUUID();
	const background = input.background === true;

	const latestByAgent = new Map<string, BatchEntry>();
	const latestByName = new Map<string, BatchEntry>();
	for (const e of ctx.existingEntries) {
		latestByAgent.set(e.agentId, e);
		latestByName.set(e.name, e);
	}

	const takenNames = new Set<string>(latestByName.keys());
	const batchAssignedNames = new Set<string>();
	const expandedSpecs: Array<{
		sourceIdx: number;
		raw: HeraldTaskInput;
		effectiveName?: string;
		forcedPreset?: string;
		isMultiSeat: boolean;
		seatGroup?: string;
	}> = [];

	input.tasks.forEach((raw, idx) => {
		if (!raw || typeof raw !== "object" || typeof raw.task !== "string" || !raw.task.trim()) {
			errors.push(`tasks[${idx}]: task must be a non-empty string.`);
			return;
		}
		if (raw.seats !== undefined) {
			if (!Array.isArray(raw.seats) || raw.seats.length === 0 || raw.seats.length > 8) {
				errors.push(`tasks[${idx}]: seats must contain 1 to 8 seat definitions.`);
				return;
			}
			if (raw.resume !== undefined) {
				errors.push(`tasks[${idx}]: resume cannot be combined with seats.`);
				return;
			}
			const seatsList = raw.seats;
			const baseSlug = slugifyName(raw.name ?? `task-${idx + 1}`, `task-${idx + 1}`);
			seatsList.forEach((seat, sIdx) => {
				const presetLabel = seat?.preset ? slugifyName(seat.preset, `s${sIdx + 1}`) : `seat-${sIdx + 1}`;
				const seatName = seat?.name
					? slugifyName(seat.name, `${baseSlug}-${sIdx + 1}`)
					: seatsList.length === 1
						? baseSlug
						: `${baseSlug}-${sIdx + 1}-${presetLabel}`;
				expandedSpecs.push({
					sourceIdx: idx,
					raw,
					effectiveName: seatName,
					forcedPreset: seat?.preset ?? raw.preset,
					isMultiSeat: seatsList.length > 1,
					seatGroup: seatsList.length > 1 ? baseSlug : undefined,
				});
			});
		} else {
			expandedSpecs.push({
				sourceIdx: idx,
				raw,
				effectiveName: raw.name,
				forcedPreset: raw.preset,
				isMultiSeat: false,
			});
		}
	});

	if (expandedSpecs.length > 32) {
		errors.push(`Expanded batch exceeds 32 concurrent seats (got ${expandedSpecs.length}).`);
	}
	if (errors.length > 0) {
		return { ok: false, errors, error: errors.join("\n") };
	}

	const drafts: PlannedRunSpec[] = [];

	for (let i = 0; i < expandedSpecs.length; i++) {
		const item = expandedSpecs[i];
		if (!item) continue;
		const raw = item.raw;
		const label = `tasks[${item.sourceIdx}]${item.effectiveName ? ` (${item.effectiveName})` : ""}`;

		const mode: TaskMode = raw.mode ?? "read";
		if (mode !== "read" && mode !== "exec" && mode !== "write") {
			errors.push(`${label}: invalid mode "${String(mode)}" (expected "read", "exec", or "write").`);
			continue;
		}

		if (ctx.isPlanning && (mode !== "read" || raw.resume !== undefined)) {
			errors.push(
				`${label}: Plan mode only allows fresh mode: "read" tasks. Exit plan mode before running "${mode}" or resume.`,
			);
			continue;
		}

		if (raw.checks && raw.checks.length > 0 && mode === "read") {
			errors.push(`${label}: mode "read" disables shell execution and cannot run checks (use mode "exec" or "write").`);
			continue;
		}

		// Handle explicit resume
		if (raw.resume !== undefined) {
			const token = raw.resume.trim();
			const prior =
				latestByName.get(token) ?? [...ctx.existingEntries].findLast((e) => e.runId === token || e.agentId === token);
			if (!prior) {
				errors.push(`${label}: cannot resume "${token}" — no matching agent or run on this branch.`);
				continue;
			}
			const check = isEntryResumable(prior, ctx, latestByAgent);
			if (!check.resumable) {
				errors.push(`${label}: cannot resume "${token}" — ${check.reason}`);
				continue;
			}
			if (batchAssignedNames.has(prior.name)) {
				errors.push(`${label}: agent "${prior.name}" is already targeted by another task in this batch.`);
				continue;
			}

			let modelPlan: RoutedModelChoice;
			try {
				const keepModel = !item.forcedPreset && !raw.model;
				modelPlan = routeTaskModel({
					preset: item.forcedPreset,
					model: keepModel ? `${prior.modelPlan.provider}/${prior.modelPlan.model}` : raw.model,
					thinking: raw.thinking ?? (keepModel ? prior.modelPlan.thinking : undefined),
					diversity: raw.diversity,
					config: ctx.config,
					parentModel: ctx.parentModel,
					availableModels: ctx.availableModels,
					breaker: ctx.breaker,
					nowMs: ctx.nowMs,
				});
				if (keepModel && prior.modelPlan.presetUsed) {
					modelPlan.presetUsed = prior.modelPlan.presetUsed;
					modelPlan.fallbackUsed = prior.modelPlan.fallbackUsed;
					if (!raw.thinking && prior.modelPlan.requested) modelPlan.requested = prior.modelPlan.requested;
				}
			} catch (err) {
				errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
				continue;
			}

			if (!ctx.config.allowCrossProviderResume && modelPlan.provider !== prior.modelPlan.provider) {
				errors.push(
					`${label}: refusing cross-provider resume from "${prior.modelPlan.provider}" to "${modelPlan.provider}". Spawn a fresh worker without resume instead.`,
				);
				continue;
			}

			let scope: string[] | undefined;
			try {
				scope = normalizeScopeList(raw.scope) ?? prior.scope;
			} catch (err) {
				errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
				continue;
			}

			batchAssignedNames.add(prior.name);
			drafts.push({
				runId: randomUUID(),
				batchId,
				agentId: prior.agentId,
				name: prior.name,
				isResume: true,
				...(prior.seatGroup ? { seatGroup: prior.seatGroup } : {}),
				priorSessionFile: prior.details?.sessionFile,
				task: raw.task.trim(),
				mode: raw.mode ?? prior.mode,
				isolation: prior.isolation,
				originCwd: prior.originCwd,
				...(scope ? { scope } : {}),
				...(raw.checks?.length
					? { checks: [...raw.checks] }
					: prior.checks?.length
						? { checks: [...prior.checks] }
						: {}),
				...(raw.after?.length ? { after: [...raw.after] } : {}),
				...(raw.preamble ? { preamble: raw.preamble } : prior.preamble ? { preamble: prior.preamble } : {}),
				...(ctx.contractHash ? { contractHash: ctx.contractHash } : {}),
				modelPlan,
			});
			continue;
		}

		// Fresh worker resolution
		const rawCwd = raw.cwd ? path.resolve(ctx.parentCwd, raw.cwd) : ctx.parentCwd;
		if (!existsSync(rawCwd)) {
			errors.push(`${label}: working directory does not exist: ${rawCwd}`);
			continue;
		}
		try {
			if (!statSync(rawCwd).isDirectory()) {
				errors.push(`${label}: cwd is not a directory: ${rawCwd}`);
				continue;
			}
		} catch {
			errors.push(`${label}: cannot access cwd: ${rawCwd}`);
			continue;
		}
		const realCwd = realpathSync(rawCwd);
		const realParent = realpathSync(ctx.parentCwd);
		const withinParent = realCwd === realParent || realCwd.startsWith(`${realParent}${path.sep}`);
		const trusted = isTrustedDirectory(realCwd, ctx.trustedRoots);

		if (mode === "read") {
			if (!withinParent && !trusted) {
				errors.push(`${label}: cwd "${realCwd}" is outside current project and not listed in trust.json.`);
				continue;
			}
		} else if (!trusted) {
			errors.push(
				`${label}: mode "${mode}" in "${realCwd}" requires a trusted project directory (trust the project or use a directory under tmpdir).`,
			);
			continue;
		}

		let scope: string[] | undefined;
		try {
			scope = normalizeScopeList(raw.scope);
		} catch (err) {
			errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
			continue;
		}

		let modelPlan: RoutedModelChoice;
		try {
			modelPlan = routeTaskModel({
				preset: item.forcedPreset,
				model: raw.model,
				thinking: raw.thinking,
				diversity: raw.diversity,
				config: ctx.config,
				parentModel: ctx.parentModel,
				availableModels: ctx.availableModels,
				breaker: ctx.breaker,
				nowMs: ctx.nowMs,
			});
		} catch (err) {
			errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
			continue;
		}

		let desiredName = item.effectiveName?.trim() ? item.effectiveName.trim() : `worker-${i + 1}`;
		if (!AGENT_NAME_RE.test(desiredName) || desiredName === "all") {
			errors.push(`${label}: invalid worker name "${desiredName}". Use letters, digits, '.', '_', or '-'.`);
			continue;
		}
		if (batchAssignedNames.has(desiredName)) {
			if (!item.effectiveName) {
				let suffix = i + 2;
				while (batchAssignedNames.has(`worker-${suffix}`) || takenNames.has(`worker-${suffix}`)) suffix++;
				desiredName = `worker-${suffix}`;
			} else {
				errors.push(`${label}: duplicate worker name "${desiredName}" within the same batch.`);
				continue;
			}
		}

		let archivedExistingAgent: PlannedRunSpec["archivedExistingAgent"];
		const existingSameName = latestByName.get(desiredName);
		if (existingSameName) {
			if (!isTerminal(existingSameName.status)) {
				errors.push(
					`${label}: worker "${desiredName}" is currently ${existingSameName.status}; choose a distinct name, stop it, or wait for it to finish.`,
				);
				continue;
			}
			const archivedName = allocateArchiveAlias(desiredName, takenNames);
			takenNames.add(archivedName);
			archivedExistingAgent = {
				agentId: existingSameName.agentId,
				oldName: desiredName,
				archivedName,
			};
		}

		batchAssignedNames.add(desiredName);
		takenNames.add(desiredName);

		let isolation: IsolationMode;
		if (mode === "exec") {
			isolation = "clone";
		} else if (mode === "read") {
			isolation = raw.isolation ?? "shared";
		} else {
			isolation = item.isMultiSeat ? "clone" : (raw.isolation ?? "shared");
		}

		drafts.push({
			runId: randomUUID(),
			batchId,
			agentId: randomUUID(),
			name: desiredName,
			...(archivedExistingAgent ? { archivedExistingAgent } : {}),
			...(item.seatGroup ? { seatGroup: item.seatGroup } : {}),
			isResume: false,
			task: raw.task.trim(),
			mode,
			isolation,
			originCwd: realCwd,
			...(scope ? { scope } : {}),
			...(raw.checks?.length ? { checks: raw.checks.map((c) => c.trim()).filter(Boolean) } : {}),
			...(raw.after?.length ? { after: raw.after.map((a) => a.trim()).filter(Boolean) } : {}),
			...(raw.preamble?.trim() ? { preamble: raw.preamble.trim() } : {}),
			...(ctx.contractHash ? { contractHash: ctx.contractHash } : {}),
			modelPlan,
		});
	}

	if (errors.length > 0) {
		return { ok: false, errors, error: errors.join("\n") };
	}

	// Validate `after` dependencies & detect cycles within batch
	const draftByName = new Map(drafts.map((d) => [d.name, d]));
	for (const d of drafts) {
		for (const dep of d.after ?? []) {
			if (dep === d.name) {
				errors.push(`Task "${d.name}" cannot depend on itself in after.`);
			} else if (!draftByName.has(dep) && !latestByName.has(dep)) {
				errors.push(`Task "${d.name}" depends on unknown task "${dep}" in after.`);
			}
		}
	}

	const visitState = new Map<string, "visiting" | "done">();
	const hasCycle = (name: string): boolean => {
		const st = visitState.get(name);
		if (st === "visiting") return true;
		if (st === "done") return false;
		visitState.set(name, "visiting");
		const d = draftByName.get(name);
		for (const dep of d?.after ?? []) {
			if (draftByName.has(dep) && hasCycle(dep)) return true;
		}
		visitState.set(name, "done");
		return false;
	};
	for (const d of drafts) {
		if (hasCycle(d.name)) {
			errors.push(`Cyclic after dependency detected involving "${d.name}".`);
			break;
		}
	}

	const dependsOn = (a: string, b: string, seen = new Set<string>()): boolean => {
		if (seen.has(a)) return false;
		seen.add(a);
		const da = draftByName.get(a);
		if (!da?.after) return false;
		if (da.after.includes(b)) return true;
		return da.after.some((mid) => draftByName.has(mid) && dependsOn(mid, b, seen));
	};

	// Auto-promote concurrent overlapping shared writers to `clone` isolation!
	const activeRunningSharedWriters = ctx.existingEntries.filter(
		(e) => !isTerminal(e.status) && e.mode === "write" && e.isolation === "shared",
	);

	for (let i = 0; i < drafts.length; i++) {
		const a = drafts[i];
		if (a?.mode !== "write" || a.isolation !== "shared" || a.isResume) continue;

		let collides = activeRunningSharedWriters.some(
			(live) => dirsOverlap(a.originCwd, live.originCwd) && scopesOverlap(a.scope, live.scope),
		);

		if (!collides) {
			for (let j = 0; j < drafts.length; j++) {
				if (i === j) continue;
				const b = drafts[j];
				if (!b) continue;
				if (b.mode !== "write") continue;
				const ordered = dependsOn(a.name, b.name) || dependsOn(b.name, a.name);
				if (ordered) continue;
				if (dirsOverlap(a.originCwd, b.originCwd) && scopesOverlap(a.scope, b.scope)) {
					collides = true;
					break;
				}
			}
		}

		if (collides) {
			a.isolation = "clone";
		}
	}

	// Resolve `peers: true | string[]`
	const autoPeerNames: string[] = [];
	expandedSpecs.forEach((spec, idx) => {
		const d = drafts[idx];
		if (spec.raw.peers === true && d) autoPeerNames.push(d.name);
	});

	expandedSpecs.forEach((spec, idx) => {
		const d = drafts[idx];
		if (!d) return;
		const rawPeers = spec.raw.peers;
		if (!rawPeers) return;
		if (rawPeers === true) {
			const others = autoPeerNames.filter((n) => n !== d.name);
			if (others.length > 0) {
				d.peers = others;
				d.peerGroup = batchId;
			}
		} else if (Array.isArray(rawPeers)) {
			const targets: string[] = [];
			for (const p of rawPeers) {
				const clean = p.trim();
				if (clean === d.name) {
					errors.push(`Task "${d.name}" cannot list itself in peers.`);
				} else if (!draftByName.has(clean) && !latestByName.has(clean)) {
					errors.push(`Task "${d.name}" lists unknown peer "${clean}".`);
				} else if (!targets.includes(clean)) {
					targets.push(clean);
				}
			}
			if (targets.length > 0) {
				d.peers = targets;
				d.peerGroup = batchId;
			}
		}
	});

	if (errors.length > 0) {
		return { ok: false, errors, error: errors.join("\n") };
	}

	return {
		ok: true,
		batchId,
		background,
		runs: drafts,
	};
}
