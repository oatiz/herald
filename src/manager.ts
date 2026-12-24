import { existsSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HeraldConfig, OrchestratorPairHint } from "./config.ts";
import type { Executor } from "./core.ts";
import type { DetachedCommand, DetachedWorkRecord } from "./detached.ts";
import type { EmacsExecRunner } from "./emacs.ts";
import type { GrantCommand } from "./grant.ts";
import { errorMessage, writeJsonAtomic } from "./io.ts";
import { AdmissionService } from "./manager-admission.ts";
import { AutonomyService } from "./manager-autonomy.ts";
import { RevisionService } from "./manager-revisions.ts";
import {
	type Batch,
	batchSnapshot,
	type CandidateObjectSpec,
	type CandidateSpec,
	type DetachedModeContext,
	HERALD_BRANCH_MODELS_ENTRY,
	type HeraldManagerOptions,
	type Job,
	type Receipt,
	type TaskRequest,
} from "./manager-types.ts";
import { WorkspaceService } from "./manager-workspaces.ts";
import { WritebackService } from "./manager-writeback.ts";
import { RunQueue } from "./queue.ts";
import type { RepairAuthorization, RepairOptions } from "./repair.ts";
import type { RevisionConfirm, RevisionRequest } from "./revision.ts";
import { SessionEpochGuard } from "./session-guard.ts";
import type { DetachedCoordinatorLauncher, RpcClient, releaseCoreTerminal, sendCoreTerminalInput } from "./storage.ts";
import type { WorkStrategy } from "./strategy.ts";
import {
	admitted,
	type BatchDetails,
	type BatchEntry,
	isTerminal,
	type ModelChoice,
	NOTIFICATION,
	profilePolicy,
} from "./types.ts";
import type { CheckExecutor, VerificationPlan } from "./verification.ts";
import type { JointPlan } from "./work.ts";
import type { WritebackRequest } from "./writeback.ts";

export {
	type Batch,
	type CandidateObjectSpec,
	type CandidateSpec,
	type DetachedModeContext,
	HERALD_BRANCH_MODELS_ENTRY,
	type HeraldManagerOptions,
	type Job,
	NOTIFICATION,
	type Receipt,
	RunQueue,
	type TaskRequest,
};

export class HeraldManager {
	private readonly batches = new Map<string, Batch>();
	private readonly visibleBatchIds = new Set<string>();
	private readonly jobsByRunId = new Map<string, Job>();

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

	private readonly guard: SessionEpochGuard;
	private baseDir: string;
	private baseDirsReady = false;
	private readonly detachedMode?: DetachedModeContext;

	private readonly workspaces: WorkspaceService;
	private readonly writebacks: WritebackService;
	private readonly revisions: RevisionService;
	private readonly autonomy: AutonomyService;
	private readonly admission: AdmissionService;

