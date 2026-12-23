import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { checkpoint, checkpointSeed } from "./checkpoint.ts";
import {
	expandPreset,
	type HeraldConfig,
	isChoice,
	loadHeraldConfig,
	modelChoice,
	modelPlan,
	type OrchestratorPairHint,
	protectHistory,
	resolveHeraldTask,
	TASK_THINKING_LEVELS,
	type TaskThinkingLevel,
} from "./config.ts";
import { assignment, type ContextPack } from "./context.ts";
import type { CoreLaunch, Executor } from "./core.ts";
import { type EmacsExecRunner, openDiffInEmacs } from "./emacs.ts";
import { errorMessage, isWithinDirectory, readJson, writeJsonAtomic, writeJsonNew } from "./io.ts";
import { RunQueue } from "./queue.ts";
import { resolveScope } from "./scope.ts";
import { requestSteer } from "./steering.ts";
import {
	type Agent,
	acquireLease,
	BATCH_ENTRY,
	branchBatchIds,
	claimHead,
	createForkSessionPlan,
	exited,
	extractForkEntries,
	findSession,
	handoffExited,
	inferForkHistoryProvider,
	leasedRuns,
	readAgent,
	readAgentForkEntries,
	releaseCoreTerminal,
	restoreBatch,
	sendCoreTerminalInput,
	sessionDirectory,
} from "./storage.ts";
import {
	admitted,
	type BatchDetails,
	type BatchEntry,
	checkStatus,
	entryOutcome,
	entryReview,
	type FailureKind,
	isTerminal,
	type ModelChoice,
	profilePolicy,
	RequestRejected,
	type RunDetails,
	resolveWork,
	type TaskPurpose,
	type TaskScope,
	UnconfirmedExit,
	uuid,
	type Workspace,
	type WorkspaceLifecycleState,
	type WorkspaceMode,
	type WorkspaceReport,
} from "./types.ts";
import {
	type CheckExecutor,
	planChecks,
	readVerification,
	VERIFY_ENTRY,
	type VerificationPlan,
	verifyIntegration,
} from "./verification.ts";
import { integrationDecision, workReport, workSummary } from "./work.ts";
import {
	applyAgentWorkspace,
	type BaseSnapshotCache,
	createBaseSnapshotCache,
	type DiscoveredWorkspaceTargets,
	discardAgentWorkspace,
	discoverWorkspaceTargets,
	markAgentWorkspaceActive,
	prepareAgentWorkspace,
	primeWorkspaceSnapshots,
	readAgentWorkspaceDiff,
	readWorkspaceRecord,
	releaseUnusedBaseSnapshots,
	settleAgentWorkspace,
	validateWorkspacePreflight,
} from "./worktree.ts";

export { RunQueue } from "./queue.ts";

// ---------------------------------------------------------------------------
// Manager types & constants
// ---------------------------------------------------------------------------

export { NOTIFICATION } from "./types.ts";

export interface Receipt {
	heraldReads: string[];
	provisionalReads?: string[];
	via: "result" | "wait" | "notification";
}

export interface TaskRequest {
	fromCheckpoint?: { agent: string; name: string };
	context?: ContextPack;
	after?: string[];
	checks?: string[];
	task: string;
	purpose?: TaskPurpose;
	workId?: string;
	name?: string;
	resume?: string;
	fork?: boolean | string;
	handoff?: boolean;
	split?: boolean;
	candidates?: CandidateSpec[];
	profile?: string;
	cwd?: string;
	scope?: TaskScope;
	workspace?: WorkspaceMode;
	preset?: string;
	provider?: string;
	model?: string;
	thinking?: TaskThinkingLevel;
}
export interface CandidateObjectSpec {
	name?: string;
	profile?: string;
	preset?: string;
	provider?: string;
	model?: string;
	thinking?: TaskThinkingLevel;
}

export type CandidateSpec = string | CandidateObjectSpec;

export interface Job {
	id: string;
	dir: string;
	entry: BatchEntry;
	background: boolean;
	ready: boolean;
	consumed: boolean;
	controller?: AbortController;
}

export interface Batch {
	id: string;
	background: boolean;
	jobs: Job[];
}

interface AdmittedPlan {
	seed?: Awaited<ReturnType<typeof checkpointSeed>>;
	dependencies: Job[];
	agent: Agent;
	launch: CoreLaunch;
	work: Pick<BatchEntry, "workId" | "candidateGroupId">;
	workspaceMode: WorkspaceMode;
	forkedFrom?: string;
	handoff?: boolean;
	needsWorkspacePrepare?: boolean;
	workspaceTargets?: DiscoveredWorkspaceTargets;
	baseSnapshotCache?: BaseSnapshotCache;
	predecessors?: ReadonlySet<string>;
	saveAgent?: () => Promise<void>;
}

const RESUME_ALLOWED_KEYS = new Set([
	"context",
	"after",
	"checks",
	"resume",
	"purpose",
	"task",
	"model",
	"provider",
	"thinking",
	"preset",
	"scope",
	"workspace",
	"workId",
]);

const AGENT_NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,63}$/u;
const DEFAULT_RETAINED_FINISHED_TERMINALS = 4;
const THINKING_LEVEL_SET = new Set<string>(TASK_THINKING_LEVELS);

function sanitizeAgentSlug(raw: string): string {
	const cleaned = raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[-._]+|[-._]+$/g, "");
	return (cleaned || "cand").slice(0, 24);
}

function expandCandidateRequest(request: TaskRequest, config: HeraldConfig, batchId: string): TaskRequest[] {
	if (request.candidates === undefined) return [request];
	if (!Array.isArray(request.candidates) || request.candidates.length < 2 || request.candidates.length > 6) {
		throw new Error("candidates requires 2 to 6 candidate specs.");
	}
	if (request.resume !== undefined) {
		throw new Error("Cannot combine candidates with resume.");
	}
	if (request.handoff) {
		throw new Error("Cannot combine candidates with handoff.");
	}
	if (request.purpose === "review" || request.scope?.access === "read") {
		throw new Error(
			"candidates requires writable worktree execution and cannot be used with read-only or review tasks.",
		);
	}
	if (request.workspace === "inherit") {
		throw new Error('candidates requires isolated worktrees and cannot use workspace: "inherit".');
	}
	if (request.preset !== undefined || request.model !== undefined || request.provider !== undefined) {
		throw new Error("Specify preset, model, or provider inside each candidate entry instead of the parent task.");
	}

	const sharedWorkId = request.workId ?? `bestof-${batchId.slice(0, 8)}`;
	const basePrefix = sanitizeAgentSlug(request.name ?? "cand");
	const { candidates, ...baseRequest } = request;

	return candidates.map((cand, index) => {
		if (typeof cand === "string") {
			const trimmed = cand.trim();
			if (!trimmed) throw new Error(`Candidate #${index + 1} cannot be empty.`);
			if (config.modelPresets && Object.hasOwn(config.modelPresets, trimmed)) {
				const slug = sanitizeAgentSlug(trimmed);
				return {
					...baseRequest,
					workId: sharedWorkId,
					workspace: "worktree",
					name: `${basePrefix}-${index + 1}-${slug}`.slice(0, 64),
					preset: trimmed,
				};
			}
			if (Object.hasOwn(config.profiles, trimmed)) {
				const slug = sanitizeAgentSlug(trimmed);
				return {
					...baseRequest,
					workId: sharedWorkId,
					workspace: "worktree",
					name: `${basePrefix}-${index + 1}-${slug}`.slice(0, 64),
					profile: trimmed,
				};
			}
			let model = trimmed;
			let thinking: TaskThinkingLevel | undefined;
			const lastColon = trimmed.lastIndexOf(":");
			if (lastColon > 0) {
				const suffix = trimmed.slice(lastColon + 1);
				if (THINKING_LEVEL_SET.has(suffix)) {
					model = trimmed.slice(0, lastColon);
					thinking = suffix as TaskThinkingLevel;
				}
			}
			const slug = sanitizeAgentSlug(model.split("/").pop() ?? model);
			return {
				...baseRequest,
				workId: sharedWorkId,
				workspace: "worktree",
				name: `${basePrefix}-${index + 1}-${slug}`.slice(0, 64),
				model,
				...(thinking ? { thinking } : {}),
			};
		}

		if (
			cand.preset === undefined &&
			cand.profile === undefined &&
			cand.model === undefined &&
			cand.provider === undefined
		) {
			throw new Error(`Candidate #${index + 1} must specify a preset, profile, provider, or model.`);
		}
		const slugSource = cand.name ?? cand.preset ?? cand.profile ?? cand.model?.split("/").pop() ?? cand.provider ?? "m";
		const slug = sanitizeAgentSlug(slugSource);
		return {
			...baseRequest,
			workId: sharedWorkId,
			workspace: "worktree",
			name: cand.name ?? `${basePrefix}-${index + 1}-${slug}`.slice(0, 64),
			...(cand.profile !== undefined ? { profile: cand.profile } : {}),
			...(cand.preset !== undefined ? { preset: cand.preset } : {}),
			...(cand.provider !== undefined ? { provider: cand.provider } : {}),
			...(cand.model !== undefined ? { model: cand.model } : {}),
			...(cand.thinking !== undefined ? { thinking: cand.thinking } : {}),
		};
	});
}

// ---------------------------------------------------------------------------
// Work policy & persistence helpers
// ---------------------------------------------------------------------------

function persistRunState(job: Job, entry = job.entry): Promise<void> {
	return writeJsonAtomic(path.join(job.dir, "state.json"), entry);
}

function cloneScope(scope?: TaskScope): TaskScope | undefined {
	if (!scope) return undefined;
	return { access: scope.access, ...(scope.paths && { paths: [...scope.paths] }) };
}

function batchSnapshot(batch: Batch): BatchDetails {
	return {
		batchId: batch.id,
		background: batch.background,
		tasks: batch.jobs.map((job) => job.entry),
	};
}

