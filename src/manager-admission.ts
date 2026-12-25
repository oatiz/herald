import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, realpath, rm, stat } from "node:fs/promises";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { checkpointSeed, settledWorktreeSeed } from "./checkpoint.ts";
import {
	expandPreset,
	type HeraldConfig,
	loadHeraldConfig,
	modelChoice,
	modelPlan,
	protectHistory,
	resolveHeraldTask,
} from "./config.ts";
import { assignment } from "./context.ts";
import type { CoreLaunch, Executor } from "./core.ts";
import { errorMessage, isWithinDirectory, writeJsonNew } from "./io.ts";
import {
	type AdmittedPlan,
	AGENT_NAME_PATTERN,
	type Batch,
	classifyFailureKind,
	cloneScope,
	type DetachedModeContext,
	dependencyFailure,
	effectiveProgressStatus,
	expandCandidateRequest,
	type Job,
	persistRunState,
	RESUME_ALLOWED_KEYS,
	type RevisionBase,
	resolveDependencies,
	type TaskRequest,
	validateWorkConstraints,
} from "./manager-types.ts";
import type { WorkspaceService } from "./manager-workspaces.ts";
import { isValidPeerAgentName, normalizePeerTargets } from "./peer.ts";
import type { RunQueue } from "./queue.ts";
import type { RepairAuthorization } from "./repair.ts";
import { checkoutReadOnlyRevision, deriveRevision, reviewRevision } from "./revision.ts";
import { overlaps, resolveScope } from "./scope.ts";
import type { SessionEpochGuard } from "./session-guard.ts";
import {
	type Agent,
	acquireLease,
	BATCH_ENTRY,
	claimHead,
	createForkSessionPlan,
	exited,
	extractForkEntries,
	findSession,
	inferForkHistoryProvider,
	readAgent,
	readAgentForkEntries,
} from "./storage.ts";
import {
	admitted,
	type BatchEntry,
	entryOutcome,
	profilePolicy,
	RequestRejected,
	type RunDetails,
	resolveWork,
	type TaskScope,
	UnconfirmedExit,
	uuid,
	type Workspace,
	type WorkspaceMode,
	type WorkspaceReport,
} from "./types.ts";
import type { BaseSnapshotCache, DiscoveredWorkspaceTargets } from "./worktree.ts";

export interface AdmissionHost {
	readonly pi: ExtensionAPI;
	readonly guard: SessionEpochGuard;
	readonly workspaces: WorkspaceService;
	readonly queue: RunQueue;
	readonly execute: Executor;
	readonly configPath: string;
	config(): HeraldConfig;
	baseDir(): string;
	ensureClaims(): Promise<void>;
	ensureBaseDirectories(): Promise<void>;
	detachedMode(): DetachedModeContext | undefined;
	visibleJobs(): readonly Job[];
	visibleByRunId(): ReadonlyMap<string, Job>;
	visibleByAgentId(): ReadonlyMap<string, Job>;
	lookup(key: string): Job;
	waitingFor(): Map<Job, Job>;
	waiters(): Set<() => void>;
	registerBatch(batch: Batch): void;
	declaredCommands(entries: ReadonlyArray<{ checks?: string[] }>): string[];
	revisionBase(
		ref: string,
		ctx: ExtensionContext,
		origin: string,
		signal?: AbortSignal,
		peerAuthorized?: boolean,
	): Promise<RevisionBase>;
	consumeBaseGrant(origin: string, workId: string, review: boolean, checks: readonly string[]): boolean;
	schedulePeerPumpThrottled(workId: string): void;
	settlePeerAttachments(job: Job): Promise<void>;
	hasReadyPeers(workId: string): boolean;
	schedulePeerPump(workId: string): Promise<void>;
	notifyWaiters(): void;
	warn(error: unknown): void;
}

async function logicalTargetRoots(targetOrigin: string, targetScope?: TaskScope): Promise<string[]> {
	if (targetScope?.paths?.length) {
		return (await resolveScope(targetOrigin, targetScope)).roots;
	}
	return [targetOrigin];
}

export class AdmissionService {
	private readonly admittedRoots = new WeakMap<Job, string[]>();

