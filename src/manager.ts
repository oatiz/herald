import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { copyFile, cp, lstat, mkdir, readdir, realpath, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	AdmissionCoordinatorV2,
	type AdmissionJob,
	type AdmissionSpacePort,
	type BranchContractState,
	BranchContractStore,
	GroupGoalStore,
	type TaskRequestV2,
	type TopologySeatSpec,
	toHeraldOutputV2,
	toRunReceiptV2,
} from "./admission.ts";
import { type AgentCatalog, type AgentDefinition, loadAgentCatalog } from "./agent-catalog.ts";
import {
	type HeraldConfig,
	loadHeraldConfig,
	type OrchestratorPairHint,
	protectHistory,
	type TaskThinkingLevel,
	validateChoice,
} from "./config.ts";
import type { Executor } from "./core.ts";
import { DeliveryJournal, type DeliveryOperationRecord } from "./deliver.ts";
import { type DetachedCommand, DetachedJournal, type DetachedWorkRecord, formatDetachedRecord } from "./detached.ts";
import { type EmacsExecRunner, openDiffInEmacs } from "./emacs.ts";
import { cleanupEphemeralWorkspace, createEphemeralWorkspace } from "./ephemeral.ts";
import { formatGrant, GRANT_ENTRY, type GrantCommand, GrantJournal, type GrantRecord } from "./grant.ts";
import { errorMessage, ignoreNotFound, isPlainRecord, readJson, writeJsonAtomic, writeJsonNew } from "./io.ts";
import { type CatalogModel, defaultQuotaCooldownsPath, QuotaCircuitBreaker } from "./model-router.ts";
import {
	formatPeerMessageLine,
	formatPeerMessagesForPrompt,
	formatPeerSummary,
	MAX_PEER_CONTINUATIONS,
	PeerJournal,
} from "./peer.ts";
import { type GroupView, type ProjectedWorkGroup, projectGroupView, projectWorkGroups } from "./projection.ts";
import { RunQueue } from "./queue.ts";
import { SessionEpochGuard } from "./session-guard.ts";
import {
	captureSnapFromDirectory,
	captureSnapFromWorkspace,
	combineSnaps,
	execGit,
	exportSnap,
	listSnaps,
	mountCheckoutExtras,
	readSnap,
	reconstructCheckoutFromSnap,
	runCheckoutSetup,
	runGitBuffer,
	sourceRevision,
} from "./snap-store.ts";
import {
	type CheckSnapResult,
	type SpaceCombineResult,
	type SpaceDeliverResult,
	type SpaceDiffResult,
	type SpaceDiscardResult,
	SpaceService,
	type SpaceStatusResult,
	type StagedGroupRecord,
} from "./space-service.ts";
import { requestSteer } from "./steering.ts";
import {
	type Agent,
	BATCH_ENTRY,
	branchBatchIds,
	type DetachedCoordinatorLauncher,
	exited,
	handoffExited,
	inspectDetachedTerminal,
	launchDetachedCoordinator,
	leasedRuns,
	listSessionBatchManifests,
	type RpcClient,
	readAgent,
	releaseCoreTerminal,
	restoreBatch,
	sendCoreTerminalInput,
	sessionDirectory,
	stopDetachedCoordinator,
	validBatchEntry,
} from "./storage.ts";
import {
	admitted,
	type BatchDetails,
	type BatchEntry,
	type ChildFailureKind,
	type ContextPack,
	type DeliverOpId,
	entryOutcome,
	type FailureKind,
	type HeraldOutputV2,
	isSnapId,
	isTerminal,
	type ModelChoice,
	messageText,
	NOTIFICATION,
	profilePolicy,
	type RunReceiptV2,
	type SnapId,
	type SnapManifestV1,
	type TargetRef,
	validWork,
	type WorkspaceMode,
	type WorkspaceReport,
} from "./types.ts";
import {
	type CheckExecutor,
	declaredCommands,
	planChecks,
	VERIFY_ENTRY,
	type VerificationPlan,
	type VerificationResult,
	verificationHistory,
	verifyIntegration,
} from "./verification.ts";
import {
	applyAgentWorkspace,
	discardAgentWorkspace,
	markAgentWorkspaceActive,
	prepareAgentWorkspace,
	readAgentWorkspaceDiff,
	readWorkspaceRecord,
	saveWorkspaceRecord,
	settleAgentWorkspace,
	type WorkspaceMemberRecord,
} from "./worktree.ts";

export const HERALD_BRANCH_MODELS_ENTRY = "herald:branch-models";
const DEFAULT_RETAINED_FINISHED_TERMINALS = 4;

export interface Receipt {
	heraldReads: string[];
	provisionalReads?: string[];
	via: "result" | "wait" | "notification";
}

export interface CandidateObjectSpec {
	name?: string;
	profile?: string;
	agent?: string;
	preset?: string;
	provider?: string;
	model?: string;
	thinking?: TaskThinkingLevel;
}

export type CandidateSpec = string | CandidateObjectSpec;

export interface TaskRequest extends Omit<TaskRequestV2, "thinking"> {
	thinking?: TaskThinkingLevel;
	base?: string;
	fromWorktree?: string;
	workspace?: WorkspaceMode;
	candidates?: CandidateSpec[];
	context?: ContextPack;
}

export interface Job extends AdmissionJob {
	entry: BatchEntry;
}

export interface Batch {
	id: string;
	background: boolean;
	jobs: Job[];
}

export interface DetachedModeContext {
	id: string;
	workId: string;
	origin: string;
}

export interface HeraldManagerOptions {
	detachedMode?: DetachedModeContext;
	extensionPath?: string;
	detachedLauncher?: DetachedCoordinatorLauncher;
	detachedClient?: RpcClient;
}

export function classifyFailureKind(
	status: "stopped" | "failed",
	unconfirmed: boolean,
	hasRunDetails: boolean,
	detailKind?: ChildFailureKind,
): FailureKind | undefined {
	if (status === "stopped") return undefined;
	if (unconfirmed) return "exit-unconfirmed";
	return hasRunDetails ? (detailKind ?? "runtime") : "launch";
}

function batchSnapshot(batch: Batch): BatchDetails {
	return {
		batchId: batch.id,
		background: batch.background,
		tasks: batch.jobs.map((job) => job.entry),
	};
}

async function copyRegularFileIfPresent(src: string, dest: string): Promise<void> {
	const info = await lstat(src).catch(() => undefined);
	if (!info?.isFile() || info.isSymbolicLink()) return;
	await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
	await copyFile(src, dest);
}

function listCtxCatalogModels(ctx: ExtensionContext): CatalogModel[] {
	try {
		const raw = ctx.modelRegistry?.getAvailable?.() ?? [];
		return raw
			.filter((m) => m.api !== "pi-virtual" && ctx.modelRegistry.hasConfiguredAuth?.(m) !== false)
			.map((m) => ({
				provider: m.provider,
				id: m.id,
				reasoning: Boolean(m.reasoning),
				api: m.api,
			}));
	} catch {
		return [];
	}
}

export type { BranchContractState, GroupView, ProjectedWorkGroup, RunReceiptV2, TaskRequestV2 };
export { NOTIFICATION, RunQueue, toHeraldOutputV2, toRunReceiptV2 };

export class HeraldManager {
	private readonly batches = new Map<string, Batch>();
	private readonly visibleBatchIds = new Set<string>();
	private readonly jobsByRunId = new Map<string, Job>();

	private visibleJobs: Job[] = [];
	private readonly visibleByRunId = new Map<string, Job>();
	private readonly visibleByAgentId = new Map<string, Job>();
	private readonly visibleByName = new Map<string, Job>();

	private readonly queue: RunQueue;
	private readonly groupGoals = new GroupGoalStore();
	private readonly contracts = new BranchContractStore();
	private readonly breaker: QuotaCircuitBreaker;
	private readonly coordinator: AdmissionCoordinatorV2;
	private readonly spaceService: SpaceService;
	private readonly grants: GrantJournal;
	private readonly detached: DetachedJournal;
	private peers: PeerJournal;

	private restoredClaims?: Promise<void>;
	private admissions = Promise.resolve();
	private readonly activeExecutions = new Set<Promise<unknown>>();
	private readonly waiters = new Set<() => void>();
	private readonly releasedTerminals = new Set<string>();

	private readonly guard: SessionEpochGuard;
	private readonly rootDir: string;
	private readonly extensionPath: string;
	private readonly defaultDetachedLauncher?: DetachedCoordinatorLauncher;
	private readonly defaultDetachedClient?: RpcClient;
	private baseDir: string;
	private baseDirsReady = false;
	private readonly detachedMode?: DetachedModeContext;
	private detachedFinalized = false;

	private catalog?: AgentCatalog;
	private catalogPromise?: Promise<AgentCatalog>;

	private peerPump: Promise<void> = Promise.resolve();
	private peerPumpDepth = 0;
	private readonly midRunPeerPumpAt = new Map<string, number>();
	private readonly midRunPeerTimers = new Map<string, ReturnType<typeof setTimeout>>();

	constructor(
		private readonly pi: ExtensionAPI,
		ctx: ExtensionContext,
		root: string,
		public config: HeraldConfig,
		readonly configPath: string,
		private readonly execute: Executor,
		private readonly onChange: () => void,
		private readonly confirmWriteback: (
			ctx: ExtensionContext,
			title: string,
			body: string,
			signal: AbortSignal,
			mode?: "joint" | "repair",
		) => Promise<boolean>,
		options?: HeraldManagerOptions,
	) {
		this.rootDir = root;
		const parentId = ctx.sessionManager.getSessionId();
		this.guard = new SessionEpochGuard(ctx, parentId);
		this.baseDir = sessionDirectory(root, parentId);
		this.detachedMode = options?.detachedMode;
		this.defaultDetachedLauncher = options?.detachedLauncher;
		this.defaultDetachedClient = options?.detachedClient;
		this.extensionPath =
			options?.extensionPath ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../index.ts");
		this.queue = new RunQueue(config.maxConcurrent);
		this.breaker = new QuotaCircuitBreaker(defaultQuotaCooldownsPath(path.dirname(configPath)));
		this.grants = new GrantJournal(this.baseDir);
		this.detached = new DetachedJournal(this.baseDir);
		this.peers = new PeerJournal(this.baseDir);

		this.spaceService = new SpaceService({
			sessionDir: this.baseDir,
			worktreeConfig: this.config.worktree,
			parentSessionId: parentId,
			isHandoffActive: async (runId) => !(await handoffExited(path.join(this.baseDir, "runs", runId))),
			isExitConfirmed: async (runId) => exited(path.join(this.baseDir, "runs", runId), { unconfirmed: true }),
		});

		const spacePort = this.createSpacePort();
		this.coordinator = new AdmissionCoordinatorV2({
			sessionDir: this.baseDir,
			parentSessionId: parentId,
			originCwd: ctx.cwd,
			isProjectTrusted: ctx.isProjectTrusted(),
			isPlanning: () => this.guard.planning,
			config: this.config,
			parentModel: this.resolveParentModel(ctx),
			catalogModels: listCtxCatalogModels(ctx),
			availableHostTools: this.pi.getAllTools?.() ?? [],
			requireSessionFileOnResume: true,
			...(this.detachedMode ? { outliveParent: true } : {}),
			breaker: this.breaker,
			spacePort,
			queue: this.queue,
			execute: this.execute,
			groupGoals: this.groupGoals,
			contracts: this.contracts,
			appender: { appendEntry: (type, data) => this.pi.appendEntry(type, data) },
			parentBranchEntries: () => this.guard.ctx.sessionManager.getBranch(),
			parentSessionFile: () => this.guard.ctx.sessionManager.getSessionFile?.(),
			onProgress: (job) => {
				if (job.entry.status === "blocked" || job.ready) this.notifyWaiters();
				if (job.entry.workId && job.entry.peers?.length) this.schedulePeerPumpThrottled(job.entry.workId);
				this.onChange();
			},
			onWarn: (error) => this.warn(error),
		});
	}