function resolveDependencies(
	request: TaskRequest,
	names: Map<string, number | "ambiguous">,
	batch: Job[],
	visible: Job[],
): Job[] {
	const { after } = request;
	if (after === undefined) return [];
	if (!Array.isArray(after) || !after.length || new Set(after).size !== after.length) {
		throw new Error("after requires a non-empty list of distinct agent names.");
	}
	if (request.handoff) throw new Error("Handoffs cannot wait for dependencies. Use a managed task.");
	return Array.from(after, (name) => {
		if (typeof name !== "string" || !AGENT_NAME_PATTERN.test(name) || uuid.test(name)) {
			throw new Error("Use only valid agent names in after, not IDs.");
		}
		const index = names.get(name);
		const prior =
			index === undefined ? visible.filter(({ entry }) => entry.name === name || entry.requestedName === name) : [];
		if (index === "ambiguous" || prior.length > 1)
			throw new Error(`Ambiguous dependency '${name}'. Use a unique name.`);
		const job = index === undefined ? prior[0] : batch[index];
		if (!job) throw new Error(`Unknown or forward dependency '${name}'. Name an earlier task in after.`);
		if (!admitted(job.entry) || job.entry.name !== name)
			throw new Error(`Dependency '${name}' was rejected. Correct it before retrying.`);
		if (job.entry.handoff) throw new Error(`Dependency '${name}' is a handoff. Use a managed task instead.`);
		return job;
	});
}

function dependencyFailure(entry: BatchEntry): string | undefined {
	if (entry.status !== "completed" || entry.details?.status !== "completed")
		return `did not complete (${entry.status})`;
	const outcome = entryOutcome(entry);
	if (outcome !== "done") return `reported ${outcome}`;
	const tree = entry.details.worktree;
	if ((tree || entry.workspaceMode === "worktree") && tree?.state !== "applied" && tree?.state !== "empty") {
		return tree?.state === "ready" ? "has a pending patch. Apply it first" : "has no confirmed worktree result";
	}
	const review = entryReview(entry);
	if ((entry.purpose === "review" || review) && review?.verdict !== "pass") return "did not pass review";
	const check = entry.details.postEditCheck;
	const status = checkStatus(check);
	if (status === "failed") return "failed checks";
	if (
		entry.checks?.length &&
		(status !== "passed" ||
			entry.checks.length !== check?.results?.length ||
			entry.checks.some((command, i) => command !== check.results?.[i]?.command))
	) {
		return "has unverified declared checks";
	}
}

function classifyWorkAction(entry: Pick<BatchEntry, "purpose" | "scope">): "review" | "lookup" | "write" {
	if (entry.purpose === "review") return "review";
	if (entry.scope?.access === "read") return "lookup";
	return "write";
}

async function validateWorkConstraints(
	workId: string | undefined,
	request: Pick<BatchEntry, "purpose" | "scope" | "agentId"> & { forkSourceAgentId?: string },
	dependencies: Job[],
	existingJobs: Job[],
): Promise<void> {
	const action = classifyWorkAction(request);
	if (action === "review" && request.scope?.access !== "read") {
		throw new Error("Review tasks require read-only scope.");
	}
	if (!workId || action === "lookup") return;

	for (const job of existingJobs) {
		if (job.entry.workId !== workId || !admitted(job.entry)) continue;

		const previousAction = classifyWorkAction(job.entry);
		if (
			action === "review" &&
			previousAction === "write" &&
			(job.entry.agentId === request.agentId ||
				(request.forkSourceAgentId !== undefined && job.entry.agentId === request.forkSourceAgentId))
		) {
			throw new Error("A writer cannot review its own work. Start a fresh read-only reviewer.");
		}
		if (
			!job.ready &&
			!dependencies.includes(job) &&
			(previousAction === "review" || (action === "review" && previousAction === "write"))
		) {
			throw new Error(
				`Work ${workId} has a pending ${previousAction}. Wait for it to settle before dispatching a ${action}.`,
			);
		}
		if (
			job.entry.failureKind === "exit-unconfirmed" &&
			!(await exited(job.dir, { unconfirmed: true }).catch(() => false))
		) {
			throw new Error(`Worker exit unconfirmed for ${job.id}. Check its terminal before continuing this work.`);
		}
	}
}

function classifyFailureKind(
	status: "stopped" | "failed",
	unconfirmed: boolean,
	hasRunDetails: boolean,
): FailureKind | undefined {
	if (status === "stopped") return undefined;
	if (unconfirmed) return "exit-unconfirmed";
	return hasRunDetails ? "runtime" : "launch";
}

function effectiveProgressStatus(nextStatus: BatchEntry["status"], aborted: boolean): BatchEntry["status"] {
	if (aborted) return "stopping";
	if (isTerminal(nextStatus)) return "finalizing";
	return nextStatus;
}

// ---------------------------------------------------------------------------
// HeraldManager
// ---------------------------------------------------------------------------

export const HERALD_BRANCH_MODELS_ENTRY = "herald:branch-models";

export class HeraldManager {
	private readonly batches = new Map<string, Batch>();
	private readonly visibleBatchIds = new Set<string>();
	private orchestratorPair?: OrchestratorPairHint;
	private readonly branchModelOverrides = new Map<string, ModelChoice>();
	private readonly jobsByRunId = new Map<string, Job>();

	// O(1) lookup indexes scoped to the active Pi branch.
	private visibleJobs: Job[] = [];
	private readonly visibleByRunId = new Map<string, Job>();
	private readonly visibleByAgentId = new Map<string, Job>();
	private readonly visibleByName = new Map<string, Job>();

	private readonly queue: RunQueue;
	private readonly waitingFor = new Map<Job, Job>();
	private restoredClaims?: Promise<void>;
	private admissions = Promise.resolve();
	private readonly activeExecutions = new Set<Promise<unknown>>();
	private readonly waiters = new Set<() => void>();
	private readonly releasedTerminals = new Set<string>();

	private closing = false;
	private branchGeneration = 0;
	private verificationLifetime = new AbortController();
	private baseDir: string;
	private baseDirsReady = false;
	private readonly parentId: string;

	constructor(
		private readonly pi: ExtensionAPI,
		private ctx: ExtensionContext,
		root: string,
		public config: HeraldConfig,
		readonly configPath: string,
		private readonly execute: Executor,
		private readonly onChange: () => void,
	) {
		this.parentId = ctx.sessionManager.getSessionId();
		this.baseDir = sessionDirectory(root, this.parentId);
		this.queue = new RunQueue(config.maxConcurrent);
	}

	reloadConfig(nextConfig: HeraldConfig): void {
		this.config = nextConfig;
		this.queue.setMaxConcurrent(nextConfig.maxConcurrent);
		this.onChange();
	}

	getBranchModelOverride(profile?: string): ModelChoice | undefined {
		const override = this.branchModelOverrides.get(profile ?? "");
		return override ? modelChoice(override) : undefined;
	}

	listBranchModelOverrides(): ReadonlyMap<string, ModelChoice> {
		return this.branchModelOverrides;
	}

	setBranchModelOverride(profile: string | undefined, choice: ModelChoice | null): void {
		const key = profile ?? "";
		if (choice === null) this.branchModelOverrides.delete(key);
		else this.branchModelOverrides.set(key, modelChoice(choice));
		const serialized: Record<string, ModelChoice> = {};
		for (const [k, v] of this.branchModelOverrides) serialized[k] = modelChoice(v);
		this.pi.appendEntry(HERALD_BRANCH_MODELS_ENTRY, {
			parentId: this.parentId,
			overrides: serialized,
		});
		this.onChange();
	}

	setOrchestratorPair(pair: OrchestratorPairHint | undefined): void {
		this.orchestratorPair = pair
			? { planner: modelChoice(pair.planner), executor: modelChoice(pair.executor) }
			: undefined;
	}

	private restoreBranchModelOverrides(ctx: ExtensionContext): void {
		this.branchModelOverrides.clear();
		const entry = ctx.sessionManager.getBranch().findLast((candidate) => {
			if (candidate.type !== "custom" || candidate.customType !== HERALD_BRANCH_MODELS_ENTRY) return false;
			const data = candidate.data as { parentId?: unknown; overrides?: unknown } | undefined;
			return data?.parentId === this.parentId && Boolean(data?.overrides) && typeof data.overrides === "object";
		});
		if (entry?.type !== "custom") return;
		const overrides = (entry.data as { overrides?: Record<string, unknown> } | undefined)?.overrides;
		if (!overrides) return;
		for (const [key, value] of Object.entries(overrides)) {
			if (isChoice(value)) this.branchModelOverrides.set(key, modelChoice(value));
		}
	}

	// --- Branch selection & queries ------------------------------------------

	private retainClaim(runDir: string, entry: BatchEntry): void {
		const { scope, workspaceRoots, exclusiveGroup } = entry;
		this.queue.retainUnconfirmed({
			runDir,
			exclusiveGroup,
			workspace: scope && workspaceRoots ? { access: scope.access, roots: workspaceRoots } : undefined,
		});
	}

	private ensureClaims(): Promise<void> {
		this.restoredClaims ??= this.restoreSessionClaims().catch((error) => {
			this.restoredClaims = undefined;
			throw error;
		});
		return this.restoredClaims;
	}

	private async restoreSessionClaims(): Promise<void> {
		for (const { dir, entry } of await leasedRuns(this.baseDir)) {
			this.retainClaim(dir, entry);
		}
	}

