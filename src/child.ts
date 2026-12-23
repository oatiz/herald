import { readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { CheckTracker, sourceRevision } from "./checks.ts";
import {
	isChoice,
	observedChoice,
	type PolicyTool,
	selectedChoice,
	toolOrigin,
	toolRules,
	validateChoice,
} from "./config.ts";
import { CoalescedWriter, errorMessage, writeJsonAtomic } from "./io.ts";
import {
	type ChildPreview,
	type ChildResult,
	childHandbackInstructions,
	extractSessionEntryUsage,
	FRESH_REPORT_INSTRUCTIONS,
	formatHandbackMarkdown,
	HANDBACK_TOOL_NAME,
	heraldReportParameters,
	normalizeHandbackInput,
	POLL_INTERVAL_MS,
	parsePlainHandback,
	reviewReportParameters,
	truncateToolText,
	writeChildResult,
} from "./protocol.ts";
import { createChildSteering } from "./steering.ts";
import { createTranscriptWriter, gone } from "./storage.ts";
import {
	type Handback,
	type ModelChoice,
	messageText,
	type PostEditCheck,
	type SessionMetrics,
	type TaskActivityStep,
	type TaskOutcome,
	type TaskPurpose,
	type TaskUsage,
	UsageAccumulator,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Runtime tool allowlist enforcement
// ---------------------------------------------------------------------------

const ALLOWED_SELECTOR_RE = /^(?:[^\s,]+|extension:(?:\/|~\/)[^\r\n]*)$/;

function isValidAllowedTools(value: unknown): value is string[] {
	if (!Array.isArray(value)) return false;
	const seen = new Set<string>();
	for (const item of value) {
		if (typeof item !== "string" || item.includes("\0") || !ALLOWED_SELECTOR_RE.test(item) || seen.has(item)) {
			return false;
		}
		seen.add(item);
	}
	return true;
}

export function registerHeraldToolPolicy(pi: ExtensionAPI, serializedTools: string): void {
	let rules: ReturnType<typeof toolRules> = [];
	let configError: string | undefined;

	try {
		const parsed: unknown = JSON.parse(serializedTools);
		if (!isValidAllowedTools(parsed)) throw new Error("Expected an array of unique tool selectors.");
		rules = toolRules(parsed);
	} catch (error) {
		configError = `Invalid Herald tools.allow: ${errorMessage(error)}`;
	}

	const ruleMatchCache = new WeakMap<PolicyTool, boolean>();
	const toolIndexCache = new WeakMap<readonly PolicyTool[], Map<string, PolicyTool>>();

	const matchesAnyRule = (tool: PolicyTool): boolean => {
		const cached = ruleMatchCache.get(tool);
		if (cached !== undefined) return cached;
		const matched = rules.some((rule) => rule.matches(tool));
		ruleMatchCache.set(tool, matched);
		return matched;
	};

	const isAlwaysPermitted = (tool: PolicyTool): boolean =>
		tool.name === HANDBACK_TOOL_NAME && tool.exposure !== "hidden";

	const isPermitted = (tool: PolicyTool): boolean => !configError && (isAlwaysPermitted(tool) || matchesAnyRule(tool));

	const findToolByName = (toolName: string): PolicyTool | undefined => {
		const allTools = pi.getAllTools();
		let index = toolIndexCache.get(allTools);
		if (!index) {
			index = new Map<string, PolicyTool>();
			for (const tool of allTools) {
				if (!index.has(tool.name)) index.set(tool.name, tool);
			}
			toolIndexCache.set(allTools, index);
		}
		return index.get(toolName);
	};

	const filterActiveTools = (selectedTools?: string[]): void => {
		const currentActive = pi.getActiveTools();
		const activeSet = new Set(currentActive);
		const kept: string[] = [];

		for (const tool of pi.getAllTools()) {
			if (tool.exposure !== "hidden" && isPermitted(tool) && (isAlwaysPermitted(tool) || activeSet.has(tool.name))) {
				kept.push(tool.name);
			}
		}

		const changed = kept.length !== currentActive.length || kept.some((name, index) => name !== currentActive[index]);
		if (changed) pi.setActiveTools(kept);
		if (selectedTools) selectedTools.splice(0, selectedTools.length, ...kept);
	};

	pi.on("tool_call", ({ toolName }) => {
		const tool = findToolByName(toolName);
		if (!tool || !isPermitted(tool)) {
			return {
				block: true,
				reason: configError ?? `Tool ${toolName} (${toolOrigin(tool)}) is not permitted by tools.allow.`,
			};
		}
	});

	pi.on("before_agent_start", (event) => filterActiveTools(event.systemPromptOptions?.selectedTools));
	pi.on("turn_end", () => filterActiveTools());
	pi.on("session_start", (_event, ctx) => {
		if (!configError) {
			const explicitExtras = pi
				.getAllTools()
				.filter(
					(tool) =>
						(tool.exposure === "direct" || tool.exposure === "model-only") &&
						(isAlwaysPermitted(tool) ||
							rules.some((rule) => (rule.kind === "name" || rule.kind === "group") && rule.matches(tool))),
				)
				.map((tool) => tool.name);
			pi.setActiveTools([...new Set([...pi.getActiveTools(), ...explicitExtras])]);
		}
		filterActiveTools();
		if (configError) {
			ctx.ui.notify(configError, "error");
			ctx.shutdown();
		}
	});
}

// ---------------------------------------------------------------------------
// Session history boundary & incremental usage tracking
// ---------------------------------------------------------------------------

interface SessionBoundary {
	count: number;
	lastId?: string;
	ids: ReadonlySet<string>;
}

function captureBoundary(entries: readonly SessionEntry[]): SessionBoundary {
	return {
		count: entries.length,
		lastId: entries.at(-1)?.id,
		ids: new Set(entries.map((entry) => entry.id).filter(Boolean)),
	};
}

function entriesSinceBoundary(entries: readonly SessionEntry[], boundary?: SessionBoundary): readonly SessionEntry[] {
	if (!boundary) return entries;
	const tipIndex = boundary.lastId ? entries.findIndex((entry) => entry.id === boundary.lastId) : -1;
	if (tipIndex !== -1) return entries.slice(tipIndex + 1);
	if (boundary.ids.size === 0) return entries.slice(boundary.count);
	return entries.filter((entry) => !boundary.ids.has(entry.id));
}

/**
 * Incrementally accumulates session usage across appended entries, falling back to a
 * boundary-scoped rescan if the session array is compacted or rewritten.
 */
class IncrementalUsageTracker {
	private accumulator = new UsageAccumulator();
	private processedLength = 0;
	private lastEntry?: SessionEntry;

	reset(entries: readonly SessionEntry[]): void {
		this.accumulator = new UsageAccumulator();
		this.processedLength = entries.length;
		this.lastEntry = entries.at(-1);
	}

	collect(
		entries: readonly SessionEntry[],
		boundary: SessionBoundary | undefined,
		settled: boolean,
	): TaskUsage | undefined {
		const length = entries.length;
		const isAppendOnly =
			this.processedLength > 0 &&
			length >= this.processedLength &&
			entries[this.processedLength - 1] === this.lastEntry;

		if (isAppendOnly) {
			for (let index = this.processedLength; index < length; index++) {
				const entry = entries[index];
				const usage = entry ? extractSessionEntryUsage(entry) : undefined;
				if (usage) this.accumulator.addRawUsage(usage);
			}
			this.processedLength = length;
			this.lastEntry = entries[length - 1];
			return this.accumulator.snapshot(settled);
		}

		this.accumulator = new UsageAccumulator();
		for (const entry of entriesSinceBoundary(entries, boundary)) {
			const usage = extractSessionEntryUsage(entry);
			if (usage) this.accumulator.addRawUsage(usage);
		}
		this.processedLength = length;
		this.lastEntry = length > 0 ? entries[length - 1] : undefined;
		return this.accumulator.snapshot(settled);
	}
}

// ---------------------------------------------------------------------------
// Launch model verification & recent tool step tracking
// ---------------------------------------------------------------------------

function verifyLaunchModel(pi: ExtensionAPI, ctx: ExtensionContext, serialized: string): string | undefined {
	try {
		const input = JSON.parse(serialized) as { target?: unknown; requirePhysical?: boolean };
		if (!isChoice(input?.target)) throw new Error("Invalid launch model.");

		const validated = validateChoice(ctx, input.target);
		if (input.requirePhysical && (validated.api === "pi-virtual" || ctx.model?.api === "pi-virtual")) {
			throw new Error("An external virtual model cannot receive protected child history.");
		}

		const active = selectedChoice(pi, ctx);
		if (
			!active ||
			active.provider !== input.target.provider ||
			active.model !== input.target.model ||
			active.thinking !== input.target.thinking
		) {
			throw new Error("Pi did not select the requested launch model and thinking level.");
		}
		return undefined;
	} catch (error) {
		return errorMessage(error);
	}
}

function extractToolTarget(toolName: string, args: unknown): string | undefined {
	if (!args || typeof args !== "object") return undefined;
	const record = args as Record<string, unknown>;
	const raw =
		record.path ??
		record.file_path ??
		record.command ??
		record.pattern ??
		record.query ??
		record.description ??
		record.toolSummary ??
		(toolName === "codemode" ? record.code : undefined);

	if (typeof raw !== "string") return undefined;
	return raw
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => line.length > 0 && (toolName !== "codemode" || !line.startsWith("//")))
		?.slice(0, 120);
}

const MAX_RECENT_STEPS = 4;

class ActivityStepTracker {
	private readonly steps: Array<TaskActivityStep & { callId?: string }> = [];

	get hasSteps(): boolean {
		return this.steps.length > 0;
	}

	recordStart(callId: string, toolName: string, target?: string): void {
		this.steps.push({
			callId,
			tool: toolName,
			...(target && { target }),
			status: "running",
			startedAt: Date.now(),
		});
		while (this.steps.length > MAX_RECENT_STEPS) this.steps.shift();
	}

	recordEnd(callId: string, toolName: string, isError: boolean): void {
		const step =
			this.steps.findLast((candidate) => candidate.callId === callId) ??
			this.steps.findLast((candidate) => candidate.tool === toolName && candidate.status === "running");
		if (!step) return;
		step.status = isError ? "error" : "ok";
		step.durationMs = Math.max(0, Date.now() - step.startedAt);
	}

	snapshot(): TaskActivityStep[] | undefined {
		if (this.steps.length === 0) return undefined;
		return this.steps.map(({ callId: _ignored, ...step }) => step);
	}
}

// ---------------------------------------------------------------------------
// Child reporter
// ---------------------------------------------------------------------------

function collectSessionMetrics(
	ctx: ExtensionContext,
	historyBoundary?: SessionBoundary,
	branchBoundary?: SessionBoundary,
): SessionMetrics {
	const allEntries = ctx.sessionManager.getEntries();
	const sessionCompactions = allEntries.filter((entry) => entry.type === "compaction").length;
	const runEntries = entriesSinceBoundary(allEntries, historyBoundary);
	const compactions = runEntries.filter((entry) => entry.type === "compaction").length;
	const branchRunEntries = entriesSinceBoundary(ctx.sessionManager.getBranch(), branchBoundary);
	const turns = branchRunEntries.filter(
		(entry) => entry.type === "message" && entry.message.role === "assistant",
	).length;
	const toolCalls = branchRunEntries.filter(
		(entry) => entry.type === "message" && entry.message.role === "toolResult",
	).length;

	const cu = ctx.getContextUsage?.();
	const contextWindow =
		cu && typeof cu.contextWindow === "number" && Number.isFinite(cu.contextWindow) && cu.contextWindow > 0
			? Math.round(cu.contextWindow)
			: undefined;
	const contextTokens =
		cu && typeof cu.tokens === "number" && Number.isFinite(cu.tokens) ? Math.max(0, Math.round(cu.tokens)) : undefined;
	const contextPercent =
		cu && typeof cu.percent === "number" && Number.isFinite(cu.percent)
			? Math.max(0, Math.round(cu.percent))
			: undefined;

	return {
		compactions,
		sessionCompactions,
		turns,
		toolCalls,
		...(contextTokens !== undefined && { contextTokens }),
		...(contextWindow !== undefined && { contextWindow }),
		...(contextPercent !== undefined && { contextPercent }),
	};
}

function buildFinalChildResult(params: {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	assistant: AssistantMessage | undefined;
	reportedHandback: Handback | undefined;
	supersededReports: number;
	usage: TaskUsage | undefined;
	metrics: SessionMetrics;
	recentSteps: TaskActivityStep[] | undefined;
	postEditCheck?: PostEditCheck;
	fallbackError?: string;
}): ChildResult {
	const {
		pi,
		ctx,
		assistant,
		reportedHandback,
		supersededReports,
		usage,
		metrics,
		recentSteps,
		postEditCheck,
		fallbackError,
	} = params;
	const stopReason = assistant?.stopReason;
	const failed =
		(!assistant && !reportedHandback) || stopReason === "error" || stopReason === "aborted" || Boolean(fallbackError);

	let output = messageText(assistant);
	let outcome: TaskOutcome | undefined;
	let handback: Handback | undefined;

	if (!failed) {
		handback = reportedHandback ? { ...reportedHandback } : parsePlainHandback(output);
		if (stopReason === "length") {
			handback.outcome = "unknown";
			handback.truncated = true;
		}
		if (reportedHandback) output = formatHandbackMarkdown(handback);
		outcome = handback.outcome;
	}

	const error =
		fallbackError ??
		assistant?.errorMessage ??
		(!assistant && !reportedHandback ? "Subagent exited without an assistant response." : undefined);

	return {
		version: 1,
		status: failed ? "failed" : "completed",
		...(outcome !== undefined && { outcome }),
		...(handback !== undefined && { handback }),
		...(supersededReports > 0 && { supersededReports }),
		output,
		error,
		stopReason,
		sessionFile: ctx.sessionManager.getSessionFile(),
		provider: assistant?.provider ?? ctx.model?.provider,
		model: assistant?.model ?? ctx.model?.id,
		thinking: assistant ? (assistant.thinkingLevel ?? "unknown") : pi.getThinkingLevel(),
		selected: selectedChoice(pi, ctx),
		observed: observedChoice(assistant),
		usage,
		metrics,
		recentSteps,
		...(postEditCheck && { postEditCheck }),
		finishedAt: Date.now(),
	};
}

export function registerChildReporter(
	pi: ExtensionAPI,
	resultPath: string,
	launch: { model?: string; error?: string; purpose?: TaskPurpose; forked?: boolean; checks?: string[] } = {},
): void {
	const runDir = path.dirname(resultPath);
	const previewPath = path.join(runDir, "preview.json");
	const instructions = childHandbackInstructions(launch.purpose, launch.forked === true);

	const steering = createChildSteering(pi, runDir);
	const transcript = createTranscriptWriter(runDir);
	const usageTracker = new IncrementalUsageTracker();
	const stepTracker = new ActivityStepTracker();
	let checks = new CheckTracker(launch.checks);
	let reviewStart: string | undefined;

	let reported = false;
	let needsFreshReport = false;
	let supersededReports = 0;
	let lastPreviewAt = 0;
	let lastPreviewText = "";
	let historyBoundary: SessionBoundary | undefined;
	let branchBoundary: SessionBoundary | undefined;
	let observedModel: ModelChoice | undefined;
	let reportedHandback: Handback | undefined;
	let latestPreview: ChildPreview | undefined;

	const previewWriter = new CoalescedWriter(async () => {
		if (latestPreview) await writeJsonAtomic(previewPath, latestPreview);
	});

	const writePreview = (text: string, ctx: ExtensionContext, streaming = false): Promise<void> => {
		const now = Date.now();
		if (streaming && now - lastPreviewAt < POLL_INTERVAL_MS) return Promise.resolve();
		lastPreviewAt = now;
		if (text) lastPreviewText = truncateToolText(text);

		latestPreview = {
			text: lastPreviewText,
			selected: selectedChoice(pi, ctx),
			observed: observedModel,
			...(stepTracker.hasSteps && { recentSteps: stepTracker.snapshot() }),
			usage: usageTracker.collect(ctx.sessionManager.getEntries(), historyBoundary, false),
			metrics: collectSessionMetrics(ctx, historyBoundary, branchBoundary),
		};
		return previewWriter.schedule();
	};

	if (typeof pi.registerTool === "function") {
		pi.registerTool({
			name: HANDBACK_TOOL_NAME,
			label: "Herald Report",
			description: "Submit the final report and end this run.",
			parameters: launch.purpose === "review" ? reviewReportParameters : heraldReportParameters,
			async execute(_id, params) {
				const handback = normalizeHandbackInput(params, launch.purpose);
				reportedHandback = handback;
				return {
					content: [{ type: "text", text: formatHandbackMarkdown(handback) }],
					details: handback,
					terminate: true,
				};
			},
		});
	}

	pi.on("session_start", async (_event, ctx) => {
		const entries = ctx.sessionManager.getEntries();
		historyBoundary = captureBoundary(entries);
		branchBoundary = captureBoundary(ctx.sessionManager.getBranch());
		reportedHandback = undefined;
		needsFreshReport = false;
		checks = new CheckTracker(launch.checks);
		if (launch.purpose === "review") reviewStart = await sourceRevision(ctx.cwd);
		usageTracker.reset(entries);
		steering.start(ctx);
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (event?.systemPromptOptions?.sections) {
			event.systemPromptOptions.sections.herald_handback = instructions;
		}
		steering.start(ctx, true);
	});

	pi.on("agent_start", (_event, ctx) => steering.start(ctx, true));

	// If another turn begins after a terminating report (e.g. via steering), archive the stale verdict.
	pi.on("turn_start", async () => {
		if (!reportedHandback) return;
		const superseded = reportedHandback;
		reportedHandback = undefined;
		needsFreshReport = true;
		const archivePath = path.join(runDir, `superseded-${supersededReports + 1}.json`);
		await writeJsonAtomic(archivePath, superseded).then(
			() => {
				supersededReports++;
			},
			() => {},
		);
	});

	pi.on("context_with_system", ({ messages }) => {
		if (!needsFreshReport) return;
		const systemMessage = messages.findLast((message) => message.role === "system");
		if (systemMessage?.role === "system") {
			systemMessage.sections = {
				...systemMessage.sections,
				herald_handback: `${FRESH_REPORT_INSTRUCTIONS} ${instructions}`,
			};
		}
	});

	pi.on("message_start", ({ message }) => (message?.role === "user" ? steering.onUserMessage(message) : undefined));

	pi.on("message_update", async (event, ctx) => {
		// Defer messageText() allocation while preview updates are throttled.
		if (Date.now() - lastPreviewAt < POLL_INTERVAL_MS) {
			await transcript.message("assistant", () => messageText(event.message), true);
			return;
		}
		const text = messageText(event.message);
		await Promise.all([transcript.message("assistant", text, true), writePreview(text, ctx, true)]);
	});

	pi.on("message_end", async ({ message }, ctx) => {
		if (message?.role === "user") {
			await transcript.message("user", messageText(message));
		} else if (message?.role === "assistant") {
			observedModel = observedChoice(message);
			const text = messageText(message);
			await Promise.all([transcript.message("assistant", text), writePreview(text, ctx)]);
		}
	});

	pi.on("tool_execution_start", async (event, ctx) => {
		if (event.toolName === "bash") await checks.start(event.toolCallId, event.args, ctx.cwd);
		const target = extractToolTarget(event.toolName, event.args);
		stepTracker.recordStart(event.toolCallId, event.toolName, target);
		const summary = target ? `${event.toolName} · ${target}` : event.toolName;
		await Promise.all([transcript.start(event.toolCallId, summary), writePreview(summary, ctx)]);
	});

	pi.on("tool_execution_update", (event, ctx) =>
		writePreview(`${event.toolName}\n${messageText(event.partialResult)}`, ctx, true),
	);

	pi.on("tool_execution_end", async (event, ctx) => {
		checks.end(event.toolCallId, event.toolName, event.result, event.isError);
		stepTracker.recordEnd(event.toolCallId, event.toolName, event.isError);
		const output = messageText(event.result);
		const statusTag = event.isError ? " (failed)" : "";
		await Promise.all([
			transcript.end(event.toolCallId, event.toolName, event.isError, output),
			writePreview(`${event.toolName}${statusTag}\n${output}`, ctx),
		]);
	});

	const refreshPreview = (_event: unknown, ctx: ExtensionContext) => writePreview("", ctx);
	pi.on("turn_end", refreshPreview);
	pi.on("session_compact", refreshPreview);

	const finalizeReport = async (ctx: ExtensionContext, settled: boolean, fallbackError?: string): Promise<void> => {
		if (reported) return;
		reported = true;
		await steering.stop(fallbackError ?? "child exited before delivery.");
		await Promise.all([previewWriter.flush(), transcript.flush()]);

		const assistant = entriesSinceBoundary(ctx.sessionManager.getBranch(), branchBoundary).findLast(
			(entry): entry is SessionEntry & { type: "message"; message: AssistantMessage } =>
				entry.type === "message" && entry.message.role === "assistant",
		)?.message;

		const result = buildFinalChildResult({
			pi,
			ctx,
			assistant,
			reportedHandback,
			supersededReports,
			usage: usageTracker.collect(ctx.sessionManager.getEntries(), historyBoundary, settled),
			metrics: collectSessionMetrics(ctx, historyBoundary, branchBoundary),
			recentSteps: stepTracker.snapshot(),
			postEditCheck: await checks.finish(ctx.cwd),
			fallbackError,
		});
		if (launch.purpose === "review" && result.status === "completed") {
			if (reviewStart && reviewStart === (await sourceRevision(ctx.cwd))) {
				result.reviewRevision = reviewStart;
			} else if (reviewStart && result.handback?.review?.verdict === "pass") {
				result.handback.review.verdict = "inconclusive";
				result.handback.review.missingEvidence = "Checkout changed or became unavailable during review. Review again.";
				result.output = formatHandbackMarkdown(result.handback);
			}
			if (!result.handback?.review && result.outcome === "done") {
				result.outcome = "unknown";
				if (result.handback) result.handback.outcome = "unknown";
			}
		}
		await writeChildResult(resultPath, result).catch(() => {});
	};

	let pendingLaunchModel = launch.model;
	if (pendingLaunchModel || launch.error) {
		pi.on("input", async (_event, ctx) => {
			const validationError =
				launch.error ?? (pendingLaunchModel ? verifyLaunchModel(pi, ctx, pendingLaunchModel) : undefined);
			if (validationError) {
				await finalizeReport(ctx, false, validationError);
				ctx.shutdown();
				return { action: "handled" as const };
			}
			pendingLaunchModel = undefined;
			return { action: "continue" as const };
		});
	}

	pi.on("agent_settled", async (event, ctx) => {
		await finalizeReport(ctx, true, event.aborted ? "Subagent aborted." : undefined);
		ctx.shutdown();
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		if (!reported) {
			await finalizeReport(ctx, false, "Subagent session shut down before the task settled.");
		} else {
			await steering.stop("child session shut down.");
		}
	});
}

// ---------------------------------------------------------------------------
// Child extension entry point & owner PID watchdog
// ---------------------------------------------------------------------------

function registerOwnerWatchdog(pi: ExtensionAPI, runDir: string, ownerPid: number): void {
	let watchdogTimer: ReturnType<typeof setInterval> | undefined;

	pi.on("session_start", async (_event, ctx) => {
		await writeFile(path.join(runDir, "worker.pid"), String(process.pid), { mode: 0o600 });
		const checkOwnerAlive = () => {
			if (!gone(ownerPid)) return;
			clearInterval(watchdogTimer);
			ctx.abort();
			ctx.shutdown();
		};
		watchdogTimer = setInterval(checkOwnerAlive, 2_000);
		watchdogTimer.unref?.();
		checkOwnerAlive();
	});

	pi.on("session_shutdown", () => clearInterval(watchdogTimer));
}

export async function registerChild(pi: ExtensionAPI): Promise<void> {
	const resultPath = process.env.PI_HERALD_RESULT;
	if (!resultPath) {
		console.error("[herald] PI_HERALD_RESULT is required in child mode.");
		return;
	}

	const rolePromptPath = process.env.PI_HERALD_SYSTEM_PROMPT_FILE;
	let rolePrompt: string | undefined;
	let checks: string[] | undefined;
	let launchError: string | undefined;

	try {
		if (rolePromptPath) rolePrompt = await readFile(rolePromptPath, "utf8");
		const rawChecks: unknown = JSON.parse(process.env.PI_HERALD_CHECKS ?? "[]");
		if (!Array.isArray(rawChecks) || !rawChecks.every((item) => typeof item === "string" && item.trim())) {
			throw new Error("Invalid declared checks");
		}
		checks = rawChecks;
	} catch (error) {
		launchError = `Cannot load Herald launch snapshot: ${String(error)}`;
	}

	registerChildReporter(pi, resultPath, {
		purpose: process.env.PI_HERALD_PURPOSE === "review" ? "review" : "execute",
		forked: process.env.PI_HERALD_FORKED === "1",
		checks,
		model: process.env.PI_HERALD_LAUNCH_MODEL,
		error: launchError,
	});

	const ownerPid = Number(process.env.PI_HERALD_OWNER_PID);
	if (Number.isSafeInteger(ownerPid) && ownerPid > 0) {
		registerOwnerWatchdog(pi, path.dirname(resultPath), ownerPid);
	}

	pi.on("before_agent_start", (event) => {
		if (rolePrompt !== undefined) event.systemPromptOptions.sections.herald_role = rolePrompt;
	});

	if (process.env.PI_HERALD_ALLOWED_TOOLS) {
		registerHeraldToolPolicy(pi, process.env.PI_HERALD_ALLOWED_TOOLS);
	}
}
