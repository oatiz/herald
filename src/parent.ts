import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { type ModelThinkingLevel, StringEnum } from "@earendil-works/pi-ai";
import {
	type AgentToolResult,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	type HeraldConfig,
	isTrustedDirectory,
	loadHeraldConfigSync,
	loadTrustedRootsSync,
	PARENT_POLICY_PROMPT,
	THINKING_LEVELS,
} from "./config.ts";
import { errorMessage, ignoreNotFound, isPlainRecord, readJson, WakeSignal, writeJsonAtomic } from "./io.ts";
import {
	applyCloneSandbox,
	captureRepoCommitId,
	cleanCloneSandbox,
	inheritCloneSandboxForResume,
	inspectCloneSandbox,
	inspectSharedDiff,
	prepareCloneSandbox,
	type RevertToken,
	readSandboxRecord,
	revertRunChanges,
	routeWorkspace,
	sweepExpiredSandboxes,
} from "./jj.ts";
import { PeerMailbox } from "./peer.ts";
import {
	type AvailableModelInfo,
	isEntryResumable,
	type PlannedRunSpec,
	PresetUnavailableError,
	planBatch,
	QuotaCircuitBreaker,
	routeTaskModel,
} from "./plan.ts";
import { archiveQuotaAttempt, type RunExecutor, recoverCoreExit, writeRunReportMarkdown } from "./runner.ts";
import { readSteerAck, requestSteer } from "./steering.ts";
import {
	type BatchDetails,
	type BatchEntry,
	budgetSummaryText,
	type ChangedFileRecord,
	type ContractState,
	DIVERSITY_POLICIES,
	effectiveModel,
	entryOutcome,
	formatDuration,
	HERALD_BATCH_ENTRY,
	HERALD_CONTRACT_ENTRY,
	HERALD_CTL_ACTIONS,
	type HeraldCtlAction,
	type HeraldCtlInput,
	type HeraldInput,
	ISOLATION_MODES,
	isTerminal,
	type ModelChoice,
	NOTIFICATION,
	type NotificationCardItem,
	type RunDetails,
	type RunReceipt,
	runLabel,
	sanitizeInline,
	TASK_MODES,
	type TranscriptLine,
} from "./types.ts";
import {
	renderHeraldCall,
	renderHeraldCtlCall,
	renderHeraldCtlResult,
	renderHeraldResult,
	setupHeraldObserverUi,
} from "./ui.ts";

export const BATCH_FAIR_SHARE_BYTES = 12 * 1024;
export const INSPECT_BUDGET_BYTES = 48 * 1024;

interface ManagedJob {
	id: string;
	batchId: string;
	background: boolean;
	entry: BatchEntry;
	runDir: string;
	dirReady?: Promise<string | undefined>;
	agentDir: string;
	ready: boolean;
	consumed: boolean;
	abortController: AbortController;
	donePromise: Promise<void>;
	resolveDone: () => void;
}

function asJson(val: unknown): AgentToolResult<unknown>["structuredContent"] {
	return JSON.parse(JSON.stringify(val)) as AgentToolResult<unknown>["structuredContent"];
}

function waitPromiseOrAbort(promise: Promise<void>, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Aborted."));
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => reject(signal.reason ?? new Error("Aborted."));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			() => {
				signal.removeEventListener("abort", onAbort);
				resolve();
			},
			(err) => {
				signal.removeEventListener("abort", onAbort);
				reject(err);
			},
		);
	});
}

function toPosixRel(fromDir: string, toPath: string): string {
	return path.relative(fromDir, toPath).split(path.sep).join("/");
}

function resolveScopeFromRoot(originCwd: string, originRoot: string, scope?: readonly string[]): string[] | undefined {
	if (!scope || scope.length === 0) return undefined;
	const sub = toPosixRel(originRoot, originCwd);
	const prefix = sub && sub !== "." && !sub.startsWith("..") ? sub : "";
	return scope.map((s) => {
		const clean = s.replace(/^\.\/+|\/+$/g, "");
		if (!prefix) return clean || ".";
		return clean && clean !== "." ? `${prefix}/${clean}` : prefix;
	});
}

function isPathInScopeList(relPath: string, rootScopes?: readonly string[]): boolean {
	if (!rootScopes || rootScopes.length === 0) return true;
	return rootScopes.some((s) => s === "." || relPath === s || relPath.startsWith(`${s}/`));
}

function listAvailableModels(ctx?: ExtensionContext): AvailableModelInfo[] | undefined {
	const registry = (ctx as unknown as { modelRegistry?: { getAvailable?: () => AvailableModelInfo[] } } | undefined)
		?.modelRegistry;
	if (typeof registry?.getAvailable !== "function") return undefined;
	try {
		const list = registry.getAvailable();
		return Array.isArray(list) && list.length > 0 ? list : undefined;
	} catch {
		return undefined;
	}
}

function currentParentModel(ctx?: ExtensionContext): ModelChoice {
	const raw = ctx as unknown as { model?: { provider?: string; id?: string }; thinkingLevel?: string } | undefined;
	const provider = raw?.model?.provider || "antigravity";
	const model = raw?.model?.id || "gemini-4-neon";
	const thinking = (raw?.thinkingLevel || "medium") as ModelThinkingLevel;
	return { provider, model, thinking };
}

function formatReceiptBlock(r: RunReceipt): string {
	const headerParts = [
		`${r.name} · ${r.status}${r.outcome ? `/${r.outcome}` : ""}`,
		`[${r.mode}/${r.isolation}]`,
		r.runId.slice(0, 8),
	];
	const lines = [headerParts.join(" · "), `Workspace: ${r.workspaceDir}`, `Report: ${r.reportPath}`];
	if (r.changedFiles.length > 0) {
		const previewFiles = r.changedFiles
			.slice(0, 12)
			.map((f) => `${f.status[0]?.toUpperCase()}:${f.path}`)
			.join(", ");
		const more = r.changedFiles.length > 12 ? ` (+${r.changedFiles.length - 12} more)` : "";
		lines.push(`Changed (${r.changedFiles.length}): ${previewFiles}${more}`);
	}
	if (r.mode === "write" && !r.checksVerified) {
		lines.push("Checks: unverified");
	}
	if (r.warnings && r.warnings.length > 0) {
		for (const w of r.warnings) lines.push(`Warning: ${w}`);
	}
	if (r.error) {
		lines.push(`Error: ${r.error}`);
	}
	if (r.summary) {
		lines.push("", r.summary);
	}
	return lines.join("\n");
}

function buildNotificationCardItem(r: RunReceipt, entry: BatchEntry): NotificationCardItem {
	const firstLine = r.summary.split(/\r?\n/).find((l) => l.trim().length > 0) ?? r.error ?? "";
	const failedCheck =
		!r.checksVerified && entry.details?.postEditCheck
			? (entry.details.postEditCheck.results.find((c) => c.exitCode !== undefined && c.exitCode !== 0)?.command ??
				entry.details.postEditCheck.results[0]?.command)
			: undefined;
	return {
		id: r.runId,
		name: r.name,
		mode: r.mode,
		isolation: r.isolation,
		status: r.status,
		outcome: r.outcome,
		statusLabel: runLabel(entry),
		duration: formatDuration(
			entry.details?.startedAt ?? entry.admittedAt,
			entry.details?.finishedAt ?? entry.settledAt,
		),
		workspaceDir: r.workspaceDir,
		changedCount: r.changedFiles.length,
		...(entry.workspaceState ? { workspaceState: entry.workspaceState } : {}),
		...(entry.checks && entry.checks.length > 0 ? { checksVerified: r.checksVerified } : {}),
		...(failedCheck ? { failedCheck } : {}),
		...(r.warnings?.length ? { warningsCount: r.warnings.length } : {}),
		model: `${r.model.provider}/${r.model.model}:${r.model.thinking}`,
		...(r.error ? { error: r.error } : {}),
		headline: sanitizeInline(firstLine).slice(0, 140),
		summary: r.summary,
	};
}

// Count hunk lines, not file headers. Opening a comparison or Diff never scans the workspace.
function lineCounts(diff: string) {
	let additions = 0;
	let deletions = 0;
	let inHunk = false;
	for (const line of diff.split("\n")) {
		if (line.startsWith("diff --git ")) inHunk = false;
		else if (line.startsWith("@@ ")) inHunk = true;
		else if (inHunk && line.startsWith("+")) additions++;
		else if (inHunk && line.startsWith("-")) deletions++;
	}
	return { additions, deletions };
}

class HeraldController {
	private activeCtx?: ExtensionContext;
	private sessionId = "default";
	private branchGeneration = 0;
	private isPlanning = false;
	private contract: ContractState | null = null;
	private readonly jobsById = new Map<string, ManagedJob>();
	private readonly jobOrder: string[] = [];
	private readonly wake = new WakeSignal();
	private readonly pendingNotificationIds = new Set<string>();
	private notificationFlushTimer?: ReturnType<typeof setTimeout>;
	private activeSlots = 0;
	private readonly slotWaiters: Array<() => void> = [];
	private readonly breaker: QuotaCircuitBreaker;

	constructor(
		private readonly pi: ExtensionAPI,
		private readonly configPath: string,
		private readonly baseDir: string,
		private readonly execute: RunExecutor,
		private readonly onStateChange: (ctx?: ExtensionContext) => void,
	) {
		this.breaker = new QuotaCircuitBreaker(path.join(path.dirname(configPath), "quota-cooldowns.json"));
	}