	async selectBranch(ctx: ExtensionContext): Promise<void> {
		this.ctx = ctx;
		const generation = ++this.branchGeneration;
		this.verificationLifetime.abort();
		this.verificationLifetime = new AbortController();
		this.visibleBatchIds.clear();
		this.restoreBranchModelOverrides(ctx);

		await this.ensureClaims();
		if (generation !== this.branchGeneration || this.closing) return;

		const batchIds = branchBatchIds(ctx, this.parentId);
		const uncachedIds = batchIds.filter((id) => !this.batches.has(id));
		const restored = new Map<string, Batch>();
		const loadErrors = new Map<string, unknown>();

		if (uncachedIds.length > 0) {
			await Promise.all(
				uncachedIds.map(async (id) => {
					try {
						restored.set(id, await restoreBatch(this.baseDir, this.parentId, id, this.warn));
					} catch (error) {
						loadErrors.set(id, error);
					}
				}),
			);
			if (generation !== this.branchGeneration || this.closing) return;
		}

		for (const id of batchIds) {
			if (loadErrors.has(id)) {
				this.warn(`Cannot reopen batch ${id}: ${errorMessage(loadErrors.get(id))}`);
				continue;
			}
			const batch = restored.get(id);
			if (batch) {
				this.batches.set(batch.id, batch);
				for (const job of batch.jobs) {
					this.jobsByRunId.set(job.id, job);
					if (job.entry.failureKind === "exit-unconfirmed") this.retainClaim(job.dir, job.entry);
				}
			}
			if (this.batches.has(id)) this.visibleBatchIds.add(id);
		}

		this.rebuildBranchIndexes();
		for (const job of this.visibleJobs) job.consumed = false;
		this.notifyWaiters();
	}

	jobs = (): Job[] => this.visibleJobs.slice();

	queueReason(job: Job): string | undefined {
		if (job.ready || job.entry.status !== "queued" || !this.visibleByRunId.has(job.id)) return;
		const dependency = this.waitingFor.get(job);
		if (!dependency)
			return this.queue.queueReason(job.dir, (dir) => this.visibleByRunId.get(path.basename(dir))?.entry.name);
		return this.visibleByRunId.has(dependency.id)
			? `Waiting for dependency '${dependency.entry.name}'`
			: "Waiting for dependency";
	}

	work = (workId?: string): string =>
		workSummary(
			this.visibleJobs.map((job) => job.entry),
			workId,
		);

	async report(workId: string, save = false): Promise<string> {
		const generation = this.branchGeneration;
		let integration: string;
		try {
			integration = await this.verify(this.verificationPlan(workId));
		} catch (error) {
			integration = `Integration unavailable: ${errorMessage(error)}`;
		}
		if (this.closing || generation !== this.branchGeneration) throw new Error("Branch changed during export.");
		const markdown = workReport(
			this.visibleJobs.map((job) => job.entry),
			workId,
			integration,
		);
		if (!save) return markdown;
		const dir = path.join(this.baseDir, "reports");
		await mkdir(dir, { recursive: true, mode: 0o700 });
		const file = path.join(dir, `${workId}-${randomUUID()}.md`);
		await writeFile(file, markdown, { flag: "wx", mode: 0o600 });
		return file;
	}

	verificationPlan(workId?: string, paths?: string[]): VerificationPlan {
		return planChecks(
			this.visibleJobs.map((job) => job.entry),
			realpathSync(this.ctx.cwd),
			workId,
			paths,
		);
	}

	async verify(plan: VerificationPlan, execute?: CheckExecutor): Promise<string> {
		const signal = this.verificationLifetime.signal;
		const assertCurrent = () => {
			signal.throwIfAborted();
			if (this.closing || (execute && !this.ctx.isProjectTrusted()))
				throw new Error("Verification requires an open, trusted project.");
			if (JSON.stringify(plan) !== JSON.stringify(this.verificationPlan(plan.workId, plan.paths)))
				throw new Error("Work changed. Inspect the new verification plan.");
		};
		const check = async () => {
			assertCurrent();
			let last: ReturnType<typeof readVerification>;
			for (const entry of this.ctx.sessionManager.getBranch().toReversed()) {
				if (entry.type !== "custom" || entry.customType !== VERIFY_ENTRY) continue;
				last = readVerification(entry.data, plan);
				if (last) break;
			}
			const { record, passed, text } = await verifyIntegration(plan, last, signal, execute);
			assertCurrent();
			if (execute && record) this.pi.appendEntry(VERIFY_ENTRY, record);
			if (passed && record?.revision)
				return [
					text,
					integrationDecision(
						this.visibleJobs.map((job) => job.entry),
						plan.workId,
						record.revision,
						record.finishedAt,
					),
				].join("\n");
			return text;
		};
		if (!execute) return check();
		await this.ensureClaims();
		const pending = this.queue.run(
			{ runDir: this.baseDir, workspace: { access: "write", roots: [plan.cwd] } },
			signal,
			check,
		);
		this.activeExecutions.add(pending);
		try {
			return await pending;
		} finally {
			this.activeExecutions.delete(pending);
		}
	}

	pending = (): Job[] => {
		const pendingJobs: Job[] = [];
		for (const job of this.visibleJobs) {
			if (job.background && job.ready && !job.consumed && !job.entry.handoff && job.entry.status !== "stopped") {
				pendingJobs.push(job);
			}
		}
		return pendingJobs;
	};

	lookup(key: string): Job {
		const match = this.visibleByRunId.get(key) ?? this.visibleByAgentId.get(key) ?? this.visibleByName.get(key);
		if (!match) throw new Error(`No Herald agent or run '${key}' on this branch.`);
		return match;
	}

	consume(receipt: Receipt): void {
		for (const runId of receipt.heraldReads) {
			const job = this.jobsByRunId.get(runId);
			if (!job?.ready || job.consumed || !job.background) continue;

			const isProvisional = job.entry.failureKind === "exit-unconfirmed";
			const receiptProvisional = receipt.provisionalReads?.includes(runId) ?? false;
			if (receiptProvisional !== isProvisional) continue;

			job.consumed = true;
			this.trackExecution(
				writeJsonAtomic(path.join(job.dir, "delivery.json"), {
					runId,
					consumedBy: receipt.via,
					provisional: isProvisional,
					consumedAt: Date.now(),
				}).catch(this.warn),
			);
		}
	}

	// --- Batch dispatch ------------------------------------------------------

	async dispatch(
		requests: TaskRequest[],
		background: boolean,
		ctx: ExtensionContext,
		signal?: AbortSignal,
		onUpdate?: (details: BatchDetails) => void,
	): Promise<BatchDetails> {
		if (this.closing || ctx.sessionManager.getSessionId() !== this.parentId) {
			throw new Error("Herald parent changed.");
		}

		const generation = this.branchGeneration;
		const admissionTask = this.admissions.then(() => this.admitBatch(requests, background, ctx, generation, signal));
		this.admissions = admissionTask.then(
			() => {},
			() => {},
		);

		const { batch, launches, baseSnapshotCache } = await admissionTask;
		const emitProgress = () => {
			if (this.closing) return;
			if (!background) onUpdate?.(batchSnapshot(batch));
			this.onChange();
		};
		const abortForeground = () => {
			for (const job of batch.jobs) this.cancelJob(job, "foreground-aborted");
		};

		if (!background) signal?.addEventListener("abort", abortForeground, { once: true });
		if (signal?.aborted || this.closing || generation !== this.branchGeneration) abortForeground();

		const allDone = Promise.all([...launches].map(([job, plan]) => this.runJob(job, plan, emitProgress))).finally(
			async () => {
				signal?.removeEventListener("abort", abortForeground);
				if (baseSnapshotCache.size > 0) {
					await releaseUnusedBaseSnapshots(baseSnapshotCache).catch(() => {});
				}
			},
		);

		this.trackExecution(allDone);
		emitProgress();

		if (!background) await allDone;
		return batchSnapshot(batch);
	}

	// --- Controls, waits & shutdown ------------------------------------------

	requestStop(job: Job): void {
		if (this.closing || this.lookup(job.id) !== job) {
			throw new Error("Herald run is not on this branch.");
		}
		this.cancelJob(job, "user");
		this.onChange();
	}

	stop = (job: Job): Promise<Job[]> => {
		this.requestStop(job);
		return this.wait([job], "all");
	};

	async steer(job: Job, message: string, signal?: AbortSignal): Promise<string> {
		if (job.entry.status !== "running") {
			return `Undelivered: agent is ${job.entry.status}. Use resume after it stops.`;
		}
		const { id, state, reason } = await requestSteer(job.dir, message, signal);
		return reason ? `Steer ${id} ${state}: ${reason}` : `Steer ${id} ${state}.`;
	}

	isLatestRunForAgent(job: Job): boolean {
		return job.entry.agentId ? this.visibleByAgentId.get(job.entry.agentId) === job : true;
	}

	canResumeJob(job: Job): boolean {
		if (!job.ready || !job.entry.agentId || !this.isLatestRunForAgent(job) || job.entry.handoff) return false;
		if (!profilePolicy(this.config.profiles, job.entry.profile).allowResume) return false;
		const wtState = job.entry.details?.worktree?.state;
		return wtState !== "applied" && wtState !== "discarded";
	}

	async resolveJobInput(
		job: Job,
		response: string,
		ctx: ExtensionContext,
		options?: { reject?: boolean; client?: Parameters<typeof sendCoreTerminalInput>[2] },
	): Promise<{ message: string; resumedJob?: Job }> {
		const trimmed = response.trim();
		const label = job.entry.name ?? job.id;

		if (!job.ready && job.entry.status === "blocked") {
			if (options?.reject) {
				const { terminalId } = await sendCoreTerminalInput(job.dir, { keys: ["esc"] }, options.client);
				if (trimmed) {
					await requestSteer(job.dir, `Rejected: ${trimmed}`).catch(() => {});
					return { message: `Sent Esc to blocked terminal ${terminalId} and queued rejection reason.` };
				}
				return { message: `Sent Esc to dismiss blocked prompt on ${terminalId}.` };
			}
			if (!trimmed) throw new Error("Provide input text to send to the blocked terminal.");
			const { terminalId } = await sendCoreTerminalInput(job.dir, { text: response }, options?.client);
			return { message: `Sent input to blocked terminal ${terminalId}.` };
		}

		if (!job.ready) {
			throw new Error(`Agent '${label}' is ${job.entry.status}; use steer to send instructions.`);
		}

		if (!this.canResumeJob(job)) {
			throw new Error(`Agent '${label}' cannot be resumed from this run.`);
		}
		if (!trimmed) {
			throw new Error(options?.reject ? "Provide a rejection reason." : "Provide a reply message.");
		}

		const attention = job.entry.details?.handback?.attention;
		let task: string;
		if (options?.reject) {
			const questionCtx = attention?.question ? `Regarding "${attention.question}": ` : "";
			task = `${questionCtx}Rejected / Changes requested: ${trimmed}\nRevise your approach accordingly, verify your changes, and submit a fresh herald_report.`;
		} else if (attention?.question) {
			task = `Decision for "${attention.question}": ${trimmed}\nProceed with this decision, verify your work, and submit a fresh herald_report.`;
		} else {
			task = trimmed;
		}

		const batch = await this.dispatch([{ resume: job.id, task }], true, ctx);
		const launched = batch.tasks[0];
		if (launched?.error) throw new Error(launched.error);
		const resumedJob = launched?.runId ? this.visibleByRunId.get(launched.runId) : undefined;
		return {
			message: options?.reject
				? `Sent changes requested to ${launched?.name ?? label} (resumed in background).`
				: `Replied to ${launched?.name ?? label} (resumed in background).`,
			resumedJob,
		};
	}