	private createSpacePort(): AdmissionSpacePort {
		return {
			hotCache: this.spaceService.snapStore.hotCache,

			prepareWritableWorktree: async ({ agentId, agentDir, runDir, originCwd, scopePaths, signal }) => {
				const record = await prepareAgentWorkspace({
					baseDir: this.baseDir,
					agentId,
					agentDir,
					runDir,
					cwd: originCwd,
					config: this.config.worktree,
					scopePaths: scopePaths ? [...scopePaths] : undefined,
					signal,
				});
				return {
					agentDir,
					wsRoot: record.wsRoot,
					workerCwd: record.workerCwd,
					originRoot: record.originRoot,
					reconstructedCheckout: false,
				};
			},

			resumeWritableWorktree: async ({ agentDir }) => {
				const record = await readWorkspaceRecord(agentDir);
				if (
					!record ||
					(record.state !== "ready" && record.state !== "empty" && record.state !== "active") ||
					!existsSync(record.wsRoot)
				) {
					return undefined;
				}
				await markAgentWorkspaceActive(agentDir);
				return {
					agentDir,
					wsRoot: record.wsRoot,
					workerCwd: record.workerCwd,
					originRoot: record.originRoot,
					reconstructedCheckout: false,
				};
			},

			reconstructFromSnap: async ({ snapId, agentId, agentDir, originCwd, signal }) => {
				const checkoutDir = path.join(agentDir, "workspace");
				if (await readWorkspaceRecord(agentDir).catch(() => undefined)) {
					await discardAgentWorkspace(agentDir, { signal }).catch(() => {});
				}
				const reconstructed = await reconstructCheckoutFromSnap({
					sessionDir: this.baseDir,
					snapId,
					checkoutDir,
					worktreeConfig: this.config.worktree,
					signal,
				});
				const members: WorkspaceMemberRecord[] = reconstructed.members
					.filter((m) => m.worktreeLinked && m.baseCommitId)
					.map((m, idx) => ({
						relPath: m.relRoot,
						slug: m.relRoot === "." ? "root" : `m-${idx}`,
						originRepoRoot: m.originRepoRoot,
						backend: "git",
						wsRepoPath: m.checkoutRepoPath,
						baseCommitId: m.baseCommitId ?? "",
					}));
				await saveWorkspaceRecord(agentDir, {
					version: 1,
					agentId,
					kind: members.length > 1 ? "multi-repo" : "single-repo",
					originRoot: reconstructed.originRoot,
					subpath: "",
					wsRoot: checkoutDir,
					workerCwd: reconstructed.checkoutDir,
					state: "active",
					symlinkedPaths: reconstructed.symlinkedPaths,
					looseFiles: [],
					members,
				});
				return {
					agentDir,
					wsRoot: checkoutDir,
					workerCwd: reconstructed.checkoutDir,
					originRoot: reconstructed.originRoot || originCwd,
					reconstructedCheckout: true,
					parentSnapId: snapId,
				};
			},

			prepareFromGitRef: async ({ gitRef, agentId, agentDir, originCwd, signal }) => {
				const destDir = path.join(agentDir, "workspace");
				await mkdir(path.dirname(destDir), { recursive: true, mode: 0o700 });
				const realOrigin = await realpath(originCwd).catch(() => originCwd);
				if (await readWorkspaceRecord(agentDir).catch(() => undefined)) {
					await discardAgentWorkspace(agentDir, { signal }).catch(() => {});
				}
				if (existsSync(destDir)) {
					await runGitBuffer(["worktree", "remove", "--force", destDir], { cwd: realOrigin, signal }).catch(() => {});
					await rm(destDir, { recursive: true, force: true }).catch(() => {});
					await runGitBuffer(["worktree", "prune"], { cwd: realOrigin, signal }).catch(() => {});
				}
				const baseCommitId = (
					await execGit(["rev-parse", "--verify", `${gitRef}^{commit}`], { cwd: realOrigin, signal })
				).trim();
				await execGit(["worktree", "add", "--detach", destDir, gitRef], { cwd: realOrigin, signal });
				const symlinkedPaths = await mountCheckoutExtras({
					originRepoRoot: realOrigin,
					checkoutRepoPath: destDir,
					worktreeConfig: this.config.worktree,
					signal,
				});
				if (this.config.worktree?.setup) {
					await runCheckoutSetup(destDir, this.config.worktree, signal);
				}
				await saveWorkspaceRecord(agentDir, {
					version: 1,
					agentId,
					kind: "single-repo",
					originRoot: realOrigin,
					subpath: "",
					wsRoot: destDir,
					workerCwd: destDir,
					state: "active",
					symlinkedPaths,
					looseFiles: [],
					members: [
						{
							relPath: ".",
							slug: "root",
							originRepoRoot: realOrigin,
							backend: "git",
							wsRepoPath: destDir,
							baseCommitId,
						},
					],
				});
				return {
					agentDir,
					wsRoot: destDir,
					workerCwd: destDir,
					originRoot: realOrigin,
					reconstructedCheckout: false,
					baseGitRef: gitRef,
				};
			},

			prepareEphemeral: async ({ runId, runDir, originCwd, snapId, baseGitRef, signal }) => {
				const record = await createEphemeralWorkspace({
					sessionDir: this.baseDir,
					runId,
					originCwd,
					snapId,
					baseGitRef,
					worktreeConfig: this.config.worktree,
					signal,
				});
				return {
					runDir,
					checkoutDir: record.checkoutDir,
					workerCwd: record.workerCwd,
					originRoot: record.originRoot,
				};
			},

			cleanupEphemeral: async (runDir, options) => cleanupEphemeralWorkspace(runDir, options),

			exportMountedSnaps: async (snaps, destRoot, options) => {
				const sessDir = options?.sessionDir ?? this.baseDir;
				const mounts = [];
				for (let i = 0; i < snaps.length; i++) {
					const snapId = snaps[i];
					if (!snapId) continue;
					const mountDir = path.join(destRoot, `${i + 1}-${snapId.slice(2, 10)}`);
					await exportSnap(sessDir, snapId, mountDir, "result", {
						signal: options?.signal,
					});
					const manifest = await readSnap(sessDir, snapId);
					const revision =
						(await sourceRevision(mountDir).catch(() => undefined)) ??
						createHash("sha256")
							.update(`herald-snap-v1:${snapId}:${JSON.stringify(manifest?.members ?? [])}`)
							.digest("hex");
					mounts.push({ snapId, mountDir, label: `snap-${i + 1}`, revision });
				}
				return mounts;
			},

			captureSettledSnap: async ({
				agentId,
				agentDir,
				runId,
				parentSessionId,
				originRoot,
				group,
				parentSnapId,
				baseGitRef,
				signal,
			}) => {
				const wsRecord = await readWorkspaceRecord(agentDir).catch(() => undefined);
				if (wsRecord && wsRecord.state === "active" && wsRecord.members.length > 0 && existsSync(wsRecord.wsRoot)) {
					await settleAgentWorkspace(agentDir, path.join(this.baseDir, "runs", runId), { runId });
					return captureSnapFromWorkspace({
						sessionDir: this.baseDir,
						agentDir,
						runId,
						agentId,
						parentSessionId,
						group,
						parentSnapId,
						baseGitRef,
						signal,
					});
				}
				const wsDir = path.join(agentDir, "workspace");
				return captureSnapFromDirectory({
					sessionDir: this.baseDir,
					originRoot,
					workingDir: wsDir,
					runId,
					agentId,
					parentSessionId,
					group,
					parentSnapId,
					baseGitRef,
					signal,
				});
			},
		};
	}

	private resolveParentModel(ctx: ExtensionContext): ModelChoice {
		const branchOverride = this.guard.getBranchModelOverride(undefined);
		if (branchOverride) return branchOverride;
		const model = ctx.model;
		return {
			provider: model?.provider ?? "unknown",
			model: model?.id ?? "unknown",
			thinking: this.pi.getThinkingLevel?.() ?? "off",
		};
	}

	private async ensureCatalog(ctx?: ExtensionContext): Promise<AgentCatalog> {
		if (this.catalog) return this.catalog;
		this.catalogPromise ??= this.reloadAgents(ctx).catch((err) => {
			this.catalogPromise = undefined;
			throw err;
		});
		return this.catalogPromise;
	}

	async reloadAgents(ctx?: ExtensionContext): Promise<AgentCatalog> {
		const activeCtx = ctx ?? this.guard.ctx;
		const catalog = await loadAgentCatalog({
			legacyConfig: this.config,
			projectRoot: activeCtx.cwd,
			isProjectTrusted: activeCtx.isProjectTrusted(),
			userAgentsDir: path.join(path.dirname(this.configPath), "agents"),
		});
		this.catalog = catalog;
		this.catalogPromise = Promise.resolve(catalog);
		this.coordinator.updateOptions({ catalog });
		this.onChange();
		return catalog;
	}

	effectiveAgents(): readonly AgentDefinition[] {
		return this.catalog ? Object.values(this.catalog.agents) : [];
	}

	getAgentCatalog(): AgentCatalog | undefined {
		return this.catalog;
	}

	get space(): SpaceService {
		return this.spaceService;
	}

	isDetachedMode = (): boolean => Boolean(this.detachedMode);

	detachedContext = (): DetachedModeContext | undefined => this.detachedMode;

