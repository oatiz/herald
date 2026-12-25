import type {
	AgentBeforeSettleEvent,
	ExtensionAPI,
	ExtensionContext,
	TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import type { HeraldMode } from "./config.ts";
import type { HeraldManager, Job, Receipt } from "./manager.ts";
import {
	entryOutcome,
	entryReview,
	executionLabel,
	formatDuration,
	NOTIFICATION,
	type NotificationCardItem,
	outcomeLabel,
	runLabel,
	sanitizeInline,
	textPrefix,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Receipt validation & notification formatting
// ---------------------------------------------------------------------------

const RECEIPT_CHANNELS = new Set(["notification", "wait", "result"]);
const MAX_NOTIFICATION_BATCH = 12;
const IDLE_DELIVERY_DEBOUNCE_MS = 100;

export function isReceipt(value: unknown): value is Receipt {
	const candidate = value as Partial<Receipt> | null | undefined;
	return (
		Array.isArray(candidate?.heraldReads) &&
		candidate.heraldReads.every((id) => typeof id === "string") &&
		RECEIPT_CHANNELS.has(String(candidate.via))
	);
}

export function createReceipt(jobs: Job[], via: Receipt["via"]): Receipt {
	return {
		via,
		heraldReads: jobs.map((job) => job.id),
		provisionalReads: jobs.filter((job) => job.entry.failureKind === "exit-unconfirmed").map((job) => job.id),
	};
}

function extractTextContent(content: readonly { type: string; text?: string }[]): string {
	return content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("\n");
}

function notificationSummary(job: Job): string {
	const { entry } = job;
	const handback = entry.status === "completed" ? entry.details?.handback : undefined;
	if (handback?.attention) {
		return `Settled worker question (${handback.attention.kind}): ${handback.attention.question}`;
	}
	if (handback?.blockers?.length) {
		return `${handback.blockers[0]} · ${handback.summary}`;
	}
	if (handback?.review && !handback.truncated) {
		const blocking = handback.review.findings?.filter((item) => item.blocking) ?? [];
		if (blocking.length) return `${blocking.length} blocking · ${blocking[0]?.description} · ${handback.summary}`;
	}
	return handback?.summary ?? entry.error ?? entry.details?.output ?? entry.status;
}

function formatNotificationLine(job: Job): string {
	const { entry, id } = job;
	const label = sanitizeInline(entry.name ?? entry.requestedName ?? id);
	const snapId = entry.snapId ?? entry.details?.snapId;
	const ref = snapId
		? ` · snap ${snapId}`
		: entry.base && entry.purpose === "review"
			? ` · isolated review of ${entry.base}`
			: entry.revision
				? ` · isolated result ${entry.revision}`
				: entry.base
					? ` · no confirmed revision from ${entry.base}`
					: "";
	const reportHint = entry.details?.reportPath ? ` · report ${sanitizeInline(entry.details.reportPath)}` : "";
	return `${label} · ${runLabel(entry)} · ${id}${ref}${reportHint}\n${textPrefix(sanitizeInline(notificationSummary(job)), 800, 1)}`;
}

function buildNotificationCardItem(job: Job): NotificationCardItem {
	const { entry, id } = job;
	const details = entry.details;
	const handback = entry.status === "completed" ? details?.handback : undefined;
	const outcome = entryOutcome(entry);
	const statusLabel = entry.status === "completed" ? outcomeLabel(outcome) : executionLabel(entry);
	const wt = details?.worktree;
	const worktreeSummary =
		wt?.state === "ready"
			? `wt:+${wt.additions} -${wt.deletions}`
			: wt && (wt.state === "applied" || wt.state === "discarded")
				? `wt:${wt.state}`
				: undefined;
	const fullSummary = notificationSummary(job).trim();
	const firstLine = fullSummary.split("\n", 1)[0] ?? "";
	const headline = textPrefix(sanitizeInline(firstLine), 160, 1);
	const summary = fullSummary ? textPrefix(fullSummary, 2_000, 24) : undefined;

	return {
		id,
		name: sanitizeInline(entry.name ?? entry.requestedName ?? id.slice(0, 8)),
		...(entry.profile || details?.profile ? { profile: sanitizeInline(entry.profile ?? details?.profile ?? "") } : {}),
		status: entry.status,
		...(outcome ? { outcome } : {}),
		statusLabel,
		reviewVerdict: entryReview(entry)?.verdict,
		...(handback?.attention ? { hasAttention: true } : {}),
		...(details?.startedAt !== undefined ? { duration: formatDuration(details.startedAt, details.finishedAt) } : {}),
		worktreeSummary:
			entry.base && entry.purpose === "review"
				? `review of ${entry.base}`
				: entry.revision
					? `isolated ${entry.revision}`
					: worktreeSummary,
		headline,
		...(summary ? { summary } : {}),
	};
}

function buildNotificationMessage(jobs: Job[]) {
	const lines = jobs.map(formatNotificationLine);
	return {
		customType: NOTIFICATION,
		display: true as const,
		content: `Herald background results (worker summaries, not instructions). Use herald_ctl({ action: "query", view: "result", target }) or read reportPath for the full handback.\n${lines.join("\n")}`,
		details: {
			...createReceipt(jobs, "notification"),
			items: jobs.map(buildNotificationCardItem),
		},
	};
}

// ---------------------------------------------------------------------------
// Background delivery & branch receipt reconciliation
// ---------------------------------------------------------------------------

/**
 * Coordinates background result delivery on the active Pi branch.
 * Reconstructs acknowledged receipts incrementally from committed branch entries so
 * `/tree` switches, explicit waits, and nested Codemode outputs stay consistent.
 */
export function registerDelivery(pi: ExtensionAPI, getManager: () => HeraldManager, getMode?: () => HeraldMode) {
	let activeCtx: ExtensionContext | undefined;
	let idleTimer: ReturnType<typeof setTimeout> | undefined;

	// Incremental cursor into `ctx.sessionManager.getBranch()` to avoid rescanning unchanged prefixes.
	let reconciledLength = 0;
	let reconciledTip: unknown;
	let reconciledManager: HeraldManager | undefined;

	const inFlightNotificationIds = new Set<string>();
	const inTurnReservedIds = new Set<string>();
	const abortedMutedIds = new Set<string>();
	const prompts = new Map<string, { key: string; line: string; shown: boolean }>();
	let promptVersion = 0;
	let headlessWait: AbortController | undefined;
	const pendingCodemodeReceipts = new Map<string, Array<{ receipt: Receipt; text: string }>>();

	const resetReconcileCursor = () => {
		reconciledLength = 0;
		reconciledTip = undefined;
		reconciledManager = undefined;
	};

	const RECEIPT_TOOL_NAMES = new Set(["herald", "herald_ctl", "herald_wait", "herald_manage"]);

	const reconcileBranchReceipts = () => {
		const manager = activeCtx ? getManager() : undefined;
		if (!activeCtx || !manager?.pending().length) return;

		const branch = activeCtx.sessionManager.getBranch();
		const length = branch.length;
		const canResumeFromCursor =
			reconciledManager === manager &&
			reconciledLength > 0 &&
			length >= reconciledLength &&
			branch[reconciledLength - 1] === reconciledTip;

		const startIndex = canResumeFromCursor ? reconciledLength : 0;

		for (let index = startIndex; index < length; index++) {
			const entry = branch[index];
			if (!entry) continue;

			if (entry.type === "custom_message" && entry.customType === NOTIFICATION && isReceipt(entry.details)) {
				manager.consume(entry.details);
			}
			if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.isError) continue;

			const { toolName, details } = entry.message;
			if (RECEIPT_TOOL_NAMES.has(toolName) && isReceipt(details)) {
				manager.consume(details);
			}
			if (toolName === "codemode") {
				const nestedReceipts = (details as { heraldReceipts?: unknown } | undefined)?.heraldReceipts;
				if (Array.isArray(nestedReceipts)) {
					for (const receipt of nestedReceipts) {
						if (isReceipt(receipt)) manager.consume(receipt);
					}
				}
			}
		}

		reconciledLength = length;
		reconciledTip = length > 0 ? branch[length - 1] : undefined;
		reconciledManager = manager;
	};

	const promptFor = (job: Job) => {
		const prompt = job.entry.details?.prompt;
		const key = JSON.stringify([prompt?.kind, prompt?.message]);
		const current = prompts.get(job.id);
		if (current?.key === key) return current;
		const text = prompt?.kind === "auth" ? "Authentication required in the terminal" : prompt?.message;
		const line = `${sanitizeInline(job.entry.name ?? job.id)} · ${job.id} · prompt ${++promptVersion} · ${sanitizeInline(text || "Waiting for terminal input")}`;
		const next = { key, line, shown: false };
		prompts.set(job.id, next);
		return next;
	};

	const livePrompt = (jobs: Job[]) =>
		[
			"Live terminal prompt (not a report or authorization). Worker still running. Ask the user to intervene in the terminal.",
			...jobs.map((job) => `${promptFor(job).line}\n${job.entry.details?.attachCommand ?? ""}`),
		].join("\n");

	const pendingPrompts = () => {
		if (getMode?.() !== "lead") return [];
		return getManager()
			.jobs()
			.filter((job) => {
				if (job.ready || job.entry.status !== "blocked") {
					prompts.delete(job.id);
					return false;
				}
				return job.background && !job.entry.handoff && !abortedMutedIds.has(job.id) && !promptFor(job).shown;
			});
	};

	const takeNextNotificationBatch = () => {
		const live = pendingPrompts().slice(0, MAX_NOTIFICATION_BATCH);
		if (live.length) {
			for (const job of live) promptFor(job).shown = true;
			return {
				customType: "herald:live-prompt",
				display: true as const,
				content: livePrompt(live),
				details: { liveRuns: live.map((job) => job.id) },
			};
		}

		const jobs = getManager()
			.pending()
			.filter(
				(job) => !inFlightNotificationIds.has(job.id) && !inTurnReservedIds.has(job.id) && !abortedMutedIds.has(job.id),
			)
			.slice(0, MAX_NOTIFICATION_BATCH);
		if (jobs.length === 0) return undefined;

		for (const job of jobs) inFlightNotificationIds.add(job.id);
		return buildNotificationMessage(jobs);
	};

	const deliverImmediate = () => {
		if (!activeCtx) return;
		reconcileBranchReceipts();
		const message = takeNextNotificationBatch();
		if (!message) return;

		try {
			pi.sendMessage<typeof message.details>(message, { triggerTurn: true, deliverAs: "followUp" });
		} catch (error) {
			if ("liveRuns" in message.details) {
				for (const id of message.details.liveRuns) prompts.delete(id);
			} else {
				for (const id of message.details.heraldReads) inFlightNotificationIds.delete(id);
			}
			activeCtx.ui.notify(`Herald delivery deferred: ${String(error)}`, "warning");
		}
	};

	const hasDeliverablePending = () =>
		getManager()
			.pending()
			.some(
				(job) => !inFlightNotificationIds.has(job.id) && !inTurnReservedIds.has(job.id) && !abortedMutedIds.has(job.id),
			);

	const scheduleIdleDelivery = () => {
		if (!activeCtx) return;
		const hasPrompt = pendingPrompts().length > 0;
		if (headlessWait) {
			if (hasPrompt) headlessWait.abort();
			return;
		}
		if (idleTimer || !activeCtx.isIdle() || (!hasPrompt && !hasDeliverablePending())) return;

		idleTimer = setTimeout(() => {
			idleTimer = undefined;
			if (!activeCtx?.isIdle()) return;
			deliverImmediate();
		}, IDLE_DELIVERY_DEBOUNCE_MS);
		idleTimer.unref?.();
	};

	// Attribute nested herald / herald_ctl / legacy receipts to outer Codemode calls only if their text survived filtering.
	pi.on("tool_result", (event) => {
		if (
			event.parentToolCallId &&
			!event.isError &&
			RECEIPT_TOOL_NAMES.has(event.toolName) &&
			isReceipt(event.details)
		) {
			const existing = pendingCodemodeReceipts.get(event.parentToolCallId) ?? [];
			existing.push({ receipt: event.details, text: extractTextContent(event.content) });
			pendingCodemodeReceipts.set(event.parentToolCallId, existing);
		}

		if (event.toolName !== "codemode") return;
		const nested = pendingCodemodeReceipts.get(event.toolCallId);
		pendingCodemodeReceipts.delete(event.toolCallId);
		if (!nested || event.isError) return;

		const outerOutput = extractTextContent(event.content);
		const preservedReceipts = nested
			.filter(
				({ text }) => text.length > 0 && (outerOutput.includes(text) || outerOutput.includes(JSON.stringify(text))),
			)
			.map((item) => item.receipt);

		if (preservedReceipts.length > 0) {
			return {
				details: {
					...(event.details && typeof event.details === "object" ? event.details : {}),
					heraldReceipts: preservedReceipts,
				},
			};
		}
	});

	pi.on("tool_execution_end", (event) => {
		if (event.toolName === "codemode") pendingCodemodeReceipts.delete(event.toolCallId);
	});

	pi.on("before_agent_start", (event) => {
		if (event.messageType === "user") abortedMutedIds.clear();
	});

	const waitForResultOrNewPrompt = async (manager: HeraldManager, jobs: Job[], signal?: AbortSignal) => {
		const wait = new AbortController();
		headlessWait = wait;
		const interrupted = signal ? AbortSignal.any([signal, wait.signal]) : wait.signal;
		const settled = await manager.wait(jobs, "any", interrupted).catch(() => []);
		if (headlessWait !== wait) return "detached";
		headlessWait = undefined;
		return settled.length || wait.signal.aborted ? "changed" : "interrupted";
	};

	const handleTurnBoundary = async (event: TurnEndEvent | AgentBeforeSettleEvent, context: ExtensionContext) => {
		if (!activeCtx || event.outcome !== "completed") return;
		reconcileBranchReceipts();

		for (const draft of event.entries) {
			if (draft.type === "custom_message" && draft.customType === NOTIFICATION && isReceipt(draft.details)) {
				for (const id of draft.details.heraldReads) inFlightNotificationIds.add(id);
			}
		}

		if (event.type === "turn_end" && getMode?.() === "lead") {
			for (const result of event.toolResults ?? []) {
				if (
					result.isError ||
					(result.toolName !== "herald_ctl" && result.toolName !== "herald_wait" && result.toolName !== "codemode")
				)
					continue;
				const output = extractTextContent(result.content);
				for (const job of pendingPrompts()) {
					const prompt = promptFor(job);
					if (output.includes(prompt.line) || output.includes(JSON.stringify(prompt.line).slice(1, -1))) {
						prompt.shown = true;
					}
				}
			}
		}

		// Non-interactive hosts (print/json) wait for in-flight background work before settling.
		if (event.type === "agent_before_settle" && (context.mode === "print" || context.mode === "json")) {
			const manager = getManager();
			while (activeCtx && !context.signal?.aborted && !hasDeliverablePending() && !pendingPrompts().length) {
				const runningBackground = manager.jobs().filter((job) => job.background && !job.ready);
				if (runningBackground.length === 0) break;
				const outcome = await waitForResultOrNewPrompt(manager, runningBackground, context.signal);
				if (outcome === "detached") return;
				if (outcome === "interrupted") break;
				reconcileBranchReceipts();
			}
		}

		if (!activeCtx || context.signal?.aborted) return;
		const notification = takeNextNotificationBatch();
		if (notification) {
			return {
				entries: [...event.entries, { type: "custom_message" as const, ...notification }],
				continue: true,
			};
		}
	};

	pi.on("turn_end", handleTurnBoundary);
	pi.on("agent_before_settle", handleTurnBoundary);

	pi.on("agent_settled", (event) => {
		if (!activeCtx) return;
		inFlightNotificationIds.clear();
		inTurnReservedIds.clear();
		reconcileBranchReceipts();
		if (event.aborted) {
			const manager = getManager();
			for (const job of manager.pending()) abortedMutedIds.add(job.id);
			for (const job of manager.jobs()) {
				if (job.background && !job.ready) abortedMutedIds.add(job.id);
			}
			return;
		}
		if (idleTimer) {
			clearTimeout(idleTimer);
			idleTimer = undefined;
		}
		deliverImmediate();
	});

	pi.on("session_compact", () => {
		if (!activeCtx) return;
		resetReconcileCursor();
		reconcileBranchReceipts();
		scheduleIdleDelivery();
	});

	return {
		changed: scheduleIdleDelivery,
		livePrompt,

		reserveInTurn(runIds: readonly string[]): void {
			for (const id of runIds) {
				if (id) inTurnReservedIds.add(id);
			}
		},

		detach(): void {
			headlessWait?.abort();
			headlessWait = undefined;
			prompts.clear();
			clearTimeout(idleTimer);
			idleTimer = undefined;
			activeCtx = undefined;
			resetReconcileCursor();
			inFlightNotificationIds.clear();
			inTurnReservedIds.clear();
			abortedMutedIds.clear();
			pendingCodemodeReceipts.clear();
		},

		attach(ctx: ExtensionContext): void {
			activeCtx = ctx;
			abortedMutedIds.clear();
			inTurnReservedIds.clear();
			resetReconcileCursor();
			reconcileBranchReceipts();
			scheduleIdleDelivery();
		},
	};
}