	async diff(job: Job, paths?: string[]): Promise<string> {
		if (job.entry.handoff) await this.assertHandoffExited(job);
		const { agentDir, sessionDir } = this.requireWorktreeAgent(job);
		await this.assertRunHead(job, sessionDir);
		const diff = await readAgentWorkspaceDiff(agentDir, { paths });
		await this.assertRunHead(job, sessionDir);
		return diff;
	}

	async openDiffInEditor(
		job: Job,
		options?: { env?: NodeJS.ProcessEnv; exec?: EmacsExecRunner },
	): Promise<{ opened: boolean; summary: string }> {
		const { agentDir, sessionDir } = this.requireWorktreeAgent(job);
		if (job.entry.handoff) await this.assertHandoffExited(job);
		await this.assertRunHead(job, sessionDir);
		const record = await readWorkspaceRecord(agentDir);
		const singleMember = record?.kind === "single-repo" ? record.members[0] : undefined;
		let dir: string | undefined;
		let rev: string | undefined;
		if (
			singleMember &&
			record?.state === "ready" &&
			singleMember.resultCommitId &&
			existsSync(path.join(singleMember.originRepoRoot, ".git"))
		) {
			dir = singleMember.originRepoRoot;
			rev = `${singleMember.baseCommitId}..${singleMember.resultCommitId}`;
		}
		let patchPath = record?.latestPatchPath ?? job.entry.details?.worktree?.patchPath;
		if (!patchPath && record?.state === "active") {
			const diffText = await readAgentWorkspaceDiff(agentDir);
			const livePatchPath = path.join(job.dir, "live.patch");
			await writeFile(livePatchPath, diffText, "utf8");
			patchPath = livePatchPath;
		}
		await this.assertRunHead(job, sessionDir);
		const res = await openDiffInEmacs({ dir, rev, patchPath }, options);
		const label = job.entry.name ?? job.id;
		return {
			opened: res.opened,
			summary: res.opened
				? `Opened ${label} diff in Emacs (${res.mode}).`
				: `Could not open ${label} diff in Emacs (${res.reason ?? "unavailable"}).`,
		};
	}

	siblingReadyWorktrees(job: Job): Job[] {
		const { candidateGroupId, agentId } = job.entry;
		const state = job.entry.details?.worktree?.state;
		if (!candidateGroupId || !agentId || !job.ready || !this.isLatestRunForAgent(job)) return [];
		if (state !== "ready" && state !== "applied") return [];
		const siblings: Job[] = [];
		for (const other of this.visibleByAgentId.values()) {
			if (other.entry.agentId === agentId || other.entry.candidateGroupId !== candidateGroupId) continue;
			if (!other.ready || other.entry.details?.worktree?.state !== "ready") continue;
			siblings.push(other);
		}
		return siblings;
	}

	private async isCurrentCandidate(job: Job): Promise<boolean> {
		const { agentDir, sessionDir } = this.requireWorktreeAgent(job);
		const [head, record] = await Promise.all([
			readJson<{ runId: string }>(path.join(sessionDir, "head.json")),
			readWorkspaceRecord(agentDir),
		]);
		if (record?.state !== "ready" && record?.state !== "applied") return false;
		return (
			head?.runId === job.id && record.state === job.entry.details?.worktree?.state && this.isLatestRunForAgent(job)
		);
	}

	async checkpoint(job: Job, action: "save" | "list" | "diff" | "restore" | "fork", name?: string): Promise<string> {
		const { agentId, agentDir, sessionDir } = this.requireWorktreeAgent(job);
		await this.assertAgentIdleForWorkspaceOp(agentId);
		const release = await acquireLease(sessionDir, job.dir);
		try {
			await this.assertRunHead(job, sessionDir);
			if (job.entry.details?.worktree?.state !== "ready") throw new Error("Checkpoint requires a ready worktree.");
			const message = await checkpoint(agentDir, action, name);
			if (action === "restore") {
				job.entry.details.postEditCheck = undefined;
				job.entry.details.reviewRevision = undefined;
				job.entry.details.worktree.state = "active";
				await persistRunState(job);
				const report = await settleAgentWorkspace(agentDir, job.dir, { runId: job.id });
				if (!report) throw new Error("Could not archive restored checkout. Inspect the recovery copy.");
				job.entry.details.worktree = report;
				await persistRunState(job);
				this.onChange();
			}
			return message;
		} finally {
			await release(false).catch(this.warn);
		}
	}

	async apply(
		job: Job,
		options?: {
			keepWorkspace?: boolean;
			discardOthers?: boolean;
			dryRun?: boolean;
			paths?: string[];
			hunks?: number[];
		},
	): Promise<string> {
		if (options?.discardOthers && (options.paths || options.hunks || options.dryRun))
			throw new Error("Only a full apply can discard alternatives.");
		const { agentId, agentDir, sessionDir } = this.requireWorktreeAgent(job);
		await this.assertAgentIdleForWorkspaceOp(agentId);
		const release = await acquireLease(sessionDir, job.dir);
		let summary: string;
		try {
			if (options?.discardOthers && job.entry.candidateGroupId && !(await this.isCurrentCandidate(job))) {
				throw new Error("Candidate workspace changed. Select the latest ready run before applying.");
			}
			await this.assertRunHead(job, sessionDir);
			const currentWs = await readWorkspaceRecord(agentDir);
			if (options?.dryRun && currentWs?.state === "active") throw new Error("Preview requires a settled patch.");
			if (currentWs?.state === "active") {
				const settled = await settleAgentWorkspace(agentDir, job.dir, { runId: job.id });
				if (settled && job.entry.details) {
					job.entry = { ...job.entry, details: { ...job.entry.details, worktree: settled } };
					await persistRunState(job);
					this.onChange();
				}
			}
			if (job.entry.details?.worktree?.state === "empty")
				return "No changes to apply. The empty workspace was removed.";
			const report = await applyAgentWorkspace(agentDir, options);
			if (options?.dryRun)
				return [`Preview only: ${report.changedFiles.length} changed files. No changes applied.`, report.previewDiff]
					.filter(Boolean)
					.join("\n");
			if (options?.paths)
				return `Applied selection from ${job.entry.name ?? job.id}. Original patch retained for further picks. Check the resulting diff before discarding it.`;
			await this.updateAgentWorktreeState(agentId, report.state);
			this.onChange();
			if (!options?.keepWorkspace) {
				this.releaseAgentFinishedTerminals(agentId);
			}
			summary = `Applied ${report.changedFiles.length} file(s) (+${report.additions} -${report.deletions}) from ${job.entry.name ?? agentId}.`;
		} finally {
			await release(false).catch(this.warn);
		}
		if (options?.discardOthers) {
			const discardedNames = await this.discardReadySiblings(job);
			if (discardedNames.length > 0) {
				summary += ` Discarded ${discardedNames.length} sibling(s): ${discardedNames.join(", ")}.`;
			}
		}
		return summary;
	}

	async discard(job: Job): Promise<string> {
		await this.discardWorkspace(job);
		return `Discarded isolated workspace for ${job.entry.name ?? job.entry.agentId}.`;
	}

	private async discardWorkspace(job: Job, winner?: Job): Promise<boolean> {
		if (winner && !this.siblingReadyWorktrees(winner).includes(job)) return false;
		const { agentId, agentDir, sessionDir } = this.requireWorktreeAgent(job);
		await this.assertAgentIdleForWorkspaceOp(agentId);
		const release = await acquireLease(sessionDir, job.dir);
		try {
			if (winner) {
				if (!(await this.isCurrentCandidate(job)) || !(await this.isCurrentCandidate(winner))) return false;
				if (!this.siblingReadyWorktrees(winner).includes(job)) return false;
			}
			await this.assertRunHead(job, sessionDir);
			await discardAgentWorkspace(agentDir);
			await this.updateAgentWorktreeState(agentId, "discarded");
			this.onChange();
			this.releaseAgentFinishedTerminals(agentId);
			return true;
		} finally {
			await release(false).catch(this.warn);
		}
	}

	private async discardReadySiblings(job: Job): Promise<string[]> {
		const names: string[] = [];
		for (const sibling of this.siblingReadyWorktrees(job)) {
			if (await this.discardWorkspace(sibling, job)) names.push(sibling.entry.name ?? sibling.id);
		}
		return names;
	}

	async discardSiblings(job: Job): Promise<string> {
		const names = await this.discardReadySiblings(job);
		if (names.length === 0) return "No sibling candidate worktrees to discard.";
		return `Discarded ${names.length} sibling candidate worktree(s): ${names.join(", ")}.`;
	}