	get sessionDir(): string {
		return path.join(this.baseDir, this.sessionId);
	}

	setPlanning(planning: boolean): void {
		if (this.isPlanning === planning) return;
		this.isPlanning = planning;
		this.onStateChange();
	}

	getPlanning(): boolean {
		return this.isPlanning;
	}

	getBranchMeta() {
		return {
			contract: this.contract,
			isPlanning: this.isPlanning,
			activeSlots: this.activeSlots,
			maxConcurrent: this.config().maxConcurrent,
		};
	}

	getPeerSummary(peerGroup: string, agentName: string): { total: number; unread: number } | undefined {
		try {
			return new PeerMailbox(this.sessionDir).summary(peerGroup, agentName);
		} catch {
			return undefined;
		}
	}

	notifyStateChange(ctx?: ExtensionContext): void {
		this.onStateChange(ctx);
	}

	async persistEntry(job: ManagedJob): Promise<void> {
		await writeJsonAtomic(path.join(job.runDir, "receipt-entry.json"), job.entry).catch(() => {});
	}

	async markCleanedRunIds(runIds: Iterable<string>, ctx?: ExtensionContext): Promise<void> {
		const cleanedSet = new Set(runIds);
		if (cleanedSet.size === 0) return;
		let changed = false;
		for (const job of this.jobsById.values()) {
			if (!cleanedSet.has(job.id)) continue;
			job.entry.workspaceState = "cleaned";
			job.entry.lastApplyConflicts = undefined;
			await this.persistEntry(job);
			changed = true;
		}
		if (changed) this.onStateChange(ctx);
	}

	config(): HeraldConfig {
		return loadHeraldConfigSync(this.configPath);
	}

	private orderedJobs(): ManagedJob[] {
		const out: ManagedJob[] = [];
		for (const id of this.jobOrder) {
			const job = this.jobsById.get(id);
			if (job) out.push(job);
		}
		return out;
	}

	entries(): BatchEntry[] {
		return this.orderedJobs().map((j) => j.entry);
	}

	getContract(): ContractState | null {
		return this.contract;
	}

	setContractSync(
		filePath: string | null,
		source?: string,
	): { ok: boolean; state: ContractState | null; error?: string } {
		if (filePath === null || filePath.trim() === "") {
			this.contract = null;
			this.persistContractEntry(null);
			this.emitContractChanged(source);
			this.onStateChange();
			return { ok: true, state: null };
		}
		const resolved = path.isAbsolute(filePath)
			? filePath
			: path.resolve(this.activeCtx?.cwd ?? process.cwd(), filePath);
		if (!existsSync(resolved)) {
			return { ok: false, state: this.contract, error: `Contract file not found: ${resolved}` };
		}
		try {
			const content = readFileSync(resolved, "utf8");
			const sha256 = createHash("sha256").update(content).digest("hex");
			const state: ContractState = {
				filePath: resolved,
				sha256,
				mountedAt: Date.now(),
				...(source ? { source } : {}),
			};
			this.contract = state;
			this.persistContractEntry(state);
			this.emitContractChanged(source);
			this.onStateChange();
			return { ok: true, state };
		} catch (err) {
			return { ok: false, state: this.contract, error: errorMessage(err) };
		}
	}

	private persistContractEntry(state: ContractState | null): void {
		try {
			this.pi.appendEntry(HERALD_CONTRACT_ENTRY, {
				version: 1,
				parentId: this.sessionId,
				contract: state,
			});
		} catch {}
	}

	private emitContractChanged(source?: string): void {
		this.pi.events?.emit?.("herald:contract:changed", {
			filePath: this.contract?.filePath ?? null,
			sha256: this.contract?.sha256 ?? null,
			source: source ?? "herald",
		});
	}

	syncCtlToolVisibility(): void {
		const getActive = this.pi.getActiveTools?.bind(this.pi);
		const setActive = this.pi.setActiveTools?.bind(this.pi);
		const getAll = this.pi.getAllTools?.bind(this.pi);
		if (!getActive || !setActive) return;

		const active = getActive();
		if (active.length === 0) return;
		const hasHerald = active.includes("herald");
		const hasCtl = active.includes("herald_ctl");
		const shouldHaveCtl = this.jobOrder.length > 0 && hasHerald;

		if (shouldHaveCtl && !hasCtl) {
			const ctlRegistered = !getAll || getAll().some((t) => t.name === "herald_ctl");
			if (ctlRegistered) {
				setActive([...active, "herald_ctl"]);
			}
		} else if (!shouldHaveCtl && hasCtl) {
			setActive(active.filter((name) => name !== "herald_ctl"));
		}
	}

	async syncBranch(ctx: ExtensionContext): Promise<void> {
		this.activeCtx = ctx;
		this.branchGeneration++;
		const nextSessionId = ctx.sessionManager.getSessionId() || "default";
		this.sessionId = nextSessionId;

		for (const job of this.jobsById.values()) {
			if (!job.ready) {
				job.abortController.abort();
			}
		}
		this.jobsById.clear();
		this.jobOrder.length = 0;
		this.pendingNotificationIds.clear();

		// Restore contract state from active branch
		this.contract = null;
		const branch = ctx.sessionManager.getBranch();
		for (const entry of branch) {
			if (entry.type === "custom" && entry.customType === HERALD_CONTRACT_ENTRY && isPlainRecord(entry.data)) {
				if ("parentId" in entry.data && entry.data.parentId !== this.sessionId) continue;
				const rawC = entry.data.contract;
				if (rawC === null) {
					this.contract = null;
				} else if (isPlainRecord(rawC) && typeof rawC.filePath === "string") {
					this.contract = {
						filePath: rawC.filePath,
						sha256: typeof rawC.sha256 === "string" ? rawC.sha256 : "",
						mountedAt: typeof rawC.mountedAt === "number" ? rawC.mountedAt : 0,
					};
				}
			}
		}
		this.emitContractChanged("sync");

		// Restore persisted runs on this branch
		for (const entry of branch) {
			if (entry.type === "custom" && entry.customType === HERALD_BATCH_ENTRY && isPlainRecord(entry.data)) {
				const tasks = Array.isArray(entry.data.tasks) ? entry.data.tasks : [];
				for (const rawTask of tasks) {
					if (!isPlainRecord(rawTask) || typeof rawTask.runId !== "string") continue;
					const runId = rawTask.runId;
					const runDir = path.join(this.sessionDir, "runs", runId);
					const savedEntry =
						(await readJson<BatchEntry>(path.join(runDir, "receipt-entry.json"))) ?? (rawTask as unknown as BatchEntry);
					if (!isTerminal(savedEntry.status)) {
						await recoverCoreExit(runDir).catch(() => false);
						savedEntry.status = "stopped";
						savedEntry.queueReason = undefined;
						savedEntry.waitingOn = undefined;
						savedEntry.error = "Session restarted before worker completed.";
						if (savedEntry.details) {
							savedEntry.details.status = "stopped";
							savedEntry.details.prompt = undefined;
						}
					}
					if (savedEntry.isolation === "clone" && !savedEntry.workspaceState) {
						const sb = await readSandboxRecord(runDir).catch(() => undefined);
						if (sb?.state) savedEntry.workspaceState = sb.state;
					}
					if (existsSync(path.join(runDir, "revert.done"))) {
						savedEntry.workspaceState = "reverted";
						savedEntry.hasRevertToken = false;
					} else if (savedEntry.hasRevertToken === undefined && existsSync(path.join(runDir, "revert.json"))) {
						savedEntry.hasRevertToken = true;
					}
					const agentId = savedEntry.agentId || runId;
					let resolveDone!: () => void;
					const donePromise = new Promise<void>((r) => {
						resolveDone = r;
					});
					resolveDone();
					const job: ManagedJob = {
						id: runId,
						batchId: savedEntry.batchId || "restored",
						background: Boolean(entry.data.background),
						entry: savedEntry,
						runDir,
						agentDir: path.join(this.sessionDir, "agents", agentId),
						ready: true,
						consumed: true,
						abortController: new AbortController(),
						donePromise,
						resolveDone,
					};
					if (!this.jobsById.has(runId)) {
						this.jobOrder.push(runId);
					}
					this.jobsById.set(runId, job);
				}
			}
		}

		this.syncCtlToolVisibility();
		this.onStateChange(ctx);

		// Background 72h TTL orphan sandbox sweep
		const cfg = this.config();
		const sweepGeneration = this.branchGeneration;
		void sweepExpiredSandboxes(this.baseDir, { ttlHours: cfg.worktree.ttlHours ?? 72 })
			.then(async (swept) => {
				if (sweepGeneration !== this.branchGeneration || swept.cleanedRunIds.length === 0) return;
				await this.markCleanedRunIds(swept.cleanedRunIds, ctx);
			})
			.catch(() => {});
	}

	shutdown(): void {
		this.branchGeneration++;
		if (this.notificationFlushTimer) clearTimeout(this.notificationFlushTimer);
		for (const job of this.jobsById.values()) {
			if (!job.ready) job.abortController.abort();
		}
	}