	constructor(private readonly host: AdmissionHost) {}

	private async resolveExistingLogicalRoots(job: Job, parentCwd: string): Promise<string[] | undefined> {
		const cached = this.admittedRoots.get(job);
		if (cached) return cached;
		if (job.entry.base) return [job.entry.originCwd ?? parentCwd];
		if (job.entry.workspaceMode !== "worktree" && job.entry.workspaceRoots?.length) {
			this.admittedRoots.set(job, job.entry.workspaceRoots);
			return job.entry.workspaceRoots;
		}
		const jobBase = job.entry.originCwd ?? job.entry.details?.cwd;
		if (!jobBase) return undefined;
		const roots = await logicalTargetRoots(jobBase, job.entry.scope).catch(() => undefined);
		if (roots) this.admittedRoots.set(job, roots);
		return roots;
	}

	private requestName(request: TaskRequest): string | undefined {
		const key = request.resume;
		if (!key) return request.name;
		return this.host.visibleByRunId().get(key)?.entry.name ?? this.host.visibleByAgentId().get(key)?.entry.name ?? key;
	}

	async admitBatch(
		requests: TaskRequest[],
		background: boolean,
		ctx: ExtensionContext,
		generation: number,
		signal?: AbortSignal,
		repair?: RepairAuthorization,
		peerAuthorized = false,
	): Promise<{ batch: Batch; launches: Map<Job, AdmittedPlan>; baseSnapshotCache: BaseSnapshotCache }> {
		await this.host.ensureClaims();
		if (this.host.guard.closing || generation !== this.host.guard.branchGeneration) {
			throw new Error("Herald branch changed before dispatch.");
		}
		signal?.throwIfAborted();
		if (requests.length === 0 || requests.some((request) => !request.task.trim())) {
			throw new Error("Provide one or more non-empty tasks.");
		}

		const parentCwd = await realpath(ctx.cwd);
		await this.host.ensureBaseDirectories();
		if (!(await stat(parentCwd)).isDirectory()) throw new Error(`Not a directory: ${parentCwd}`);

		const baseDir = this.host.baseDir();
		const config = this.host.config();
		const parentTrusted = ctx.isProjectTrusted();
		const batch: Batch = { id: randomUUID(), background, jobs: [] };
		const batchAdmittedAt = Date.now();
		const launches = new Map<Job, AdmittedPlan>();
		const visibleSnapshot = this.host.visibleJobs().slice();
		const pendingWrites: Array<Promise<void>> = [];
		const baseSnapshotCache = this.host.workspaces.createSnapshotCache();
		const autoInitializedJj = new Set<string>();

		const names = new Map<string, number | "ambiguous">();
		let index = 0;
		const groups = requests.map((incoming) => {
			let expandedRequests: TaskRequest[];
			let expansionError: unknown;
			try {
				expandedRequests = expandCandidateRequest(incoming, config, batch.id, peerAuthorized);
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
				const runDir = path.join(baseDir, "runs", runId);
				const job: Job = {
					id: runId,
					dir: runDir,
					background,
					ready: false,
					consumed: false,
					entry: {
						runId,
						batchId: batch.id,
						admittedAt: batchAdmittedAt,
						profile: request.profile,
						task: request.task,
						status: "queued",
						purpose: request.purpose,
					},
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
						repair,
						peerAuthorized,
					);
					job.entry = {
						...job.entry,
						...plan.work,
						...(plan.base && { base: plan.base.ref }),
						...(repair && { approvedRepair: true }),
						...(candidateGroupId && { candidateGroupId }),
						purpose: plan.launch.purpose,
						checks: plan.launch.checks,
						...(plan.launch.peerConfig && { peers: plan.launch.peerConfig.allowedTargets }),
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
					if (plan.logicalRoots) this.admittedRoots.set(job, plan.logicalRoots);
					if (plan.saveAgent) pendingWrites.push(plan.saveAgent());
				} catch (error) {
					if (repair) throw error;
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

		const parentId = this.host.guard.parentId;
		pendingWrites.push(
			writeJsonNew(path.join(baseDir, "batches", `${batch.id}.json`), {
				id: batch.id,
				parentId,
				background,
				runIds: batch.jobs.map((job) => job.id),
			}),
		);

		await Promise.all(pendingWrites);
		if (this.host.guard.closing || generation !== this.host.guard.branchGeneration) {
			throw new Error("Herald branch changed during dispatch.");
		}
		this.host.pi.appendEntry(BATCH_ENTRY, { id: batch.id, parentId });
		this.host.registerBatch(batch);

		for (const plan of launches.values()) {
			if (!plan.needsWorkspacePrepare || !plan.workspaceTargets) continue;
			const autoInited = await this.host.workspaces
				.primeSnapshots(plan.workspaceTargets, baseSnapshotCache, signal)
				.catch((err) => {
					this.host.warn(err);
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
				"Resume accepts only resume, task and optional after, checks, workId, workGoal, scope, preset or model overrides.",
			);
		}
		const priorJob = this.host.lookup(resumeTarget);
		if (priorJob.entry.base) throw new Error("Start a fresh task with base, not resume, for a revision worker.");
		if (priorJob.entry.handoff) {
			throw new Error("Cannot resume a handoff. Attach to its detached terminal or start a fresh agent.");
		}
		const agentId = priorJob.entry.agentId;
		if (!agentId || !priorJob.ready || this.host.lookup(agentId) !== priorJob) {
			throw new Error("Resume the most recent settled run only.");
		}
		if (batchJobs.some((job) => job.entry.agentId === agentId)) {
			throw new Error("Agent is already scheduled in this batch.");
		}

		const predecessors = new Set(
			this.host
				.visibleJobs()
				.filter((job) => job.ready && job.entry.agentId === agentId)
				.map((job) => job.id),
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
		repair?: RepairAuthorization,
		peerAuthorized = false,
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

		const baseDir = this.host.baseDir();
		const parentId = this.host.guard.parentId;
		const config = this.host.config();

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
				const sourceJob = this.host.lookup(sourceSelector);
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
				const sourceAgentDir = path.join(baseDir, "agents", sourceAgentId);
				const sourceAgent = await readAgent(sourceAgentDir, sourceAgentId, parentId);
				if (sourceJob.entry.handoff) await this.host.workspaces.assertHandoffExited(sourceJob);
				const sourceSessionDir = path.join(sourceAgentDir, "session");
				const release = await acquireLease(sourceSessionDir, sourceJob.dir);
				try {
					await this.host.workspaces.assertRunHead(sourceJob, sourceSessionDir);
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
		const base = request.base
			? await this.host.revisionBase(request.base, ctx, parentCwd, signal, peerAuthorized)
			: undefined;
		const checks =
			base && purpose !== "review" && scope?.access !== "read"
				? this.host.declaredCommands([...base.jobs.map((job) => job.entry), { checks: request.checks }])
				: (request.checks ?? (scope?.access === "read" ? undefined : priorEntry?.checks));
		if (checks && (scope?.access === "read" || request.handoff)) {
			throw new Error("Declared shell checks require a managed writable task.");
		}
		if (base && request.workId !== undefined && request.workId !== base.jobs[0]?.entry.workId) {
			throw new Error("base must keep the same workId as its source.");
		}
		const work = resolveWork(
			request,
			base?.jobs[0]?.entry ?? priorEntry,
			existingJobs.map((job) => job.entry),
		);

		const resolvedAgentId = agentId ?? randomUUID();
		const agentDir = path.join(baseDir, "agents", resolvedAgentId);
		const sessionDir = path.join(agentDir, "session");

		let profiles = config.profiles;
		let sharedPrompt = config.sharedPrompt;
		let allowCrossProvider = config.allowCrossProviderResume === true;
		let priorAgent: Agent | undefined;

		if (agentId) {
			const [loadedAgent, freshConfig] = await Promise.all([
				readAgent(agentDir, resolvedAgentId, parentId),
				loadHeraldConfig(this.host.configPath),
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

		const normalizedPeers = request.peers !== undefined ? normalizePeerTargets(request.peers) : priorEntry?.peers;
		if (normalizedPeers !== undefined) {
			if (!work.workId) throw new Error("peers requires a shared workId.");
			if (purpose === "review") throw new Error("Independent review tasks cannot use peers.");
			if (request.handoff) throw new Error("Handoff tasks cannot use peers.");
			if (priorEntry?.candidateGroupId) throw new Error("Competition candidates cannot use peers.");
			if (!priorAgent && !request.name) throw new Error("peers requires an explicit task name.");
			if (!isValidPeerAgentName(agentName)) {
				throw new Error("Use a valid peer agent name (letters, digits, dots, underscores, hyphens; not 'all').");
			}
			if (normalizedPeers.includes(agentName)) throw new Error("A task cannot list its own name in peers.");
			for (const job of existingJobs) {
				if (!admitted(job.entry) || job.entry.workId !== work.workId) continue;
				if (
					job.entry.name &&
					normalizedPeers.includes(job.entry.name) &&
					(job.entry.purpose === "review" || job.entry.candidateGroupId)
				) {
					throw new Error(`Peer target '${job.entry.name}' cannot be an independent review or competition candidate.`);
				}
			}
		}
		if (work.workId && (purpose === "review" || priorEntry?.candidateGroupId)) {
			for (const job of existingJobs) {
				if (admitted(job.entry) && job.entry.workId === work.workId && job.entry.peers?.includes(agentName)) {
					throw new Error(
						`Agent '${agentName}' is a peer target in work ${work.workId} and cannot run as an independent review or candidate.`,
					);
				}
			}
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
		if (!base && !priorAgent && workspaceMode === "worktree" && (purpose === "review" || scope?.access === "read")) {
			throw new Error('Read-only and review tasks cannot use workspace: "worktree". Use default "inherit".');
		}

		let seed: AdmittedPlan["seed"];
		let handoffRelayPrefix = "";
		if (request.fromWorktree !== undefined && request.fromCheckpoint !== undefined) {
			throw new Error("Specify either fromWorktree or fromCheckpoint, not both.");
		}
		if (request.fromWorktree !== undefined) {
			if (workspaceMode !== "worktree" || priorAgent || request.handoff || !parentTrusted) {
				throw new Error('fromWorktree requires a fresh managed task with workspace: "worktree" in a trusted project.');
			}
			const source = this.host.lookup(request.fromWorktree);
			const {
				agentId: srcAgentId,
				agentDir: srcAgentDir,
				sessionDir: srcSessionDir,
			} = this.host.workspaces.requireWorktreeAgent(source);
			await this.host.workspaces.assertAgentIdleForWorkspaceOp(srcAgentId);
			const release = await acquireLease(srcSessionDir, source.dir);
			try {
				await this.host.workspaces.assertRunHead(source, srcSessionDir);
				seed = await settledWorktreeSeed(srcAgentDir);
			} finally {
				await release(false).catch((err) => this.host.warn(err));
			}
			const srcLabel = source.entry.name ?? source.id;
			const srcSummary = source.entry.details?.handback?.summary ?? source.entry.details?.output ?? "";
			const srcFiles = source.entry.details?.worktree?.changedFiles?.map((f) => `${f.status} ${f.path}`).slice(0, 24);
			handoffRelayPrefix = [
				`Relayed from settled worktree agent '${srcLabel}' (fresh low-context session continuing existing worktree files):`,
				...(srcFiles?.length ? [`Prior changed files: ${srcFiles.join(", ")}`] : []),
				...(srcSummary ? [`Prior summary: ${srcSummary.slice(0, 1200)}`] : []),
				"",
			].join("\n");
		}
		if (request.fromCheckpoint !== undefined) {
			if (workspaceMode !== "worktree" || priorAgent || request.handoff || !parentTrusted) {
				throw new Error("fromCheckpoint requires a fresh managed worktree in a trusted project.");
			}
			const source = this.host.lookup(request.fromCheckpoint.agent);
			const {
				agentId: srcAgentId,
				agentDir: srcAgentDir,
				sessionDir: srcSessionDir,
			} = this.host.workspaces.requireWorktreeAgent(source);
			await this.host.workspaces.assertAgentIdleForWorkspaceOp(srcAgentId);
			const release = await acquireLease(srcSessionDir, source.dir);
			try {
				await this.host.workspaces.assertRunHead(source, srcSessionDir);
				seed = await checkpointSeed(srcAgentDir, request.fromCheckpoint.name);
			} finally {
				await release(false).catch((err) => this.host.warn(err));
			}
		}

		const clonedScope = cloneScope(scope);
		let cwd: string;
		let trusted: boolean;
		let originCwd: string | undefined;
		let workspace: Workspace | undefined;
		let needsWorkspacePrepare = false;
		let workspaceTargets: DiscoveredWorkspaceTargets | undefined;

		if (base) {
			cwd = path.join(runDir, "source", "repo");
			originCwd = parentCwd;
			trusted = parentTrusted && purpose !== "review" && !repair;
			workspace = clonedScope ? await resolveScope(cwd, clonedScope) : undefined;
		} else if (workspaceMode === "worktree") {
			if (priorAgent) {
				const existingWs = await this.host.workspaces.readWorkspace(agentDir);
				if (!existingWs || existingWs.state === "applied" || existingWs.state === "discarded") {
					throw new Error(`Agent workspace is ${existingWs?.state ?? "missing"}. Start a fresh agent.`);
				}
				originCwd = priorAgent.originCwd ?? existingWs.originRoot;
				const realOriginCwd = await realpath(originCwd);
				trusted =
					realOriginCwd === parentCwd ? parentTrusted : parentTrusted && isWithinDirectory(parentCwd, realOriginCwd);

				if (existingWs.state === "empty") {
					cwd = priorAgent.cwd;
					workspaceTargets = await this.host.workspaces.discoverAndValidateTargets(
						realOriginCwd,
						clonedScope?.paths,
						signal,
					);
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
				const targets = await this.host.workspaces.discoverAndValidateTargets(
					resolvedOriginCwd,
					clonedScope?.paths,
					signal,
				);
				workspaceTargets = targets;

				const wsRoot = path.join(baseDir, "workspaces", resolvedAgentId);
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

		const logicalRoots = base ? [originCwd ?? parentCwd] : await logicalTargetRoots(originCwd ?? cwd, clonedScope);
		const existingRootsMap = new Map<Job, string[] | undefined>();
		if (work.workId) {
			await Promise.all(
				existingJobs
					.filter((job) => job.entry.workId === work.workId && admitted(job.entry) && !job.ready)
					.map(async (job) => {
						existingRootsMap.set(job, await this.resolveExistingLogicalRoots(job, parentCwd));
					}),
			);
		}
		await validateWorkConstraints(
			work.workId,
			{ purpose, scope, agentId, forkSourceAgentId },
			dependencies,
			existingJobs,
			(job) => {
				const existingRoots = existingRootsMap.get(job);
				if (!existingRoots) return true;
				return logicalRoots.some((a) => existingRoots.some((b) => overlaps(a, b)));
			},
		);

		const profile = priorAgent?.profile ?? request.profile;
		const rawBranchOverride = !priorAgent ? this.host.guard.getBranchModelOverride(profile) : undefined;
		const branchOverride =
			rawBranchOverride &&
			(forkHistoryProvider === undefined || allowCrossProvider || rawBranchOverride.provider === forkHistoryProvider)
				? rawBranchOverride
				: undefined;
		let fallbackParent: typeof this.host.guard.orchestratorPair extends { executor: infer E } | undefined
			? E | undefined
			: undefined;
		const orchestratorPair = this.host.guard.orchestratorPair;
		if (!priorAgent && !branchOverride && orchestratorPair) {
			const roleCandidate = purpose === "review" ? orchestratorPair.planner : orchestratorPair.executor;
			const forkBlocked =
				forkHistoryProvider !== undefined && !allowCrossProvider && roleCandidate.provider !== forkHistoryProvider;
			const candidateModel = ctx.modelRegistry.find(roleCandidate.provider, roleCandidate.model);
			if (!forkBlocked && candidateModel && ctx.modelRegistry.hasConfiguredAuth?.(candidateModel) !== false) {
				fallbackParent = roleCandidate;
			}
		}
		const selection = resolveHeraldTask(
			expandPreset(config, { ...request, profile, purpose, scope: clonedScope }),
			profiles,
			ctx,
			this.host.pi.getThinkingLevel(),
			this.host.pi.getAllTools(),
			priorAgent ? { base: priorAgent, source: "baseline" } : undefined,
			fallbackParent,
			branchOverride,
		);
		if (sharedPrompt !== undefined) {
			selection.systemPrompt = selection.systemPrompt ? `${sharedPrompt}\n\n${selection.systemPrompt}` : sharedPrompt;
		}

		const effectiveChecks =
			!repair &&
			!request.handoff &&
			purpose !== "review" &&
			clonedScope?.access !== "read" &&
			selection.preflightChecks?.length
				? [...new Set([...selection.preflightChecks, ...(checks ?? [])])]
				: checks;

		if (
			base &&
			purpose === "review" &&
			!selection.allowedTools?.some((name) => name === "group:read" || name === "read")
		) {
			throw new Error("A revision reviewer needs the read tool for the original files and net diff.");
		}

		const { exclusiveGroup } = profilePolicy(profiles, profile);
		const agent: Agent = priorAgent ?? {
			version: 1,
			parentId,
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
				const freshConfig = await loadHeraldConfig(this.host.configPath);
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

		const scopePathsKey = JSON.stringify([...(clonedScope?.paths ?? [])].sort());
		const previousReviewHead =
			purpose === "review" && !base && work.workId
				? existingJobs.findLast((job) => {
						const verdict = job.entry.details?.handback?.review?.verdict;
						const priorScopeKey = JSON.stringify([...(job.entry.scope?.paths ?? [])].sort());
						return (
							job.ready &&
							job.entry.workId === work.workId &&
							job.entry.purpose === "review" &&
							(verdict === "pass" || verdict === "changes-requested") &&
							priorScopeKey === scopePathsKey &&
							job.entry.details?.reviewHead !== undefined &&
							(job.entry.originCwd ?? job.entry.details.cwd) === cwd
						);
					})?.entry.details?.reviewHead
				: undefined;

		const launch: CoreLaunch = {
			agent,
			runDir,
			sessionDir,
			task: assignment(handoffRelayPrefix ? `${handoffRelayPrefix}${request.task}` : request.task, request.context),
			...(base && purpose === "review" && { reviewTarget: base.ref }),
			...(previousReviewHead && { previousReviewHead }),
			...(request.context?.files?.length && { contextFiles: [...request.context.files] }),
			purpose,
			checks: effectiveChecks,
			scope: clonedScope,
			workspace,
			...(workspaceMode === "worktree" && { isolated: true }),
			selection,
			exclusiveGroup,
			sessionFile,
			...(forkEntries !== undefined && { forked: true }),
			...(request.handoff && { handoff: true }),
			...(this.host.detachedMode() && { outliveParent: true }),
			...(request.split !== undefined && { split: request.split }),
			...(normalizedPeers &&
				work.workId && {
					peerConfig: {
						sessionDir: baseDir,
						workId: work.workId,
						agentId: resolvedAgentId,
						agentName,
						runId: path.basename(runDir),
						allowedTargets: normalizedPeers,
						writable: scope?.access !== "read",
					},
				}),
			allowCrossProviderResume: allowCrossProvider,
		};

		if (repair) {
			if (!base || !checks || launch.purpose === "review" || launch.selection.allowedTools !== undefined) {
				throw new Error("A repair requires a new revision writer without a role override.");
			}
			launch.selection.allowedTools = ["read", "write"];
			launch.repairPath = repair.path;
			await repair.approve(launch);
			const check = base.assertCurrent;
			base.assertCurrent = () => {
				check();
				repair.assertCurrent();
			};
		} else if (base) {
			const review = purpose === "review";
			base.assertCurrent();
			base.signal.throwIfAborted();
			const workId = work.workId;
			let autoApproved = peerAuthorized;
			if (!autoApproved && workId) {
				autoApproved = this.host.consumeBaseGrant(parentCwd, workId, review, effectiveChecks ?? []);
			}
			if (!autoApproved) {
				if (this.host.detachedMode()) {
					throw new Error(
						"Detached grant allowance exhausted or command not pre-authorized. Adopt this work in an interactive TUI to continue.",
					);
				}
				const message = [
					`${base.ref} · ${agentName} · ${selection.provider}/${selection.model}`,
					parentCwd,
					JSON.stringify(launch.task),
					`Scope: ${JSON.stringify(clonedScope?.paths ?? ["."])}`,
					review
						? "Start a fresh read-only reviewer with the complete original files, the saved result and their net diff. No checks or write-back."
						: "Start one writer in a disposable local copy without Git history or installed dependencies. On success, retain the complete source trees privately, then remove the copy including ignored files. No write-back.",
					"This is not a sandbox. The worker may access files outside the copy. Review the task before sharing code with this model.",
					...(effectiveChecks ?? []).map((cmd) => `Declared check: ${cmd}`),
				].join("\n");
				if (
					!(await ctx.ui.confirm(
						review ? "Review this revision read-only?" : "Start a worker from this revision?",
						message,
						{ signal: base.signal },
					))
				) {
					throw new Error("Cancelled. No revision worker started.");
				}
				base.assertCurrent();
				base.signal.throwIfAborted();
			}
		}

		return {
			base,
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
			logicalRoots,
			saveAgent,
		};
	}

	private waitForDependencies(job: Job, dependencies: Job[], signal: AbortSignal): Promise<void> {
		const waitingFor = this.host.waitingFor();
		const waiters = this.host.waiters();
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
					waitingFor.set(job, pending);
					return;
				}
				waitingFor.delete(job);
				waiters.delete(check);
				signal.removeEventListener("abort", check);
				if (signal.aborted) reject(signal.reason);
				else if (failure) reject(new Error(failure));
				else resolve();
			};
			waiters.add(check);
			signal.addEventListener("abort", check, { once: true });
			check();
		});
	}

	async runJob(job: Job, plan: AdmittedPlan, emitProgress: () => void): Promise<void> {
		const signal = job.controller?.signal;
		if (!signal) return;

		const { launch, agent, predecessors } = plan;
		const agentDir = path.dirname(launch.sessionDir);
		const baseDir = this.host.baseDir();
		let releaseLease: Awaited<ReturnType<typeof acquireLease>> | undefined;
		let finished: RunDetails | undefined;
		let unconfirmed = false;
		let workspacePrepared = false;
		let reviewProof: BatchEntry["reviewProof"];
		let checkpoint = Promise.resolve();

		try {
			if (plan.dependencies.length) await this.waitForDependencies(job, plan.dependencies, signal);
			const details = await this.host.queue.run(launch, signal, async (wasQueued) => {
				const delayed = wasQueued || plan.dependencies.length > 0;
				if (delayed && !plan.base && launch.scope && launch.workspace) {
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
					await this.host.workspaces.prepareWorkspace({
						seed: plan.seed,
						agentId: agent.id,
						agentDir,
						runDir: job.dir,
						cwd: agent.originCwd ?? launch.agent.cwd,
						scopePaths: launch.scope?.paths,
						baseSnapshotCache: plan.baseSnapshotCache,
						signal,
					});
					workspacePrepared = true;
				} else if (launch.isolated && !plan.base) {
					await this.host.workspaces.markWorkspaceActive(agentDir);
					workspacePrepared = true;
				}

				if (delayed && launch.sessionFile) {
					const currentSession = await findSession(launch.sessionDir, agent);
					if (currentSession !== launch.sessionFile) throw new Error("Session changed while queued.");
				}

				signal.throwIfAborted();
				const execute = () =>
					this.host.execute(launch, signal, (nextDetails) => {
						const status = effectiveProgressStatus(nextDetails.status, signal.aborted);
						const statusOrPromptChanged =
							status !== job.entry.status ||
							(status === "blocked" && job.entry.details?.prompt?.message !== nextDetails.prompt?.message);

						job.entry = { ...job.entry, status, details: { ...nextDetails, status } };
						if (statusOrPromptChanged) {
							if (status === "blocked") this.host.notifyWaiters();
							const snapshot = job.entry;
							checkpoint = checkpoint.then(() => persistRunState(job, snapshot)).catch((err) => this.host.warn(err));
						}
						if (job.entry.workId && job.entry.peers?.length) {
							this.host.schedulePeerPumpThrottled(job.entry.workId);
						}
						emitProgress();
					});

				const { base } = plan;
				if (!base) return execute();
				const runWithBase = async () => {
					const assertCurrent = () => {
						signal.throwIfAborted();
						base.assertCurrent();
					};
					const run = async (cwd: string) => {
						if (cwd !== agent.cwd) throw new Error("Unexpected revision checkout.");
						finished = await execute();
						return finished;
					};
					if (launch.purpose === "review") {
						const result = await reviewRevision(baseDir, base.owner, base.ref, job.id, run, assertCurrent);
						reviewProof = result.proof;
						return result.details;
					}
					if (launch.scope?.access === "read") {
						const cwd = await checkoutReadOnlyRevision(baseDir, base.owner, base.ref, job.id, assertCurrent);
						try {
							return await run(cwd);
						} finally {
							await rm(path.dirname(cwd), { recursive: true, force: true }).catch(() => {});
						}
					}
					const owner = {
						parentId: this.host.guard.parentId,
						origin: base.owner.origin,
						agentId: agent.id,
						runId: job.id,
						parentRef: base.ref,
					};
					const revision = await deriveRevision(
						baseDir,
						base.owner,
						owner,
						async (cwd) => {
							const result = await run(cwd);
							return entryOutcome({ ...job.entry, status: result.status, details: result }) === "done";
						},
						assertCurrent,
						launch.repairPath,
					);
					if (!finished) throw new Error("Missing revision worker result.");
					if (revision) job.entry = { ...job.entry, revision };
					return finished;
				};
				if (launch.purpose === "review" || launch.scope?.access === "read") {
					return this.host.workspaces.withSharedRevisionReadLeases(base.jobs, job, runWithBase);
				}
				return this.host.workspaces.withRevisionLeases([...base.jobs, job], runWithBase);
			});

			finished = details;
			let wtReport: WorkspaceReport | undefined;
			if (workspacePrepared) {
				if (launch.handoff) {
					const wsRecord = await this.host.workspaces.readWorkspace(agentDir).catch(() => undefined);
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
					wtReport = await this.host.workspaces.settleWorkspace(agentDir, job.dir, job.id);
				}
			}

			const settledAt = details.finishedAt ?? Date.now();
			job.entry = {
				...job.entry,
				status: details.status,
				settledAt,
				...(reviewProof && { reviewProof }),
				...(details.status === "failed" && { failureKind: details.failureKind ?? ("runtime" as const) }),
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
					? await this.host.workspaces.settleWorkspace(agentDir, job.dir, job.id).catch((err) => {
							this.host.warn(err);
							return undefined;
						})
					: undefined;

			const settledAt = previousDetails?.finishedAt ?? Date.now();
			job.entry = {
				...job.entry,
				status,
				settledAt,
				error:
					status === "stopped"
						? String(signal.reason)
						: finished
							? `Could not settle workspace at ${agent.cwd}: ${errorMessage(error)}`
							: errorMessage(error),
				failureKind: classifyFailureKind(status, unconfirmed, Boolean(previousDetails), previousDetails?.failureKind),
				details: previousDetails && {
					...previousDetails,
					status,
					handback: undefined,
					outcome: undefined,
					...(wtReport && { worktree: wtReport }),
					finishedAt: settledAt,
				},
			};
		} finally {
			if (releaseLease) await releaseLease(unconfirmed).catch((err) => this.host.warn(err));
			job.controller = undefined;
			await checkpoint;
			await persistRunState(job).catch((err) => this.host.warn(err));
			job.ready = true;
			if (!launch.handoff && job.entry.status === "completed") {
				this.host.workspaces.pruneRetainedTerminals();
			}
			await this.host.settlePeerAttachments(job);
			if (job.entry.workId && this.host.hasReadyPeers(job.entry.workId)) {
				void this.host.schedulePeerPump(job.entry.workId);
			}
			this.host.notifyWaiters();
			emitProgress();
		}
	}
}