	async cleanup(
		options: { keep?: number; olderThanMs?: number; dryRun?: boolean; force?: boolean } = {},
		client?: Parameters<typeof releaseCoreTerminal>[2],
	): Promise<string> {
		const keep = Math.max(0, options.keep ?? 3);
		const now = Date.now();
		const eligible = this.visibleJobs
			.filter(
				(job) => job.ready && !job.entry.handoff && (options.force || job.entry.details?.worktree?.state !== "ready"),
			)
			.sort((a, b) => (b.entry.details?.finishedAt ?? 0) - (a.entry.details?.finishedAt ?? 0));

		let targets = eligible.slice(keep);
		const olderThanMs = options.olderThanMs;
		if (olderThanMs !== undefined) {
			targets = targets.filter((job) => {
				const finishedAt = job.entry.details?.finishedAt;
				return finishedAt !== undefined && now - finishedAt >= olderThanMs;
			});
		}

		if (options.dryRun) {
			return `Dry run: ${targets.length} finished run(s) eligible for terminal cleanup (keeping ${keep} most recent).`;
		}
		if (targets.length === 0) {
			return `No finished terminals eligible for cleanup (keeping ${keep} most recent).`;
		}

		let removed = 0;
		let alreadyRemoved = 0;
		let skipped = 0;
		for (const job of targets) {
			const outcome = await releaseCoreTerminal(job.dir, { force: options.force }, client).catch(
				() => "skipped" as const,
			);
			if (outcome === "removed") {
				removed++;
				this.releasedTerminals.add(job.id);
			} else if (outcome === "already-removed") {
				alreadyRemoved++;
				this.releasedTerminals.add(job.id);
			} else {
				skipped++;
			}
		}
		return `Terminal cleanup: removed ${removed}, already removed ${alreadyRemoved}, skipped ${skipped}.`;
	}

	private releaseAgentFinishedTerminals(agentId: string): void {
		for (const candidate of this.jobsByRunId.values()) {
			if (candidate.entry.agentId !== agentId || !candidate.ready || candidate.entry.handoff) continue;
			if (this.releasedTerminals.has(candidate.id)) continue;
			this.releasedTerminals.add(candidate.id);
			void releaseCoreTerminal(candidate.dir)
				.then((result) => {
					if (result === "skipped") this.releasedTerminals.delete(candidate.id);
				})
				.catch(() => {
					this.releasedTerminals.delete(candidate.id);
				});
		}
	}

	private pruneRetainedTerminals(): void {
		const settled = [...this.jobsByRunId.values()]
			.filter(
				(job) =>
					job.ready &&
					job.entry.status === "completed" &&
					!job.entry.handoff &&
					job.entry.details?.worktree?.state !== "ready",
			)
			.sort((a, b) => (b.entry.details?.finishedAt ?? 0) - (a.entry.details?.finishedAt ?? 0));

		for (const oldJob of settled.slice(DEFAULT_RETAINED_FINISHED_TERMINALS)) {
			if (this.releasedTerminals.has(oldJob.id)) continue;
			this.releasedTerminals.add(oldJob.id);
			void releaseCoreTerminal(oldJob.dir)
				.then((result) => {
					if (result === "skipped") this.releasedTerminals.delete(oldJob.id);
				})
				.catch(() => {
					this.releasedTerminals.delete(oldJob.id);
				});
		}
	}
	wait(
		jobs: Job[],
		until: "any" | "all",
		signal?: AbortSignal,
		timeoutSeconds?: number,
		interruptOnPrompt = false,
	): Promise<Job[]> {
		if (jobs.length === 0) throw new Error("Choose at least one agent to wait for.");
		const generation = this.branchGeneration;

		return new Promise<Job[]>((resolve, reject) => {
			let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

			const finish = (result: Job[], error?: Error) => {
				clearTimeout(timeoutTimer);
				this.waiters.delete(check);
				signal?.removeEventListener("abort", check);
				if (error) reject(error);
				else resolve(result);
			};

			const check = () => {
				if (this.closing || signal?.aborted || generation !== this.branchGeneration) {
					return finish([], new Error("Herald wait interrupted."));
				}
				if (interruptOnPrompt) {
					const blockedJobs = jobs.filter((job) => !job.ready && job.entry.status === "blocked");
					if (blockedJobs.length > 0) return finish(blockedJobs);
				}
				const settledJobs = jobs.filter((job) => job.ready);
				if (settledJobs.length === jobs.length || (until === "any" && settledJobs.length > 0)) {
					finish(settledJobs);
				}
			};

			this.waiters.add(check);
			signal?.addEventListener("abort", check, { once: true });
			if (timeoutSeconds !== undefined) {
				timeoutTimer = setTimeout(() => finish([]), timeoutSeconds * 1000);
			}
			check();
		});
	}

	async shutdown(): Promise<void> {
		this.verificationLifetime.abort();
		this.closing = true;
		this.notifyWaiters();
		for (const job of this.jobsByRunId.values()) {
			this.cancelJob(job, "parent-session-ended");
		}
		await this.admissions;
		await Promise.allSettled([...this.activeExecutions]);
	}

	// --- Internal helpers ----------------------------------------------------

	private warn = (error: unknown): void => {
		if (!this.closing) this.ctx.ui.notify(`Herald: ${errorMessage(error)}`, "warning");
	};

	private notifyWaiters(): void {
		for (const wake of [...this.waiters]) wake();
	}

	private trackExecution(promise: Promise<unknown>): void {
		this.activeExecutions.add(promise);
		void promise.catch(this.warn).finally(() => this.activeExecutions.delete(promise));
	}

	private indexVisibleJob(job: Job): void {
		this.visibleJobs.push(job);
		this.visibleByRunId.set(job.id, job);
		if (job.entry.agentId) {
			this.visibleByAgentId.set(job.entry.agentId, job);
			if (job.entry.name) this.visibleByName.set(job.entry.name, job);
		}
	}

	private rebuildBranchIndexes(): void {
		this.visibleJobs = [];
		this.visibleByRunId.clear();
		this.visibleByAgentId.clear();
		this.visibleByName.clear();

		for (const batchId of this.visibleBatchIds) {
			const batch = this.batches.get(batchId);
			if (!batch) continue;
			for (const job of batch.jobs) this.indexVisibleJob(job);
		}
	}

	private cancelJob(job: Job, reason: string): void {
		if (
			!job.controller ||
			job.controller.signal.aborted ||
			isTerminal(job.entry.status) ||
			job.entry.status === "finalizing"
		) {
			return;
		}
		if (existsSync(path.join(job.dir, "result.json")) || existsSync(path.join(job.dir, "exit-code"))) {
			return;
		}
		job.entry = {
			...job.entry,
			status: "stopping",
			details: job.entry.details && { ...job.entry.details, status: "stopping" },
		};
		job.controller.abort(reason);
	}

	private async assertRunHead(job: Job, sessionDir: string): Promise<void> {
		const head = await readJson<{ runId: string }>(path.join(sessionDir, "head.json"));
		if (head?.runId !== job.id || this.visibleByRunId.get(job.id) !== job || this.closing) {
			throw new Error("Child session changed. Select the latest run on its owning branch.");
		}
	}

	private requireWorktreeAgent(job: Job): { agentId: string; agentDir: string; sessionDir: string } {
		const agentId = job.entry.agentId;
		if (!agentId || job.entry.workspaceMode !== "worktree") {
			throw new Error(`Agent '${job.entry.name ?? job.id}' does not use an isolated worktree.`);
		}
		const agentDir = path.join(this.baseDir, "agents", agentId);
		return { agentId, agentDir, sessionDir: path.join(agentDir, "session") };
	}

	private async assertHandoffExited(job: Job): Promise<void> {
		if (!(await handoffExited(job.dir))) {
			throw new Error(
				`Handoff terminal exit unconfirmed for ${job.entry.name ?? job.id}. Exit the detached terminal and retry with Core connected.`,
			);
		}
	}

	private async assertAgentIdleForWorkspaceOp(agentId: string): Promise<void> {
		for (const candidate of this.jobsByRunId.values()) {
			if (candidate.entry.agentId !== agentId) continue;
			if (!candidate.ready) {
				throw new Error("Wait for the agent to finish before modifying its workspace.");
			}
			if (candidate.entry.handoff) await this.assertHandoffExited(candidate);
			if (
				candidate.entry.failureKind === "exit-unconfirmed" &&
				!(await exited(candidate.dir, { unconfirmed: true }).catch(() => false))
			) {
				throw new Error("Worker exit is unconfirmed. Confirm terminal exit before modifying workspace.");
			}
		}
	}

	private async updateAgentWorktreeState(agentId: string, state: WorkspaceLifecycleState): Promise<void> {
		const writes: Array<Promise<void>> = [];
		for (const candidate of this.jobsByRunId.values()) {
			if (candidate.entry.agentId !== agentId || !candidate.entry.details?.worktree) continue;
			candidate.entry = {
				...candidate.entry,
				details: {
					...candidate.entry.details,
					worktree: { ...candidate.entry.details.worktree, state },
				},
			};
			writes.push(persistRunState(candidate).catch(this.warn));
		}
		await Promise.all(writes);
	}

	private async ensureBaseDirectories(): Promise<void> {
		if (this.baseDirsReady) return;
		await Promise.all([
			mkdir(path.join(this.baseDir, "batches"), { recursive: true, mode: 0o700 }),
			mkdir(path.join(this.baseDir, "runs"), { recursive: true, mode: 0o700 }),
			mkdir(path.join(this.baseDir, "workspaces"), { recursive: true, mode: 0o700 }),
		]);
		this.baseDir = await realpath(this.baseDir);
		this.baseDirsReady = true;
	}

	private requestName(request: TaskRequest): string | undefined {
		const key = request.resume;
		if (!key) return request.name;
		return this.visibleByRunId.get(key)?.entry.name ?? this.visibleByAgentId.get(key)?.entry.name ?? key;
	}