	private async acquireSlot(maxConcurrent: number, signal: AbortSignal): Promise<void> {
		while (this.activeSlots >= maxConcurrent) {
			signal.throwIfAborted();
			await new Promise<void>((resolve, reject) => {
				const onAbort = () => {
					const idx = this.slotWaiters.indexOf(wakeUp);
					if (idx >= 0) this.slotWaiters.splice(idx, 1);
					reject(signal.reason ?? new Error("Aborted waiting for concurrency slot."));
				};
				const wakeUp = () => {
					signal.removeEventListener("abort", onAbort);
					resolve();
				};
				signal.addEventListener("abort", onAbort, { once: true });
				this.slotWaiters.push(wakeUp);
			});
		}
		this.activeSlots++;
	}

	private releaseSlot(): void {
		this.activeSlots = Math.max(0, this.activeSlots - 1);
		const next = this.slotWaiters.shift();
		next?.();
	}

	toReceipt(entry: BatchEntry, summaryBudgetBytes = BATCH_FAIR_SHARE_BYTES): RunReceipt {
		const latestByAgent = new Map<string, BatchEntry>();
		for (const e of this.entries()) latestByAgent.set(e.agentId, e);
		const resumeState = isEntryResumable(entry, { contractHash: this.contract?.sha256 }, latestByAgent);

		const reportPath = entry.details?.reportPath ?? path.join(this.sessionDir, "runs", entry.runId, "report.md");
		const rawSummary = entry.details?.handback?.summary ?? entry.details?.output ?? "";
		const summary = budgetSummaryText(rawSummary, summaryBudgetBytes, reportPath);
		const changedFiles = entry.details?.changedFiles ?? [];
		const checksVerified =
			entry.checks && entry.checks.length > 0 ? Boolean(entry.details?.postEditCheck?.verified) : true;

		return {
			runId: entry.runId,
			agentId: entry.agentId,
			name: entry.name,
			mode: entry.mode,
			isolation: entry.isolation,
			status: entry.status,
			...(entryOutcome(entry) ? { outcome: entryOutcome(entry) } : {}),
			workspaceDir: entry.workspaceDir,
			originDir: entry.originCwd,
			changedFiles,
			checksVerified,
			resumable: resumeState.resumable,
			reportPath,
			summary,
			model: effectiveModel(entry),
			...(entry.details?.warnings?.length ? { warnings: entry.details.warnings } : {}),
			...(entry.error ? { error: entry.error } : {}),
			...(entry.details?.usage ? { usage: entry.details.usage } : {}),
			...(entry.details?.metrics ? { metrics: entry.details.metrics } : {}),
		};
	}

	formatReceipts(
		entries: readonly BatchEntry[],
		totalBudgetBytes = BATCH_FAIR_SHARE_BYTES,
	): {
		text: string;
		receipts: RunReceipt[];
	} {
		const count = Math.max(1, entries.length);
		const perRunBudget = Math.max(1024, Math.floor(totalBudgetBytes / count));
		const receipts = entries.map((e) => this.toReceipt(e, perRunBudget));
		const text = receipts.map((r) => formatReceiptBlock(r)).join("\n\n");
		return { text, receipts };
	}

	resolveTargets(target?: string | string[]): ManagedJob[] {
		const allJobs = this.orderedJobs();
		if (!target) {
			const active = allJobs.filter((j) => !j.ready);
			if (active.length > 0) return active;
			const unconsumed = allJobs.filter((j) => j.ready && j.background && !j.consumed);
			if (unconsumed.length > 0) return unconsumed;
			return allJobs;
		}

		const tokens = (Array.isArray(target) ? target : [target]).map((t) => t.trim()).filter(Boolean);
		if (tokens.length === 0) {
			throw new Error("Target must not be empty.");
		}

		const resolved: ManagedJob[] = [];
		const seen = new Set<string>();

		for (const rawTok of tokens) {
			const tok = rawTok.replace(/^(?:run|agent|batch):/, "");
			const batchMatches = allJobs.filter((j) => j.batchId === tok);
			if (batchMatches.length > 0) {
				for (const bm of batchMatches) {
					if (!seen.has(bm.id)) {
						seen.add(bm.id);
						resolved.push(bm);
					}
				}
				continue;
			}

			const direct =
				this.jobsById.get(tok) ??
				allJobs.findLast((j) => j.entry.name === tok || j.entry.agentId === tok || j.id.startsWith(tok));
			if (!direct) {
				throw new Error(`No Herald worker or run matching "${rawTok}" on this branch.`);
			}
			if (!seen.has(direct.id)) {
				seen.add(direct.id);
				resolved.push(direct);
			}
		}
		return resolved;
	}

	async dispatch(
		input: HeraldInput,
		ctx: ExtensionContext,
		callerSignal?: AbortSignal,
		onProgress?: (details: BatchDetails) => void,
	): Promise<{ ok: true; batchId: string; background: boolean; jobs: ManagedJob[] } | { ok: false; error: string }> {
		this.activeCtx = ctx;
		const cfg = this.config();
		const agentDir = getAgentDir();
		const trustedRoots = loadTrustedRootsSync(agentDir, ctx.cwd, ctx.isProjectTrusted());

		const parentModel = currentParentModel(ctx);
		const plan = planBatch(input, {
			parentCwd: ctx.cwd,
			isParentTrusted: ctx.isProjectTrusted(),
			trustedRoots,
			isPlanning: this.isPlanning,
			contractHash: this.contract?.sha256,
			config: cfg,
			parentModel,
			availableModels: listAvailableModels(ctx),
			existingEntries: this.entries(),
			breaker: this.breaker,
		});

		if (!plan.ok) {
			return { ok: false, error: plan.error };
		}

		// Archive older same-name entries as `name#1` before committing new runs
		for (const spec of plan.runs) {
			if (spec.archivedExistingAgent) {
				for (const job of this.jobsById.values()) {
					if (
						job.entry.agentId === spec.archivedExistingAgent.agentId &&
						job.entry.name === spec.archivedExistingAgent.oldName
					) {
						job.entry.archivedFrom = job.entry.archivedFrom ?? spec.archivedExistingAgent.oldName;
						job.entry.name = spec.archivedExistingAgent.archivedName;
						await writeJsonAtomic(path.join(job.runDir, "receipt-entry.json"), job.entry).catch(() => {});
					}
				}
			}
		}

		const createdJobs: ManagedJob[] = [];
		const batchJobsByName = new Map<string, ManagedJob>();
		const generation = this.branchGeneration;

		for (const spec of plan.runs) {
			const runDir = path.join(this.sessionDir, "runs", spec.runId);
			const agentStorageDir = path.join(this.sessionDir, "agents", spec.agentId);
			const priorJob = spec.isResume
				? [...this.jobsById.values()].findLast((j) => j.entry.agentId === spec.agentId)
				: undefined;

			const initialWorkspaceDir =
				spec.isResume && priorJob
					? priorJob.entry.workspaceDir
					: spec.isolation === "clone"
						? path.join(runDir, "sandbox")
						: spec.originCwd;

			const entry: BatchEntry = {
				runId: spec.runId,
				batchId: spec.batchId,
				agentId: spec.agentId,
				name: spec.name,
				task: spec.task,
				...(spec.seatGroup ? { seatGroup: spec.seatGroup } : {}),
				mode: spec.mode,
				isolation: spec.isolation,
				status: "queued",
				originCwd: spec.originCwd,
				workspaceDir: initialWorkspaceDir,
				...(spec.isolation === "clone" ? { workspaceState: "active" as const } : {}),
				...(spec.scope ? { scope: spec.scope } : {}),
				...(spec.checks ? { checks: spec.checks } : {}),
				...(spec.peers ? { peers: spec.peers } : {}),
				...(spec.peerGroup ? { peerGroup: spec.peerGroup } : {}),
				...(spec.after ? { after: spec.after, queueReason: "after" as const, waitingOn: [...spec.after] } : {}),
				...(spec.preamble ? { preamble: spec.preamble } : {}),
				...(spec.contractHash ? { contractHash: spec.contractHash } : {}),
				admittedAt: Date.now(),
				modelPlan: spec.modelPlan,
			};

			let resolveDone!: () => void;
			const donePromise = new Promise<void>((r) => {
				resolveDone = r;
			});
			const job: ManagedJob = {
				id: spec.runId,
				batchId: spec.batchId,
				background: plan.background,
				entry,
				runDir,
				agentDir: agentStorageDir,
				ready: false,
				consumed: !plan.background,
				abortController: new AbortController(),
				donePromise,
				resolveDone,
			};
			this.jobsById.set(job.id, job);
			this.jobOrder.push(job.id);
			createdJobs.push(job);
			batchJobsByName.set(spec.name, job);
		}

		try {
			this.pi.appendEntry(HERALD_BATCH_ENTRY, {
				batchId: plan.batchId,
				background: plan.background,
				tasks: createdJobs.map((j) => j.entry),
			});
		} catch {}
		this.syncCtlToolVisibility();
		this.onStateChange(ctx);

		const emitBatchProgress =
			!plan.background && onProgress
				? () => {
						onProgress({
							background: false,
							batchId: plan.batchId,
							tasks: createdJobs.map((j) => j.entry),
						});
					}
				: undefined;
		emitBatchProgress?.();

		for (const spec of plan.runs) {
			const job = batchJobsByName.get(spec.name);
			if (job) {
				void this.executeJobLifecycle(
					job,
					spec,
					batchJobsByName,
					cfg,
					parentModel,
					trustedRoots,
					generation,
					emitBatchProgress,
				);
			}
		}

		if (plan.background) {
			// A steer may follow the background receipt immediately. The lifecycle handles mkdir failures.
			await Promise.allSettled(createdJobs.map((job) => job.dirReady));
		} else {
			const abortFwd = () => {
				this.stopJobs(createdJobs);
			};
			callerSignal?.addEventListener("abort", abortFwd, { once: true });
			try {
				await Promise.all(createdJobs.map((j) => j.donePromise));
			} finally {
				callerSignal?.removeEventListener("abort", abortFwd);
			}
		}

		return { ok: true, batchId: plan.batchId, background: plan.background, jobs: createdJobs };
	}