	reloadConfig(nextConfig: HeraldConfig): void {
		this.config = nextConfig;
		this.queue.setMaxConcurrent(nextConfig.maxConcurrent);
		this.coordinator.updateOptions({ config: nextConfig });
		this.catalog = undefined;
		this.catalogPromise = undefined;
		void this.ensureCatalog().catch(this.warn);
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

	async setContract(filePath: string): Promise<BranchContractState> {
		const state = await this.contracts.setContract(
			filePath,
			{ appendEntry: (type, data) => this.pi.appendEntry(type, data) },
			this.guard.parentId,
		);
		this.onChange();
		return state;
	}

	getContract(): BranchContractState | null {
		return this.contracts.current();
	}

	clearContract(): void {
		this.contracts.clearContract({ appendEntry: (type, data) => this.pi.appendEntry(type, data) }, this.guard.parentId);
		this.onChange();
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
		for (const { dir, entry } of await leasedRuns(this.baseDir)) {
			this.retainClaim(dir, entry);
		}
	}

	async selectBranch(ctx: ExtensionContext): Promise<void> {
		const generation = this.guard.advanceBranch(ctx);
		this.visibleBatchIds.clear();
		this.rebuildBranchIndexes();
		this.guard.restoreBranchModelOverrides(ctx, HERALD_BRANCH_MODELS_ENTRY);
		this.groupGoals.restoreFromContext(ctx, this.guard.parentId);
		this.contracts.restoreFromContext(ctx, this.guard.parentId);

		await Promise.all([this.ensureClaims(), this.ensureCatalog(ctx).catch(() => undefined)]);
		if (generation !== this.guard.branchGeneration || this.guard.closing) return;

		const batchIds = branchBatchIds(ctx, this.guard.parentId);
		const uncachedIds = batchIds.filter((id) => !this.batches.has(id));
		const restored = new Map<string, Batch>();
		const loadErrors = new Map<string, unknown>();

		if (uncachedIds.length > 0) {
			await Promise.all(
				uncachedIds.map(async (id) => {
					try {
						restored.set(id, await restoreBatch(this.baseDir, this.guard.parentId, id, (msg) => this.warn(msg)));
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
		this.coordinator.setVisibleJobs(this.visibleJobs);
		this.notifyWaiters();
	}

	jobs = (): Job[] => this.visibleJobs.slice();

	queueReason(job: Job): string | undefined {
		if (job.ready || job.entry.status !== "queued" || !this.visibleByRunId.has(job.id)) return undefined;
		return (
			this.coordinator.dependencyWaitReason(job.id) ??
			this.queue.queueReason(job.dir, (dir) => this.visibleByRunId.get(path.basename(dir))?.entry.name)
		);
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
		const cleaned = key.startsWith("run:") ? key.slice(4) : key.startsWith("agent:") ? key.slice(6) : key;
		const match =
			this.visibleByRunId.get(cleaned) ?? this.visibleByAgentId.get(cleaned) ?? this.visibleByName.get(cleaned);
		if (!match) throw new Error(`No Herald agent or run '${key}' on this branch.`);
		return match;
	}

	resolveTargets(target: string | readonly string[]): Job[] {
		const refs = Array.isArray(target) ? target : [target];
		const out: Job[] = [];
		const seen = new Set<string>();
		for (const raw of refs) {
			const ref = String(raw).trim();
			if (!ref) continue;
			if (ref.startsWith("group:")) {
				const groupId = ref.slice(6);
				const groupJobs = this.visibleJobs.filter(
					(job) => admitted(job.entry) && job.entry.workId === groupId && this.isLatestRunForAgent(job),
				);
				if (groupJobs.length === 0) throw new Error(`No Herald runs for group '${groupId}' on this branch.`);
				for (const job of groupJobs) {
					if (!seen.has(job.id)) {
						seen.add(job.id);
						out.push(job);
					}
				}
				continue;
			}
			const direct =
				this.visibleByRunId.get(ref.startsWith("run:") ? ref.slice(4) : ref) ??
				this.visibleByAgentId.get(ref.startsWith("agent:") ? ref.slice(6) : ref) ??
				this.visibleByName.get(ref.startsWith("agent:") ? ref.slice(6) : ref);
			if (direct) {
				if (!seen.has(direct.id)) {
					seen.add(direct.id);
					out.push(direct);
				}
				continue;
			}
			const groupJobs = this.visibleJobs.filter(
				(job) => admitted(job.entry) && job.entry.workId === ref && this.isLatestRunForAgent(job),
			);
			if (groupJobs.length > 0) {
				for (const job of groupJobs) {
					if (!seen.has(job.id)) {
						seen.add(job.id);
						out.push(job);
					}
				}
				continue;
			}
			throw new Error(`No Herald agent, run, or group '${ref}' on this branch.`);
		}
		if (out.length === 0) throw new Error("Choose at least one target.");
		return out;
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

	private normalizeRequest(req: TaskRequest): TaskRequestV2 {
		const out: TaskRequestV2 = {
			...req,
			thinking: req.thinking === "inherit" ? undefined : req.thinking,
		};

		// Map legacy fields smoothly onto v2 fields
		if (req.workspace === "worktree" && !out.space && !out.from && !out.gitRef && !out.snaps) {
			out.space = "worktree";
		} else if (req.workspace === "inherit" && !out.space) {
			out.space = "shared";
		}
		if (req.fromWorktree && !out.from) {
			out.from = req.fromWorktree;
		}
		if (req.base && !out.from) {
			out.from = req.base;
		}
		if (req.purpose === "review" && !out.authority) {
			out.authority = "read";
			out.review = true;
		}
		if (req.scope?.access === "read" && !out.authority && !out.outputs?.length) {
			out.authority = "read";
		}
		if (req.candidates && !out.topology) {
			const seats: TopologySeatSpec[] = req.candidates.map((cand) => {
				if (typeof cand === "string") return cand;
				return {
					...(cand.name ? { name: cand.name } : {}),
					...((cand.agent ?? cand.profile) ? { agent: cand.agent ?? cand.profile } : {}),
					...(cand.preset ? { preset: cand.preset } : {}),
					...(cand.provider ? { provider: cand.provider } : {}),
					...(cand.model ? { model: cand.model } : {}),
					...(cand.thinking && cand.thinking !== "inherit" ? { thinking: cand.thinking } : {}),
				};
			});
			out.topology = { kind: "race", seats };
		}

		// Apply branch model overrides for fresh runs if no explicit model/preset was requested
		if (!out.resume && !out.model && !out.provider && !out.preset) {
			const profileKey = out.agent ?? out.profile;
			const override = this.guard.getBranchModelOverride(profileKey) ?? this.guard.getBranchModelOverride(undefined);
			if (override) {
				const usedBranchThinking = !out.thinking;
				out.provider = override.provider;
				out.model = override.model;
				if (usedBranchThinking) out.thinking = override.thinking;
				out.branchModelOverride = { thinking: usedBranchThinking };
			} else if (this.guard.orchestratorPair) {
				const profileDef = profileKey ? this.config.profiles[profileKey] : undefined;
				const profilePinned = Boolean(profileDef?.model || profileDef?.preset);
				if (!profilePinned) {
					const hint =
						req.purpose === "review" || req.review
							? this.guard.orchestratorPair.planner
							: this.guard.orchestratorPair.executor;
					const parentProvider = this.resolveParentModel(this.guard.ctx).provider;
					const crossProviderForkBlocked =
						Boolean(out.fork) && this.config.allowCrossProviderResume !== true && hint.provider !== parentProvider;
					if (!crossProviderForkBlocked) {
						out.provider = hint.provider;
						out.model = hint.model;
						if (!out.thinking) out.thinking = hint.thinking;
					}
				}
			}
		}

		return out;
	}

	async dispatch(
		requests: TaskRequest[],
		background: boolean,
		ctx: ExtensionContext,
		signal?: AbortSignal,
		onUpdate?: (details: BatchDetails) => void,
	): Promise<BatchDetails> {
		const { batch } = await this.dispatchV2(requests, background, ctx, signal, onUpdate);
		return batch;
	}

	async dispatchV2(
		requests: TaskRequest[],
		background: boolean,
		ctx: ExtensionContext,
		signal?: AbortSignal,
		onUpdate?: (details: BatchDetails) => void,
	): Promise<{ batch: BatchDetails; output: HeraldOutputV2 }> {
		if (this.guard.closing || ctx.sessionManager.getSessionId() !== this.guard.parentId) {
			throw new Error("Herald parent changed.");
		}

		const generation = this.guard.branchGeneration;
		const normalized = requests.map((req) => this.normalizeRequest(req));

		// Resolve group inheritance from SnapId `from` targets and enforce grant budgets
		const originForGrant = realpathSync(ctx.cwd);
		if (this.detachedMode) {
			const active = this.activeGrant(originForGrant, this.detachedMode.workId);
			if (!active) {
				throw new Error(`No active grant for detached work ${this.detachedMode.workId}.`);
			}
			if (active.maxUsd !== undefined && this.knownWorkUsd(this.detachedMode.workId) >= active.maxUsd) {
				throw new Error(`Detached grant USD allowance exhausted for work ${this.detachedMode.workId}.`);
			}
		}
		for (const req of normalized) {
			const reqSpaceFrom =
				isPlainRecord(req.space) && "from" in req.space && typeof req.space.from === "string"
					? req.space.from
					: undefined;
			const reqSpaceGitRef =
				isPlainRecord(req.space) && "gitRef" in req.space && typeof req.space.gitRef === "string"
					? req.space.gitRef
					: undefined;
			const reqReviewTarget =
				isPlainRecord(req.review) && typeof req.review.target === "string" ? req.review.target : undefined;
			const effectiveFrom = req.from ?? reqSpaceFrom ?? reqReviewTarget;

			if (this.detachedMode) {
				const explicitGroup = req.group ?? req.workId;
				if (explicitGroup !== undefined && explicitGroup !== this.detachedMode.workId) {
					throw new Error(`Detached mode requires group "${this.detachedMode.workId}" (received "${explicitGroup}").`);
				}
				req.group = this.detachedMode.workId;
				const isReadOrNonWrite =
					req.authority === "read" ||
					req.authority === "artifact" ||
					req.authority === "verify" ||
					Boolean(req.review || req.purpose === "review") ||
					(req.authority === undefined && Boolean(req.outputs?.length));
				const hasIsolatedWriteSpace =
					req.space === "worktree" ||
					Boolean(effectiveFrom) ||
					Boolean(req.gitRef ?? reqSpaceGitRef) ||
					req.topology?.kind === "race";
				if (!isReadOrNonWrite && !hasIsolatedWriteSpace) {
					throw new Error(
						'Detached mode forbids authority: "write" with space: "shared". Use an isolated worktree, from, or gitRef.',
					);
				}
			} else if (!req.group && !req.workId && effectiveFrom && isSnapId(effectiveFrom)) {
				const snap = await this.spaceService.snapStore.read(effectiveFrom).catch(() => undefined);
				if (snap?.group) req.group = snap.group;
			}
			const workId = req.group ?? req.workId;
			if (!workId) continue;
			if (effectiveFrom || req.review || req.purpose === "review") {
				const isReview = Boolean(req.review || req.purpose === "review" || req.authority === "read");
				if (this.detachedMode) {
					const ok = this.consumeBaseLaunchGrant(originForGrant, workId, isReview, req.checks ?? []);
					if (!ok) {
						throw new Error(
							`Detached grant allowance exhausted for ${isReview ? "reviews" : "repairs"} on work ${workId}.`,
						);
					}
				} else if (effectiveFrom && isSnapId(effectiveFrom)) {
					const active = this.activeGrant(originForGrant, workId);
					if (active) {
						const ok = this.consumeBaseLaunchGrant(originForGrant, workId, isReview, req.checks ?? []);
						if (!ok) {
							const title = isReview ? "Review this snapshot read-only?" : "Start a worker from this snapshot?";
							const approved = await ctx.ui.confirm(
								title,
								`Grant allowance for ${workId} does not cover this ${isReview ? "review" : "repair"}. Proceed?`,
								{ signal },
							);
							if (!approved) throw new Error("Cancelled.");
						}
					}
				}
			}
		}

		const admissionTask = this.admissions.then(async () => {
			await this.ensureBaseDirectories();
			await this.ensureClaims();
			if (generation !== this.guard.branchGeneration || this.guard.closing) {
				throw new Error("Herald branch changed before admission.");
			}
			const diskConfig = await loadHeraldConfig(this.configPath).catch(() => undefined);
			const hasResumeOrFork = normalized.some((req) => req.resume !== undefined || req.fork !== undefined);
			const effectiveAllowCrossProvider =
				this.config.allowCrossProviderResume === true &&
				(diskConfig === undefined || diskConfig.allowCrossProviderResume === true);
			const effectiveConfig: HeraldConfig = diskConfig
				? {
						...this.config,
						...(diskConfig.sharedPrompt !== undefined ? { sharedPrompt: diskConfig.sharedPrompt } : {}),
						allowCrossProviderResume: hasResumeOrFork
							? effectiveAllowCrossProvider
							: this.config.allowCrossProviderResume,
					}
				: this.config;
			if (diskConfig && JSON.stringify(diskConfig.profiles) !== JSON.stringify(this.config.profiles)) {
				this.catalog = undefined;
				this.catalogPromise = undefined;
			}
			const catalog = await this.ensureCatalog(ctx);
			this.coordinator.updateOptions({
				sessionDir: this.baseDir,
				originCwd: ctx.cwd,
				isProjectTrusted: ctx.isProjectTrusted(),
				config: effectiveConfig,
				catalog,
				parentModel: this.resolveParentModel(ctx),
				catalogModels: listCtxCatalogModels(ctx),
				availableHostTools: this.pi.getAllTools?.() ?? [],
				validateModel: (choice, opts) => {
					validateChoice(ctx, choice, { inherited: opts.inherited });
					if (opts.isResumeOrFork && !effectiveAllowCrossProvider && opts.priorProvider) {
						protectHistory(ctx, choice, opts.priorProvider);
					}
				},
			});
			this.coordinator.setVisibleJobs(this.visibleJobs);
			return this.coordinator.admitBatch(normalized, {
				background,
				isProjectTrusted: ctx.isProjectTrusted(),
				isPlanning: this.guard.planning,
				...(this.detachedMode ? { detachedGroup: this.detachedMode.workId } : {}),
				signal,
			});
		});
		this.admissions = admissionTask.then(
			() => {},
			() => {},
		);

		const { batch: admBatch, plans } = await admissionTask;
		if (generation !== this.guard.branchGeneration || this.guard.closing) {
			throw new Error("Herald branch changed during admission.");
		}
		const batch: Batch = {
			id: admBatch.id,
			background: admBatch.background,
			jobs: admBatch.jobs as Job[],
		};

		// Persist batch manifest & branch entry
		await writeJsonNew(path.join(this.baseDir, "batches", `${batch.id}.json`), {
			id: batch.id,
			parentId: this.guard.parentId,
			background: batch.background,
			runIds: batch.jobs.map((j) => j.id),
		}).catch(this.warn);
		this.pi.appendEntry(BATCH_ENTRY, { id: batch.id, parentId: this.guard.parentId });
		this.registerBatch(batch);

		const preExistingRunIds = new Set(this.visibleJobs.map((j) => j.id));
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

		const runPromises: Array<Promise<void>> = [];
		for (const job of batch.jobs) {
			const plan = plans.get(job);
			if (!plan) continue;
			const controller = new AbortController();
			job.controller = controller;
			const promise = this.coordinator.runJob(job, plan).then(async () => {
				await this.settlePeerAttachments(job);
				if (job.entry.workId && this.hasReadyPeers(job.entry.workId)) {
					void this.schedulePeerPump(job.entry.workId);
				}
				emitProgress();
			});
			runPromises.push(promise);
		}

		const allDone = Promise.all(runPromises).finally(() => {
			signal?.removeEventListener("abort", abortForeground);
			this.pruneRetainedTerminals();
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
					await this.peerPump;
					const activePeerJobs = this.visibleJobs.filter(
						(job) => !job.ready && job.entry.workId !== undefined && peerWorkIds.has(job.entry.workId),
					);
					if (activePeerJobs.length > 0) {
						await this.wait(activePeerJobs, "any", signal).catch(() => {});
						continue;
					}
					if (this.peerPumpDepth > 0) continue;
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
			const combinedEntries = [...batch.jobs, ...extraPeerJobs].map((j) => j.entry);
			return {
				batch: { batchId: batch.id, background: batch.background, tasks: combinedEntries },
				output: toHeraldOutputV2({
					id: batch.id,
					background: batch.background,
					group: admBatch.group,
					groupTopology: admBatch.groupTopology,
					entries: combinedEntries,
				}),
			};
		}

		const snapshot = batchSnapshot(batch);
		return {
			batch: snapshot,
			output: toHeraldOutputV2({
				id: batch.id,
				background: batch.background,
				group: admBatch.group,
				groupTopology: admBatch.groupTopology,
				entries: snapshot.tasks,
			}),
		};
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
		return this.wait([job], "all", undefined, undefined, false);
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
		if (job.entry.authority === "verify" || job.entry.ephemeral || job.entry.purpose === "review") return false;
		const catalogAgent = job.entry.profile ? this.getAgentCatalog()?.agents[job.entry.profile] : undefined;
		if (catalogAgent && catalogAgent.allowResume === false) return false;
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

	reply(
		job: Job,
		message: string,
		ctx: ExtensionContext,
		client?: Parameters<typeof sendCoreTerminalInput>[2],
	): Promise<{ message: string; resumedJob?: Job }> {
		return this.resolveJobInput(job, message, ctx, { reject: false, client });
	}

	deny(
		job: Job,
		reason: string,
		ctx: ExtensionContext,
		client?: Parameters<typeof sendCoreTerminalInput>[2],
	): Promise<{ message: string; resumedJob?: Job }> {
		return this.resolveJobInput(job, reason, ctx, { reject: true, client });
	}

	// -------------------------------------------------------------------------
	// SpaceService & Worktree Operations
	// -------------------------------------------------------------------------

	private async assertLatestWorktreeRun(job: Job, opts?: { allowLiveDiff?: boolean }): Promise<void> {
		if (job.entry.agentId) {
			const head = await readJson<{ runId?: string }>(
				path.join(this.baseDir, "agents", job.entry.agentId, "session", "head.json"),
			);
			if (head?.runId && head.runId !== job.id) {
				throw new Error("Worktree operations apply only to the latest run for this agent.");
			}
		}
		if (job.entry.handoff && !(await handoffExited(job.dir))) {
			throw new Error(`Handoff terminal is still active for ${job.entry.name ?? job.id}; wait for terminal exit.`);
		}
		if (
			!opts?.allowLiveDiff &&
			job.entry.failureKind === "exit-unconfirmed" &&
			!(await exited(job.dir, { unconfirmed: true }))
		) {
			throw new Error(`Cannot operate on worktree while worker exit is unconfirmed for ${job.entry.name ?? job.id}.`);
		}
	}

	async diff(job: Job, paths?: string[]): Promise<string> {
		await this.assertLatestWorktreeRun(job, { allowLiveDiff: true });
		await this.ensureHandoffSnapSettled(job);
		const snapId = job.entry.snapId ?? job.entry.details?.snapId;
		if (snapId && isSnapId(snapId)) {
			const result = await this.spaceService.diff({
				target: snapId,
				entries: this.visibleJobs.map((j) => j.entry),
				paths,
			});
			return result.diff;
		}
		if (!job.entry.agentId) throw new Error(`Agent '${job.entry.name ?? job.id}' does not have an isolated workspace.`);
		const agentDir = path.join(this.baseDir, "agents", job.entry.agentId);
		return readAgentWorkspaceDiff(agentDir, { paths });
	}

	async openDiffInEditor(
		job: Job,
		options?: { env?: NodeJS.ProcessEnv; exec?: EmacsExecRunner },
	): Promise<{ opened: boolean; summary: string }> {
		await this.assertLatestWorktreeRun(job, { allowLiveDiff: true });
		await this.ensureHandoffSnapSettled(job);
		const label = job.entry.name ?? job.id;
		const snapId = job.entry.snapId ?? job.entry.details?.snapId;
		if (snapId && isSnapId(snapId)) {
			const res = await this.spaceService.diff({
				target: snapId,
				entries: this.visibleJobs.map((j) => j.entry),
				openInEmacs: true,
				emacsOptions: options,
			});
			const opened = Boolean(res.emacs?.opened);
			return {
				opened,
				summary: opened
					? `Opened ${label} (${snapId}) diff in Emacs (${res.emacs?.mode}).`
					: `Could not open ${label} diff in Emacs (${res.emacs?.reason ?? "unavailable"}).`,
			};
		}
		if (!job.entry.agentId) throw new Error(`Agent '${label}' does not have an isolated workspace.`);
		const agentDir = path.join(this.baseDir, "agents", job.entry.agentId);
		const record = await readWorkspaceRecord(agentDir);
		let patchPath = record?.latestPatchPath ?? job.entry.details?.worktree?.patchPath;
		if (!patchPath) {
			const diffText = await readAgentWorkspaceDiff(agentDir).catch(() => "");
			if (diffText) {
				patchPath = path.join(job.dir, "changes.patch");
				await mkdir(job.dir, { recursive: true, mode: 0o700 });
				await writeFile(patchPath, diffText, { encoding: "utf8", mode: 0o600 });
			}
		}
		const res = await openDiffInEmacs({ patchPath }, options);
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
			if (!other.ready) continue;
			if (other.entry.failureKind === "exit-unconfirmed") continue;
			if (other.entry.agentId && this.spaceService.snapStore.hotCache.isPinned(other.entry.agentId)) continue;
			const otherState = other.entry.details?.worktree?.state;
			const hasSnap = Boolean(other.entry.snapId ?? other.entry.details?.snapId);
			if (otherState === "ready" || (hasSnap && otherState !== "applied" && otherState !== "discarded")) {
				siblings.push(other);
			}
		}
		return siblings;
	}

	private async ensureHandoffSnapSettled(job: Job, signal?: AbortSignal): Promise<SnapId | undefined> {
		const existingSnap = job.entry.snapId ?? job.entry.details?.snapId;
		if (existingSnap && isSnapId(existingSnap)) return existingSnap;
		if (!job.entry.handoff || !job.entry.agentId) return undefined;
		const agentId = job.entry.agentId;
		if (!(await handoffExited(job.dir))) {
			throw new Error(`Handoff terminal is still active for ${job.entry.name ?? job.id}; wait for terminal exit.`);
		}
		const agentDir = path.join(this.baseDir, "agents", agentId);
		const wsRecord = await readWorkspaceRecord(agentDir).catch(() => undefined);
		const wsDir = wsRecord?.wsRoot ?? path.join(agentDir, "workspace");
		if (!wsRecord && !existsSync(wsDir)) return undefined;

		const spacePort = this.createSpacePort();
		const manifest = await spacePort.captureSettledSnap({
			sessionDir: this.baseDir,
			agentId,
			agentDir,
			runId: job.id,
			parentSessionId: this.guard.parentId,
			originRoot: wsRecord?.originRoot ?? job.entry.originCwd ?? this.guard.ctx.cwd,
			...(job.entry.workId ? { group: job.entry.workId } : {}),
			signal,
		});

		const changedFiles = manifest.members.flatMap((m) => m.changedFiles);
		const additions = manifest.members.reduce((sum, m) => sum + m.additions, 0);
		const deletions = manifest.members.reduce((sum, m) => sum + m.deletions, 0);
		const wtReport: WorkspaceReport = {
			kind: manifest.members.length > 1 ? "multi-repo" : "single-repo",
			backend: manifest.members.some((m) => m.vcs === "jj" || m.vcs === "colocated-jj") ? "jj" : "git",
			state: manifest.empty ? "empty" : "ready",
			path: wsDir,
			changedFiles,
			additions,
			deletions,
		};

		job.entry = {
			...job.entry,
			snapId: manifest.snapId,
			...(job.entry.details
				? {
						details: {
							...job.entry.details,
							snapId: manifest.snapId,
							worktree: wtReport,
						},
					}
				: {}),
		};
		await writeJsonAtomic(path.join(job.dir, "state.json"), job.entry);
		await this.spaceService.snapStore.hotCache.settleAndRegister(
			{
				agentId,
				agentDir,
				sessionDir: this.baseDir,
				snapId: manifest.snapId,
				outliveParent: false,
				unconfirmed: false,
				captureFailed: false,
			},
			{ signal },
		);
		this.onChange();
		return manifest.snapId;
	}

	private async maybeSettleHandoffTarget(target: TargetRef, signal?: AbortSignal): Promise<void> {
		if (isSnapId(target)) return;
		let job: Job | undefined;
		try {
			job = this.lookup(target);
		} catch {
			return;
		}
		if (job?.entry.handoff && !(job.entry.snapId ?? job.entry.details?.snapId)) {
			await this.ensureHandoffSnapSettled(job, signal);
		}
	}

	async spaceDiff(options: {
		target: TargetRef;
		paths?: readonly string[];
		step?: boolean;
		openInEmacs?: boolean;
		signal?: AbortSignal;
	}): Promise<SpaceDiffResult> {
		await this.maybeSettleHandoffTarget(options.target, options.signal);
		return this.spaceService.diff({
			target: options.target,
			entries: this.visibleJobs.map((j) => j.entry),
			paths: options.paths,
			step: options.step,
			openInEmacs: options.openInEmacs,
			signal: options.signal,
		});
	}

	async spaceCombine(options: {
		targets: TargetRef | readonly TargetRef[];
		groupId?: string;
		runChecks?: boolean | readonly string[];
		executeCheck?: CheckExecutor;
		ctx?: ExtensionContext;
		signal?: AbortSignal;
	}): Promise<SpaceCombineResult> {
		const activeCtx = options.ctx ?? this.guard.ctx;
		const originCwd = realpathSync(activeCtx.cwd);
		const grantAuth = options.groupId ? this.grantAuthFor(originCwd, options.groupId) : undefined;
		const result = await this.spaceService.combine({
			targets: options.targets,
			entries: this.visibleJobs.map((j) => j.entry),
			groupId: options.groupId,
			runChecks: options.runChecks,
			originCwd,
			executeCheck: options.executeCheck,
			grant: grantAuth,
			confirm: async ({ snapId, commands, workId }) => {
				if (this.detachedMode) return false;
				if (activeCtx.mode !== "tui" || !activeCtx.isProjectTrusted()) return false;
				return this.confirmWriteback(
					activeCtx,
					`Run isolated checks on ${snapId}?`,
					[workId ? `Group: ${workId}` : undefined, ...commands.map((c) => `$ ${c}`)].filter(Boolean).join("\n"),
					options.signal ?? this.guard.verificationLifetime.signal,
				);
			},
			signal: options.signal,
		});
		this.onChange();
		return result;
	}

	async spaceCheck(options: {
		target: TargetRef;
		commands?: readonly string[];
		executeCheck: CheckExecutor;
		ctx?: ExtensionContext;
		signal?: AbortSignal;
	}): Promise<CheckSnapResult> {
		const activeCtx = options.ctx ?? this.guard.ctx;
		const originCwd = realpathSync(activeCtx.cwd);
		const entries = this.visibleJobs.map((j) => j.entry);
		const snapId = await this.resolveSingleSnapId(options.target);
		const snap = await this.spaceService.snapStore.read(snapId);
		const workId = snap?.group;
		const matchingEntries = entries.filter(
			(e) => admitted(e) && ((e.snapId ?? e.details?.snapId) === snapId || (workId && e.workId === workId)),
		);
		const commands = options.commands?.length ? [...options.commands] : declaredCommands(matchingEntries);
		const grantAuth = workId ? this.grantAuthFor(originCwd, workId) : undefined;
		const result = await this.spaceService.checkSnap({
			snapId,
			commands,
			originCwd,
			executeCheck: options.executeCheck,
			workId,
			grant: grantAuth,
			confirm: async ({ commands: cmds }) => {
				if (this.detachedMode) {
					throw new Error("Detached grant allowance exhausted for checks.");
				}
				if (activeCtx.mode !== "tui" || !activeCtx.isProjectTrusted()) return false;
				return this.confirmWriteback(
					activeCtx,
					`Run isolated checks on ${snapId}?`,
					[workId ? `Group: ${workId}` : undefined, ...cmds.map((c) => `$ ${c}`)].filter(Boolean).join("\n"),
					options.signal ?? this.guard.verificationLifetime.signal,
				);
			},
			signal: options.signal,
		});
		this.onChange();
		return result;
	}

	async spaceStage(target: TargetRef, groupId?: string): Promise<StagedGroupRecord> {
		const record = await this.spaceService.stage({
			target,
			entries: this.visibleJobs.map((j) => j.entry),
			groupId,
		});
		this.onChange();
		return record;
	}

	async spaceDeliver(options: {
		target: TargetRef;
		mode?: "merge" | "exact";
		paths?: readonly string[];
		hunks?: readonly number[];
		requireReview?: boolean;
		discardSiblings?: boolean;
		ctx?: ExtensionContext;
		signal?: AbortSignal;
	}): Promise<SpaceDeliverResult> {
		if (this.detachedMode) {
			throw new Error(
				"Detached background runs cannot deliver to Main; use /herald admin detach adopt in an interactive TUI.",
			);
		}
		if (this.guard.planning) {
			throw new Error("Finish planning before delivering changes to Main.");
		}
		const activeCtx = options.ctx ?? this.guard.ctx;
		if (activeCtx.mode !== "tui" || !activeCtx.isProjectTrusted()) {
			throw new Error("Delivering changes to Main requires the trusted project TUI.");
		}
		await this.maybeSettleHandoffTarget(options.target, options.signal);
		const result = await this.spaceService.deliver({
			target: options.target,
			entries: this.visibleJobs.map((j) => j.entry),
			mode: options.mode ?? "merge",
			paths: options.paths,
			hunks: options.hunks,
			requireReview: options.requireReview,
			discardSiblings: options.discardSiblings,
			signal: options.signal,
			confirm: async (plan) => {
				const body = plan.viewClipped ? plan.summaryView : plan.fullView;
				return this.confirmWriteback(
					activeCtx,
					`Deliver ${plan.snapId} to Main?`,
					body,
					options.signal ?? this.guard.verificationLifetime.signal,
				);
			},
		});
		if (result.ok && !options.paths) {
			await this.markSnapJobsState(result.snapId, "applied");
		}
		if (result.discardedSiblings.length > 0) {
			for (const sib of result.discardedSiblings) {
				if (sib.snapId) await this.markSnapJobsState(sib.snapId, "discarded");
				else await this.markAgentJobsState(sib.agentId, "discarded");
			}
		}
		this.onChange();
		return result;
	}

	async spaceCheckMain(options: {
		groupId?: string;
		paths?: string[];
		executeCheck?: CheckExecutor;
		ctx?: ExtensionContext;
		signal?: AbortSignal;
	}): Promise<{ plan: VerificationPlan; result: VerificationResult }> {
		const activeCtx = options.ctx ?? this.guard.ctx;
		const cwd = realpathSync(activeCtx.cwd);
		const branch = activeCtx.sessionManager.getBranch();
		const newestFirst = [...branch]
			.reverse()
			.filter((e) => e.type === "custom" && e.customType === VERIFY_ENTRY)
			.map((e) => (e.type === "custom" ? e.data : undefined));

		const outcome = await this.spaceService.checkMain({
			groupId: options.groupId,
			entries: this.visibleJobs.map((j) => j.entry),
			cwd,
			paths: options.paths,
			executeCheck: options.executeCheck,
			history: () =>
				verificationHistory(
					planChecks(
						this.visibleJobs.map((j) => j.entry),
						cwd,
						options.groupId,
						options.paths,
					),
					newestFirst,
				),
			confirm: options.executeCheck
				? async (_plan, description) => {
						if (this.detachedMode) return false;
						if (activeCtx.mode !== "tui" || !activeCtx.isProjectTrusted()) return false;
						return this.confirmWriteback(
							activeCtx,
							"Run integration checks in Main checkout?",
							description,
							options.signal ?? this.guard.verificationLifetime.signal,
						);
					}
				: undefined,
			signal: options.signal,
		});
		if (options.executeCheck && outcome.result.record) {
			this.pi.appendEntry(VERIFY_ENTRY, outcome.result.record);
			this.onChange();
		}
		return outcome;
	}

	async spaceExport(options: {
		target: TargetRef;
		destDir?: string;
		side?: "base" | "result";
		signal?: AbortSignal;
	}): Promise<{ snapId: SnapId; side: "base" | "result"; destDir: string; manifest: SnapManifestV1 }> {
		return this.spaceService.export({
			target: options.target,
			entries: this.visibleJobs.map((j) => j.entry),
			destDir: options.destDir,
			side: options.side,
			signal: options.signal,
		});
	}

	async spaceDiscard(target: TargetRef, signal?: AbortSignal): Promise<SpaceDiscardResult> {
		let agentDir: string | undefined;
		let targetJob: Job | undefined;
		try {
			targetJob = this.lookup(target);
			if (targetJob.entry.agentId) agentDir = path.join(this.baseDir, "agents", targetJob.entry.agentId);
		} catch {}
		if (targetJob) {
			await this.assertDiscardAllowed(targetJob);
		}
		const result = await this.spaceService.discard({
			target,
			entries: this.visibleJobs.map((j) => j.entry),
			agentDir,
			signal,
		});
		if (result.snapId) await this.markSnapJobsState(result.snapId, "discarded");
		else if (result.agentId) await this.markAgentJobsState(result.agentId, "discarded");
		this.onChange();
		return result;
	}

	async spaceStatus(options?: { groupId?: string; originRoot?: string }): Promise<SpaceStatusResult> {
		return this.spaceService.status(options);
	}

	async spaceReconcile(opId: DeliverOpId, acceptCurrent: boolean, note?: string) {
		const res = await this.spaceService.reconcile({ opId, acceptCurrent, note });
		this.onChange();
		return res;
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
		if (this.detachedMode) {
			throw new Error(
				"Detached background runs cannot deliver to Main; use /herald admin detach adopt in an interactive TUI.",
			);
		}
		await this.assertLatestWorktreeRun(job);
		if (job.entry.handoff) {
			const settledSnapId = await this.ensureHandoffSnapSettled(job);
			if (settledSnapId && job.entry.details?.worktree?.state === "empty") {
				return `Workspace for ${job.entry.name ?? job.entry.agentId} has no changes to apply.`;
			}
		}
		if (job.entry.agentId) {
			const agentDir = path.join(this.baseDir, "agents", job.entry.agentId);
			const wsRecord = await readWorkspaceRecord(agentDir).catch(() => undefined);
			if (wsRecord?.state === "active") {
				const settled = await settleAgentWorkspace(agentDir, job.dir, { runId: job.id });
				if (settled && job.entry.details) {
					job.entry = { ...job.entry, details: { ...job.entry.details, worktree: settled } };
					await writeJsonAtomic(path.join(job.dir, "state.json"), job.entry).catch(this.warn);
				}
				if (settled?.state === "empty") {
					this.onChange();
					return `Workspace for ${job.entry.name ?? job.entry.agentId} has no changes to apply.`;
				}
			}
		}
		const snapId = job.entry.snapId ?? job.entry.details?.snapId;
		if (snapId && isSnapId(snapId) && !options?.dryRun) {
			const delivered = await this.spaceDeliver({
				target: snapId,
				mode: "merge",
				paths: options?.paths,
				hunks: options?.hunks,
				discardSiblings: options?.discardOthers,
			});
			return delivered.ok
				? `Delivered ${delivered.snapId} (${delivered.appliedFiles} file(s), op ${delivered.opId}).`
				: delivered.declined
					? `Delivery declined (${delivered.opId}).`
					: (delivered.error ?? `Delivery phase: ${delivered.phase}`);
		}
		if (!job.entry.agentId) throw new Error(`Agent '${job.entry.name ?? job.id}' does not use an isolated worktree.`);
		const agentDir = path.join(this.baseDir, "agents", job.entry.agentId);
		const report = await applyAgentWorkspace(agentDir, {
			dryRun: options?.dryRun,
			paths: options?.paths,
			hunks: options?.hunks,
			keepWorkspace: options?.keepWorkspace,
		});
		if (options?.dryRun) {
			return [`Preview only: ${report.changedFiles.length} changed files. No changes applied.`, report.previewDiff]
				.filter(Boolean)
				.join("\n");
		}
		await this.markAgentJobsState(job.entry.agentId, report.state);
		this.onChange();
		let text = `Applied ${report.changedFiles.length} file(s) (+${report.additions} -${report.deletions}) from ${job.entry.name ?? job.entry.agentId}.`;
		if (options?.discardOthers) {
			const sibText = await this.discardSiblings(job);
			if (!sibText.startsWith("No sibling")) text += ` ${sibText}`;
		}
		return text;
	}

	private async assertDiscardAllowed(job: Job): Promise<void> {
		if (!job.ready) {
			throw new Error(`Cannot discard workspace while ${job.entry.name ?? job.id} is still running.`);
		}
		if (job.entry.handoff && !(await handoffExited(job.dir))) {
			throw new Error(
				`Cannot discard active handoff workspace for ${job.entry.name ?? job.id}; wait for terminal exit.`,
			);
		}
		if (job.entry.failureKind === "exit-unconfirmed" && !(await exited(job.dir, { unconfirmed: true }))) {
			throw new Error(`Cannot discard workspace while worker exit is unconfirmed for ${job.entry.name ?? job.id}.`);
		}
		if (job.entry.agentId && this.spaceService.snapStore.hotCache.isPinned(job.entry.agentId)) {
			throw new Error(`Cannot discard pinned workspace for ${job.entry.name ?? job.id}.`);
		}
	}

	async discard(job: Job): Promise<string> {
		await this.assertDiscardAllowed(job);
		await this.assertLatestWorktreeRun(job);
		const target = job.entry.snapId ?? job.entry.details?.snapId ?? job.id;
		const res = await this.spaceDiscard(target);
		if (!res.discarded && job.entry.agentId) {
			const agentDir = path.join(this.baseDir, "agents", job.entry.agentId);
			await discardAgentWorkspace(agentDir).catch(() => {});
			await this.markAgentJobsState(job.entry.agentId, "discarded");
			this.onChange();
		}
		return `Discarded isolated workspace for ${job.entry.name ?? job.entry.agentId ?? job.id}.`;
	}

	async discardSiblings(job: Job): Promise<string> {
		if (job.entry.agentId) {
			const head = await readJson<{ runId?: string }>(
				path.join(this.baseDir, "agents", job.entry.agentId, "session", "head.json"),
			);
			if (head?.runId && head.runId !== job.id) {
				return "No sibling candidate worktrees to discard.";
			}
		}
		const names: string[] = [];
		for (const sib of this.siblingReadyWorktrees(job)) {
			if (!sib.ready) continue;
			if (sib.entry.failureKind === "exit-unconfirmed") continue;
			if (sib.entry.agentId && this.spaceService.snapStore.hotCache.isPinned(sib.entry.agentId)) continue;
			if (sib.entry.handoff && !(await handoffExited(sib.dir))) continue;
			if (sib.entry.agentId) {
				const sibHead = await readJson<{ runId?: string }>(
					path.join(this.baseDir, "agents", sib.entry.agentId, "session", "head.json"),
				);
				if (sibHead?.runId && sibHead.runId !== sib.id) continue;
			}
			await this.discard(sib);
			names.push(sib.entry.name ?? sib.id);
		}
		if (names.length === 0) return "No sibling candidate worktrees to discard.";
		return `Discarded ${names.length} sibling candidate worktree(s): ${names.join(", ")}.`;
	}

	private async resolveSingleSnapId(target: TargetRef): Promise<SnapId> {
		if (isSnapId(target)) return target;
		const job = this.lookup(target);
		const snapId = job.entry.snapId ?? job.entry.details?.snapId;
		if (!snapId || !isSnapId(snapId)) {
			throw new Error(`Target '${target}' does not have a captured SnapId.`);
		}
		return snapId;
	}

	private async markSnapJobsState(snapId: SnapId, state: "applied" | "discarded"): Promise<void> {
		const writes: Array<Promise<void>> = [];
		for (const job of this.jobsByRunId.values()) {
			if ((job.entry.snapId ?? job.entry.details?.snapId) !== snapId) continue;
			if (job.entry.details?.worktree) {
				job.entry = {
					...job.entry,
					details: {
						...job.entry.details,
						worktree: { ...job.entry.details.worktree, state },
					},
				};
				writes.push(writeJsonAtomic(path.join(job.dir, "state.json"), job.entry).catch(this.warn));
			}
		}
		await Promise.all(writes);
	}

	private async markAgentJobsState(
		agentId: string,
		state: "applied" | "discarded" | "ready" | "empty" | "active" | "creating",
	): Promise<void> {
		const writes: Array<Promise<void>> = [];
		for (const job of this.jobsByRunId.values()) {
			if (job.entry.agentId !== agentId || !job.entry.details?.worktree) continue;
			job.entry = {
				...job.entry,
				details: {
					...job.entry.details,
					worktree: { ...job.entry.details.worktree, state },
				},
			};
			writes.push(writeJsonAtomic(path.join(job.dir, "state.json"), job.entry).catch(this.warn));
		}
		await Promise.all(writes);
	}

	// -------------------------------------------------------------------------
	// Group Projections & Integration Verification
	// -------------------------------------------------------------------------

	async projectGroup(groupId: string): Promise<GroupView> {
		const status = await this.spaceService.status({ groupId });
		return projectGroupView({
			groupId,
			entries: this.visibleJobs.map((j) => j.entry),
			snaps: status.snaps,
			deliveries: status.deliveries,
			checkReceipts: status.checkReceipts,
			stagedSnapId: status.stagedGroups[groupId]?.snapId,
		});
	}

	async projectGroups(): Promise<ProjectedWorkGroup[]> {
		const status = await this.spaceService.status();
		return projectWorkGroups(
			this.visibleJobs.map((j) => j.entry),
			status.snaps,
			status.deliveries,
			status.checkReceipts,
			status.stagedGroups,
		);
	}

	async work(workId?: string): Promise<string> {
		const generation = this.guard.branchGeneration;
		if (workId) {
			const groupEntries = this.visibleJobs.map((j) => j.entry).filter((e) => admitted(e) && e.workId === workId);
			if (groupEntries.length === 0) {
				return `No Herald runs for work ${workId} on this branch.`;
			}
			const hasWriters = groupEntries.some(
				(e) => e.purpose !== "review" && e.authority !== "read" && e.scope?.access !== "read",
			);
			if (!hasWriters) {
				return `Work ${workId} is read-only. Inspect the findings directly.`;
			}
			const view = await this.projectGroup(workId);
			if (generation !== this.guard.branchGeneration || this.guard.closing) {
				throw new Error("Branch changed during work inspection.");
			}
			const lines = [
				view.summary,
				...(view.goal ? [`Goal: "${view.goal}"`] : []),
				`Recommended next step: ${view.recommendedAction}`,
				...(view.readySnaps.length ? [`Ready snaps: ${view.readySnaps.join(", ")}`] : []),
				...(view.combinedSnap ? [`Combined snap: ${view.combinedSnap.snapId}`] : []),
				...(view.stagedSnapId ? [`Staged snap: ${view.stagedSnapId}`] : []),
				...(view.uncertainOps.length
					? [`Uncertain deliveries: ${view.uncertainOps.map((op) => `${op.opId} (${op.phase})`).join(", ")}`]
					: []),
			];
			const integration = await this.inspectWork(workId).catch(() => undefined);
			if (generation !== this.guard.branchGeneration || this.guard.closing) {
				throw new Error("Branch changed during work inspection.");
			}
			if (integration) lines.push(integration);
			return lines.join("\n");
		}
		const groups = await this.projectGroups();
		if (generation !== this.guard.branchGeneration || this.guard.closing) {
			throw new Error("Branch changed during work inspection.");
		}
		if (groups.length === 0) return "No grouped Herald work on this branch.";
		return groups.map((g) => `${g.view.summary}${g.goal ? ` — ${g.goal}` : ""}`).join("\n");
	}

	verificationPlan(workId?: string, paths?: string[]): VerificationPlan {
		const cwd = realpathSync(this.guard.ctx.cwd);
		return planChecks(
			this.visibleJobs.map((j) => j.entry),
			cwd,
			workId,
			paths,
		);
	}

	async verify(plan: VerificationPlan, execute?: CheckExecutor): Promise<string> {
		const generation = this.guard.branchGeneration;
		if (execute) {
			const currentPlan = this.verificationPlan(plan.workId, plan.paths);
			if (
				JSON.stringify(currentPlan.writers) !== JSON.stringify(plan.writers) ||
				JSON.stringify(currentPlan.commands) !== JSON.stringify(plan.commands) ||
				currentPlan.cwd !== plan.cwd
			) {
				throw new Error("Verification plan changed after new admission. Re-inspect work before running checks.");
			}
		}
		const branch = this.guard.ctx.sessionManager.getBranch();
		const newestFirst = [...branch]
			.reverse()
			.filter((e) => e.type === "custom" && e.customType === VERIFY_ENTRY)
			.map((e) => (e.type === "custom" ? e.data : undefined));
		const result = await verifyIntegration(
			plan,
			() => verificationHistory(plan, newestFirst),
			this.guard.verificationLifetime.signal,
			execute,
		);
		if (generation !== this.guard.branchGeneration || this.guard.closing) {
			throw new Error("Branch changed during verification.");
		}
		if (execute && result.record) {
			this.pi.appendEntry(VERIFY_ENTRY, result.record);
			this.onChange();
		}
		let text = result.text;
		if (result.passed && !plan.paths && !text.includes("Later partial check")) {
			const currentRev = result.record?.revision;
			const matchingReview = this.visibleJobs
				.map((j) => j.entry)
				.filter(
					(e) =>
						admitted(e) &&
						e.workId === plan.workId &&
						e.purpose === "review" &&
						e.status === "completed" &&
						e.details?.handback?.review?.verdict === "pass" &&
						(!currentRev || !e.details?.reviewRevision || e.details.reviewRevision === currentRev) &&
						(!result.record?.finishedAt || (e.details?.startedAt ?? 0) >= result.record.finishedAt),
				);
			text += matchingReview.length > 0 ? "\nIntegrated work: review passed" : "\nIntegrated work: needs review";
		}
		return text;
	}

	async inspectWork(workId?: string, paths?: string[]): Promise<string> {
		const targetWorkId =
			workId ?? [...this.visibleJobs].reverse().find((j) => admitted(j.entry) && j.entry.workId)?.entry.workId;
		if (targetWorkId) {
			const groupEntries = this.visibleJobs.map((j) => j.entry).filter((e) => admitted(e) && e.workId === targetWorkId);
			const hasWriters = groupEntries.some(
				(e) => e.purpose !== "review" && e.authority !== "read" && e.scope?.access !== "read",
			);
			if (groupEntries.length > 0 && !hasWriters) {
				return `Work ${targetWorkId} is read-only. Inspect the findings directly.`;
			}
		}
		const plan = this.verificationPlan(targetWorkId, paths);
		return this.verify(plan);
	}

	async report(workId: string): Promise<string> {
		const groupEntries = this.visibleJobs.map((j) => j.entry).filter((e) => admitted(e) && e.workId === workId);
		if (groupEntries.length === 0) {
			throw new Error("Specify a workId with visible Herald runs.");
		}
		const hasWriters = groupEntries.some(
			(e) => e.purpose !== "review" && e.authority !== "read" && e.scope?.access !== "read",
		);
		if (!hasWriters) {
			return `Work ${workId} is read-only. Inspect the findings directly.`;
		}
		const [workText, integrationText] = await Promise.all([
			this.work(workId),
			this.inspectWork(workId).catch(() => undefined),
		]);
		if (integrationText && workText.includes(integrationText)) return workText;
		return [workText, integrationText].filter(Boolean).join("\n\n");
	}

	writeInventory(): string[] {
		let journal: DeliveryJournal | undefined;
		try {
			journal = new DeliveryJournal(this.spaceService.ledgerDir);
			const ops = journal.list({ phase: ["armed", "uncertain"] });
			return ops.map(
				(op: DeliveryOperationRecord) =>
					`Delivery ${op.opId} (${op.phase}) · snap ${op.snapId} · ${op.originRoot} · run herald_space reconcile`,
			);
		} catch {
			return [];
		} finally {
			journal?.close();
		}
	}

	// -------------------------------------------------------------------------
	// Wait (wakes immediately on terminal OR blocked status)
	// -------------------------------------------------------------------------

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

	// -------------------------------------------------------------------------
	// Terminal Cleanup
	// -------------------------------------------------------------------------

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

	// -------------------------------------------------------------------------
	// Autonomy: Grants, Detached Coordinators & Peer Continuations (SnapId-native)
	// -------------------------------------------------------------------------

	private visibleGrantIds(): Set<string> {
		const ids = new Set<string>();
		for (const entry of this.guard.ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== GRANT_ENTRY || !isPlainRecord(entry.data)) continue;
			const { id, parent } = entry.data;
			if (parent === this.guard.parentId && typeof id === "string") ids.add(id);
		}
		return ids;
	}

	private activeGrant(origin: string, workId: string): GrantRecord | undefined {
		if (this.detachedMode) {
			if (this.detachedMode.origin !== origin || this.detachedMode.workId !== workId) return undefined;
			return this.grants.active(this.guard.parentId, origin, workId);
		}
		return this.grants.active(this.guard.parentId, origin, workId, this.visibleGrantIds());
	}

	private knownWorkUsd(workId: string): number {
		let total = 0;
		for (const job of this.visibleJobs) {
			if (!admitted(job.entry) || job.entry.workId !== workId) continue;
			const cost = job.entry.details?.usage?.estimatedCostUsd;
			if (typeof cost === "number" && Number.isFinite(cost) && cost > 0) total += cost;
		}
		return total;
	}

	private grantAuthFor(origin: string, workId: string) {
		const active = this.activeGrant(origin, workId);
		if (!active) return undefined;
		return { journal: this.grants, grantId: active.id, knownUsd: this.knownWorkUsd(workId) };
	}

	private consumeBaseLaunchGrant(origin: string, workId: string, review: boolean, checks: readonly string[]): boolean {
		const active = this.activeGrant(origin, workId);
		if (!active) return false;
		const usd = this.knownWorkUsd(workId);
		return review ? this.grants.consumeReview(active.id, usd) : this.grants.consumeRepair(active.id, checks, usd);
	}

	async grant(parsed: GrantCommand, ctx: ExtensionContext): Promise<string> {
		if (ctx.mode !== "tui" || !ctx.isProjectTrusted() || !this.guard.ctx.isProjectTrusted()) {
			throw new Error("Manage grants only from the trusted project TUI.");
		}
		const origin = realpathSync(this.guard.ctx.cwd);
		const parentId = this.guard.parentId;
		if (this.guard.closing || ctx.sessionManager.getSessionId() !== parentId || realpathSync(ctx.cwd) !== origin) {
			throw new Error("Manage grants only from the trusted project TUI.");
		}

		if (parsed.action === "list") {
			const records = this.grants
				.list(parentId, origin, this.visibleGrantIds())
				.filter((record) => !parsed.workId || record.workId === parsed.workId);
			return records.map(formatGrant).join("\n") || "No grants on this branch.";
		}

		if (parsed.action === "revoke") {
			const revoked = this.grants.revoke(parentId, origin, parsed.workId);
			if (!revoked) return `No active grant for work ${parsed.workId}.`;
			this.onChange();
			return `Revoked grant ${revoked.id} for work ${parsed.workId}.`;
		}

		if (this.guard.planning) throw new Error("Finish planning before issuing an autonomous grant.");
		const workEntries = this.visibleJobs
			.map((job) => job.entry)
			.filter((entry) => admitted(entry) && entry.workId === parsed.workId);
		const commands =
			parsed.commands.length > 0 ? parsed.commands : declaredCommands(workEntries).map((cmd) => cmd.trim());
		const maxChecks = parsed.checks ?? (commands.length ? 4 : 0);
		const maxRepairs = parsed.repairs ?? 2;
		const maxReviews = parsed.reviews ?? 2;
		const maxUsd = parsed.usd;

		if (maxChecks > 0 && commands.length === 0) {
			throw new Error('Declare --check "COMMAND" or dispatch tasks with checks first, or set checks=0.');
		}
		if (maxChecks === 0 && maxRepairs === 0 && maxReviews === 0) {
			throw new Error("Grant must allow at least one check, repair or review.");
		}

		const body = [
			`Work: ${parsed.workId}`,
			`Project: ${origin}`,
			`Checks: ${maxChecks}`,
			`Fix dispatches (repairs): ${maxRepairs}`,
			`Reviews: ${maxReviews}`,
			`Max USD: ${maxUsd ?? "none"}`,
			...(commands.length ? ["Commands:", ...commands.map((cmd) => `$ ${cmd}`)] : ["Commands: none"]),
			"Applies only to isolated SnapId operations and non-blocking stage nomination. Delivering to Main still requires interactive confirmation.",
		].join("\n");

		const approved = await this.confirmWriteback(
			ctx,
			"Authorize bounded autonomous grant?",
			body,
			this.guard.verificationLifetime.signal,
		);
		if (!approved) return "Cancelled. No grant issued.";

		const assertAfterConfirm = this.guard.createAssertCurrent({
			ctx,
			origin,
			requireTui: true,
			requireSameSessionId: true,
			disallowPlanning: true,
			mismatchMessage: "Grant aborted because session, branch, planning mode or project trust changed.",
			planningMessage: "Grant aborted because session, branch, planning mode or project trust changed.",
		});
		assertAfterConfirm();

		const record = this.grants.issue({
			parentId,
			origin,
			workId: parsed.workId,
			commands,
			maxChecks,
			maxRepairs,
			maxReviews,
			maxUsd,
		});
		this.pi.appendEntry(GRANT_ENTRY, { id: record.id, parent: parentId, workId: record.workId });
		this.onChange();
		return formatGrant(record);
	}

	lastAssistantSummary(): string | undefined {
		const branch = this.guard.ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			if (entry?.type === "message" && entry.message.role === "assistant") {
				const text = messageText(entry.message).trim();
				if (text) return text.slice(0, 1000);
			}
		}
		return undefined;
	}

	async finalizeDetached(status: "completed" | "failed", summary?: string): Promise<DetachedWorkRecord | undefined> {
		if (!this.detachedMode || this.detachedFinalized) return undefined;
		this.detachedFinalized = true;
		const { id, workId } = this.detachedMode;

		let latestSnap: SnapId | undefined;
		try {
			const staged = await this.spaceService.getStagedSnapId(workId);
			if (staged) {
				latestSnap = staged;
			} else {
				const snaps = await this.spaceService.snapStore.list({ group: workId });
				latestSnap = snaps.sort((a, b) => b.createdAt - a.createdAt)[0]?.snapId;
			}
		} catch (error) {
			this.warn(error);
		}

		const runsCount = this.visibleJobs.filter((job) => admitted(job.entry) && job.entry.workId === workId).length;
		const finalSummary =
			summary?.trim() ||
			(latestSnap
				? `Detached work ${workId} finished (${runsCount} run(s), latest ${latestSnap}).`
				: `Detached work ${workId} finished (${runsCount} run(s)).`);
		return this.detached.finish(id, status, latestSnap, finalSummary);
	}

	private async reconcileDetachedRecords(origin: string, client?: RpcClient): Promise<void> {
		for (const record of this.detached.list(origin)) {
			if (record.status !== "running") continue;
			const terminal = await inspectDetachedTerminal(record, client).catch(() => undefined);
			if (terminal?.state !== "finished") continue;
			const runnerDir = sessionDirectory(this.rootDir, record.runnerParentId);
			const snaps = await listSnaps(runnerDir, { group: record.workId }).catch(() => []);
			const latestSnap = snaps.sort((a, b) => b.createdAt - a.createdAt)[0]?.snapId;
			const finalStatus = terminal.exit_code === 0 ? "completed" : "failed";
			const reason = terminal.reason
				? `Terminal finished (${terminal.reason}, exit ${terminal.exit_code ?? -1}).`
				: undefined;
			this.detached.finish(record.id, finalStatus, latestSnap, reason);
		}
	}

	async detach(
		parsed: DetachedCommand,
		ctx: ExtensionContext,
		launcher?: DetachedCoordinatorLauncher,
		client?: RpcClient,
	): Promise<string> {
		if (ctx.mode !== "tui" || !ctx.isProjectTrusted() || !this.guard.ctx.isProjectTrusted()) {
			throw new Error("Manage detached background work only from the trusted project TUI.");
		}
		const origin = realpathSync(this.guard.ctx.cwd);
		const parentId = this.guard.parentId;
		if (this.guard.closing || ctx.sessionManager.getSessionId() !== parentId || realpathSync(ctx.cwd) !== origin) {
			throw new Error("Manage detached background work only from the trusted project TUI.");
		}

		const rpcClient = client ?? this.defaultDetachedClient;
		await this.reconcileDetachedRecords(origin, rpcClient);

		if (parsed.action === "list") {
			const records = this.detached.list(origin);
			return records.map(formatDetachedRecord).join("\n") || "No detached work for this project.";
		}

		if (parsed.action === "status") {
			const record = this.detached.find(origin, parsed.selector);
			if (!record) throw new Error(`No detached work matching '${parsed.selector}' for this project.`);
			return formatDetachedRecord(record);
		}

		if (parsed.action === "stop") {
			const record = this.detached.find(origin, parsed.selector);
			if (!record) throw new Error(`No detached work matching '${parsed.selector}' for this project.`);
			const stopResult = await stopDetachedCoordinator(record, rpcClient).catch(() => ({
				coordinatorStopped: false,
				childrenKilled: 0,
			}));
			this.grants.revoke(record.runnerParentId, origin, record.workId);
			if (!stopResult.coordinatorStopped) {
				this.onChange();
				return `Revoked grant for ${record.id}, but could not confirm coordinator terminal exit (${record.terminalId}).`;
			}
			const stopped = this.detached.finish(record.id, "stopped", record.latestRevision, "Stopped by user.") ?? record;
			this.onChange();
			return `Stopped detached work ${stopped.id} for ${stopped.workId}.`;
		}

		if (parsed.action === "adopt") {
			if (this.guard.planning) throw new Error("Finish planning before adopting detached work.");
			const record = this.detached.find(origin, parsed.selector);
			if (!record) throw new Error(`No detached work matching '${parsed.selector}' for this project.`);
			if (record.status === "running") {
				throw new Error("Detached work is still running. Wait for completion or stop it first.");
			}
			if (record.adoptedBy.includes(parentId)) {
				return `Already adopted ${record.id} into this session.`;
			}
			return this.adoptDetached(record, origin);
		}

		if (this.guard.planning) throw new Error("Finish planning before starting detached background work.");
		const active = this.grants.active(parentId, origin, parsed.workId, this.visibleGrantIds());
		if (!active) {
			throw new Error("Issue a bounded grant first with /herald admin grant <workId> ... before detaching.");
		}
		if (this.detached.list(origin).some((c) => c.workId === parsed.workId && c.status === "running")) {
			throw new Error(`Detached work for ${parsed.workId} is already running.`);
		}

		const remainingChecks = Math.max(0, active.maxChecks - active.usedChecks);
		const remainingRepairs = Math.max(0, active.maxRepairs - active.usedRepairs);
		const remainingReviews = Math.max(0, active.maxReviews - active.usedReviews);
		const remainingUsd =
			active.maxUsd !== undefined ? Math.max(0, active.maxUsd - this.knownWorkUsd(parsed.workId)) : undefined;
		if (
			(remainingChecks === 0 && remainingRepairs === 0 && remainingReviews === 0) ||
			(remainingUsd !== undefined && remainingUsd <= 0)
		) {
			throw new Error("Active grant has no remaining allowance. Issue a fresh grant first.");
		}

		if (!ctx.model) throw new Error("Select a model before starting detached background work.");
		const selection: ModelChoice = {
			provider: ctx.model.provider,
			model: ctx.model.id,
			thinking: this.pi.getThinkingLevel(),
		};

		const body = [
			`Work: ${parsed.workId}`,
			`Project: ${origin}`,
			`Model: ${selection.provider}/${selection.model} (${selection.thinking})`,
			`Transferred grant: checks ${remainingChecks}, repairs ${remainingRepairs}, reviews ${remainingReviews}${remainingUsd !== undefined ? `, max USD $${remainingUsd}` : ""}`,
			...(active.commands.length ? ["Commands:", ...active.commands.map((cmd) => `$ ${cmd}`)] : ["Commands: none"]),
			`Task: ${parsed.task}`,
			"Main stays untouched until you adopt and confirm deliver.",
		].join("\n");

		const generation = this.guard.branchGeneration;
		const signal = this.guard.verificationLifetime.signal;
		const approved = await this.confirmWriteback(ctx, "Start detached background work?", body, signal);
		if (!approved) return "Cancelled. No detached work started.";

		const assertAfterConfirm = this.guard.createAssertCurrent({
			signal,
			ctx,
			origin,
			generation,
			requireTui: true,
			requireSameSessionId: true,
			disallowPlanning: true,
			mismatchMessage: "Detached start aborted because session, branch, planning mode or project trust changed.",
			planningMessage: "Detached start aborted because session, branch, planning mode or project trust changed.",
		});
		assertAfterConfirm();

		const runnerParentId = randomUUID();
		const runnerDir = sessionDirectory(this.rootDir, runnerParentId);
		await mkdir(runnerDir, { recursive: true, mode: 0o700 });
		assertAfterConfirm();

		const runnerGrant = this.grants.transfer(active.id, runnerParentId, remainingUsd);
		let created: { record: DetachedWorkRecord; token: string };
		try {
			created = this.detached.create({
				workId: parsed.workId,
				origin,
				sourceParentId: parentId,
				runnerParentId,
				grantId: runnerGrant.id,
				coreId: "",
				socket: "",
				terminalId: "",
				createdMs: 0,
				provider: selection.provider,
				model: selection.model,
				thinking: selection.thinking,
				task: parsed.task,
			});
		} catch (error) {
			this.grants.revoke(runnerParentId, origin, parsed.workId);
			throw error;
		}

		const launchFn = launcher ?? this.defaultDetachedLauncher ?? launchDetachedCoordinator;
		try {
			const launchClient =
				rpcClient && "identity" in rpcClient && typeof (rpcClient as { identity?: unknown }).identity === "function"
					? (rpcClient as Parameters<typeof launchDetachedCoordinator>[0]["client"])
					: undefined;
			const launched = await launchFn({
				detachedId: created.record.id,
				token: created.token,
				runnerParentId,
				runnerDir,
				workId: parsed.workId,
				origin,
				task: parsed.task,
				selection,
				extensionPath: this.extensionPath,
				configPath: this.configPath,
				...(launchClient ? { client: launchClient } : {}),
				signal,
			});
			const updated = this.detached.attachTerminal(created.record.id, launched) ?? {
				...created.record,
				...launched,
			};
			this.onChange();
			return `Started detached work ${updated.id} for ${parsed.workId} in terminal ${updated.terminalId}.`;
		} catch (error) {
			this.detached.finish(created.record.id, "failed", undefined, errorMessage(error));
			this.grants.revoke(runnerParentId, origin, parsed.workId);
			throw error;
		}
	}

	private async adoptDetached(record: DetachedWorkRecord, origin: string): Promise<string> {
		await this.ensureBaseDirectories();
		const generation = this.guard.branchGeneration;
		const assertCurrent = this.guard.createAssertCurrent({
			origin,
			generation,
			mismatchMessage: "Detached adoption aborted because session, branch or project changed.",
		});
		assertCurrent();

		const rawRunnerDir = sessionDirectory(this.rootDir, record.runnerParentId);
		const runnerDir = await realpath(rawRunnerDir).catch(() => {
			throw new Error(`Detached runner directory not found for ${record.id}.`);
		});

		const parentId = this.guard.parentId;

		// 1. Copy SnapManifestV1 files (.json + any -loose.pack) & snap-checks receipts
		const runnerSnapsDir = path.join(runnerDir, "snaps");
		const targetSnapsDir = path.join(this.baseDir, "snaps");
		const copiedSnaps: SnapId[] = [];
		const snapFiles = await ignoreNotFound(readdir(runnerSnapsDir), []);
		for (const file of snapFiles) {
			assertCurrent();
			if (file.endsWith(".json")) {
				const manifest = await readJson<SnapManifestV1>(path.join(runnerSnapsDir, file));
				if (manifest?.version !== 1 || !isSnapId(manifest.snapId)) continue;
				if (manifest.group && manifest.group !== record.workId) continue;
				await mkdir(targetSnapsDir, { recursive: true, mode: 0o700 });
				const adoptedManifest: SnapManifestV1 = { ...manifest, parentSessionId: parentId };
				await writeJsonAtomic(path.join(targetSnapsDir, file), adoptedManifest);
				copiedSnaps.push(manifest.snapId);
				// Copy any referenced delta pack files
				for (const member of manifest.members) {
					if (member.deltaPackFile) {
						await copyRegularFileIfPresent(
							path.join(runnerSnapsDir, member.deltaPackFile),
							path.join(targetSnapsDir, member.deltaPackFile),
						);
					}
				}
			} else if (file.endsWith("-loose.pack")) {
				await copyRegularFileIfPresent(path.join(runnerSnapsDir, file), path.join(targetSnapsDir, file));
			}
		}

		// Copy snap check receipts
		const runnerChecksDir = path.join(runnerDir, "snap-checks");
		const targetChecksDir = path.join(this.baseDir, "snap-checks");
		for (const file of await ignoreNotFound(readdir(runnerChecksDir), [])) {
			if (file.endsWith(".json")) {
				await copyRegularFileIfPresent(path.join(runnerChecksDir, file), path.join(targetChecksDir, file));
			}
		}

		// 2. Copy runs, report.md, artifacts/, and agents
		const manifests = await listSessionBatchManifests(runnerDir, record.runnerParentId);
		const collectedRuns: Array<{ runId: string; entry: BatchEntry }> = [];
		const seenRunIds = new Set<string>();
		for (const manifest of manifests) {
			for (const runId of manifest.runIds) {
				if (!runId || seenRunIds.has(runId)) continue;
				const entry = await readJson<BatchEntry>(path.join(runnerDir, "runs", runId, "state.json"));
				if (!entry || !validBatchEntry(entry) || entry.runId !== runId || !admitted(entry)) continue;
				if (entry.workId !== record.workId) continue;
				if ((entry.originCwd ?? entry.details?.cwd ?? origin) !== origin) continue;
				seenRunIds.add(runId);
				collectedRuns.push({ runId, entry });
			}
		}

		const agentsById = new Map<string, Agent>();
		for (const { entry } of collectedRuns) {
			if (!entry.agentId || agentsById.has(entry.agentId)) continue;
			const agent = await readAgent(
				path.join(runnerDir, "agents", entry.agentId),
				entry.agentId,
				record.runnerParentId,
			).catch(() => undefined);
			if (agent) agentsById.set(entry.agentId, agent);
		}
		for (const [agentId, agent] of agentsById) {
			const targetAgentDir = path.join(this.baseDir, "agents", agentId);
			const targetSessionDir = path.join(targetAgentDir, "session");
			if (!existsSync(path.join(targetAgentDir, "agent.json"))) {
				await mkdir(targetSessionDir, { recursive: true, mode: 0o700 });
				await writeJsonAtomic(path.join(targetAgentDir, "agent.json"), { ...agent, parentId });
				await copyRegularFileIfPresent(
					path.join(runnerDir, "agents", agentId, "session", "head.json"),
					path.join(targetSessionDir, "head.json"),
				);
			}
		}

		const adoptedJobs: Job[] = [];
		for (const { runId, entry } of collectedRuns) {
			assertCurrent();
			const srcRunDir = path.join(runnerDir, "runs", runId);
			const targetRunDir = path.join(this.baseDir, "runs", runId);
			await mkdir(targetRunDir, { recursive: true, mode: 0o700 });

			const adoptedDetails = entry.details
				? {
						...structuredClone(entry.details),
						...(entry.details.reportPath ? { reportPath: path.join(targetRunDir, "report.md") } : {}),
					}
				: undefined;
			const adoptedEntry: BatchEntry = {
				...entry,
				...(adoptedDetails ? { details: adoptedDetails } : {}),
			};
			await writeJsonAtomic(path.join(targetRunDir, "state.json"), adoptedEntry);
			for (const aux of ["report.md", "result.json", "exit-code", "exit-proof.json", "transcript.json"]) {
				await copyRegularFileIfPresent(path.join(srcRunDir, aux), path.join(targetRunDir, aux));
			}
			const srcArtifactsDir = path.join(srcRunDir, "artifacts");
			if (existsSync(srcArtifactsDir)) {
				await cp(srcArtifactsDir, path.join(targetRunDir, "artifacts"), { recursive: true }).catch(() => {});
			}
			adoptedJobs.push({
				id: runId,
				dir: targetRunDir,
				entry: adoptedEntry,
				background: true,
				ready: true,
				consumed: true,
			});
		}

		const adoptedBatchId = randomUUID();
		await writeJsonNew(path.join(this.baseDir, "batches", `${adoptedBatchId}.json`), {
			id: adoptedBatchId,
			parentId,
			background: true,
			runIds: adoptedJobs.map((job) => job.id),
		});
		assertCurrent();

		const batch: Batch = { id: adoptedBatchId, background: true, jobs: adoptedJobs };
		this.pi.appendEntry(BATCH_ENTRY, { id: adoptedBatchId, parentId });
		this.registerBatch(batch);

		const latestSnap =
			(record.latestRevision && isSnapId(record.latestRevision) ? record.latestRevision : undefined) ??
			copiedSnaps.at(-1);
		if (latestSnap) {
			await this.spaceService
				.stage({ target: latestSnap, entries: this.visibleJobs.map((j) => j.entry), groupId: record.workId })
				.catch(() => {});
		}

		this.detached.markAdopted(record.id, parentId);
		this.onChange();

		return [
			`Adopted ${record.id} for work ${record.workId}: ${adoptedJobs.length} run(s), ${copiedSnaps.length} snap(s).`,
			...(latestSnap ? [`Latest snap: ${latestSnap}`, `/herald deliver ${latestSnap}`] : []),
		].join("\n");
	}

	peersReport(workId?: string): string {
		if (workId !== undefined && (!workId || !validWork({ workId }))) {
			throw new Error("Usage: /herald admin peers [workId]");
		}
		const messages = this.peers.list(workId);
		if (messages.length === 0) {
			return workId ? `No peer messages for work ${workId}.` : "No peer messages in this session.";
		}
		const grouped = new Map<string, typeof messages>();
		for (const msg of messages) {
			const bucket = grouped.get(msg.workId) ?? [];
			bucket.push(msg);
			grouped.set(msg.workId, bucket);
		}
		return [...grouped.entries()]
			.map(([wid, msgs]) => {
				const cursors = this.peers.cursors(wid);
				const summaryText = formatPeerSummary(wid, msgs, cursors);
				const lines = msgs.map(formatPeerMessageLine);
				return `${summaryText}\n${lines.join("\n")}`;
			})
			.join("\n\n");
	}

	private hasReadyPeers(workId: string): boolean {
		return this.peers.hasDatabase() && this.peers.readyTargets(workId).length > 0;
	}

	private schedulePeerPumpThrottled(workId: string): void {
		if (this.guard.closing || !this.peers.hasDatabase()) return;
		const now = Date.now();
		const last = this.midRunPeerPumpAt.get(workId) ?? 0;
		const elapsed = now - last;
		if (elapsed >= 200) {
			this.midRunPeerPumpAt.set(workId, now);
			const pending = this.midRunPeerTimers.get(workId);
			if (pending) {
				clearTimeout(pending);
				this.midRunPeerTimers.delete(workId);
			}
			if (this.peers.readyTargets(workId).length > 0) void this.schedulePeerPump(workId);
			return;
		}
		if (this.midRunPeerTimers.has(workId)) return;
		const timer = setTimeout(() => {
			this.midRunPeerTimers.delete(workId);
			this.midRunPeerPumpAt.set(workId, Date.now());
			if (!this.guard.closing && this.peers.hasDatabase() && this.peers.readyTargets(workId).length > 0) {
				void this.schedulePeerPump(workId);
			}
		}, 200 - elapsed);
		timer.unref?.();
		this.midRunPeerTimers.set(workId, timer);
	}

	private schedulePeerPump(workId?: string): Promise<void> {
		this.peerPumpDepth++;
		const next = this.peerPump
			.catch(() => {})
			.then(() => this.pumpPeerContinuations(workId))
			.catch((err) => this.warn(err))
			.finally(() => {
				this.peerPumpDepth--;
				this.notifyWaiters();
			});
		this.peerPump = next;
		this.trackExecution(next);
		return next;
	}

	private async settlePeerAttachments(job: Job): Promise<void> {
		if (!this.peers.hasPendingAttachmentsForRun(job.id)) return;
		let snapId: SnapId | undefined;
		if (
			!this.guard.closing &&
			this.guard.ctx.isProjectTrusted() &&
			job.entry.status === "completed" &&
			entryOutcome(job.entry) === "done"
		) {
			const candidate = job.entry.snapId ?? job.entry.details?.snapId;
			if (candidate && isSnapId(candidate)) {
				snapId = candidate;
			}
		}
		this.peers.resolveRunAttachments(job.id, snapId);
	}

	private async pumpPeerContinuations(filterWorkId?: string): Promise<void> {
		if (this.guard.closing || this.guard.planning || !this.guard.ctx.isProjectTrusted()) return;
		const origin = realpathSync(this.guard.ctx.cwd);
		const generation = this.guard.branchGeneration;
		const targets = this.peers.readyTargets(filterWorkId);

		for (const { workId, toName, continuations } of targets) {
			if (this.guard.closing || this.guard.planning || generation !== this.guard.branchGeneration) break;
			if (continuations >= MAX_PEER_CONTINUATIONS) continue;

			const matching = this.visibleJobs.filter(
				(job) => admitted(job.entry) && job.entry.workId === workId && job.entry.name === toName,
			);
			if (matching.length === 0 || matching.some((job) => !job.ready)) continue;
			const targetJob = matching.at(-1);
			if (!targetJob) continue;
			if (
				targetJob.entry.status === "stopped" ||
				targetJob.entry.failureKind === "exit-unconfirmed" ||
				targetJob.entry.purpose === "review" ||
				targetJob.entry.candidateGroupId ||
				targetJob.entry.handoff
			) {
				continue;
			}

			const activeGrant = this.activeGrant(origin, workId);
			if (activeGrant?.maxUsd !== undefined && this.knownWorkUsd(workId) >= activeGrant.maxUsd) continue;

			const claimId = `pending:${randomUUID()}`;
			const claimed = this.peers.claimForContinuation(workId, toName, claimId);
			if (claimed.length === 0) continue;

			const attachedSnaps = [
				...new Set(claimed.map((msg) => msg.revisionRef).filter((ref): ref is SnapId => isSnapId(ref))),
			];
			const isReadOnly = targetJob.entry.authority === "read" || targetJob.entry.scope?.access === "read";
			const targetPeers = targetJob.entry.peers?.length ? targetJob.entry.peers : undefined;
			const targetChecks = !isReadOnly && targetJob.entry.checks?.length ? targetJob.entry.checks : undefined;

			let batch: BatchDetails;
			try {
				if (attachedSnaps.length === 0 && this.canResumeJob(targetJob)) {
					batch = await this.dispatch(
						[
							{
								resume: targetJob.id,
								group: workId,
								...(targetPeers ? { peers: targetPeers } : {}),
								...(targetChecks ? { checks: targetChecks } : {}),
								task: formatPeerMessagesForPrompt(workId, claimed),
							},
						],
						true,
						this.guard.ctx,
						this.guard.verificationLifetime.signal,
					);
				} else {
					let seedSnap: SnapId | undefined;
					let mergedSnap = false;
					let conflictPaths: string[] | undefined;

					const recipientSnap = targetJob.entry.snapId ?? targetJob.entry.details?.snapId;
					const snapsToCombine = isReadOnly
						? attachedSnaps
						: [...new Set([...attachedSnaps, ...(recipientSnap && isSnapId(recipientSnap) ? [recipientSnap] : [])])];

					if (snapsToCombine.length === 1) {
						seedSnap = snapsToCombine[0];
						mergedSnap = attachedSnaps.length > 0;
					} else if (snapsToCombine.length >= 2) {
						const combined = await combineSnaps({
							sessionDir: this.baseDir,
							snapIds: snapsToCombine,
							group: workId,
							parentSessionId: this.guard.parentId,
						});
						if (combined.ok) {
							seedSnap = combined.manifest.snapId;
							mergedSnap = true;
						} else {
							seedSnap = recipientSnap && isSnapId(recipientSnap) ? recipientSnap : snapsToCombine[0];
							conflictPaths = combined.conflicts;
						}
					}

					const basePrompt = formatPeerMessagesForPrompt(workId, claimed, mergedSnap ? seedSnap : undefined);
					const conflictNote = conflictPaths?.length
						? `\n\nAutomatic 3-way merge reported conflicts on: ${conflictPaths.join(", ")}. Starting from ${seedSnap}; inspect the peer messages above and reconcile those paths.`
						: "";
					const request: TaskRequest = {
						name: toName,
						group: workId,
						...(seedSnap ? { from: seedSnap } : {}),
						...(targetJob.entry.authority ? { authority: targetJob.entry.authority } : {}),
						...(targetJob.entry.profile ? { agent: targetJob.entry.profile } : {}),
						...(targetJob.entry.plan
							? {
									provider: targetJob.entry.plan.provider,
									model: targetJob.entry.plan.model,
									thinking: targetJob.entry.plan.thinking,
								}
							: {}),
						...(targetJob.entry.scope ? { scope: { ...targetJob.entry.scope } } : {}),
						...(targetChecks ? { checks: targetChecks } : {}),
						...(targetPeers ? { peers: targetPeers } : {}),
						task: `${basePrompt}${conflictNote}`,
					};
					batch = await this.dispatch([request], true, this.guard.ctx, this.guard.verificationLifetime.signal);
				}
			} catch (error) {
				this.peers.releaseContinuationClaim(workId, toName, claimId);
				this.warn(error);
				continue;
			}

			const launched = batch.tasks[0];
			if (!launched?.runId || launched.failureKind === "rejected") {
				this.peers.releaseContinuationClaim(workId, toName, claimId);
				if (launched?.error) this.warn(launched.error);
				continue;
			}
			this.peers.finalizeContinuationClaim(claimId, launched.runId);
		}
	}

	// -------------------------------------------------------------------------
	// Lifecycle & Internal Indexing
	// -------------------------------------------------------------------------

	async shutdown(): Promise<void> {
		this.guard.markClosing();
		for (const timer of this.midRunPeerTimers.values()) clearTimeout(timer);
		this.midRunPeerTimers.clear();
		this.notifyWaiters();
		for (const job of this.jobsByRunId.values()) {
			this.cancelJob(job, "parent-session-ended");
		}
		await this.admissions;
		await Promise.allSettled([...this.activeExecutions]);
		this.peers.close();
		this.grants.close();
		this.detached.close();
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
		this.peers.close();
		this.peers = new PeerJournal(this.baseDir);
		this.coordinator.updateOptions({ sessionDir: this.baseDir });
		this.baseDirsReady = true;
	}
}