	private async admitBatch(
		requests: TaskRequest[],
		background: boolean,
		ctx: ExtensionContext,
		generation: number,
		signal?: AbortSignal,
	): Promise<{ batch: Batch; launches: Map<Job, AdmittedPlan>; baseSnapshotCache: BaseSnapshotCache }> {
		await this.ensureClaims();
		if (this.closing || generation !== this.branchGeneration) {
			throw new Error("Herald branch changed before dispatch.");
		}
		signal?.throwIfAborted();
		if (requests.length === 0 || requests.some((request) => !request.task.trim())) {
			throw new Error("Provide one or more non-empty tasks.");
		}

		const parentCwd = await realpath(ctx.cwd);
		await this.ensureBaseDirectories();
		if (!(await stat(parentCwd)).isDirectory()) throw new Error(`Not a directory: ${parentCwd}`);

		const parentTrusted = ctx.isProjectTrusted();
		const batch: Batch = { id: randomUUID(), background, jobs: [] };
		const launches = new Map<Job, AdmittedPlan>();
		const visibleSnapshot = this.visibleJobs.slice();
		const pendingWrites: Array<Promise<void>> = [];
		const baseSnapshotCache = createBaseSnapshotCache();
		const autoInitializedJj = new Set<string>();

		const names = new Map<string, number | "ambiguous">();
		let index = 0;
		const groups = requests.map((incoming) => {
			let expandedRequests: TaskRequest[];
			let expansionError: unknown;
			try {
				expandedRequests = expandCandidateRequest(incoming, this.config, batch.id);
			} catch (error) {
				expandedRequests = [incoming];
				expansionError = error;
				if (Array.isArray(incoming.candidates)) {
					for (const candidate of incoming.candidates) {
						if (typeof candidate === "object" && candidate?.name) names.set(candidate.name, "ambiguous");
					}
				}
			}
			if (incoming.name && (expandedRequests.length > 1 || incoming.resume)) names.set(incoming.name, "ambiguous");
			for (const request of expandedRequests) {
				const name = this.requestName(request);
				if (name) names.set(name, names.has(name) ? "ambiguous" : index);
				index++;
			}
			return { expandedRequests, expansionError };
		});

		for (const { expandedRequests, expansionError } of groups) {
			const candidateGroupId = expandedRequests.length > 1 ? randomUUID() : undefined;
			for (const request of expandedRequests) {
				const runId = randomUUID();
				const runDir = path.join(this.baseDir, "runs", runId);
				const job: Job = {
					id: runId,
					dir: runDir,
					background,
					ready: false,
					consumed: false,
					entry: { runId, profile: request.profile, task: request.task, status: "queued", purpose: request.purpose },
				};

				try {
					if (expansionError) throw expansionError;
					const dependencies = resolveDependencies(request, names, batch.jobs, visibleSnapshot);
					const plan = await this.admitRequest(
						request,
						dependencies,
						runDir,
						ctx,
						visibleSnapshot,
						batch.jobs,
						parentCwd,
						parentTrusted,
						baseSnapshotCache,
						signal,
					);
					job.entry = {
						...job.entry,
						...plan.work,
						...(candidateGroupId && { candidateGroupId }),
						purpose: plan.launch.purpose,
						checks: plan.launch.checks,
						name: plan.agent.name,
						scope: cloneScope(plan.launch.scope),
						workspaceRoots: plan.launch.workspace?.roots,
						exclusiveGroup: plan.launch.exclusiveGroup,
						...(plan.workspaceMode === "worktree" && { workspaceMode: plan.workspaceMode }),
						...(plan.agent.originCwd && { originCwd: plan.agent.originCwd }),
						...(plan.forkedFrom && { forkedFrom: plan.forkedFrom }),
						...(plan.handoff && { handoff: true }),
						profile: plan.agent.profile,
						agentId: plan.agent.id,
						baseline: modelChoice(plan.agent),
						plan: modelPlan(plan.launch.selection),
					};
					job.controller = new AbortController();
					launches.set(job, plan);
					if (plan.saveAgent) pendingWrites.push(plan.saveAgent());
				} catch (error) {
					const rejection = error instanceof RequestRejected ? error.rejection : undefined;
					const requestedName = this.requestName(request);
					job.entry = {
						...job.entry,
						status: "failed",
						failureKind: "rejected",
						...(rejection?.code === "resume-disabled" && { profile: rejection.profile }),
						...(requestedName && { requestedName }),
						...(rejection && { rejection }),
						error: errorMessage(error),
					};
					job.ready = true;
				}

				const initialEntry = job.entry;
				pendingWrites.push(
					mkdir(runDir, { recursive: true, mode: 0o700 }).then(() =>
						writeJsonNew(path.join(runDir, "state.json"), initialEntry),
					),
				);
				batch.jobs.push(job);
				visibleSnapshot.push(job);
			}
		}

		pendingWrites.push(
			writeJsonNew(path.join(this.baseDir, "batches", `${batch.id}.json`), {
				id: batch.id,
				parentId: this.parentId,
				background,
				runIds: batch.jobs.map((job) => job.id),
			}),
		);

		await Promise.all(pendingWrites);
		if (this.closing || generation !== this.branchGeneration) {
			throw new Error("Herald branch changed during dispatch.");
		}
		this.pi.appendEntry(BATCH_ENTRY, { id: batch.id, parentId: this.parentId });
		this.batches.set(batch.id, batch);
		for (const job of batch.jobs) {
			this.jobsByRunId.set(job.id, job);
			this.indexVisibleJob(job);
		}
		this.visibleBatchIds.add(batch.id);
		// Prime shared admission-time snapshots only for admitted worktree launches so rejected requests never mutate repos.
		for (const plan of launches.values()) {
			if (!plan.needsWorkspacePrepare || !plan.workspaceTargets) continue;
			const autoInited = await primeWorkspaceSnapshots(
				plan.workspaceTargets,
				this.config.worktree,
				baseSnapshotCache,
				signal,
			).catch((err) => {
				this.warn(err);
				return [];
			});
			for (const repoPath of autoInited) autoInitializedJj.add(repoPath);
		}
		for (const repoPath of autoInitializedJj) {
			ctx.ui.notify(`Herald initialized colocated jj workspace in ${repoPath}`, "info");
		}
		return { batch, launches, baseSnapshotCache };
	}

	private resolveResumeContext(request: TaskRequest, resumeTarget: string, batchJobs: Job[]) {
		if (Object.keys(request).some((key) => !RESUME_ALLOWED_KEYS.has(key))) {
			throw new Error(
				"Resume accepts only resume, task and optional after, checks, workId, scope, preset or model overrides.",
			);
		}
		const priorJob = this.lookup(resumeTarget);
		if (priorJob.entry.handoff) {
			throw new Error("Cannot resume a handoff. Attach to its detached terminal or start a fresh agent.");
		}
		const agentId = priorJob.entry.agentId;
		if (!agentId || !priorJob.ready || this.lookup(agentId) !== priorJob) {
			throw new Error("Resume the most recent settled run only.");
		}
		if (batchJobs.some((job) => job.entry.agentId === agentId)) {
			throw new Error("Agent is already scheduled in this batch.");
		}

		// Capture predecessors visible at admission time, not whichever branch is active when the slot opens.
		const predecessors = new Set(
			this.visibleJobs.filter((job) => job.ready && job.entry.agentId === agentId).map((job) => job.id),
		);
		return {
			agentId,
			priorEntry: priorJob.entry,
			scope: request.scope ?? priorJob.entry.scope,
			purpose: request.purpose ?? priorJob.entry.purpose,
			predecessors,
		};
	}

	private async resolveWorkingDirectory(
		request: TaskRequest,
		priorCwd: string | undefined,
		ctx: ExtensionContext,
		parentCwd: string,
		parentTrusted: boolean,
	): Promise<{ cwd: string; trusted: boolean }> {
		const requestedCwd = request.cwd?.trim();
		let cwd = parentCwd;
		if (priorCwd || requestedCwd) {
			cwd = await realpath(priorCwd ?? path.resolve(ctx.cwd, requestedCwd || "."));
			if (cwd !== parentCwd && !(await stat(cwd)).isDirectory()) {
				throw new Error(`Not a directory: ${cwd}`);
			}
		}

		const trusted = cwd === parentCwd ? parentTrusted : parentTrusted && isWithinDirectory(parentCwd, cwd);
		return { cwd, trusted };
	}