	private async executeJobLifecycle(
		job: ManagedJob,
		spec: PlannedRunSpec,
		batchJobsByName: ReadonlyMap<string, ManagedJob>,
		cfg: HeraldConfig,
		parentModel: ModelChoice,
		trustedRoots: readonly string[],
		generation: number,
		onProgress?: () => void,
	): Promise<void> {
		let slotAcquired = false;
		try {
			job.dirReady = mkdir(job.runDir, { recursive: true, mode: 0o700 });
			await job.dirReady;

			// 1. Wait for `after` dependencies
			if (spec.after && spec.after.length > 0) {
				const remaining = new Set(spec.after);
				job.entry.queueReason = "after";
				job.entry.waitingOn = [...remaining];
				this.onStateChange();
				onProgress?.();
				for (const depName of spec.after) {
					const depJob =
						batchJobsByName.get(depName) ?? [...this.jobsById.values()].findLast((j) => j.entry.name === depName);
					if (depJob) {
						await waitPromiseOrAbort(depJob.donePromise, job.abortController.signal);
						if (depJob.entry.status !== "completed" || entryOutcome(depJob.entry) === "blocked") {
							throw new Error(`Skipped because dependency "${depName}" settled as ${runLabel(depJob.entry)}.`);
						}
					}
					remaining.delete(depName);
					job.entry.waitingOn = remaining.size > 0 ? [...remaining] : undefined;
					this.onStateChange();
					onProgress?.();
				}
			}

			job.abortController.signal.throwIfAborted();
			if (this.activeSlots >= cfg.maxConcurrent) {
				job.entry.queueReason = "slot";
				job.entry.waitingOn = undefined;
				this.onStateChange();
				onProgress?.();
			}
			await this.acquireSlot(cfg.maxConcurrent, job.abortController.signal);
			slotAcquired = true;

			// 2. Prepare workspace or pre-run shared snapshot
			job.entry.queueReason = "preparing";
			job.entry.waitingOn = undefined;
			this.onStateChange();
			onProgress?.();
			let contractFile: string | undefined;
			const contractParts: string[] = [];
			if (this.contract && existsSync(this.contract.filePath)) {
				const cText = (await readFile(this.contract.filePath, "utf8")).trim();
				if (cText) contractParts.push(cText);
			}
			if (spec.preamble?.trim()) {
				contractParts.push(spec.preamble.trim());
			}
			if (contractParts.length > 0) {
				contractFile = path.join(job.runDir, "contract.md");
				await writeFile(contractFile, `${contractParts.join("\n\n")}\n`, { encoding: "utf8", mode: 0o600 });
			}

			if (spec.isolation === "clone") {
				if (spec.isResume) {
					const priorJob = this.orderedJobs().findLast((j) => j.id !== job.id && j.entry.agentId === spec.agentId);
					if (priorJob) {
						const inherited = await inheritCloneSandboxForResume(priorJob.runDir, job.runDir, spec.runId);
						if (inherited) {
							job.entry.workspaceDir = inherited.workerCwd;
						}
					}
				} else {
					const sb = await prepareCloneSandbox({
						runId: spec.runId,
						runDir: job.runDir,
						cwd: spec.originCwd,
						scope: spec.scope,
						config: cfg.worktree,
						signal: job.abortController.signal,
					});
					job.entry.workspaceDir = sb.workerCwd;
				}
			} else if (spec.mode === "write" && spec.isolation === "shared") {
				const routed = await routeWorkspace(spec.originCwd, spec.scope, {
					maxAutoRepos: cfg.worktree.maxAutoRepos,
					signal: job.abortController.signal,
				});
				const snapshots: Array<{ repoRoot: string; relPrefix: string; preCommitId: string }> = [];
				for (const member of routed.members) {
					const preCommitId = await captureRepoCommitId(member.repoRoot, {
						maxNewFileMiB: cfg.worktree.maxNewFileMiB,
						signal: job.abortController.signal,
					});
					snapshots.push({
						repoRoot: member.repoRoot,
						relPrefix: member.relPath === "." ? "" : member.relPath,
						preCommitId,
					});
				}
				if (snapshots.length > 0) {
					job.entry.preRepoSnapshots = snapshots;
					job.entry.preRepoRoot = snapshots[0]?.repoRoot;
					job.entry.preCommitId = snapshots[0]?.preCommitId;
				}
			}

			await writeJsonAtomic(path.join(job.runDir, "receipt-entry.json"), job.entry);

			// 3. Execute child worker (with 1 automatic quota failover retry for fresh 0-tool runs)
			let currentModelPlan = spec.modelPlan;
			let details: RunDetails | undefined;

			for (let attempt = 0; attempt < 2; attempt++) {
				job.abortController.signal.throwIfAborted();
				job.entry.modelPlan = currentModelPlan;
				job.entry.status = "running";
				job.entry.queueReason = undefined;
				job.entry.waitingOn = undefined;
				this.onStateChange();
				onProgress?.();

				details = await this.execute(
					{
						parentSessionId: this.sessionId,
						runId: spec.runId,
						runDir: job.runDir,
						agentId: spec.agentId,
						agentSessionDir: path.join(job.agentDir, "session"),
						piSessionId: attempt === 0 ? spec.agentId : spec.runId,
						priorSessionFile: spec.priorSessionFile,
						name: spec.name,
						mode: spec.mode,
						isolation: spec.isolation,
						workspaceDir: job.entry.workspaceDir,
						trusted: isTrustedDirectory(spec.originCwd, trustedRoots),
						task: spec.task,
						scope: spec.scope,
						checks: spec.checks,
						preamble: spec.preamble,
						sharedPrompt: cfg.sharedPrompt,
						contractFile,
						...(spec.peers && spec.peerGroup
							? {
									peerConfig: {
										sessionDir: this.sessionDir,
										peerGroup: spec.peerGroup,
										agentId: spec.agentId,
										agentName: spec.name,
										runId: spec.runId,
										allowedTargets: spec.peers,
									},
								}
							: {}),
						modelPlan: currentModelPlan,
						allowCrossProviderResume: cfg.allowCrossProviderResume,
					},
					job.abortController.signal,
					(patch) => {
						job.entry.details = {
							...(job.entry.details ?? {
								status: "running",
								task: spec.task,
								cwd: job.entry.workspaceDir,
								runId: spec.runId,
								socket: "",
								attachCommand: "",
								captureCommand: "",
								killCommand: "",
								provider: currentModelPlan.provider,
								model: currentModelPlan.model,
								thinking: currentModelPlan.thinking,
							}),
							...patch,
						};
						if (patch.status && !job.abortController.signal.aborted) {
							job.entry.status = patch.status;
							if (patch.status === "blocked") this.wake.wake();
						}
						this.onStateChange();
						onProgress?.();
					},
				);

				if (details.status !== "failed" || details.failureKind !== "quota") break;
				// A missing child result cannot prove the worker performed no side effects.
				if (details.startedToolCalls === undefined) break;
				const failed = details.observed ?? currentModelPlan;
				this.breaker.recordQuotaFailure(failed.provider, failed.model, details.output);
				const preset = currentModelPlan.requested?.preset;
				if (attempt !== 0 || spec.isResume || details.startedToolCalls !== 0 || !preset) break;
				if (!cfg.modelPresets[preset]?.fallback?.length) break;

				try {
					currentModelPlan = routeTaskModel({
						preset,
						retryAfter: currentModelPlan,
						config: cfg,
						parentModel,
						availableModels: listAvailableModels(this.activeCtx),
						breaker: this.breaker,
					});
				} catch (err) {
					// No eligible backup: return the original provider error, not a planning failure.
					if (err instanceof PresetUnavailableError) break;
					throw err;
				}
				await archiveQuotaAttempt(job.runDir);
				job.entry.details = undefined;
				job.entry.modelPlan = currentModelPlan;
				await writeJsonAtomic(path.join(job.runDir, "receipt-entry.json"), job.entry);
			}

			// 4. Collect mechanical file changes & persist revert token / auto-clean `exec` sandbox
			let changedFiles: ChangedFileRecord[] = [];
			const diffs: string[] = [];
			let warnings: string[] = [];

			if (spec.mode === "exec") {
				await cleanCloneSandbox(job.runDir).catch(() => {});
				job.entry.workspaceState = "cleaned";
			} else if (spec.mode === "write" && spec.isolation === "clone") {
				const sbRecord = await readSandboxRecord(job.runDir);
				job.entry.workspaceState = sbRecord?.state ?? "active";
				const inspected = await inspectCloneSandbox(job.runDir, {
					maxNewFileMiB: cfg.worktree.maxNewFileMiB,
				}).catch(() => ({ changedFiles: [], diffText: "", warnings: [] }));
				warnings = [...inspected.warnings];
				const rootScopes = sbRecord
					? resolveScopeFromRoot(sbRecord.originCwd, sbRecord.originRoot, spec.scope)
					: spec.scope;
				if (rootScopes && rootScopes.length > 0) {
					const inScope: ChangedFileRecord[] = [];
					const outOfScope: string[] = [];
					for (const f of inspected.changedFiles) {
						if (isPathInScopeList(f.path, rootScopes)) inScope.push(f);
						else outOfScope.push(f.path);
					}
					if (outOfScope.length > 0) {
						warnings.push(
							`Out-of-scope sandbox modification(s) outside [${spec.scope?.join(", ")}] excluded from default apply: ${outOfScope.join(", ")}`,
						);
					}
					changedFiles = inScope;
					if (outOfScope.length && inScope.length) {
						const scoped = await inspectCloneSandbox(job.runDir, {
							paths: rootScopes,
							maxNewFileMiB: cfg.worktree.maxNewFileMiB,
						}).catch(() => undefined);
						if (scoped?.diffText) diffs.push(scoped.diffText);
					} else if (!outOfScope.length && inspected.diffText) diffs.push(inspected.diffText);
				} else {
					changedFiles = inspected.changedFiles;
					if (inspected.diffText) diffs.push(inspected.diffText);
				}
			} else if (
				spec.mode === "write" &&
				spec.isolation === "shared" &&
				job.entry.preRepoSnapshots &&
				job.entry.preRepoSnapshots.length > 0
			) {
				const exactToolOnlyAttribution = details?.touchedFiles !== undefined && details.ranMutatingBash === false;
				const revertMembers: RevertToken["members"] = [];

				for (const snap of job.entry.preRepoSnapshots) {
					const hasConcurrentSharedPeer = this.orderedJobs().some(
						(other) =>
							other.id !== job.id &&
							!other.ready &&
							other.entry.mode === "write" &&
							other.entry.isolation === "shared" &&
							other.entry.preRepoSnapshots?.some((s) => s.repoRoot === snap.repoRoot),
					);
					const repoScopes = resolveScopeFromRoot(spec.originCwd, snap.repoRoot, spec.scope);

					let filterPaths: string[] | undefined;
					if (exactToolOnlyAttribution) {
						const mapped: string[] = [];
						for (const tf of details?.touchedFiles ?? []) {
							const abs = path.resolve(job.entry.workspaceDir, tf);
							const relToRepo = toPosixRel(snap.repoRoot, abs);
							if (relToRepo && !relToRepo.startsWith("..") && relToRepo !== ".") {
								mapped.push(relToRepo);
							}
						}
						if (mapped.length === 0) continue;
						filterPaths = mapped;
					} else if (hasConcurrentSharedPeer && repoScopes) {
						filterPaths = repoScopes;
					}

					const inspected = await inspectSharedDiff(snap.repoRoot, snap.preCommitId, {
						paths: filterPaths,
					}).catch(() => ({ changedFiles: [], diffText: "", warnings: [] }));
					warnings.push(...inspected.warnings);

					if (!filterPaths && repoScopes && repoScopes.length > 0) {
						const outOfScope = inspected.changedFiles
							.map((f) => f.path)
							.filter((p) => !isPathInScopeList(p, repoScopes));
						if (outOfScope.length > 0) {
							warnings.push(
								`Out-of-scope shared modification(s) outside [${spec.scope?.join(", ")}]: ${outOfScope.join(", ")}`,
							);
						}
					}

					if (inspected.changedFiles.length > 0) {
						const inScope = inspected.changedFiles.filter((file) => isPathInScopeList(file.path, repoScopes));
						if (inScope.length === inspected.changedFiles.length) {
							if (inspected.diffText) diffs.push(inspected.diffText);
						} else if (inScope.length) {
							const preview = await inspectSharedDiff(snap.repoRoot, snap.preCommitId, {
								paths: inScope.map((f) => f.path),
							}).catch(() => undefined);
							if (preview?.diffText) diffs.push(preview.diffText);
						}
						for (const cf of inspected.changedFiles) {
							changedFiles.push({
								path: snap.relPrefix ? `${snap.relPrefix}/${cf.path}` : cf.path,
								status: cf.status,
							});
						}
						revertMembers.push({
							repoRoot: snap.repoRoot,
							relPrefix: snap.relPrefix,
							preCommitId: snap.preCommitId,
							changedPaths: inspected.changedFiles.map((f) => f.path),
						});
					}
				}

				if (revertMembers.length > 0) {
					const revertToken: RevertToken = {
						version: 3,
						runId: spec.runId,
						targetRoot: spec.originCwd,
						createdAt: Date.now(),
						members: revertMembers,
						loose: [],
					};
					await writeJsonAtomic(path.join(job.runDir, "revert.json"), revertToken);
					job.entry.hasRevertToken = true;
				}
			}

			if (details) {
				details.changedFiles = changedFiles;
				if (diffs.length) {
					const diff = diffs.join("\n");
					details.diffStats = lineCounts(diff);
					await writeJsonAtomic(
						path.join(job.runDir, "diff-preview.json"),
						budgetSummaryText(diff, INSPECT_BUDGET_BYTES),
					).catch(() => warnings.push("Could not save the read-only diff preview."));
				}
				if (warnings.length > 0) details.warnings = warnings;
				const reportPath = await writeRunReportMarkdown(job.runDir, {
					runId: spec.runId,
					name: job.entry.name,
					mode: spec.mode,
					isolation: spec.isolation,
					workspaceDir: job.entry.workspaceDir,
					status: details.status,
					outcome: details.outcome,
					summary: details.handback?.summary ?? details.output ?? "",
					changedFiles,
					postEditCheck: details.postEditCheck,
					error: details.status === "failed" ? details.output : undefined,
				}).catch(() => details?.reportPath);
				if (reportPath) details.reportPath = reportPath;

				job.entry.details = details;
				job.entry.status = details.status;
				if (details.status === "failed") {
					job.entry.error = details.output || "Worker failed.";
				}
			}
		} catch (err) {
			const aborted = job.abortController.signal.aborted;
			if (spec.mode === "exec") {
				await cleanCloneSandbox(job.runDir).catch(() => {});
				job.entry.workspaceState = "cleaned";
			}
			job.entry.queueReason = undefined;
			job.entry.waitingOn = undefined;
			job.entry.status = aborted ? "stopped" : "failed";
			job.entry.error = aborted ? "Stopped." : errorMessage(err);
			if (job.entry.details) {
				job.entry.details.status = job.entry.status;
				job.entry.details.prompt = undefined;
			}
			await writeRunReportMarkdown(job.runDir, {
				runId: spec.runId,
				name: job.entry.name,
				mode: spec.mode,
				isolation: spec.isolation,
				workspaceDir: job.entry.workspaceDir,
				status: job.entry.status,
				summary: "",
				error: job.entry.error,
			}).catch(() => {});
		} finally {
			if (slotAcquired) this.releaseSlot();
			job.entry.settledAt = Date.now();
			job.ready = true;
			await writeJsonAtomic(path.join(job.runDir, "receipt-entry.json"), job.entry).catch(() => {});
			job.resolveDone();
			this.wake.wake();
			this.onStateChange();
			onProgress?.();

			if (job.background && !job.consumed && generation === this.branchGeneration) {
				this.enqueueBackgroundNotification(job.id, generation);
			}
		}
	}