	constructor(
		private readonly pi: ExtensionAPI,
		ctx: ExtensionContext,
		root: string,
		public config: HeraldConfig,
		readonly configPath: string,
		execute: Executor,
		private readonly onChange: () => void,
		private readonly confirmWriteback: (
			ctx: ExtensionContext,
			title: string,
			body: string,
			signal: AbortSignal,
			mode?: "joint" | "repair",
		) => Promise<boolean>,
		private readonly workStrategy?: () => WorkStrategy | undefined,
		options?: HeraldManagerOptions,
	) {
		const parentId = ctx.sessionManager.getSessionId();
		this.guard = new SessionEpochGuard(ctx, parentId);
		this.baseDir = WorkspaceService.sessionDir(root, parentId);
		this.detachedMode = options?.detachedMode;
		this.queue = new RunQueue(config.maxConcurrent);
		const extensionPath =
			options?.extensionPath ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../index.ts");

		this.workspaces = new WorkspaceService({
			baseDir: () => this.baseDir,
			parentId: () => this.guard.parentId,
			isClosing: () => this.guard.closing,
			detachedMode: () => this.detachedMode,
			jobsByRunId: () => this.jobsByRunId,
			visibleJobs: () => this.visibleJobs,
			visibleByRunId: () => this.visibleByRunId,
			visibleByAgentId: () => this.visibleByAgentId,
			releasedTerminals: () => this.releasedTerminals,
			journal: () => this.writebacks.journal,
			hasWriteMarkers: () => this.writebacks.writeMarkers().size > 0,
			worktreeConfig: () => this.config.worktree,
			canResumeJob: (job) => this.canResumeJob(job),
			dispatchResume: async (req, resumeCtx) => (await this.dispatch([req], true, resumeCtx)).tasks[0],
			onChange: () => this.onChange(),
			warn: (err) => this.warn(err),
		});

		this.writebacks = new WritebackService(
			{
				pi: this.pi,
				guard: this.guard,
				baseDir: () => this.baseDir,
				detachedMode: () => this.detachedMode,
				visibleJobs: () => this.visibleJobs,
				visibleByRunId: () => this.visibleByRunId,
				lookup: (key) => this.lookup(key),
				visibleRevisions: (origin) => this.revisions.visibleRevisions(origin),
				requireConfirmedRevision: (item) => this.revisions.requireConfirmedRevision(item),
				revisionOwner: (item, origin) => this.revisions.revisionOwner(item, origin),
				candidatePlan: (candidate) => this.revisions.candidatePlan(candidate),
				candidateReceipts: () => this.revisions.candidateReceipts(),
				withRevisionLeases: (jobs, use, lockTrees) => this.workspaces.withRevisionLeases(jobs, use, lockTrees),
				allowGrantPreview: (origin, workId) => this.autonomy.allowPreview(origin, workId),
				confirmWriteback: (c, title, body, sig, mode) => this.confirmWriteback(c, title, body, sig, mode),
				scheduleWriteLock: async (origin, sig, use) => {
					await this.ensureClaims();
					return this.queue.run({ runDir: this.baseDir, workspace: { access: "write", roots: [origin] } }, sig, use);
				},
				activeExecutions: () => this.activeExecutions,
				onChange: () => this.onChange(),
			},
			this.baseDir,
		);

		this.revisions = new RevisionService({
			pi: this.pi,
			guard: this.guard,
			baseDir: () => this.baseDir,
			detachedMode: () => this.detachedMode,
			visibleJobs: () => this.visibleJobs,
			visibleByRunId: () => this.visibleByRunId,
			lookup: (key) => this.lookup(key),
			isLatestRunForAgent: (job) => this.isLatestRunForAgent(job),
			requireWorktreeAgent: (job) => this.workspaces.requireWorktreeAgent(job),
			savableTree: (job, origin) => this.workspaces.savableTree(job, origin),
			withRevisionLeases: (jobs, use, lockTrees) => this.workspaces.withRevisionLeases(jobs, use, lockTrees),
			visibleWrites: (origin) => this.writebacks.visibleWrites(origin),
			allJournalWrites: () => this.writebacks.allOperations(),
			writeEvidence: (item, review, expected) => this.writebacks.writeEvidence(item, review, expected),
			savedHead: () => this.writebacks.savedHead(),
			scheduleMainVerify: async (cwd, sig, use) => {
				await this.ensureClaims();
				return this.queue.run({ runDir: this.baseDir, workspace: { access: "write", roots: [cwd] } }, sig, use);
			},
			workStrategy: () => this.workStrategy?.(),
			activeGrantSummary: (origin, workId) => this.autonomy.activeGrantSummary(origin, workId),
			peerSummary: (workId) => this.autonomy.peerSummaryForWork(workId),
			consumeGrantCheck: (origin, workId, commands) => this.autonomy.consumeCheck(origin, workId, commands),
			confirmWriteback: (c, title, body, sig, mode) => this.confirmWriteback(c, title, body, sig, mode),
			startBatch: (reqs, bg, c, sig, onUpd, rep, peerAuth) => this.startBatch(reqs, bg, c, sig, onUpd, rep, peerAuth),
			activeExecutions: () => this.activeExecutions,
			onChange: () => this.onChange(),
		});

		this.autonomy = new AutonomyService(
			{
				pi: this.pi,
				guard: this.guard,
				rootDir: root,
				extensionPath,
				configPath: this.configPath,
				defaultDetachedLauncher: options?.detachedLauncher,
				defaultDetachedClient: options?.detachedClient,
				baseDir: () => this.baseDir,
				ensureBaseDirectories: () => this.ensureBaseDirectories(),
				detachedMode: () => this.detachedMode,
				visibleJobs: () => this.visibleJobs,
				lookup: (key) => this.lookup(key),
				isLatestRunForAgent: (job) => this.isLatestRunForAgent(job),
				canResumeJob: (job) => this.canResumeJob(job),
				requireWorktreeAgent: (job) => this.workspaces.requireWorktreeAgent(job),
				savableTree: (job, origin) => this.workspaces.savableTree(job, origin),
				withRevisionLeases: (jobs, use, lockTrees) => this.workspaces.withRevisionLeases(jobs, use, lockTrees),
				visibleRevisions: (origin) => this.revisions.visibleRevisions(origin),
				confirmedRevision: (item) => this.revisions.confirmedRevision(item),
				requireConfirmedRevision: (item) => this.revisions.requireConfirmedRevision(item),
				revisionOwner: (item, origin) => this.revisions.revisionOwner(item, origin),
				waitForCandidateCheckWrites: () => this.revisions.waitForCandidateCheckWrites(),
				recordCandidateCheckDisk: (entry) => this.revisions.recordCandidateCheckDisk(entry),
				registerAdoptedBatch: (batch) => this.registerBatch(batch),
				confirmWriteback: (c, title, body, sig) => this.confirmWriteback(c, title, body, sig),
				startBatch: (reqs, bg, c, sig, onUpd, rep, peerAuth) => this.startBatch(reqs, bg, c, sig, onUpd, rep, peerAuth),
				trackExecution: (promise) => this.trackExecution(promise),
				notifyWaiters: () => this.notifyWaiters(),
				onChange: () => this.onChange(),
				warn: (err) => this.warn(err),
			},
			this.baseDir,
		);

		this.admission = new AdmissionService({
			pi: this.pi,
			guard: this.guard,
			workspaces: this.workspaces,
			queue: this.queue,
			execute,
			configPath: this.configPath,
			config: () => this.config,
			baseDir: () => this.baseDir,
			ensureClaims: () => this.ensureClaims(),
			ensureBaseDirectories: () => this.ensureBaseDirectories(),
			detachedMode: () => this.detachedMode,
			visibleJobs: () => this.visibleJobs,
			visibleByRunId: () => this.visibleByRunId,
			visibleByAgentId: () => this.visibleByAgentId,
			lookup: (key) => this.lookup(key),
			waitingFor: () => this.waitingFor,
			waiters: () => this.waiters,
			registerBatch: (batch) => this.registerBatch(batch),
			declaredCommands: (entries) => this.revisions.declaredCommands(entries),
			revisionBase: (ref, c, origin, sig, peerAuth) => this.revisions.revisionBase(ref, c, origin, sig, peerAuth),
			consumeBaseGrant: (origin, workId, review, checks) =>
				this.autonomy.consumeBaseLaunch(origin, workId, review, checks),
			schedulePeerPumpThrottled: (workId) => this.autonomy.schedulePeerPumpThrottled(workId),
			settlePeerAttachments: (job) => this.autonomy.settlePeerAttachments(job),
			hasReadyPeers: (workId) => this.autonomy.hasReadyPeers(workId),
			schedulePeerPump: (workId) => this.autonomy.schedulePeerPump(workId),
			notifyWaiters: () => this.notifyWaiters(),
			warn: (err) => this.warn(err),
		});
	}