	private async admitRequest(
		request: TaskRequest,
		dependencies: Job[],
		runDir: string,
		ctx: ExtensionContext,
		existingJobs: Job[],
		batchJobs: Job[],
		parentCwd: string,
		parentTrusted: boolean,
		baseSnapshotCache: BaseSnapshotCache,
		signal?: AbortSignal,
	): Promise<AdmittedPlan> {
		let agentId: string | undefined;
		let purpose = request.purpose;
		let scope = request.scope;
		let priorEntry: BatchEntry | undefined;
		let predecessors: ReadonlySet<string> | undefined;
		let forkEntries: SessionEntry[] | undefined;
		let forkParentSession: string | undefined;
		let forkedFrom: string | undefined;
		let forkHistoryProvider: string | undefined;
		let forkSourceAgentId: string | undefined;

		const hasFork = request.fork !== undefined && request.fork !== false;
		if (request.resume !== undefined && hasFork) {
			throw new Error(
				"Cannot combine fork with resume. Use resume to continue an existing agent or fork to clone history into a new agent.",
			);
		}
		if (request.handoff) {
			if (request.resume !== undefined) {
				throw new Error("Cannot combine handoff with resume.");
			}
			if (scope?.access === "read") {
				throw new Error("Handoff cannot enforce read-only scope. Use a managed task instead.");
			}
			if (purpose === "review") {
				throw new Error("Handoff launches an independent session and cannot use purpose: review.");
			}
		}

		if (request.resume !== undefined) {
			const resumed = this.resolveResumeContext(request, request.resume, batchJobs);
			agentId = resumed.agentId;
			priorEntry = resumed.priorEntry;
			scope = resumed.scope;
			purpose = resumed.purpose;
			predecessors = resumed.predecessors;
			for (const job of existingJobs) {
				if (
					job.entry.agentId === agentId &&
					job.entry.failureKind === "exit-unconfirmed" &&
					!(await exited(job.dir, { unconfirmed: true }).catch(() => false))
				) {
					throw new Error(`Worker exit unconfirmed for ${job.id}. Check its terminal before continuing this work.`);
				}
			}
		} else if (request.name && existingJobs.some((job) => !job.ready && job.entry.name === request.name)) {
			throw new Error(
				`Agent '${request.name}' is currently active. Wait for it to finish, steer it, or choose another name.`,
			);
		}
		if (hasFork) {
			if (typeof request.fork === "string" && !request.fork.trim()) {
				throw new Error("Specify true, 'parent', or a settled agent name/ID for fork.");
			}
			if (request.fork === true || (typeof request.fork === "string" && request.fork.trim() === "parent")) {
				forkEntries = extractForkEntries(ctx.sessionManager.getBranch());
				forkParentSession = ctx.sessionManager.getSessionFile?.();
				forkedFrom = "parent";
				forkHistoryProvider = inferForkHistoryProvider(forkEntries, ctx.model?.provider);
			} else {
				const sourceSelector = String(request.fork).trim();
				const sourceJob = this.lookup(sourceSelector);
				const sourceAgentId = sourceJob.entry.agentId;
				if (!sourceAgentId || !sourceJob.ready) {
					throw new Error(`Wait for agent '${sourceSelector}' to settle before forking its session.`);
				}
				for (const job of existingJobs) {
					if (
						job.entry.agentId === sourceAgentId &&
						job.entry.failureKind === "exit-unconfirmed" &&
						!(await exited(job.dir, { unconfirmed: true }).catch(() => false))
					) {
						throw new Error(`Worker exit unconfirmed for ${job.id}. Check its terminal before forking this agent.`);
					}
				}
				const sourceAgentDir = path.join(this.baseDir, "agents", sourceAgentId);
				const sourceAgent = await readAgent(sourceAgentDir, sourceAgentId, this.parentId);
				if (sourceJob.entry.handoff) await this.assertHandoffExited(sourceJob);
				const sourceSessionDir = path.join(sourceAgentDir, "session");
				const release = await acquireLease(sourceSessionDir, sourceJob.dir);
				try {
					await this.assertRunHead(sourceJob, sourceSessionDir);
					forkParentSession = await findSession(sourceSessionDir, sourceAgent);
					forkEntries = await readAgentForkEntries(forkParentSession, sourceAgent.cwd);
				} finally {
					await release(false);
				}
				forkedFrom = sourceJob.entry.name ?? sourceAgent.name;
				forkHistoryProvider = inferForkHistoryProvider(forkEntries, sourceAgent.provider);
				forkSourceAgentId = sourceAgentId;
			}
		}

		if (purpose === "review" && scope === undefined) scope = { access: "read" };
		const checks = request.checks ?? (scope?.access === "read" ? undefined : priorEntry?.checks);
		if (checks && (scope?.access === "read" || request.handoff)) {
			throw new Error("Declared shell checks require a managed writable task.");
		}
		const work = resolveWork(request, priorEntry);
		await validateWorkConstraints(
			work.workId,
			{ purpose, scope, agentId, forkSourceAgentId },
			dependencies,
			existingJobs,
		);

		const resolvedAgentId = agentId ?? randomUUID();
		const agentDir = path.join(this.baseDir, "agents", resolvedAgentId);
		const sessionDir = path.join(agentDir, "session");

		let profiles = this.config.profiles;
		let sharedPrompt = this.config.sharedPrompt;
		let allowCrossProvider = this.config.allowCrossProviderResume === true;
		let priorAgent: Agent | undefined;

		if (agentId) {
			const [loadedAgent, freshConfig] = await Promise.all([
				readAgent(agentDir, resolvedAgentId, this.parentId),
				loadHeraldConfig(this.configPath),
			]);
			priorAgent = loadedAgent;
			forkedFrom =
				loadedAgent.forkedFrom ??
				priorEntry?.forkedFrom ??
				existingJobs.find((job) => job.entry.agentId === agentId && job.entry.forkedFrom)?.entry.forkedFrom;
			profiles = freshConfig.profiles;
			sharedPrompt = freshConfig.sharedPrompt;
			allowCrossProvider = allowCrossProvider && freshConfig.allowCrossProviderResume === true;

			if (!profilePolicy(profiles, priorAgent.profile).allowResume) {
				throw new RequestRejected({ code: "resume-disabled", profile: priorAgent.profile ?? "default" });
			}
		}

		const agentName = priorAgent?.name ?? request.name ?? `worker-${resolvedAgentId.slice(0, 8)}`;
		if (!AGENT_NAME_PATTERN.test(agentName) || uuid.test(agentName)) {
			throw new Error("Use an agent name of 1–64 letters, digits, dots, underscores or hyphens, not a UUID.");
		}

		const priorMode: WorkspaceMode = priorAgent?.workspaceMode ?? "inherit";
		if (priorAgent && request.workspace !== undefined && request.workspace !== priorMode) {
			throw new Error("Cannot change workspace isolation mode when resuming an agent. Start a fresh agent.");
		}
		const workspaceMode: WorkspaceMode = priorAgent ? priorMode : (request.workspace ?? "inherit");
		if (workspaceMode === "worktree" && dependencies.length) {
			throw new Error(
				"Isolated worktrees snapshot at admission. Use workspace: inherit or dispatch after dependencies finish.",
			);
		}
		if (!priorAgent && workspaceMode === "worktree" && (purpose === "review" || scope?.access === "read")) {
			throw new Error('Read-only and review tasks cannot use workspace: "worktree". Use default "inherit".');
		}

		let seed: AdmittedPlan["seed"];
		if (request.fromCheckpoint !== undefined) {
			if (workspaceMode !== "worktree" || priorAgent || request.handoff || !parentTrusted)
				throw new Error("fromCheckpoint requires a fresh managed worktree in a trusted project.");
			const source = this.lookup(request.fromCheckpoint.agent);
			const { agentId, agentDir, sessionDir } = this.requireWorktreeAgent(source);
			await this.assertAgentIdleForWorkspaceOp(agentId);
			const release = await acquireLease(sessionDir, source.dir);
			try {
				await this.assertRunHead(source, sessionDir);
				seed = await checkpointSeed(agentDir, request.fromCheckpoint.name);
			} finally {
				await release(false).catch(this.warn);
			}
		}

		const clonedScope = cloneScope(scope);
		let cwd: string;
		let trusted: boolean;
		let originCwd: string | undefined;
		let workspace: Workspace | undefined;
		let needsWorkspacePrepare = false;
		let workspaceTargets: DiscoveredWorkspaceTargets | undefined;

		if (workspaceMode === "worktree") {
			if (priorAgent) {
				const existingWs = await readWorkspaceRecord(agentDir);
				if (!existingWs || existingWs.state === "applied" || existingWs.state === "discarded") {
					throw new Error(`Agent workspace is ${existingWs?.state ?? "missing"}. Start a fresh agent.`);
				}
				originCwd = priorAgent.originCwd ?? existingWs.originRoot;
				const realOriginCwd = await realpath(originCwd);
				trusted =
					realOriginCwd === parentCwd ? parentTrusted : parentTrusted && isWithinDirectory(parentCwd, realOriginCwd);

				if (existingWs.state === "empty") {
					cwd = priorAgent.cwd;
					const targets = await discoverWorkspaceTargets(realOriginCwd, this.config.worktree, clonedScope?.paths);
					await validateWorkspacePreflight(targets, this.config.worktree, signal);
					workspaceTargets = targets;
					if (clonedScope !== undefined) {
						const originWorkspace = await resolveScope(realOriginCwd, clonedScope);
						workspace = {
							access: originWorkspace.access,
							roots: originWorkspace.roots.map((root) => path.resolve(cwd, path.relative(realOriginCwd, root))),
						};
					}
					needsWorkspacePrepare = true;
				} else {
					if (!existsSync(priorAgent.cwd)) {
						throw new Error("Agent workspace directory is missing. Start a fresh agent.");
					}
					cwd = await realpath(priorAgent.cwd);
					if (clonedScope !== undefined) {
						workspace = await resolveScope(cwd, clonedScope);
					}
				}
			} else {
				const resolvedOrigin = await this.resolveWorkingDirectory(request, undefined, ctx, parentCwd, parentTrusted);
				const resolvedOriginCwd = resolvedOrigin.cwd;
				originCwd = resolvedOriginCwd;
				trusted = resolvedOrigin.trusted;
				const targets = await discoverWorkspaceTargets(resolvedOriginCwd, this.config.worktree, clonedScope?.paths);
				await validateWorkspacePreflight(targets, this.config.worktree, signal);
				workspaceTargets = targets;

				const wsRoot = path.join(this.baseDir, "workspaces", resolvedAgentId);
				cwd = targets.subpath ? path.join(wsRoot, targets.subpath) : wsRoot;
				if (clonedScope !== undefined) {
					const originWorkspace = await resolveScope(resolvedOriginCwd, clonedScope);
					workspace = {
						access: originWorkspace.access,
						roots: originWorkspace.roots.map((root) => path.resolve(cwd, path.relative(resolvedOriginCwd, root))),
					};
				}
				needsWorkspacePrepare = true;
			}
		} else {
			const resolved = await this.resolveWorkingDirectory(request, priorAgent?.cwd, ctx, parentCwd, parentTrusted);
			cwd = resolved.cwd;
			trusted = resolved.trusted;
			workspace = clonedScope !== undefined ? await resolveScope(cwd, clonedScope) : undefined;
		}

		const profile = priorAgent?.profile ?? request.profile;
		const rawBranchOverride = !priorAgent ? this.getBranchModelOverride(profile) : undefined;
		const branchOverride =
			rawBranchOverride &&
			(forkHistoryProvider === undefined || allowCrossProvider || rawBranchOverride.provider === forkHistoryProvider)
				? rawBranchOverride
				: undefined;
		let fallbackParent: OrchestratorPairHint["executor"] | undefined;
		if (!priorAgent && !branchOverride && this.orchestratorPair) {
			const roleCandidate = purpose === "review" ? this.orchestratorPair.planner : this.orchestratorPair.executor;
			const forkBlocked =
				forkHistoryProvider !== undefined && !allowCrossProvider && roleCandidate.provider !== forkHistoryProvider;
			const candidateModel = ctx.modelRegistry.find(roleCandidate.provider, roleCandidate.model);
			if (!forkBlocked && candidateModel && ctx.modelRegistry.hasConfiguredAuth?.(candidateModel) !== false) {
				fallbackParent = roleCandidate;
			}
		}
		const selection = resolveHeraldTask(
			expandPreset(this.config, { ...request, profile, purpose, scope: clonedScope }),
			profiles,
			ctx,
			this.pi.getThinkingLevel(),
			this.pi.getAllTools(),
			priorAgent ? { base: priorAgent, source: "baseline" } : undefined,
			fallbackParent,
			branchOverride,
		);
		if (sharedPrompt !== undefined) {
			selection.systemPrompt = selection.systemPrompt ? `${sharedPrompt}\n\n${selection.systemPrompt}` : sharedPrompt;
		}

		const { exclusiveGroup } = profilePolicy(profiles, profile);
		const agent: Agent = priorAgent ?? {
			version: 1,
			parentId: this.parentId,
			id: resolvedAgentId,
			name: agentName,
			...(forkedFrom && { forkedFrom }),
			profile: request.profile,
			cwd,
			...(originCwd !== undefined && { originCwd }),
			...(workspaceMode === "worktree" && { workspaceMode }),
			trusted,
			...modelChoice(selection),
		};

		let saveAgent: (() => Promise<void>) | undefined;
		let sessionFile: string | undefined;
		if (priorAgent) {
			if (!allowCrossProvider) protectHistory(ctx, selection, priorAgent.provider);
			if (cwd !== priorAgent.cwd || trusted !== priorAgent.trusted) {
				throw new Error("Agent working directory or project trust changed. Start a fresh agent.");
			}
			if (!existsSync(path.join(sessionDir, "head.json"))) {
				throw new Error("Missing session head. The worker may have never started. Start a fresh agent.");
			}
			sessionFile = await findSession(sessionDir, agent);
		} else {
			if (forkHistoryProvider !== undefined) {
				const freshConfig = await loadHeraldConfig(this.configPath);
				allowCrossProvider = allowCrossProvider && freshConfig.allowCrossProviderResume === true;
				if (!allowCrossProvider) protectHistory(ctx, selection, forkHistoryProvider);
			}
			const forkPlan =
				forkEntries !== undefined
					? createForkSessionPlan(sessionDir, agent, forkEntries, forkParentSession)
					: undefined;
			sessionFile = forkPlan?.sessionFile;
			saveAgent = async () => {
				await mkdir(sessionDir, { recursive: true, mode: 0o700 });
				await writeJsonNew(path.join(agentDir, "agent.json"), agent);
				if (forkPlan) await forkPlan.write();
			};
		}
		const launch: CoreLaunch = {
			agent,
			runDir,
			sessionDir,
			task: assignment(request.task, request.context),
			purpose,
			checks,
			scope: clonedScope,
			workspace,
			...(workspaceMode === "worktree" && { isolated: true }),
			selection,
			exclusiveGroup,
			sessionFile,
			...(forkEntries !== undefined && { forked: true }),
			...(request.handoff && { handoff: true }),
			...(request.split !== undefined && { split: request.split }),
			allowCrossProviderResume: allowCrossProvider,
		};
		return {
			agent,
			launch,
			dependencies,
			work: { ...work, ...(priorEntry?.candidateGroupId && { candidateGroupId: priorEntry.candidateGroupId }) },
			workspaceMode,
			...(forkedFrom && { forkedFrom }),
			...(request.handoff && { handoff: true }),
			needsWorkspacePrepare,
			seed,
			...(workspaceTargets && { workspaceTargets }),
			...(workspaceMode === "worktree" && { baseSnapshotCache }),
			predecessors,
			saveAgent,
		};
	}