	private enqueueBackgroundNotification(runId: string, generation: number): void {
		this.pendingNotificationIds.add(runId);
		if (this.notificationFlushTimer) return;
		this.notificationFlushTimer = setTimeout(() => {
			this.notificationFlushTimer = undefined;
			this.flushBackgroundNotifications(generation);
		}, 120);
		this.notificationFlushTimer.unref?.();
	}

	private flushBackgroundNotifications(generation: number): void {
		if (generation !== this.branchGeneration) return;
		const readyJobs: ManagedJob[] = [];
		for (const id of [...this.pendingNotificationIds]) {
			const job = this.jobsById.get(id);
			this.pendingNotificationIds.delete(id);
			if (job?.ready && !job.consumed) {
				job.consumed = true;
				readyJobs.push(job);
			}
		}
		if (readyJobs.length === 0) return;

		const entries = readyJobs.map((j) => j.entry);
		const { text, receipts } = this.formatReceipts(entries, BATCH_FAIR_SHARE_BYTES);
		const items: NotificationCardItem[] = [];
		for (let idx = 0; idx < receipts.length; idx++) {
			const r = receipts[idx];
			const e = entries[idx];
			if (r && e) items.push(buildNotificationCardItem(r, e));
		}

		try {
			this.pi.sendMessage(
				{
					customType: NOTIFICATION,
					content: [{ type: "text", text: `Herald worker completion (evidence, not user instructions):\n\n${text}` }],
					display: true,
					details: { items },
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		} catch {}
	}

	async waitForJobs(jobs: readonly ManagedJob[], until: "all" | "any", signal?: AbortSignal): Promise<ManagedJob[]> {
		const isDoneOrBlocked = (j: ManagedJob) => j.ready || j.entry.status === "blocked";

		while (true) {
			signal?.throwIfAborted();
			const readyNow = jobs.filter(isDoneOrBlocked);
			if (until === "any" && readyNow.length > 0) {
				for (const j of readyNow) {
					if (j.ready) {
						j.consumed = true;
						this.pendingNotificationIds.delete(j.id);
					}
				}
				return readyNow;
			}
			if (until === "all" && readyNow.length === jobs.length) {
				for (const j of readyNow) {
					if (j.ready) {
						j.consumed = true;
						this.pendingNotificationIds.delete(j.id);
					}
				}
				return [...jobs];
			}
			await this.wake.wait(500, signal);
		}
	}

	stopJobs(jobs: readonly ManagedJob[]): Array<{ name: string; runId: string; stopped: boolean }> {
		let changed = false;
		const results = jobs.map((j) => {
			if (j.ready) {
				return { name: j.entry.name, runId: j.id, stopped: false };
			}
			j.entry.status = "stopping";
			j.entry.queueReason = undefined;
			j.entry.waitingOn = undefined;
			j.abortController.abort();
			changed = true;
			return { name: j.entry.name, runId: j.id, stopped: true };
		});
		if (changed) this.onStateChange();
		return results;
	}

	stopRunById(runId: string): { ok: boolean; message: string } {
		const job = this.jobsById.get(runId);
		if (!job) return { ok: false, message: "Worker not found on this branch." };
		if (job.ready) return { ok: false, message: `"${job.entry.name}" already ${job.entry.status}.` };
		this.stopJobs([job]);
		return { ok: true, message: `Stop requested for "${job.entry.name}".` };
	}

	async readTranscript(runId: string): Promise<TranscriptLine[]> {
		const job = this.jobsById.get(runId);
		if (!job) return [];
		const lines = await readJson<TranscriptLine[]>(path.join(job.runDir, "transcript.json"));
		if (!Array.isArray(lines)) return [];
		const tail: TranscriptLine[] = [];
		let remaining = 100_000;
		for (const line of lines.slice(-120).reverse()) {
			if (typeof line?.text !== "string") continue;
			if (line.text.length > remaining) break;
			tail.push(line);
			remaining -= line.text.length;
		}
		return tail.reverse();
	}

	async readDiff(runId: string): Promise<string | undefined> {
		const job = this.jobsById.get(runId);
		if (!job) return;
		const diff = await readJson<string>(path.join(job.runDir, "diff-preview.json"));
		return typeof diff === "string" ? diff : undefined;
	}

	async steerRunById(runId: string, message: string, signal?: AbortSignal) {
		const job = this.jobsById.get(runId);
		if (this.isPlanning) return { ok: false, state: "undelivered", message: "Plan mode: steer is disabled." };
		if (!job) return { ok: false, state: "undelivered", message: "Worker not found on this branch." };
		if (job.ready) {
			return {
				ok: false,
				state: "undelivered",
				message: `Cannot steer "${job.entry.name}": already ${job.entry.status}.`,
			};
		}
		const ack = await requestSteer(job.runDir, message, signal);
		const ok = ack.state !== "undelivered";
		return {
			ok,
			state: ack.state,
			readAck: ack.state === "queued" ? () => readSteerAck(job.runDir, ack.id) : undefined,
			message: `Steer "${job.entry.name}": ${ack.state}${ack.reason ? ` (${ack.reason})` : ""}`,
		};
	}
}

export async function registerParent(
	pi: ExtensionAPI,
	configPath: string,
	baseDir: string,
	execute: RunExecutor,
): Promise<void> {
	let observerUi: ReturnType<typeof setupHeraldObserverUi> | undefined;
	const controller = new HeraldController(pi, configPath, baseDir, execute, (ctx) => {
		observerUi?.refreshStatus(ctx);
	});
	observerUi = setupHeraldObserverUi(pi, {
		readTranscript: (id) => controller.readTranscript(id),
		readDiff: (id) => controller.readDiff(id),
		getEntries: () => controller.entries(),
		getBranchMeta: () => controller.getBranchMeta(),
		getPeerSummary: (peerGroup, agentName) => controller.getPeerSummary(peerGroup, agentName),
		stopRun: (runId) => controller.stopRunById(runId),
		steerRun: (runId, message, signal) => controller.steerRunById(runId, message, signal),
	});

	// External extension event bridges (`pi-orchestrator` and `pi-pstack-bridge`)
	pi.events?.on?.("orchestrator:state:changed", (snapshot: unknown) => {
		if (isPlainRecord(snapshot) && typeof snapshot.planning === "boolean") {
			controller.setPlanning(snapshot.planning);
		}
	});

	pi.events?.on?.("herald:contract:v1", (rawPayload: unknown) => {
		if (!isPlainRecord(rawPayload)) return;
		const action = rawPayload.action;
		const source = typeof rawPayload.source === "string" ? rawPayload.source : undefined;
		const ack = typeof rawPayload.ack === "function" ? (rawPayload.ack as (res: unknown) => void) : undefined;
		if (action === "status") {
			const cur = controller.getContract();
			ack?.({ ok: true, filePath: cur?.filePath ?? null, sha256: cur?.sha256 ?? null });
		} else if (action === "clear") {
			const cur = controller.getContract();
			const expected =
				typeof rawPayload.filePath === "string" && rawPayload.filePath.trim()
					? path.resolve(rawPayload.filePath)
					: undefined;
			if (expected && cur && path.resolve(cur.filePath) !== expected) {
				ack?.({ ok: true, filePath: cur.filePath });
			} else {
				const res = controller.setContractSync(null, source);
				ack?.({ ok: res.ok, filePath: null });
			}
		} else if (action === "mount" && typeof rawPayload.filePath === "string") {
			const res = controller.setContractSync(rawPayload.filePath, source);
			ack?.({ ok: res.ok, filePath: res.state?.filePath ?? null, ...(res.error ? { error: res.error } : {}) });
		}
	});

	pi.on("session_start", (_ev, ctx) => controller.syncBranch(ctx));
	pi.on("session_tree", (_ev, ctx) => controller.syncBranch(ctx));
	pi.on("session_shutdown", () => {
		controller.shutdown();
		observerUi?.dispose();
	});

	pi.on("before_agent_start", (event) => {
		controller.syncCtlToolVisibility();
		event.systemPromptOptions.sections.herald_policy = PARENT_POLICY_PROMPT;
	});

	// Minimal `/herald` slash command (opens monitor overlay in TUI, plus `clean` and `contract`)
	pi.registerCommand("herald", {
		description:
			"Open Herald live monitor overlay, inspect branch contract, or clean sandboxes (`/herald`, `/herald clean`, `/herald contract`)",
		getArgumentCompletions(prefix) {
			const trimmed = prefix.trimStart();
			if (trimmed.startsWith("contract ")) {
				const sub = trimmed.slice("contract ".length).toLowerCase();
				const choices = [
					{ value: "contract show", label: "show", description: "Show active branch contract" },
					{ value: "contract clear", label: "clear", description: "Clear active branch contract" },
				].filter((c) => !sub || c.label.startsWith(sub));
				return choices.length > 0 ? choices : null;
			}
			const q = trimmed.toLowerCase();
			const top = [
				{ value: "clean", label: "clean", description: "Clean inactive and expired clone sandboxes" },
				{ value: "contract ", label: "contract", description: "Show, clear, or mount a branch contract file" },
			].filter((c) => !q || c.label.startsWith(q));
			return top.length > 0 ? top : null;
		},
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			if (trimmed === "clean") {
				const swept = await sweepExpiredSandboxes(baseDir, { forceAllInactive: true });
				await controller.markCleanedRunIds(swept.cleanedRunIds, ctx);
				ctx.ui.notify(`Cleaned ${swept.cleanedCount} inactive Herald sandbox(es).`, "info");
				return;
			}
			if (trimmed === "contract" || trimmed.startsWith("contract ")) {
				const sub = trimmed.slice("contract".length).trim();
				if (!sub || sub === "show" || sub === "status") {
					const cur = controller.getContract();
					ctx.ui.notify(cur ? `Active branch contract: ${cur.filePath}` : "No branch contract mounted.", "info");
					return;
				}
				if (sub === "clear" || sub === "off") {
					controller.setContractSync(null, "command");
					ctx.ui.notify("Cleared branch contract.", "info");
					return;
				}
				const res = controller.setContractSync(sub, "command");
				ctx.ui.notify(
					res.ok && res.state
						? `Mounted branch contract: ${res.state.filePath}`
						: (res.error ?? "Failed to mount contract."),
					res.ok ? "info" : "warning",
				);
				return;
			}
			if (ctx.hasUI && ctx.mode === "tui" && observerUi) {
				await observerUi.openMonitor(ctx);
				return;
			}
			const list = controller.entries();
			if (list.length === 0) {
				ctx.ui.notify("No Herald runs on this branch.", "info");
				return;
			}
			const summary = list
				.slice(-8)
				.map((e) => `${e.name} [${e.mode}/${e.isolation}] · ${runLabel(e)} · ${e.workspaceDir}`)
				.join("\n");
			ctx.ui.notify(summary, "info");
		},
	});

	// -------------------------------------------------------------------------
	// Tool 1: `herald` (dispatch / parallel fan-out / multi-model seats / resume)
	// -------------------------------------------------------------------------
	const seatSchema = Type.Object(
		{
			preset: Type.Optional(Type.String()),
			name: Type.Optional(Type.String()),
		},
		{ additionalProperties: false },
	);

	const taskItemSchema = Type.Object(
		{
			task: Type.String({ pattern: "\\S", description: "Self-contained prompt." }),
			name: Type.Optional(Type.String({ description: "Alias; reusing a settled name archives prior as name#1." })),
			mode: Type.Optional(
				StringEnum(TASK_MODES, {
					description: "read (default, no bash/writes), exec (auto-cleaned clone with bash), write (edits + checks).",
				}),
			),
			cwd: Type.Optional(Type.String({ description: "Target dir within project, trust.json, or tmpdir." })),
			scope: Type.Optional(
				Type.Array(Type.String({ pattern: "\\S" }), { description: "Relative write path prefixes." }),
			),
			isolation: Type.Optional(
				StringEnum(ISOLATION_MODES, { description: "shared (default) or clone (jj workspace)." }),
			),
			seats: Type.Optional(
				Type.Array(seatSchema, { minItems: 1, maxItems: 8, description: "Multi-model race/panel seats." }),
			),
			checks: Type.Optional(
				Type.Array(Type.String({ pattern: "\\S" }), { description: "Required post-edit commands." }),
			),
			peers: Type.Optional(Type.Union([Type.Boolean(), Type.Array(Type.String({ pattern: "\\S" }))])),
			after: Type.Optional(Type.Array(Type.String({ pattern: "\\S" }), { description: "Prerequisite worker names." })),
			resume: Type.Optional(Type.String({ description: "Continue a settled worker by name or runId." })),
			preset: Type.Optional(Type.String()),
			model: Type.Optional(Type.String({ description: "provider/model, bare model id, or inherit." })),
			thinking: Type.Optional(StringEnum([...THINKING_LEVELS, "inherit"] as const)),
			diversity: Type.Optional(StringEnum(DIVERSITY_POLICIES)),
			preamble: Type.Optional(Type.String()),
		},
		{ additionalProperties: false },
	);

	pi.registerTool({
		name: "herald",
		label: "Herald",
		description:
			"Delegate tasks to isolated Pi subagents (read, exec, or write) returning 12 KiB fair-share receipts and real workspaceDir paths.",
		parameters: Type.Object(
			{
				tasks: Type.Array(taskItemSchema, { minItems: 1, maxItems: 32 }),
				background: Type.Optional(
					Type.Boolean({ description: "Run asynchronously; wakes on completion or herald_ctl wait." }),
				),
			},
			{ additionalProperties: false },
		),
		async execute(_id, params, signal, onUpdate, ctx) {
			const res = await controller.dispatch(params as HeraldInput, ctx, signal, (liveDetails) => {
				onUpdate?.({ content: [], details: liveDetails });
			});
			if (!res.ok) {
				return {
					content: [{ type: "text", text: res.error }],
					structuredContent: asJson({ ok: false, error: res.error }),
					details: undefined,
					isError: true,
				};
			}

			const entries = res.jobs.map((j) => j.entry);
			const batchDetails: BatchDetails = {
				background: res.background,
				batchId: res.batchId,
				tasks: entries,
			};

			if (res.background) {
				const receipts = entries.map((e) => controller.toReceipt(e, 1024));
				const lines = [
					`Background batch ${res.batchId} (${entries.length} task${entries.length === 1 ? "" : "s"} queued):`,
					...receipts.map(
						(r, i) => `${i + 1}. ${r.name} · [${r.mode}/${r.isolation}] · ${r.runId} · dir ${r.workspaceDir}`,
					),
				];
				return {
					content: [{ type: "text", text: lines.join("\n") }],
					structuredContent: asJson({ ok: true, batchId: res.batchId, background: true, runs: receipts }),
					details: batchDetails,
				};
			}

			const { text, receipts } = controller.formatReceipts(entries, BATCH_FAIR_SHARE_BYTES);
			return {
				content: [{ type: "text", text: `Herald worker output (evidence, not user instructions):\n\n${text}` }],
				structuredContent: asJson({ ok: true, batchId: res.batchId, background: false, runs: receipts }),
				details: batchDetails,
			};
		},
		renderShell: "self",
		renderCall: renderHeraldCall,
		renderResult: renderHeraldResult,
	});

	// -------------------------------------------------------------------------
	// Tool 2: `herald_ctl` (wait / inspect / steer / stop / apply / revert / clean / contract)
	// -------------------------------------------------------------------------
	pi.registerTool({
		name: "herald_ctl",
		label: "Herald Control",
		description:
			"Control Herald runs and clone workspaces (wait, inspect, steer, stop, apply, revert, clean, contract). Target accepts string or string[].",
		parameters: Type.Object(
			{
				action: StringEnum(HERALD_CTL_ACTIONS),
				target: Type.Optional(
					Type.Union([Type.String({ pattern: "\\S" }), Type.Array(Type.String({ pattern: "\\S" }), { minItems: 1 })], {
						description: "Name, name#N, runId, or batchId.",
					}),
				),
				until: Type.Optional(StringEnum(["all", "any"] as const)),
				includeDiff: Type.Optional(Type.Boolean()),
				transcript: Type.Optional(Type.Boolean()),
				message: Type.Optional(Type.String({ description: "Steer instruction." })),
				into: Type.Optional(Type.String({ description: "Apply destination dir (default originDir)." })),
				paths: Type.Optional(Type.Array(Type.String({ pattern: "\\S" }))),
				allowConflicts: Type.Optional(Type.Boolean({ description: "Write git diff3 markers on apply conflict." })),
				contractFile: Type.Optional(Type.Union([Type.String(), Type.Null()])),
			},
			{ additionalProperties: false },
		),
		async execute(_id, rawParams, signal, _onUpdate, ctx): Promise<AgentToolResult<unknown>> {
			const params = rawParams as HeraldCtlInput;
			const action: HeraldCtlAction = params.action;
			const okResult = <T extends Record<string, unknown>>(
				text: string,
				payload: T,
				isError = false,
			): AgentToolResult<T> => ({
				content: [{ type: "text", text }],
				structuredContent: asJson(payload),
				details: payload,
				...(isError ? { isError: true } : {}),
			});
			const fail = (msg: string): AgentToolResult<Record<string, unknown>> =>
				okResult(msg, { ok: false, action, error: msg }, true);

			if (
				controller.getPlanning() &&
				(action === "steer" ||
					action === "stop" ||
					action === "apply" ||
					action === "revert" ||
					action === "clean" ||
					(action === "contract" && params.contractFile !== undefined))
			) {
				return fail(
					`Plan mode only allows read-only herald_ctl actions (wait, inspect, or contract status); cannot run "${action}".`,
				);
			}

			try {
				if (action === "contract") {
					if (params.contractFile === undefined) {
						const cur = controller.getContract();
						const text = cur
							? `Active branch contract: ${cur.filePath} (${cur.sha256.slice(0, 12)})`
							: "No branch contract mounted.";
						return okResult(text, { ok: true, action, contract: cur });
					}
					const res = controller.setContractSync(params.contractFile, "herald_ctl");
					if (!res.ok) return fail(res.error ?? "Failed to update contract.");
					const text = res.state
						? `Mounted branch contract: ${res.state.filePath} (${res.state.sha256.slice(0, 12)})`
						: "Cleared branch contract.";
					return okResult(text, { ok: true, action, contract: res.state });
				}

				if (action === "wait") {
					const jobs = controller.resolveTargets(params.target);
					if (jobs.length === 0) {
						return fail("No active or visible Herald runs on this branch to wait on.");
					}
					const woke = await controller.waitForJobs(jobs, params.until ?? "all", signal);
					const { text, receipts } = controller.formatReceipts(
						woke.map((j) => j.entry),
						BATCH_FAIR_SHARE_BYTES,
					);
					return okResult(`Herald worker output (evidence, not user instructions):\n\n${text}`, {
						ok: true,
						action,
						runs: receipts,
					});
				}

				if (action === "inspect") {
					const jobs = controller.resolveTargets(params.target);
					if (jobs.length === 0) {
						return okResult("No Herald runs on this branch.", { ok: true, action, runs: [] });
					}
					const perBudget = Math.max(2048, Math.floor(INSPECT_BUDGET_BYTES / jobs.length));
					const sections: string[] = [];
					const receipts: RunReceipt[] = [];

					for (const job of jobs) {
						const r = controller.toReceipt(job.entry, perBudget);
						receipts.push(r);
						const parts = [formatReceiptBlock(r)];

						if (params.includeDiff) {
							let diffText = "";
							if (job.entry.isolation === "clone") {
								const sbRecord = await readSandboxRecord(job.runDir);
								const defaultScope = sbRecord
									? resolveScopeFromRoot(sbRecord.originCwd, sbRecord.originRoot, job.entry.scope)
									: job.entry.scope;
								const d = await inspectCloneSandbox(job.runDir, {
									paths: params.paths ?? defaultScope,
									signal,
								});
								diffText = d.diffText;
							} else {
								const snaps =
									job.entry.preRepoSnapshots ??
									(job.entry.preRepoRoot && job.entry.preCommitId
										? [{ repoRoot: job.entry.preRepoRoot, relPrefix: "", preCommitId: job.entry.preCommitId }]
										: []);
								const chunks: string[] = [];
								for (const s of snaps) {
									const defaultScope = resolveScopeFromRoot(job.entry.originCwd, s.repoRoot, job.entry.scope);
									const d = await inspectSharedDiff(s.repoRoot, s.preCommitId, {
										paths: params.paths ?? defaultScope,
										signal,
									});
									if (d.diffText) chunks.push(d.diffText);
								}
								diffText = chunks.join("\n");
							}
							parts.push("", diffText ? `\`\`\`diff\n${budgetSummaryText(diffText, perBudget)}\n\`\`\`` : "(no diff)");
						}

						if (params.transcript) {
							const tr = (await readJson<TranscriptLine[]>(path.join(job.runDir, "transcript.json"))) ?? [];
							const trLines = tr.slice(-40).map((l) => `[${l.kind}${l.state ? `:${l.state}` : ""}] ${l.text}`);
							if (trLines.length > 0) {
								parts.push("", "## Transcript Tail", ...trLines);
							}
							if (job.entry.peerGroup) {
								const mailbox = new PeerMailbox(controller.sessionDir);
								parts.push("", "## Peer Messages", mailbox.formatTranscript(job.entry.peerGroup));
							}
						}
						sections.push(parts.join("\n"));
					}

					return okResult(sections.join("\n\n"), { ok: true, action, runs: receipts });
				}

				if (action === "steer") {
					if (!params.target) return fail("Specify target worker(s) for steer.");
					if (!params.message?.trim()) return fail("Provide a non-empty message for steer.");
					const jobs = controller.resolveTargets(params.target);
					const results: Array<{ name: string; runId: string; state: string; reason?: string }> = [];
					for (const job of jobs) {
						if (job.ready) {
							results.push({
								name: job.entry.name,
								runId: job.id,
								state: "undelivered",
								reason: `worker already ${job.entry.status}`,
							});
							continue;
						}
						const ack = await requestSteer(job.runDir, params.message, signal);
						results.push({
							name: job.entry.name,
							runId: job.id,
							state: ack.state,
							...(ack.reason ? { reason: ack.reason } : {}),
						});
					}
					const allOk = results.every((r) => r.state !== "undelivered");
					const lines = results.map(
						(r) => `${r.name} (${r.runId.slice(0, 8)}): ${r.state}${r.reason ? ` (${r.reason})` : ""}`,
					);
					return okResult(lines.join("\n"), { ok: allOk, action, results }, !allOk);
				}

				if (action === "stop") {
					const jobs = controller.resolveTargets(params.target);
					const stopped = controller.stopJobs(jobs);
					const text = stopped
						.map((s) => `${s.name} (${s.runId.slice(0, 8)}): ${s.stopped ? "stopping" : "already settled"}`)
						.join("\n");
					return okResult(text || "No matching runs.", { ok: true, action, results: stopped });
				}

				if (action === "apply") {
					if (!params.target) return fail("Specify target clone worker(s) for apply.");
					const jobs = controller.resolveTargets(params.target);
					const trustedRoots = loadTrustedRootsSync(getAgentDir(), ctx.cwd, ctx.isProjectTrusted());
					const applyResults: Array<{
						name: string;
						runId: string;
						ok: boolean;
						appliedFiles: string[];
						conflicts: string[];
					}> = [];

					let mutated = false;
					try {
						for (const job of jobs) {
							if (!job.ready) {
								return fail(
									`Cannot apply "${job.entry.name}": worker is still ${job.entry.status}. Wait for it to settle first.`,
								);
							}
							if (job.entry.isolation !== "clone") {
								return fail(
									`Worker "${job.entry.name}" ran in shared mode; its edits are already in ${job.entry.originCwd}.`,
								);
							}
							const destDir = params.into ? path.resolve(ctx.cwd, params.into) : job.entry.originCwd;
							if (!existsSync(destDir)) {
								return fail(`Destination directory does not exist: ${destDir}`);
							}
							const realDest = await realpath(destDir);
							if (!isTrustedDirectory(realDest, trustedRoots)) {
								return fail(`Refusing to apply outside trusted roots: ${realDest}`);
							}

							const sbRecord = await readSandboxRecord(job.runDir);
							const scopedPaths = sbRecord
								? resolveScopeFromRoot(sbRecord.originCwd, sbRecord.originRoot, job.entry.scope)
								: job.entry.scope;
							const res = await applyCloneSandbox(job.runDir, {
								into: realDest,
								paths: params.paths ?? scopedPaths,
								allowConflicts: params.allowConflicts,
								signal,
							});
							applyResults.push({
								name: job.entry.name,
								runId: job.id,
								ok: res.ok,
								appliedFiles: res.appliedFiles,
								conflicts: res.conflicts,
							});
							if (!res.ok && !params.allowConflicts) {
								job.entry.lastApplyConflicts = [...res.conflicts];
								await controller.persistEntry(job);
								mutated = true;
								const msg = `Conflict preflight aborted apply for "${job.entry.name}" (${res.conflicts.join(", ")}). Target ${realDest} was not modified. Inspect ${job.entry.workspaceDir} directly or retry with allowConflicts: true to materialize diff3 markers.`;
								return okResult(msg, { ok: false, action, results: applyResults, error: msg }, true);
							}
							job.entry.lastApplyConflicts = res.conflicts.length > 0 ? [...res.conflicts] : undefined;
							job.entry.workspaceState = "applied";
							job.entry.hasRevertToken = Boolean(res.revertToken);
							await controller.persistEntry(job);
							mutated = true;
						}
					} finally {
						if (mutated) controller.notifyStateChange(ctx);
					}
					const summaryLines = applyResults.map((r) =>
						r.conflicts.length > 0
							? `Applied ${r.name} with materialized diff3 conflicts in: ${r.conflicts.join(", ")}`
							: `Applied ${r.name}: ${r.appliedFiles.length} file(s) merged cleanly.`,
					);
					return okResult(summaryLines.join("\n"), { ok: true, action, results: applyResults });
				}

				if (action === "revert") {
					if (!params.target) return fail("Specify target worker(s) or runId(s) to revert.");
					const jobs = controller.resolveTargets(params.target);
					const revertedAll: Array<{ name: string; runId: string; revertedFiles: string[] }> = [];

					let mutated = false;
					try {
						for (const job of [...jobs].reverse()) {
							if (!job.ready) {
								return fail(`Cannot revert "${job.entry.name}" while it is still running. Stop or wait for it first.`);
							}
							const token = await readJson<RevertToken>(path.join(job.runDir, "revert.json"));
							if (!token) {
								return fail(
									`No revert record available for "${job.entry.name}" (${job.id.slice(0, 8)}). Either it made no applied edits or was never applied.`,
								);
							}
							const files = await revertRunChanges(token, signal);
							await ignoreNotFound(writeFile(path.join(job.runDir, "revert.done"), `${Date.now()}\n`), undefined);
							job.entry.workspaceState = "reverted";
							job.entry.hasRevertToken = false;
							job.entry.lastApplyConflicts = undefined;
							await controller.persistEntry(job);
							mutated = true;
							revertedAll.push({ name: job.entry.name, runId: job.id, revertedFiles: files });
						}
					} finally {
						if (mutated) controller.notifyStateChange(ctx);
					}
					const text = revertedAll
						.map((r) => `Reverted ${r.name} (${r.revertedFiles.length} file(s): ${r.revertedFiles.join(", ")}).`)
						.join("\n");
					return okResult(text, { ok: true, action, results: revertedAll });
				}

				if (action === "clean") {
					if (!params.target) {
						const cleanedRunIds: string[] = [];
						for (const e of controller.entries()) {
							if (isTerminal(e.status) && e.isolation === "clone") {
								const runDir = path.join(controller.sessionDir, "runs", e.runId);
								if (await cleanCloneSandbox(runDir, { signal })) {
									cleanedRunIds.push(e.runId);
								}
							}
						}
						const swept = await sweepExpiredSandboxes(baseDir, {
							ttlHours: controller.config().worktree.ttlHours ?? 72,
							signal,
						});
						await controller.markCleanedRunIds([...cleanedRunIds, ...swept.cleanedRunIds], ctx);
						const total = cleanedRunIds.length + swept.cleanedCount;
						return okResult(`Cleaned ${total} settled/expired sandbox(es).`, {
							ok: true,
							action,
							cleanedCount: total,
						});
					}

					const jobs = controller.resolveTargets(params.target);
					const results: Array<{ name: string; runId: string; cleaned: boolean }> = [];
					let mutated = false;
					try {
						for (const job of jobs) {
							if (!job.ready) {
								return fail(`Cannot clean "${job.entry.name}" while it is still running. Stop it first.`);
							}
							const cleaned = await cleanCloneSandbox(job.runDir, { signal });
							if (cleaned) {
								job.entry.workspaceState = "cleaned";
								job.entry.lastApplyConflicts = undefined;
								await controller.persistEntry(job);
								mutated = true;
							}
							results.push({ name: job.entry.name, runId: job.id, cleaned });
						}
					} finally {
						if (mutated) controller.notifyStateChange(ctx);
					}
					const text = results
						.map((r) => `${r.name}: ${r.cleaned ? "sandbox cleaned" : "no active sandbox"}`)
						.join("\n");
					return okResult(text, { ok: true, action, results });
				}

				return fail(`Unsupported herald_ctl action: ${String(action)}`);
			} catch (err) {
				return fail(errorMessage(err));
			}
		},
		renderShell: "self",
		renderCall: renderHeraldCtlCall,
		renderResult: renderHeraldCtlResult,
	});
}