	isDetachedMode = (): boolean => Boolean(this.detachedMode);

	detachedContext = (): DetachedModeContext | undefined => this.detachedMode;

	reloadConfig(nextConfig: HeraldConfig): void {
		this.config = nextConfig;
		this.queue.setMaxConcurrent(nextConfig.maxConcurrent);
		this.onChange();
	}

	getBranchModelOverride(profile?: string): ModelChoice | undefined {
		return this.guard.getBranchModelOverride(profile);
	}

	listBranchModelOverrides(): ReadonlyMap<string, ModelChoice> {
		return this.guard.branchModelOverrides;
	}

	setBranchModelOverride(profile: string | undefined, choice: ModelChoice | null): void {
		this.guard.setBranchModelOverride(this.pi, HERALD_BRANCH_MODELS_ENTRY, profile, choice, () => this.onChange());
	}

	setOrchestratorState(pair: OrchestratorPairHint | undefined, planning: boolean): void {
		this.guard.setOrchestratorState(pair, planning);
	}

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
		for (const { dir, entry } of await this.workspaces.loadLeasedRuns()) {
			this.retainClaim(dir, entry);
		}
	}

	async selectBranch(ctx: ExtensionContext): Promise<void> {
		const generation = this.guard.advanceBranch(ctx);
		this.visibleBatchIds.clear();
		this.rebuildBranchIndexes();
		this.guard.restoreBranchModelOverrides(ctx, HERALD_BRANCH_MODELS_ENTRY);

		await this.ensureClaims();
		if (generation !== this.guard.branchGeneration || this.guard.closing) return;

		const batchIds = this.workspaces.branchBatchIds(ctx);
		const uncachedIds = batchIds.filter((id) => !this.batches.has(id));
		const restored = new Map<string, Batch>();
		const loadErrors = new Map<string, unknown>();

		if (uncachedIds.length > 0) {
			await Promise.all(
				uncachedIds.map(async (id) => {
					try {
						restored.set(id, await this.workspaces.restoreBatch(id));
					} catch (error) {
						loadErrors.set(id, error);
					}
				}),
			);
			if (generation !== this.guard.branchGeneration || this.guard.closing) return;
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
		if (job.ready || job.entry.status !== "queued" || !this.visibleByRunId.has(job.id)) return undefined;
		const dependency = this.waitingFor.get(job);
		if (!dependency) {
			return this.queue.queueReason(job.dir, (dir) => this.visibleByRunId.get(path.basename(dir))?.entry.name);
		}
		return this.visibleByRunId.has(dependency.id)
			? `Waiting for dependency '${dependency.entry.name}'`
			: "Waiting for dependency";
	}

	work(workId?: string): Promise<string> {
		return this.revisions.work(workId);
	}

	inspectWork(workId?: string, paths?: string[]): Promise<string> {
		return this.revisions.inspectWork(workId, paths);
	}

	workDetail(workId: string) {
		return this.revisions.workDetail(workId);
	}

	report(workId: string, save = false): Promise<string> {
		return this.revisions.report(workId, save);
	}

	verificationPlan(workId?: string, paths?: string[]): VerificationPlan {
		return this.revisions.verificationPlan(workId, paths);
	}

	verify(plan: VerificationPlan, execute?: CheckExecutor): Promise<string> {
		return this.revisions.verify(plan, execute);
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

	async dispatch(
		requests: TaskRequest[],
		background: boolean,
		ctx: ExtensionContext,
		signal?: AbortSignal,
		onUpdate?: (details: BatchDetails) => void,
	): Promise<BatchDetails> {
		return this.startBatch(requests, background, ctx, signal, onUpdate);
	}

	private async startBatch(
		requests: TaskRequest[],
		background: boolean,
		ctx: ExtensionContext,
		signal?: AbortSignal,
		onUpdate?: (details: BatchDetails) => void,
		repair?: RepairAuthorization,
		peerAuthorized = false,
	): Promise<BatchDetails> {
		if (this.guard.closing || ctx.sessionManager.getSessionId() !== this.guard.parentId) {
			throw new Error("Herald parent changed.");
		}

		const generation = this.guard.branchGeneration;
		const admissionTask = this.admissions.then(() =>
			this.admission.admitBatch(requests, background, ctx, generation, signal, repair, peerAuthorized),
		);
		this.admissions = admissionTask.then(
			() => {},
			() => {},
		);

		const { batch, launches, baseSnapshotCache } = await admissionTask;
		const preExistingRunIds = new Set(this.visibleJobs.map((job) => job.id));
		const peerWorkIds = new Set(
			batch.jobs
				.filter((job) => admitted(job.entry) && job.entry.peers?.length && job.entry.workId)
				.map((job) => job.entry.workId as string),
		);
		const emitProgress = () => {
			if (this.guard.closing) return;
			if (!background) onUpdate?.(batchSnapshot(batch));
			this.onChange();
		};
		const abortForeground = () => {
			for (const job of batch.jobs) this.cancelJob(job, "foreground-aborted");
		};

		if (!background) signal?.addEventListener("abort", abortForeground, { once: true });
		if (signal?.aborted || this.guard.closing || generation !== this.guard.branchGeneration) abortForeground();

		const allDone = Promise.all(
			[...launches].map(([job, plan]) => this.admission.runJob(job, plan, emitProgress)),
		).finally(async () => {
			signal?.removeEventListener("abort", abortForeground);
			if (baseSnapshotCache.size > 0) {
				await this.workspaces.releaseUnusedSnapshots(baseSnapshotCache).catch(() => {});
			}
		});

		this.trackExecution(allDone);
		emitProgress();

		if (!background) await allDone;
		if (!background && peerWorkIds.size > 0 && !signal?.aborted && !this.guard.closing) {
			const abortPeerLoop = () => {
				for (const job of this.visibleJobs) {
					if (!job.ready && job.entry.workId && peerWorkIds.has(job.entry.workId)) {
						this.cancelJob(job, "foreground-aborted");
					}
				}
			};
			signal?.addEventListener("abort", abortPeerLoop, { once: true });
			try {
				for (;;) {
					if (signal?.aborted || this.guard.closing || generation !== this.guard.branchGeneration) break;
					await this.autonomy.currentPeerPump();
					const activePeerJobs = this.visibleJobs.filter(
						(job) => !job.ready && job.entry.workId !== undefined && peerWorkIds.has(job.entry.workId),
					);
					if (activePeerJobs.length > 0) {
						await this.wait(activePeerJobs, "any", signal).catch(() => {});
						continue;
					}
					if (this.autonomy.isPeerPumpActive()) continue;
					break;
				}
			} finally {
				signal?.removeEventListener("abort", abortPeerLoop);
			}
			const extraPeerJobs = this.visibleJobs.filter(
				(job) => !preExistingRunIds.has(job.id) && job.entry.workId !== undefined && peerWorkIds.has(job.entry.workId),
			);
			for (const extra of extraPeerJobs) {
				if (extra.ready) extra.consumed = true;
			}
			return {
				batchId: batch.id,
				background: batch.background,
				tasks: [...batch.jobs, ...extraPeerJobs].map((job) => job.entry),
			};
		}
		return batchSnapshot(batch);
	}

	requestStop(job: Job): void {
		if (this.guard.closing || this.lookup(job.id) !== job) {
			throw new Error("Herald run is not on this branch.");
		}
		this.cancelJob(job, "user");
		this.onChange();
	}

	stop = (job: Job): Promise<Job[]> => {
		this.requestStop(job);
		return this.wait([job], "all");
	};

	steer(job: Job, message: string, signal?: AbortSignal): Promise<string> {
		return this.workspaces.steer(job, message, signal);
	}

	isLatestRunForAgent(job: Job): boolean {
		return this.workspaces.isLatestRunForAgent(job);
	}

	canResumeJob(job: Job): boolean {
		if (job.entry.base) return false;
		if (!job.ready || !job.entry.agentId || !this.isLatestRunForAgent(job) || job.entry.handoff) return false;
		if (!profilePolicy(this.config.profiles, job.entry.profile).allowResume) return false;
		const wtState = job.entry.details?.worktree?.state;
		return wtState !== "applied" && wtState !== "discarded";
	}

	resolveJobInput(
		job: Job,
		response: string,
		ctx: ExtensionContext,
		options?: { reject?: boolean; client?: Parameters<typeof sendCoreTerminalInput>[2] },
	): Promise<{ message: string; resumedJob?: Job }> {
		return this.workspaces.resolveJobInput(job, response, ctx, options);
	}

	diff(job: Job, paths?: string[]): Promise<string> {
		return this.workspaces.diff(job, paths);
	}

	openDiffInEditor(
		job: Job,
		options?: { env?: NodeJS.ProcessEnv; exec?: EmacsExecRunner },
	): Promise<{ opened: boolean; summary: string }> {
		return this.workspaces.openDiffInEditor(job, options);
	}

	siblingReadyWorktrees(job: Job): Job[] {
		return this.workspaces.siblingReadyWorktrees(job);
	}

	writeInventory(): string[] {
		return this.writebacks.writeInventory();
	}

	lastAssistantSummary(): string | undefined {
		return this.autonomy.lastAssistantSummary();
	}

	finalizeDetached(status: "completed" | "failed", summary?: string): Promise<DetachedWorkRecord | undefined> {
		return this.autonomy.finalizeDetached(status, summary);
	}

	detach(
		parsed: DetachedCommand,
		ctx: ExtensionContext,
		launcher?: DetachedCoordinatorLauncher,
		client?: RpcClient,
	): Promise<string> {
		return this.autonomy.manageDetach(parsed, ctx, launcher, client);
	}

	grant(parsed: GrantCommand, ctx: ExtensionContext): Promise<string> {
		return this.autonomy.manageGrant(parsed, ctx);
	}

	writeback(
		request: WritebackRequest,
		ctx: ExtensionContext,
		options: { cancel?: AbortSignal; dialog?: AbortSignal } = {},
	): Promise<string> {
		return this.writebacks.execute(request, ctx, options);
	}

	jointCheck(
		request: JointPlan,
		ctx: ExtensionContext,
		execute: CheckExecutor,
		dialog?: AbortSignal,
		onProgress?: (message: string) => void,
	) {
		return this.revisions.jointCheck(request, ctx, execute, dialog, onProgress);
	}

	repairOptions(workId: string, ref: string): Promise<RepairOptions> {
		return this.revisions.repairOptions(workId, ref);
	}

	repairOnce(
		options: RepairOptions,
		file: string,
		ctx: ExtensionContext,
		execute: CheckExecutor,
		dialog?: AbortSignal,
		progress?: (text: string) => void,
	) {
		return this.revisions.repairOnce(options, file, ctx, execute, dialog, progress);
	}

	revision(request: RevisionRequest, ask: RevisionConfirm): Promise<string> {
		return this.revisions.manageRevision(request, ask);
	}

	checkpoint(job: Job, action: "save" | "list" | "diff" | "restore" | "fork", name?: string): Promise<string> {
		return this.workspaces.checkpoint(job, action, name);
	}

	apply(
		job: Job,
		options?: {
			keepWorkspace?: boolean;
			discardOthers?: boolean;
			dryRun?: boolean;
			paths?: string[];
			hunks?: number[];
		},
	): Promise<string> {
		return this.workspaces.apply(job, options);
	}

	discard(job: Job): Promise<string> {
		return this.workspaces.discard(job);
	}

	discardSiblings(job: Job): Promise<string> {
		return this.workspaces.discardSiblings(job);
	}

	cleanup(
		options: { keep?: number; olderThanMs?: number; dryRun?: boolean; force?: boolean } = {},
		client?: Parameters<typeof releaseCoreTerminal>[2],
	): Promise<string> {
		return this.workspaces.cleanup(options, client);
	}

	peersReport(workId?: string): string {
		return this.autonomy.peersReport(workId);
	}

	wait(
		jobs: Job[],
		until: "any" | "all",
		signal?: AbortSignal,
		timeoutSeconds?: number,
		interruptOnPrompt = false,
	): Promise<Job[]> {
		if (jobs.length === 0) throw new Error("Choose at least one agent to wait for.");
		const generation = this.guard.branchGeneration;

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
				if (this.guard.closing || signal?.aborted || generation !== this.guard.branchGeneration) {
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
		this.guard.markClosing();
		this.autonomy.stopPeerTimers();
		this.notifyWaiters();
		for (const job of this.jobsByRunId.values()) {
			this.cancelJob(job, "parent-session-ended");
		}
		await this.admissions;
		await Promise.allSettled([...this.activeExecutions]);
		this.autonomy.closeAll();
		this.writebacks.close();
	}

	private warn = (error: unknown): void => {
		if (!this.guard.closing) this.guard.ctx.ui.notify(`Herald: ${errorMessage(error)}`, "warning");
	};

	private notifyWaiters(): void {
		for (const wake of [...this.waiters]) wake();
	}

	private trackExecution(promise: Promise<unknown>): void {
		this.activeExecutions.add(promise);
		void promise.catch(this.warn).finally(() => this.activeExecutions.delete(promise));
	}

	private registerBatch(batch: Batch): void {
		this.batches.set(batch.id, batch);
		for (const job of batch.jobs) {
			this.jobsByRunId.set(job.id, job);
			this.indexVisibleJob(job);
		}
		this.visibleBatchIds.add(batch.id);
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

	private async ensureBaseDirectories(): Promise<void> {
		if (this.baseDirsReady) return;
		await Promise.all([
			mkdir(path.join(this.baseDir, "batches"), { recursive: true, mode: 0o700 }),
			mkdir(path.join(this.baseDir, "runs"), { recursive: true, mode: 0o700 }),
			mkdir(path.join(this.baseDir, "workspaces"), { recursive: true, mode: 0o700 }),
		]);
		this.baseDir = await realpath(this.baseDir);
		this.autonomy.reopenPeers(this.baseDir);
		this.baseDirsReady = true;
	}
}
