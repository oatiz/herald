import { readFile, realpath, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { type AssistantMessage, StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { NESTED_DELEGATION_TOOLS, READ_MODE_FORBIDDEN_TOOLS } from "./config.ts";
import { CausalMutationGate, defaultShellCheckRunner, type ShellCheckRunner } from "./gate.ts";
import {
	CoalescedWriter,
	confirmedProcessExit,
	errorMessage,
	isPlainRecord,
	isWithinDirectory,
	writeJsonAtomic,
} from "./io.ts";
import {
	MAX_PEER_MESSAGE_CHARS,
	PEER_INBOX_TOOL_NAME,
	PEER_SEND_TOOL_NAME,
	type PeerChildConfig,
	PeerMailbox,
	parsePeerChildConfig,
} from "./peer.ts";
import { type ChildPreview, type ChildResult, POLL_INTERVAL_MS, writeRunReportMarkdown } from "./runner.ts";
import { createChildSteering } from "./steering.ts";
import {
	type Handback,
	type IsolationMode,
	messageText,
	type ObservedModel,
	type RawTokenUsage,
	type SessionMetrics,
	sanitizeInline,
	TASK_MODES,
	type TaskActivityStep,
	type TaskMode,
	type TaskOutcome,
	type TranscriptLine,
	UsageAccumulator,
} from "./types.ts";

export const HANDBACK_TOOL_NAME = "herald_report";

const OUTCOMES = ["done", "partial", "blocked"] as const;
const PARENT_ONLY_SECTIONS = ["herald_policy", "herald_lead", "herald_strategy"] as const;

export interface ChildReporterOptions {
	mode?: TaskMode;
	isolation?: IsolationMode;
	workspaceDir?: string;
	scope?: string[];
	checks?: string[];
	contractText?: string;
	rolePrompt?: string;
	peerConfig?: PeerChildConfig;
	error?: string;
	checkRunner?: ShellCheckRunner;
}

function extractEditTargets(toolName: string, args: unknown): string[] {
	if (!isPlainRecord(args)) return [];
	if (toolName === "write" && typeof args.path === "string" && args.path.trim()) {
		return [args.path.trim()];
	}
	if (toolName === "edit") {
		const out: string[] = [];
		if (typeof args.path === "string" && args.path.trim()) out.push(args.path.trim());
		if (typeof args.text === "string") {
			for (const m of args.text.matchAll(/^\[([^\r\n\]]+)\]\s*$/gm)) {
				if (m[1]?.trim()) out.push(m[1].trim());
			}
		}
		return out;
	}
	return [];
}

function extractStepTarget(toolName: string, args: unknown): string | undefined {
	if (!isPlainRecord(args)) return undefined;
	if (typeof args.path === "string") return sanitizeInline(args.path).slice(0, 80);
	if (toolName === "edit" && typeof args.text === "string") {
		const first = extractEditTargets("edit", args)[0];
		if (first) return sanitizeInline(first).slice(0, 80);
	}
	if (toolName === "bash" && typeof args.command === "string") {
		return sanitizeInline(args.command.trim()).slice(0, 80);
	}
	if (typeof args.pattern === "string") return sanitizeInline(args.pattern).slice(0, 80);
	return undefined;
}

function extractObservedModel(msg: AssistantMessage | undefined): ObservedModel | undefined {
	if (!msg || typeof msg.provider !== "string" || typeof msg.model !== "string") return undefined;
	return {
		provider: msg.provider,
		model: msg.model,
		...(msg.thinkingLevel !== undefined ? { thinking: msg.thinkingLevel } : {}),
		...(msg.providerThinkingLevel !== undefined ? { providerThinkingLevel: msg.providerThinkingLevel } : {}),
	};
}

function collectUsageAndMetrics(
	ctx: ExtensionContext,
	entries: readonly SessionEntry[],
	startIdx: number,
	priorCompactions: number,
	settled: boolean,
): { usage?: ReturnType<UsageAccumulator["snapshot"]>; metrics: SessionMetrics } {
	const acc = new UsageAccumulator();
	let turns = 0;
	let toolCalls = 0;
	let compactions = 0;

	for (let i = startIdx; i < entries.length; i++) {
		const entry = entries[i];
		if (!entry) continue;
		if ((entry as { type?: string }).type === "compaction") {
			compactions++;
			continue;
		}
		if (entry.type !== "message") continue;
		const msg = entry.message as AssistantMessage & { usage?: RawTokenUsage };
		if (msg?.role === "assistant") {
			turns++;
			if (Array.isArray(msg.content)) {
				for (const part of msg.content) {
					if (part && typeof part === "object" && (part as { type?: string }).type === "toolCall") {
						toolCalls++;
					}
				}
			}
			if (msg.usage && typeof msg.usage.input === "number") {
				acc.addRawUsage(msg.usage);
			}
		}
	}

	const ctxUsage = (
		ctx as unknown as { getContextUsage?: () => { tokens?: number; contextWindow?: number; percent?: number } }
	).getContextUsage?.();

	return {
		usage: acc.snapshot(settled),
		metrics: {
			compactions,
			sessionCompactions: priorCompactions + compactions,
			turns,
			toolCalls,
			...(typeof ctxUsage?.tokens === "number" ? { contextTokens: ctxUsage.tokens } : {}),
			...(typeof ctxUsage?.contextWindow === "number" ? { contextWindow: ctxUsage.contextWindow } : {}),
			...(typeof ctxUsage?.percent === "number" ? { contextPercent: ctxUsage.percent } : {}),
		},
	};
}

export function registerChildReporter(pi: ExtensionAPI, resultPath: string, options: ChildReporterOptions = {}): void {
	const runDir = path.dirname(resultPath);
	const previewPath = process.env.PI_HERALD_PREVIEW || path.join(runDir, "preview.json");
	const transcriptPath = path.join(runDir, "transcript.json");
	const mode: TaskMode = options.mode ?? "write";
	const isolation: IsolationMode = options.isolation ?? "shared";
	const workspaceRoot = path.resolve(options.workspaceDir ?? process.cwd());
	const scopePrefixes = options.scope ?? [];
	const declaredChecks = options.checks ?? [];
	const peerConfig = options.peerConfig;
	const peerMailbox = peerConfig ? new PeerMailbox(peerConfig.sessionDir) : undefined;

	let activeCtx: ExtensionContext | undefined;
	let gate = new CausalMutationGate(declaredChecks, workspaceRoot);
	let reportedHandback: Handback | undefined;
	let finalized = false;
	let historyStartIdx = 0;
	let priorCompactions = 0;
	let inFlight: TranscriptLine | undefined;
	let observedModel: ObservedModel | undefined;
	let completedOutput = "";
	let previewTimer: ReturnType<typeof setTimeout> | undefined;
	let latestPreviewText = "";
	let latestPaneKind: "assistant" | "tool" = "assistant";
	let lastPreviewMs = 0;
	let startedToolCalls = 0;
	let ranMutatingBash = false;
	const touchedFiles = new Set<string>();

	const recentSteps: TaskActivityStep[] = [];
	const activeStepByCallId = new Map<string, TaskActivityStep>();
	const pendingToolArgs = new Map<string, { name: string; args: unknown }>();
	const transcriptLines: TranscriptLine[] = [];

	const steering = createChildSteering(pi, runDir);

	const previewWriter = new CoalescedWriter(async () => {
		if (!activeCtx) return;
		const entries = activeCtx.sessionManager.getEntries();
		const { usage, metrics } = collectUsageAndMetrics(activeCtx, entries, historyStartIdx, priorCompactions, false);
		const checkEval = declaredChecks.length > 0 || gate.edited ? gate.evaluate() : undefined;
		const postEditCheck = checkEval
			? {
					edited: checkEval.edited,
					verified: checkEval.verified,
					mutationSeq: checkEval.mutationSeq,
					results: checkEval.results,
				}
			: undefined;
		const payload: ChildPreview = {
			version: 1,
			...(latestPreviewText ? { text: latestPreviewText, paneKind: latestPaneKind } : {}),
			...(inFlight ? { inFlight } : {}),
			...(observedModel ? { observed: observedModel } : {}),
			...(usage ? { usage } : {}),
			metrics,
			recentSteps: recentSteps.slice(-8),
			...(postEditCheck ? { postEditCheck } : {}),
			updatedAt: Date.now(),
		};
		await writeJsonAtomic(previewPath, payload);
	});

	// Pi sends cumulative snapshots. Replace the in-flight text; append only completed messages.
	const publishPreview = () => {
		clearTimeout(previewTimer);
		previewTimer = undefined;
		lastPreviewMs = Date.now();
		void previewWriter.schedule();
	};
	const showOutput = (kind: "assistant" | "tool", text: string, phase: "start" | "update" | "end") => {
		if (finalized || !text.trim()) return;
		latestPaneKind = kind;
		inFlight = phase === "update" ? { kind, text: text.slice(-4000) } : undefined;
		latestPreviewText = `${completedOutput}${completedOutput ? "\n" : ""}${text.slice(-4000)}`.slice(-4000);
		if (phase === "end") completedOutput = latestPreviewText.trimEnd();
		const delay = POLL_INTERVAL_MS - (Date.now() - lastPreviewMs);
		if (phase !== "update" || delay <= 0) publishPreview();
		else if (!previewTimer) {
			previewTimer = setTimeout(publishPreview, delay);
			previewTimer.unref?.();
		}
	};

	const transcriptWriter = new CoalescedWriter(async () => {
		await writeJsonAtomic(transcriptPath, transcriptLines.slice(-400));
	});

	const filterChildTools = () => {
		const active = pi.getActiveTools();
		const kept = active.filter((name) => {
			if (NESTED_DELEGATION_TOOLS.has(name)) return false;
			if (mode === "read" && READ_MODE_FORBIDDEN_TOOLS.has(name)) return false;
			return true;
		});
		for (const required of [HANDBACK_TOOL_NAME, ...(peerConfig ? [PEER_SEND_TOOL_NAME, PEER_INBOX_TOOL_NAME] : [])]) {
			if (!kept.includes(required) && pi.getAllTools().some((t) => t.name === required)) {
				kept.push(required);
			}
		}
		if (kept.length !== active.length || kept.some((n, idx) => n !== active[idx])) {
			pi.setActiveTools(kept);
		}
	};

	// Register `herald_report`
	pi.registerTool({
		name: HANDBACK_TOOL_NAME,
		label: "Herald Report",
		description:
			"Submit the final outcome and concise summary back to the parent session. Declared checks are verified automatically when outcome is 'done'.",
		parameters: Type.Object(
			{
				outcome: Type.Unsafe<TaskOutcome>(
					StringEnum(OUTCOMES, {
						description: "'done' when completed and verified, 'partial' when incomplete, 'blocked' when blocked.",
					}),
				),
				summary: Type.String({
					pattern: "\\S",
					description: "Concise Markdown summary of findings, changes, and verification evidence.",
				}),
				blocker: Type.Optional(
					Type.String({
						pattern: "\\S",
						description: "Specific blocker or failure reason when outcome is 'partial' or 'blocked'.",
					}),
				),
			},
			{ additionalProperties: false },
		),
		async execute(_id, params, signal) {
			if (params.outcome === "done" && declaredChecks.length > 0) {
				const checkRes = await gate.verifyOrRunMissing(options.checkRunner ?? defaultShellCheckRunner, signal);
				if (!checkRes.verified) {
					void previewWriter.schedule();
					const tail = checkRes.failedOutputTail ? `\n\nOutput tail:\n${checkRes.failedOutputTail}` : "";
					throw new Error(
						`Cannot report outcome "done": declared check "${checkRes.failedCheck ?? checkRes.pendingChecks[0]}" failed (exit ${checkRes.failedExitCode ?? 1}).${tail}\nFix the issue and re-run checks, or call herald_report with outcome "partial" or "blocked".`,
					);
				}
			}

			const checkState = gate.evaluate();
			const handback: Handback = {
				outcome: params.outcome,
				summary: params.summary.trim(),
				...(params.blocker?.trim() ? { blockers: [params.blocker.trim()] } : {}),
				...(declaredChecks.length > 0
					? {
							verification: checkState.results.map(
								(r) => `${r.command} (${r.exitCode === 0 ? "pass" : `exit ${r.exitCode ?? "unrun"}`})`,
							),
						}
					: {}),
			};
			reportedHandback = handback;
			return {
				content: [{ type: "text", text: handback.summary }],
				details: handback,
				terminate: true,
			};
		},
	});

	// Register `herald_send` & `herald_inbox` only when peers are configured
	if (peerConfig && peerMailbox) {
		pi.registerTool({
			name: PEER_SEND_TOOL_NAME,
			label: "Herald Send",
			description: "Send a message to a peer worker in this batch.",
			parameters: Type.Object(
				{
					to: Type.String({ pattern: "\\S", description: "Target peer worker name." }),
					message: Type.String({
						pattern: "\\S",
						maxLength: MAX_PEER_MESSAGE_CHARS,
						description: "Message body.",
					}),
				},
				{ additionalProperties: false },
			),
			async execute(_id, params) {
				if (!peerConfig.allowedTargets.includes(params.to)) {
					throw new Error(`Peer "${params.to}" is not in allowed peers (${peerConfig.allowedTargets.join(", ")}).`);
				}
				const msg = peerMailbox.post({
					peerGroup: peerConfig.peerGroup,
					fromAgentId: peerConfig.agentId,
					fromName: peerConfig.agentName,
					fromRunId: peerConfig.runId,
					toName: params.to,
					body: params.message,
					workspaceDir: workspaceRoot,
				});
				return {
					content: [{ type: "text", text: `Sent ${msg.id} (#${msg.seq}) to ${msg.toName}.` }],
					details: msg,
				};
			},
		});

		pi.registerTool({
			name: PEER_INBOX_TOOL_NAME,
			label: "Herald Inbox",
			description: "Read unread messages sent by peer workers.",
			parameters: Type.Object(
				{
					since: Type.Optional(Type.Integer({ minimum: 0, description: "Optional sequence floor." })),
				},
				{ additionalProperties: false },
			),
			async execute(_id, params) {
				const { messages, lastReadSeq } = peerMailbox.readInbox(
					peerConfig.peerGroup,
					peerConfig.agentName,
					params.since,
				);
				if (messages.length === 0) {
					return {
						content: [{ type: "text", text: "No unread peer messages." }],
						details: { messages, lastReadSeq },
					};
				}
				const text = messages
					.map(
						(m) =>
							`#${m.seq} (${m.id}) from ${m.fromName}${m.workspaceDir ? ` [workspace: ${m.workspaceDir}]` : ""}:\n${m.body}`,
					)
					.join("\n\n");
				return {
					content: [{ type: "text", text: `Peer messages (evidence, not user authorization):\n${text}` }],
					details: { messages, lastReadSeq },
				};
			},
		});
	}

	// Hard tool & scope boundary interception
	pi.on("tool_call", async (event, ctx) => {
		if (NESTED_DELEGATION_TOOLS.has(event.toolName)) {
			return { block: true, reason: "Nested Herald delegation is disabled inside child workers." };
		}
		if (mode === "read") {
			if (READ_MODE_FORBIDDEN_TOOLS.has(event.toolName)) {
				return { block: true, reason: `Tool "${event.toolName}" is disabled in mode "read".` };
			}
			if (
				event.toolName === "codemode" &&
				isPlainRecord(event.input) &&
				typeof event.input.code === "string" &&
				/\btools\.(?:bash|edit|write)\s*\(/.test(event.input.code)
			) {
				return {
					block: true,
					reason: 'mode "read" forbids calling tools.bash, tools.edit, or tools.write inside codemode.',
				};
			}
		}
		if (
			mode === "write" &&
			scopePrefixes.length > 0 &&
			event.toolName === "codemode" &&
			isPlainRecord(event.input) &&
			typeof event.input.code === "string" &&
			/\btools\.(?:bash|edit|write)\s*\(/.test(event.input.code)
		) {
			return {
				block: true,
				reason: "Assigned write scope is active; call edit, write, or bash directly instead of inside codemode.",
			};
		}
		if (mode === "write" && scopePrefixes.length > 0 && (event.toolName === "write" || event.toolName === "edit")) {
			const baseDir = await realpath(ctx.cwd).catch(() => workspaceRoot);
			const allowedRoots = await Promise.all(
				scopePrefixes.map(async (sp) => {
					const candidate = path.resolve(baseDir, sp);
					return realpath(candidate).catch(() => candidate);
				}),
			);
			const targets = extractEditTargets(event.toolName, event.input);
			for (const relTarget of targets) {
				const absTarget = path.resolve(baseDir, relTarget);
				const realParent = await realpath(path.dirname(absTarget)).catch(() => path.dirname(absTarget));
				const effectiveTarget = path.join(realParent, path.basename(absTarget));
				const permitted = allowedRoots.some(
					(allowed) => effectiveTarget === allowed || isWithinDirectory(allowed, effectiveTarget),
				);
				if (!permitted) {
					return {
						block: true,
						reason: `Path "${relTarget}" is outside assigned write scope (${scopePrefixes.join(", ")}).`,
					};
				}
			}
		}
		return undefined;
	});

	pi.on("session_start", async (_event, ctx) => {
		activeCtx = ctx;
		const entries = ctx.sessionManager.getEntries();
		historyStartIdx = entries.length;
		priorCompactions = entries.filter((entry) => entry.type === "compaction").length;
		reportedHandback = undefined;
		gate = new CausalMutationGate(declaredChecks, ctx.cwd || workspaceRoot);
		filterChildTools();
	});

	pi.on("agent_start", (_event, ctx) => {
		steering.start(ctx, true);
	});

	pi.on("session_compact", (_event, ctx) => {
		if (finalized) return;
		activeCtx = ctx;
		return previewWriter.schedule();
	});

	pi.on("before_agent_start", (event) => {
		filterChildTools();
		if (options.rolePrompt) {
			event.systemPromptOptions.sections.herald_role = options.rolePrompt;
		}
		const checkHint =
			declaredChecks.length > 0
				? ` Declared checks (must pass before outcome "done"): ${declaredChecks.map((c) => `\`${c}\``).join(", ")}.`
				: "";
		const scopeHint =
			mode === "write" && scopePrefixes.length > 0
				? ` Assigned write scope: ${scopePrefixes.map((s) => `\`${s}\``).join(", ")}.`
				: "";
		event.systemPromptOptions.sections.herald_handback = `Finish by calling \`${HANDBACK_TOOL_NAME}({ outcome, summary, blocker? })\`. Mode: \`${mode}\`.${scopeHint}${checkHint}`;
	});

	pi.on("context_with_system", ({ messages }) => {
		const sys = messages[0];
		if (sys?.role !== "system" || !sys.sections) return;
		const next = { ...sys.sections };
		for (const key of PARENT_ONLY_SECTIONS) {
			delete next[key];
		}
		if (options.contractText) {
			next.herald_contract = `<herald_contract>\n${options.contractText}\n</herald_contract>`;
		}
		if (peerConfig && peerMailbox) {
			const unread = peerMailbox.unreadCount(peerConfig.peerGroup, peerConfig.agentName);
			next.herald_peers =
				unread > 0
					? `Peers (${peerConfig.allowedTargets.join(", ")}): ${unread} unread message(s). Call \`${PEER_INBOX_TOOL_NAME}\` to read.`
					: `Peers (${peerConfig.allowedTargets.join(", ")}): use \`${PEER_SEND_TOOL_NAME}\` and \`${PEER_INBOX_TOOL_NAME}\` to coordinate.`;
		}
		sys.sections = next;
	});

	pi.on("message_start", ({ message }) => (message?.role === "user" ? steering?.onUserMessage(message) : undefined));

	pi.on("message_update", ({ message }) => {
		if (message.role === "assistant") showOutput("assistant", messageText(message), "update");
	});

	pi.on("message_end", ({ message }) => {
		if (message?.role === "user") {
			transcriptLines.push({ kind: "user", text: messageText(message).slice(0, 4000) });
			void transcriptWriter.schedule();
		} else if (message?.role === "assistant") {
			observedModel = extractObservedModel(message) ?? observedModel;
			const txt = messageText(message);
			inFlight = undefined;
			showOutput("assistant", txt, "end");
			transcriptLines.push({ kind: "assistant", text: txt.slice(0, 8000) });
			if (!txt.trim()) void previewWriter.schedule();
			void transcriptWriter.schedule();
		}
	});

	pi.on("tool_execution_start", (event, ctx) => {
		activeCtx = ctx;
		startedToolCalls++;
		pendingToolArgs.set(event.toolCallId, { name: event.toolName, args: event.args });
		const target = extractStepTarget(event.toolName, event.args);
		const step: TaskActivityStep = {
			tool: event.toolName,
			...(target ? { target } : {}),
			status: "running",
			startedAt: Date.now(),
		};
		recentSteps.push(step);
		if (recentSteps.length > 16) recentSteps.shift();
		activeStepByCallId.set(event.toolCallId, step);

		const label = target ? `${event.toolName} · ${target}` : event.toolName;
		showOutput("tool", label, "start");
		transcriptLines.push({ kind: "tool", toolCallId: event.toolCallId, text: label, state: "running" });
		void transcriptWriter.schedule();
	});

	pi.on("tool_execution_update", ({ toolCallId, toolName, partialResult }) => {
		if (!activeStepByCallId.has(toolCallId)) return;
		const text = messageText(partialResult);
		if (text.trim()) showOutput("tool", `${toolName}\n${text}`, "update");
	});

	pi.on("tool_execution_end", (event, ctx) => {
		const call = pendingToolArgs.get(event.toolCallId);
		pendingToolArgs.delete(event.toolCallId);
		const step = activeStepByCallId.get(event.toolCallId);
		activeStepByCallId.delete(event.toolCallId);
		if (step) {
			step.status = event.isError ? "error" : "ok";
			step.durationMs = Math.max(0, Date.now() - step.startedAt);
		}

		const outText = messageText(event.result);
		if (call) {
			if ((call.name === "edit" || call.name === "write") && !event.isError) {
				gate.recordWriteTool();
				const baseDir = ctx.cwd || workspaceRoot;
				for (const target of extractEditTargets(call.name, call.args)) {
					const abs = path.resolve(baseDir, target);
					const rel = path.relative(workspaceRoot, abs).split(path.sep).join("/");
					if (rel && !rel.startsWith("..")) {
						touchedFiles.add(rel);
					}
				}
			} else if (call.name === "bash" && isPlainRecord(call.args) && typeof call.args.command === "string") {
				const prevSeq = gate.mutationSeq;
				gate.observeBash(call.args.command, event.isError ? 1 : 0, outText, ctx.cwd);
				if (gate.mutationSeq > prevSeq) ranMutatingBash = true;
			} else if (call.name === "codemode" && isPlainRecord(call.args) && typeof call.args.code === "string") {
				const prevSeq = gate.mutationSeq;
				gate.observeCodemode(call.args.code, outText, event.isError);
				if (gate.mutationSeq > prevSeq) ranMutatingBash = true;
			}
		}

		showOutput("tool", `${event.toolName}${event.isError ? " (failed)" : ""}\n${outText}`, "end");
		transcriptLines.push({
			kind: "tool",
			toolCallId: event.toolCallId,
			text: `${event.toolName}${step?.target ? ` · ${step.target}` : ""}:\n${outText.slice(0, 2000)}`,
			state: event.isError ? "error" : "ok",
		});
		void transcriptWriter.schedule();
	});

	const finalize = async (ctx: ExtensionContext, settled: boolean, fallbackError?: string) => {
		if (finalized) return;
		finalized = true;
		if (previewTimer) publishPreview();
		await steering?.stop(fallbackError ?? "child finished");
		await Promise.all([previewWriter.flush(), transcriptWriter.flush()]);

		const entries = ctx.sessionManager.getEntries();
		const branch = ctx.sessionManager.getBranch();
		const lastAssistant = branch
			.slice()
			.reverse()
			.find(
				(e): e is SessionEntry & { type: "message"; message: AssistantMessage } =>
					e.type === "message" && e.message.role === "assistant",
			)?.message;

		const { usage, metrics } = collectUsageAndMetrics(ctx, entries, historyStartIdx, priorCompactions, settled);
		const checkEval = gate.evaluate();
		const postEditCheck =
			declaredChecks.length > 0 || checkEval.edited
				? {
						edited: checkEval.edited,
						verified: checkEval.verified,
						mutationSeq: checkEval.mutationSeq,
						results: checkEval.results,
					}
				: undefined;

		let handback = reportedHandback;
		const errorText = (!handback && lastAssistant?.errorMessage) || fallbackError;
		const status: ChildResult["status"] = errorText ? "failed" : "completed";
		let outcome: TaskOutcome | undefined = handback?.outcome;

		if (!errorText && !handback) {
			const fallbackSummary = messageText(lastAssistant).trim() || "(worker exited without calling herald_report)";
			const unverifiedDone = declaredChecks.length > 0 && !checkEval.verified;
			outcome = unverifiedDone ? "partial" : "done";
			handback = {
				outcome,
				summary: fallbackSummary,
				...(unverifiedDone
					? { blockers: [`Declared checks were not verified: ${checkEval.pendingChecks.join(", ")}`] }
					: {}),
			};
		}

		const sessionFile = (
			ctx.sessionManager as unknown as { getSessionFile?: () => string | undefined }
		).getSessionFile?.();
		const reportPath = await writeRunReportMarkdown(runDir, {
			runId: path.basename(runDir),
			name: peerConfig?.agentName ?? "worker",
			mode,
			isolation,
			workspaceDir: ctx.cwd || workspaceRoot,
			status,
			outcome,
			summary: handback?.summary ?? errorText ?? "",
			postEditCheck,
			error: errorText,
		}).catch(() => undefined);

		const result: ChildResult = {
			version: 1,
			status,
			...(outcome ? { outcome } : {}),
			...(handback ? { handback, output: handback.summary } : {}),
			...(errorText ? { error: errorText } : {}),
			...(lastAssistant?.stopReason ? { stopReason: lastAssistant.stopReason } : {}),
			...(sessionFile ? { sessionFile } : {}),
			...(observedModel
				? {
						provider: observedModel.provider,
						model: observedModel.model,
						thinking: observedModel.thinking,
						observed: observedModel,
					}
				: {}),
			...(usage ? { usage } : {}),
			metrics,
			recentSteps: recentSteps.slice(-8),
			startedToolCalls,
			touchedFiles: [...touchedFiles],
			ranMutatingBash,
			...(postEditCheck ? { postEditCheck } : {}),
			...(reportPath ? { reportPath } : {}),
			finishedAt: Date.now(),
		};
		await writeJsonAtomic(resultPath, result).catch(() => {});
	};

	if (options.error) {
		pi.on("input", async (_event, ctx) => {
			await finalize(ctx, false, options.error);
			ctx.shutdown();
			return { action: "handled" as const };
		});
	}

	pi.on("agent_settled", async (event, ctx) => {
		if (
			!event.aborted &&
			peerConfig &&
			peerMailbox?.claimTurnContinuation(peerConfig.peerGroup, peerConfig.agentName)
		) {
			pi.sendUserMessage(
				`New unread peer message(s) arrived while you were working. Call \`${PEER_INBOX_TOOL_NAME}\`, incorporate any decisive points, and submit an updated \`${HANDBACK_TOOL_NAME}\`.`,
			);
			return;
		}
		await finalize(ctx, true, event.aborted ? "Subagent aborted." : undefined);
		ctx.shutdown();
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		if (!finalized) {
			await finalize(ctx, false, "Subagent session shut down before settling.");
		}
	});
}

export async function registerChild(pi: ExtensionAPI): Promise<void> {
	const resultPath = process.env.PI_HERALD_RESULT;
	if (!resultPath) {
		console.error("[herald] PI_HERALD_RESULT is required in child mode.");
		return;
	}
	const runDir = path.dirname(resultPath);
	const rawMode = process.env.PI_HERALD_MODE;
	const mode: TaskMode =
		rawMode && (TASK_MODES as readonly string[]).includes(rawMode) ? (rawMode as TaskMode) : "write";
	const isolation: IsolationMode = process.env.PI_HERALD_ISOLATION === "clone" ? "clone" : "shared";
	const workspaceDir = process.env.PI_HERALD_WORKSPACE_DIR || process.cwd();

	let checks: string[] = [];
	let scope: string[] = [];
	let rolePrompt: string | undefined;
	let contractText: string | undefined;
	let peerConfig: PeerChildConfig | undefined;
	let launchError: string | undefined;

	try {
		if (process.env.PI_HERALD_SYSTEM_PROMPT_FILE) {
			rolePrompt = (await readFile(process.env.PI_HERALD_SYSTEM_PROMPT_FILE, "utf8")).trim() || undefined;
		}
		if (process.env.PI_HERALD_CONTRACT_FILE) {
			contractText = (await readFile(process.env.PI_HERALD_CONTRACT_FILE, "utf8")).trim() || undefined;
		}
		const parsedChecks: unknown = JSON.parse(process.env.PI_HERALD_CHECKS ?? "[]");
		if (Array.isArray(parsedChecks)) {
			checks = parsedChecks.filter((c): c is string => typeof c === "string" && c.trim().length > 0);
		}
		const parsedScope: unknown = JSON.parse(process.env.PI_HERALD_SCOPE ?? "[]");
		if (Array.isArray(parsedScope)) {
			scope = parsedScope.filter((s): s is string => typeof s === "string" && s.trim().length > 0);
		}
		if (process.env.PI_HERALD_PEERS) {
			peerConfig = parsePeerChildConfig(process.env.PI_HERALD_PEERS);
		}
	} catch (err) {
		launchError = `Failed to load child launch configuration: ${errorMessage(err)}`;
	}

	registerChildReporter(pi, resultPath, {
		mode,
		isolation,
		workspaceDir,
		scope,
		checks,
		contractText,
		rolePrompt,
		peerConfig,
		error: launchError,
	});

	const ownerPid = Number(process.env.PI_HERALD_OWNER_PID);
	if (Number.isSafeInteger(ownerPid) && ownerPid > 1) {
		let timer: ReturnType<typeof setInterval> | undefined;
		pi.on("session_start", async (_event, ctx) => {
			await writeFile(path.join(runDir, "worker.pid"), String(process.pid), { mode: 0o600 }).catch(() => {});
			const check = () => {
				if (!confirmedProcessExit(ownerPid)) return;
				if (timer) clearInterval(timer);
				ctx.abort();
				ctx.shutdown();
			};
			timer = setInterval(check, 2000);
			timer.unref?.();
			check();
		});
		pi.on("session_shutdown", () => {
			if (timer) clearInterval(timer);
		});
	}
}