	private waitForDependencies(job: Job, dependencies: Job[], signal: AbortSignal): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			const check = () => {
				let pending: Job | undefined;
				let failure: string | undefined;
				for (const dependency of dependencies) {
					if (!dependency.ready) {
						pending ??= dependency;
						continue;
					}
					const reason = dependencyFailure(dependency.entry);
					if (reason) {
						failure = `Not started: dependency '${dependency.entry.name}' ${reason}. Resolve it and dispatch again.`;
						break;
					}
				}
				if (!signal.aborted && !failure && pending) {
					this.waitingFor.set(job, pending);
					return;
				}
				this.waitingFor.delete(job);
				this.waiters.delete(check);
				signal.removeEventListener("abort", check);
				if (signal.aborted) reject(signal.reason);
				else if (failure) reject(new Error(failure));
				else resolve();
			};
			this.waiters.add(check);
			signal.addEventListener("abort", check, { once: true });
			check();
		});
	}

	private async runJob(job: Job, plan: AdmittedPlan, emitProgress: () => void): Promise<void> {
		const signal = job.controller?.signal;
		if (!signal) return;

		const { launch, agent, predecessors } = plan;
		const agentDir = path.dirname(launch.sessionDir);
		let releaseLease: Awaited<ReturnType<typeof acquireLease>> | undefined;
		let finished: RunDetails | undefined;
		let unconfirmed = false;
		let workspacePrepared = false;
		let checkpoint = Promise.resolve();

		try {
			if (plan.dependencies.length) await this.waitForDependencies(job, plan.dependencies, signal);
			const details = await this.queue.run(launch, signal, async (wasQueued) => {
				const delayed = wasQueued || plan.dependencies.length > 0;
				if (delayed && launch.scope && launch.workspace) {
					const originBase = launch.isolated && agent.originCwd ? agent.originCwd : undefined;
					const rechecked = await resolveScope(originBase ?? launch.agent.cwd, launch.scope);
					const mappedRoots = originBase
						? rechecked.roots.map((root) => path.resolve(launch.agent.cwd, path.relative(originBase, root)))
						: rechecked.roots;
					const changed = mappedRoots.some((root, index) => root !== launch.workspace?.roots[index]);
					if (changed) throw new Error("Workspace scope changed while queued.");
				}

				signal.throwIfAborted();
				releaseLease = await acquireLease(launch.sessionDir, job.dir);
				signal.throwIfAborted();
				await claimHead(launch.sessionDir, job.id, predecessors);

				if (plan.needsWorkspacePrepare) {
					await prepareAgentWorkspace({
						seed: plan.seed,
						agentId: agent.id,
						baseDir: this.baseDir,
						agentDir,
						runDir: job.dir,
						cwd: agent.originCwd ?? launch.agent.cwd,
						config: this.config.worktree,
						scopePaths: launch.scope?.paths,
						baseSnapshotCache: plan.baseSnapshotCache,
						signal,
					});
					workspacePrepared = true;
				} else if (launch.isolated) {
					await markAgentWorkspaceActive(agentDir);
					workspacePrepared = true;
				}

				if (delayed && launch.sessionFile) {
					const currentSession = await findSession(launch.sessionDir, agent);
					if (currentSession !== launch.sessionFile) throw new Error("Session changed while queued.");
				}

				signal.throwIfAborted();
				return this.execute(launch, signal, (nextDetails) => {
					const status = effectiveProgressStatus(nextDetails.status, signal.aborted);
					const statusOrPromptChanged =
						status !== job.entry.status ||
						(status === "blocked" && job.entry.details?.prompt?.message !== nextDetails.prompt?.message);

					job.entry = { ...job.entry, status, details: { ...nextDetails, status } };
					if (statusOrPromptChanged) {
						if (status === "blocked") this.notifyWaiters();
						const snapshot = job.entry;
						checkpoint = checkpoint.then(() => persistRunState(job, snapshot)).catch(this.warn);
					}
					emitProgress();
				});
			});

			finished = details;
			let wtReport: WorkspaceReport | undefined;
			if (workspacePrepared) {
				if (launch.handoff) {
					const wsRecord = await readWorkspaceRecord(agentDir).catch(() => undefined);
					if (wsRecord) {
						const backends = new Set(wsRecord.members.map((member) => member.backend));
						const backend = backends.size === 1 ? (wsRecord.members[0]?.backend ?? "git") : "mixed";
						wtReport = {
							kind: wsRecord.kind,
							backend,
							state: "active",
							path: wsRecord.wsRoot,
							changedFiles: [],
							additions: 0,
							deletions: 0,
							...(wsRecord.autoInitializedJj?.length ? { autoInitializedJj: wsRecord.autoInitializedJj } : {}),
						};
					}
				} else {
					wtReport = await settleAgentWorkspace(agentDir, job.dir, { runId: job.id });
				}
			}

			job.entry = {
				...job.entry,
				status: details.status,
				...(details.status === "failed" && { failureKind: "runtime" as const }),
				details: { ...details, ...(wtReport && { worktree: wtReport }) },
			};
			if (launch.handoff) {
				job.consumed = true;
			}
		} catch (error) {
			unconfirmed = error instanceof UnconfirmedExit;
			const status = signal.aborted && !unconfirmed ? "stopped" : "failed";
			const previousDetails = finished ?? job.entry.details;
			const wtReport =
				workspacePrepared && !finished && !unconfirmed && !launch.handoff
					? await settleAgentWorkspace(agentDir, job.dir, { runId: job.id }).catch((err) => {
							this.warn(err);
							return undefined;
						})
					: undefined;

			job.entry = {
				...job.entry,
				status,
				error:
					status === "stopped"
						? String(signal.reason)
						: finished
							? `Could not settle workspace at ${agent.cwd}: ${errorMessage(error)}`
							: errorMessage(error),
				failureKind: classifyFailureKind(status, unconfirmed, Boolean(previousDetails)),
				details: previousDetails && {
					...previousDetails,
					status,
					handback: undefined,
					outcome: undefined,
					...(wtReport && { worktree: wtReport }),
					finishedAt: previousDetails.finishedAt ?? Date.now(),
				},
			};
		} finally {
			if (releaseLease) await releaseLease(unconfirmed).catch(this.warn);
			job.controller = undefined;
			await checkpoint;
			await persistRunState(job).catch(this.warn);
			job.ready = true;
			if (!launch.handoff && job.entry.status === "completed") {
				this.pruneRetainedTerminals();
			}
			this.notifyWaiters();
			emitProgress();
		}
	}
}
