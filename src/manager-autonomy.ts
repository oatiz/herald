import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type DetachedCommand, DetachedJournal, type DetachedWorkRecord, formatDetachedRecord } from "./detached.ts";
import { formatGrant, GRANT_ENTRY, type GrantCommand, GrantJournal, type GrantRecord } from "./grant.ts";
import { errorMessage, isPlainRecord, readJson, writeJsonAtomic, writeJsonNew } from "./io.ts";
import {
	type Batch,
	cloneScope,
	copyRegularFileIfPresent,
	type DetachedModeContext,
	type Job,
	orderRevisionsTopologically,
	revisionAncestors,
	selectLatestRevisionRef,
	type TaskRequest,
} from "./manager-types.ts";
import {
	formatPeerMessageLine,
	formatPeerMessagesForPrompt,
	formatPeerSummary,
	MAX_PEER_CONTINUATIONS,
	PeerJournal,
} from "./peer.ts";
import type { RepairAuthorization } from "./repair.ts";
import {
	adoptRevisionArchive,
	composeRevisionSources,
	findRevision,
	type Owner,
	prepareRetention,
	type RevisionEntry,
	type RevisionSource,
	retainPrepared,
	revisionIndex,
} from "./revision.ts";
import type { SessionEpochGuard } from "./session-guard.ts";
import {
	type Agent,
	BATCH_ENTRY,
	type DetachedCoordinatorLauncher,
	inspectDetachedTerminal,
	launchDetachedCoordinator,
	listSessionBatchManifests,
	type RpcClient,
	readAgent,
	sessionDirectory,
	stopDetachedCoordinator,
	validBatchEntry,
} from "./storage.ts";
import {
	admitted,
	type BatchDetails,
	type BatchEntry,
	entryOutcome,
	type ModelChoice,
	messageText,
	REVISION_REF,
	validWork,
	type WorkspaceReport,
} from "./types.ts";
import { CANDIDATE_CHECK, declaredCommands } from "./verification.ts";

export interface AutonomyHost {
	readonly pi: ExtensionAPI;
	readonly guard: SessionEpochGuard;
	readonly rootDir: string;
	readonly extensionPath: string;
	readonly configPath: string;
	readonly defaultDetachedLauncher?: DetachedCoordinatorLauncher;
	readonly defaultDetachedClient?: RpcClient;
	baseDir(): string;
	ensureBaseDirectories(): Promise<void>;
	detachedMode(): DetachedModeContext | undefined;
	visibleJobs(): readonly Job[];
	lookup(key: string): Job;
	isLatestRunForAgent(job: Job): boolean;
	canResumeJob(job: Job): boolean;
	requireWorktreeAgent(job: Job): { agentId: string; agentDir: string; sessionDir: string };
	savableTree(job: Job, origin: string): WorkspaceReport | undefined;
	withRevisionLeases<T>(jobs: Job[], use: () => Promise<T>, lockTrees?: boolean): Promise<T>;
	visibleRevisions(origin: string): Promise<RevisionEntry[]>;
	confirmedRevision(item: RevisionEntry): boolean;
	requireConfirmedRevision(item: RevisionEntry): void;
	revisionOwner(item: RevisionEntry, origin: string): Owner;
	waitForCandidateCheckWrites(): Promise<void>;
	recordCandidateCheckDisk(entry: unknown): Promise<void>;
	registerAdoptedBatch(batch: Batch): void;
	confirmWriteback(ctx: ExtensionContext, title: string, body: string, signal: AbortSignal): Promise<boolean>;
	startBatch(
		requests: TaskRequest[],
		background: boolean,
		ctx: ExtensionContext,
		signal?: AbortSignal,
		onUpdate?: (details: BatchDetails) => void,
		repair?: RepairAuthorization,
		peerAuthorized?: boolean,
	): Promise<BatchDetails>;
	trackExecution(promise: Promise<unknown>): void;
	notifyWaiters(): void;
	onChange(): void;
	warn(error: unknown): void;
}

export class AutonomyService {
	readonly grants: GrantJournal;
	readonly detached: DetachedJournal;
	peers: PeerJournal;
	private detachedFinalized = false;
	private peerPump: Promise<void> = Promise.resolve();
	private peerPumpDepth = 0;
	private readonly midRunPeerPumpAt = new Map<string, number>();
	private readonly midRunPeerTimers = new Map<string, ReturnType<typeof setTimeout>>();

	constructor(
		private readonly host: AutonomyHost,
		initialBaseDir: string,
	) {
		this.grants = new GrantJournal(initialBaseDir);
		this.detached = new DetachedJournal(initialBaseDir);
		this.peers = new PeerJournal(initialBaseDir);
	}

	reopenPeers(nextBaseDir: string): void {
		this.peers.close();
		this.peers = new PeerJournal(nextBaseDir);
	}

	closeAll(): void {
		this.stopPeerTimers();
		this.peers.close();
		this.grants.close();
		this.detached.close();
	}

	hasReadyPeers(workId: string): boolean {
		return this.peers.hasDatabase() && this.peers.readyTargets(workId).length > 0;
	}

	currentPeerPump(): Promise<void> {
		return this.peerPump;
	}

	isPeerPumpActive(): boolean {
		return this.peerPumpDepth > 0;
	}

	stopPeerTimers(): void {
		for (const timer of this.midRunPeerTimers.values()) clearTimeout(timer);
		this.midRunPeerTimers.clear();
	}

	visibleGrantIds(): Set<string> {
		const ids = new Set<string>();
		for (const entry of this.host.guard.ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== GRANT_ENTRY || !isPlainRecord(entry.data)) continue;
			const { id, parent } = entry.data;
			if (parent === this.host.guard.parentId && typeof id === "string") ids.add(id);
		}
		return ids;
	}

	activeGrant(origin: string, workId: string): GrantRecord | undefined {
		const detachedMode = this.host.detachedMode();
		if (detachedMode) {
			if (detachedMode.origin !== origin || detachedMode.workId !== workId) return undefined;
			return this.grants.active(this.host.guard.parentId, origin, workId);
		}
		return this.grants.active(this.host.guard.parentId, origin, workId, this.visibleGrantIds());
	}

	activeGrantSummary(origin: string, workId: string): string | undefined {
		const active = this.activeGrant(origin, workId);
		return active ? formatGrant(active) : undefined;
	}

	knownWorkUsd(workId: string): number {
		let total = 0;
		for (const job of this.host.visibleJobs()) {
			if (!admitted(job.entry) || job.entry.workId !== workId) continue;
			const cost = job.entry.details?.usage?.estimatedCostUsd;
			if (typeof cost === "number" && Number.isFinite(cost) && cost > 0) total += cost;
		}
		return total;
	}

	allowPreview(origin: string, workId: string): boolean {
		const active = this.activeGrant(origin, workId);
		return Boolean(active && this.grants.allowPreview(active.id, this.knownWorkUsd(workId)));
	}

	consumeCheck(origin: string, workId: string, commands: readonly string[]): boolean {
		const active = this.activeGrant(origin, workId);
		return Boolean(active && this.grants.consumeCheck(active.id, commands, this.knownWorkUsd(workId)));
	}

	consumeBaseLaunch(origin: string, workId: string, review: boolean, checks: readonly string[]): boolean {
		const active = this.activeGrant(origin, workId);
		if (!active) return false;
		const usd = this.knownWorkUsd(workId);
		return review ? this.grants.consumeReview(active.id, usd) : this.grants.consumeRepair(active.id, checks, usd);
	}

	lastAssistantSummary(): string | undefined {
		const branch = this.host.guard.ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			if (entry?.type === "message" && entry.message.role === "assistant") {
				const text = messageText(entry.message).trim();
				if (text) return text.slice(0, 1000);
			}
		}
		return undefined;
	}

	async manageGrant(parsed: GrantCommand, ctx: ExtensionContext): Promise<string> {
		if (ctx.mode !== "tui" || !ctx.isProjectTrusted() || !this.host.guard.ctx.isProjectTrusted()) {
			throw new Error("Manage grants only from the trusted project TUI.");
		}
		const origin = realpathSync(this.host.guard.ctx.cwd);
		const parentId = this.host.guard.parentId;
		if (this.host.guard.closing || ctx.sessionManager.getSessionId() !== parentId || realpathSync(ctx.cwd) !== origin) {
			throw new Error("Manage grants only from the trusted project TUI.");
		}

		const grants = this.grants;
		if (parsed.action === "list") {
			const records = grants
				.list(parentId, origin, this.visibleGrantIds())
				.filter((record) => !parsed.workId || record.workId === parsed.workId);
			return records.map(formatGrant).join("\n") || "No grants on this branch.";
		}

		if (parsed.action === "revoke") {
			const revoked = grants.revoke(parentId, origin, parsed.workId);
			if (!revoked) return `No active grant for work ${parsed.workId}.`;
			this.host.onChange();
			return `Revoked grant ${revoked.id} for work ${parsed.workId}.`;
		}

		if (this.host.guard.planning) throw new Error("Finish planning before issuing an autonomous grant.");
		const workEntries = this.host
			.visibleJobs()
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
			`Base repairs: ${maxRepairs}`,
			`Base reviews: ${maxReviews}`,
			`Max USD: ${maxUsd ?? "none"}`,
			...(commands.length ? ["Commands:", ...commands.map((cmd) => `$ ${cmd}`)] : ["Commands: none"]),
			"Applies only to isolated revisions in this session. Final write-back to Main still requires explicit confirmation.",
		].join("\n");

		const approved = await this.host.confirmWriteback(
			ctx,
			"Authorize bounded autonomous grant?",
			body,
			this.host.guard.verificationLifetime.signal,
		);
		if (!approved) return "Cancelled. No grant issued.";

		const assertAfterConfirm = this.host.guard.createAssertCurrent({
			ctx,
			origin,
			requireTui: true,
			requireSameSessionId: true,
			disallowPlanning: true,
			mismatchMessage: "Grant aborted because session, branch, planning mode or project trust changed.",
			planningMessage: "Grant aborted because session, branch, planning mode or project trust changed.",
		});
		assertAfterConfirm();

		const record = grants.issue({
			parentId,
			origin,
			workId: parsed.workId,
			commands,
			maxChecks,
			maxRepairs,
			maxReviews,
			maxUsd,
		});
		this.host.pi.appendEntry(GRANT_ENTRY, { id: record.id, parent: parentId, workId: record.workId });
		this.host.onChange();
		return formatGrant(record);
	}

	async finalizeDetached(status: "completed" | "failed", summary?: string): Promise<DetachedWorkRecord | undefined> {
		const detachedMode = this.host.detachedMode();
		if (!detachedMode || this.detachedFinalized) return undefined;
		this.detachedFinalized = true;
		const { id, workId, origin } = detachedMode;
		await this.host.waitForCandidateCheckWrites();

		let latestRef: string | undefined;
		try {
			const records = (await this.host.visibleRevisions(origin)).filter(
				(item) =>
					this.host.confirmedRevision(item) &&
					("inputs" in item ? item.inputs : [item]).every(
						(input) => this.host.lookup(input.runId).entry.workId === workId,
					),
			);
			const visibleJobs = this.host.visibleJobs();
			const runOrder = new Map(visibleJobs.map((job, idx) => [job.id, idx]));
			latestRef = selectLatestRevisionRef(records, runOrder);
			if (!latestRef && status === "completed") {
				const readyJobs = visibleJobs.filter(
					(job) =>
						admitted(job.entry) &&
						job.entry.workId === workId &&
						this.host.isLatestRunForAgent(job) &&
						Boolean(this.host.savableTree(job, origin)),
				);
				if (readyJobs.length === 1 && readyJobs[0]) {
					const job = readyJobs[0];
					const { agentId } = this.host.requireWorktreeAgent(job);
					const owner = { parentId: this.host.guard.parentId, origin, runId: job.id, agentId };
					const baseDir = this.host.baseDir();
					latestRef = await this.host.withRevisionLeases(
						[job],
						async () => {
							const plan = await prepareRetention(baseDir, owner, () => {});
							if (!plan.saved) await retainPrepared(baseDir, plan, () => {});
							return plan.ref;
						},
						true,
					);
				}
			}
		} catch (error) {
			this.host.warn(error);
		}

		const runsCount = this.host
			.visibleJobs()
			.filter((job) => admitted(job.entry) && job.entry.workId === workId).length;
		const finalSummary =
			summary?.trim() ||
			(latestRef
				? `Detached work ${workId} finished (${runsCount} run(s), latest ${latestRef}).`
				: `Detached work ${workId} finished (${runsCount} run(s)).`);
		return this.detached.finish(id, status, latestRef, finalSummary);
	}

	private async reconcileDetachedRecords(origin: string, client?: RpcClient): Promise<void> {
		const detached = this.detached;
		for (const record of detached.list(origin)) {
			if (record.status !== "running") continue;
			const terminal = await inspectDetachedTerminal(record, client).catch(() => undefined);
			if (terminal?.state !== "finished") continue;
			const runnerDir = sessionDirectory(this.host.rootDir, record.runnerParentId);
			const revisions = await revisionIndex(runnerDir, origin).catch(() => []);
			const latestRef = selectLatestRevisionRef(revisions);
			const finalStatus = terminal.exit_code === 0 ? "completed" : "failed";
			const reason = terminal.reason
				? `Terminal finished (${terminal.reason}, exit ${terminal.exit_code ?? -1}).`
				: undefined;
			detached.finish(record.id, finalStatus, latestRef, reason);
		}
	}

	async manageDetach(
		parsed: DetachedCommand,
		ctx: ExtensionContext,
		launcher?: DetachedCoordinatorLauncher,
		client?: RpcClient,
	): Promise<string> {
		if (ctx.mode !== "tui" || !ctx.isProjectTrusted() || !this.host.guard.ctx.isProjectTrusted()) {
			throw new Error("Manage detached background work only from the trusted project TUI.");
		}
		const origin = realpathSync(this.host.guard.ctx.cwd);
		const parentId = this.host.guard.parentId;
		if (this.host.guard.closing || ctx.sessionManager.getSessionId() !== parentId || realpathSync(ctx.cwd) !== origin) {
			throw new Error("Manage detached background work only from the trusted project TUI.");
		}

		const rpcClient = client ?? this.host.defaultDetachedClient;
		await this.reconcileDetachedRecords(origin, rpcClient);
		const detached = this.detached;
		const grants = this.grants;

		if (parsed.action === "list") {
			const records = detached.list(origin);
			return records.map(formatDetachedRecord).join("\n") || "No detached work for this project.";
		}

		if (parsed.action === "status") {
			const record = detached.find(origin, parsed.selector);
			if (!record) throw new Error(`No detached work matching '${parsed.selector}' for this project.`);
			return formatDetachedRecord(record);
		}

		if (parsed.action === "stop") {
			const record = detached.find(origin, parsed.selector);
			if (!record) throw new Error(`No detached work matching '${parsed.selector}' for this project.`);
			const stopResult = await stopDetachedCoordinator(record, rpcClient).catch(() => ({
				coordinatorStopped: false,
				childrenKilled: 0,
			}));
			grants.revoke(record.runnerParentId, origin, record.workId);
			if (!stopResult.coordinatorStopped) {
				this.host.onChange();
				return `Revoked grant for ${record.id}, but could not confirm coordinator terminal exit (${record.terminalId}). Check the original herdr-core socket before adopting.`;
			}
			const stopped = detached.finish(record.id, "stopped", record.latestRevision, "Stopped by user.") ?? record;
			this.host.onChange();
			return `Stopped detached work ${stopped.id} for ${stopped.workId}.`;
		}

		if (parsed.action === "adopt") {
			if (this.host.guard.planning) throw new Error("Finish planning before adopting detached work.");
			const record = detached.find(origin, parsed.selector);
			if (!record) throw new Error(`No detached work matching '${parsed.selector}' for this project.`);
			if (record.status === "running") {
				throw new Error("Detached work is still running. Wait for completion or run /herald detach stop first.");
			}
			if (record.adoptedBy.includes(parentId)) {
				return `Already adopted ${record.id} into this session. Use /herald work ${record.workId}.`;
			}
			return this.adoptDetached(record, origin);
		}

		if (this.host.guard.planning) throw new Error("Finish planning before starting detached background work.");
		const active = grants.active(parentId, origin, parsed.workId, this.visibleGrantIds());
		if (!active) {
			throw new Error("Issue a bounded grant first with /herald grant <workId> ... before detaching background work.");
		}
		if (
			detached.list(origin).some((candidate) => candidate.workId === parsed.workId && candidate.status === "running")
		) {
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
			throw new Error("Active grant has no remaining allowance. Issue a fresh /herald grant first.");
		}

		if (!ctx.model) throw new Error("Select a model before starting detached background work.");
		const selection: ModelChoice = {
			provider: ctx.model.provider,
			model: ctx.model.id,
			thinking: this.host.pi.getThinkingLevel(),
		};

		const body = [
			`Work: ${parsed.workId}`,
			`Project: ${origin}`,
			`Model: ${selection.provider}/${selection.model} (${selection.thinking})`,
			`Transferred grant: checks ${remainingChecks}, repairs ${remainingRepairs}, reviews ${remainingReviews}${remainingUsd !== undefined ? `, max USD $${remainingUsd}` : ""}`,
			...(active.commands.length ? ["Commands:", ...active.commands.map((cmd) => `$ ${cmd}`)] : ["Commands: none"]),
			`Task: ${parsed.task}`,
			"The interactive grant on this session will be transferred to the detached coordinator. Main stays untouched until you adopt and confirm apply.",
		].join("\n");

		const generation = this.host.guard.branchGeneration;
		const signal = this.host.guard.verificationLifetime.signal;
		const approved = await this.host.confirmWriteback(ctx, "Start detached background work?", body, signal);
		if (!approved) return "Cancelled. No detached work started.";

		const assertAfterConfirm = this.host.guard.createAssertCurrent({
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

		const activeNow = grants.active(parentId, origin, parsed.workId, this.visibleGrantIds());
		if (!activeNow) {
			throw new Error("Active grant is no longer available. Issue a fresh /herald grant first.");
		}
		const remChecks = Math.max(0, activeNow.maxChecks - activeNow.usedChecks);
		const remRepairs = Math.max(0, activeNow.maxRepairs - activeNow.usedRepairs);
		const remReviews = Math.max(0, activeNow.maxReviews - activeNow.usedReviews);
		const remUsd =
			activeNow.maxUsd !== undefined ? Math.max(0, activeNow.maxUsd - this.knownWorkUsd(parsed.workId)) : undefined;
		if ((remChecks === 0 && remRepairs === 0 && remReviews === 0) || (remUsd !== undefined && remUsd <= 0)) {
			throw new Error("Active grant has no remaining allowance. Issue a fresh /herald grant first.");
		}

		const runnerParentId = randomUUID();
		const runnerDir = sessionDirectory(this.host.rootDir, runnerParentId);
		await mkdir(runnerDir, { recursive: true, mode: 0o700 });
		assertAfterConfirm();

		const runnerGrant = grants.transfer(activeNow.id, runnerParentId, remUsd);

		let created: { record: DetachedWorkRecord; token: string };
		try {
			created = detached.create({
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
			grants.revoke(runnerParentId, origin, parsed.workId);
			throw error;
		}

		const launchFn = launcher ?? this.host.defaultDetachedLauncher ?? launchDetachedCoordinator;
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
				extensionPath: this.host.extensionPath,
				configPath: this.host.configPath,
				...(launchClient ? { client: launchClient } : {}),
				signal,
			});
			const updated = detached.attachTerminal(created.record.id, launched) ?? {
				...created.record,
				...launched,
			};
			this.host.onChange();
			return `Started detached work ${updated.id} for ${parsed.workId} in terminal ${updated.terminalId}.`;
		} catch (error) {
			detached.finish(created.record.id, "failed", undefined, errorMessage(error));
			grants.revoke(runnerParentId, origin, parsed.workId);
			throw error;
		}
	}

	private async adoptDetached(record: DetachedWorkRecord, origin: string): Promise<string> {
		await this.host.ensureBaseDirectories();
		const generation = this.host.guard.branchGeneration;
		const assertCurrent = this.host.guard.createAssertCurrent({
			origin,
			generation,
			mismatchMessage: "Detached adoption aborted because session, branch or project changed.",
		});
		assertCurrent();

		const rawRunnerDir = sessionDirectory(this.host.rootDir, record.runnerParentId);
		const runnerDir = await realpath(rawRunnerDir).catch(() => {
			throw new Error(`Detached runner directory not found for ${record.id}.`);
		});

		const manifests = await listSessionBatchManifests(runnerDir, record.runnerParentId);
		const collectedRuns: Array<{ runId: string; entry: BatchEntry; batchOrder: number; runIndex: number }> = [];
		const seenRunIds = new Set<string>();
		for (let b = 0; b < manifests.length; b++) {
			const manifest = manifests[b];
			if (!manifest) continue;
			for (let r = 0; r < manifest.runIds.length; r++) {
				const runId = manifest.runIds[r];
				if (!runId || seenRunIds.has(runId)) continue;
				const entry = await readJson<BatchEntry>(path.join(runnerDir, "runs", runId, "state.json"));
				if (!entry || !validBatchEntry(entry) || entry.runId !== runId || !admitted(entry)) continue;
				if (entry.workId !== record.workId) continue;
				if ((entry.originCwd ?? entry.details?.cwd ?? origin) !== origin) continue;
				seenRunIds.add(runId);
				collectedRuns.push({ runId, entry, batchOrder: b, runIndex: r });
			}
		}

		const runsById = new Map(collectedRuns.map((item) => [item.runId, item]));
		const agentsById = new Map<string, Agent>();
		for (const { entry } of collectedRuns) {
			if (!entry.agentId || agentsById.has(entry.agentId)) continue;
			const sourceAgentDir = path.join(runnerDir, "agents", entry.agentId);
			const agent = await readAgent(sourceAgentDir, entry.agentId, record.runnerParentId).catch(() => undefined);
			if (agent) agentsById.set(entry.agentId, agent);
		}

		const sourceRevisions = await revisionIndex(runnerDir, origin);
		const eligibleRevisions = sourceRevisions.filter((item) =>
			"inputs" in item ? item.inputs.every((input) => runsById.has(input.runId)) : runsById.has(item.runId),
		);
		const orderedRevisions = orderRevisionsTopologically(eligibleRevisions);
		const refMap = new Map<string, string>();
		const parentId = this.host.guard.parentId;
		const baseDir = this.host.baseDir();

		for (const item of orderedRevisions) {
			assertCurrent();
			let sourceOwner: Owner;
			let targetOwner: Owner;
			if ("inputs" in item) {
				const mappedInputs: Array<{ runId: string; ref: string }> = [];
				for (const input of item.inputs) {
					const mappedRef = refMap.get(input.ref);
					if (!mappedRef) break;
					mappedInputs.push({ runId: input.runId, ref: mappedRef });
				}
				if (mappedInputs.length !== item.inputs.length) continue;
				sourceOwner = { parentId: record.runnerParentId, origin, inputs: item.inputs };
				targetOwner = { parentId, origin, inputs: mappedInputs };
			} else if ("parentRef" in item) {
				const mappedParent = refMap.get(item.parentRef);
				const run = runsById.get(item.runId);
				if (!mappedParent || !run?.entry.agentId) continue;
				sourceOwner = {
					parentId: record.runnerParentId,
					origin,
					runId: item.runId,
					agentId: run.entry.agentId,
					parentRef: item.parentRef,
				};
				targetOwner = {
					parentId,
					origin,
					runId: item.runId,
					agentId: run.entry.agentId,
					parentRef: mappedParent,
				};
			} else {
				const run = runsById.get(item.runId);
				if (!run?.entry.agentId) continue;
				sourceOwner = { parentId: record.runnerParentId, origin, runId: item.runId, agentId: run.entry.agentId };
				targetOwner = { parentId, origin, runId: item.runId, agentId: run.entry.agentId };
			}
			const newRef = await adoptRevisionArchive(runnerDir, baseDir, sourceOwner, item.ref, targetOwner, assertCurrent);
			refMap.set(item.ref, newRef);
		}

		const revDepth = new Map<string, number>();
		for (let i = 0; i < orderedRevisions.length; i++) {
			const item = orderedRevisions[i];
			if (item) revDepth.set(item.ref, i + 1);
		}
		const causalRank = (entry: BatchEntry): number => {
			if (!entry.base) return 0;
			const baseRank = revDepth.get(entry.base) ?? 1;
			return entry.purpose === "review" ? 10_000 + baseRank : 100 + baseRank;
		};
		collectedRuns.sort(
			(a, b) =>
				causalRank(a.entry) - causalRank(b.entry) ||
				(a.entry.details?.startedAt ?? 0) - (b.entry.details?.startedAt ?? 0) ||
				(a.entry.details?.finishedAt ?? 0) - (b.entry.details?.finishedAt ?? 0) ||
				a.batchOrder - b.batchOrder ||
				a.runIndex - b.runIndex,
		);

		for (const [agentId, agent] of agentsById) {
			const targetAgentDir = path.join(baseDir, "agents", agentId);
			const targetSessionDir = path.join(targetAgentDir, "session");
			if (!existsSync(path.join(targetAgentDir, "agent.json"))) {
				await mkdir(targetSessionDir, { recursive: true, mode: 0o700 });
				await writeJsonAtomic(path.join(targetAgentDir, "agent.json"), {
					...agent,
					parentId,
				});
				await copyRegularFileIfPresent(
					path.join(runnerDir, "agents", agentId, "session", "head.json"),
					path.join(targetSessionDir, "head.json"),
				);
			}
		}

		const adoptedJobs: Job[] = [];
		for (const { runId, entry } of collectedRuns) {
			assertCurrent();
			const mappedBase = entry.base ? (refMap.get(entry.base) ?? entry.base) : undefined;
			const mappedRevision = entry.revision ? (refMap.get(entry.revision) ?? entry.revision) : undefined;
			const mappedReviewProof = entry.reviewProof
				? { ...entry.reviewProof, ref: refMap.get(entry.reviewProof.ref) ?? entry.reviewProof.ref }
				: undefined;
			let mappedDetails = entry.details ? structuredClone(entry.details) : undefined;
			if (
				mappedDetails?.worktree &&
				mappedDetails.worktree.state !== "applied" &&
				mappedDetails.worktree.state !== "empty"
			) {
				mappedDetails = {
					...mappedDetails,
					worktree: { ...mappedDetails.worktree, state: "discarded" },
				};
			}
			if (
				mappedDetails?.handback?.review?.reviewedRevision &&
				refMap.has(mappedDetails.handback.review.reviewedRevision)
			) {
				mappedDetails = {
					...mappedDetails,
					handback: {
						...mappedDetails.handback,
						review: {
							...mappedDetails.handback.review,
							reviewedRevision: refMap.get(mappedDetails.handback.review.reviewedRevision),
						},
					},
				};
			}
			const adoptedEntry: BatchEntry = {
				...entry,
				...(mappedBase !== undefined ? { base: mappedBase } : {}),
				...(mappedRevision !== undefined ? { revision: mappedRevision } : {}),
				...(mappedReviewProof !== undefined ? { reviewProof: mappedReviewProof } : {}),
				...(mappedDetails !== undefined ? { details: mappedDetails } : {}),
			};

			const srcRunDir = path.join(runnerDir, "runs", runId);
			const targetRunDir = path.join(baseDir, "runs", runId);
			await mkdir(targetRunDir, { recursive: true, mode: 0o700 });
			await writeJsonAtomic(path.join(targetRunDir, "state.json"), adoptedEntry);
			for (const aux of ["result.json", "exit-code", "exit-proof.json", "transcript.json"]) {
				await copyRegularFileIfPresent(path.join(srcRunDir, aux), path.join(targetRunDir, aux));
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
		await writeJsonNew(path.join(baseDir, "batches", `${adoptedBatchId}.json`), {
			id: adoptedBatchId,
			parentId,
			background: true,
			runIds: adoptedJobs.map((job) => job.id),
		});
		assertCurrent();

		const batch: Batch = { id: adoptedBatchId, background: true, jobs: adoptedJobs };
		this.host.pi.appendEntry(BATCH_ENTRY, { id: adoptedBatchId, parentId });
		this.host.registerAdoptedBatch(batch);

		const sourceChecks = await readJson<unknown[]>(path.join(runnerDir, "candidate-checks.json"));
		if (Array.isArray(sourceChecks)) {
			for (const rawCheck of sourceChecks) {
				if (!isPlainRecord(rawCheck) || typeof rawCheck.ref !== "string") continue;
				const mappedRef = refMap.get(rawCheck.ref);
				if (!mappedRef) continue;
				const mappedCheck = { ...rawCheck, ref: mappedRef };
				this.host.pi.appendEntry(CANDIDATE_CHECK, mappedCheck);
				await this.host.recordCandidateCheckDisk(mappedCheck);
			}
		}

		this.detached.markAdopted(record.id, parentId);
		this.host.onChange();

		const adoptedLatest =
			(record.latestRevision ? refMap.get(record.latestRevision) : undefined) ?? [...refMap.values()].at(-1);
		const lines = [
			`Adopted ${record.id} for work ${record.workId}: ${adoptedJobs.length} run(s), ${refMap.size} revision(s).`,
			...(adoptedLatest ? [`Latest revision: ${adoptedLatest}`, `/herald revision preview ${adoptedLatest}`] : []),
			`/herald work ${record.workId}`,
		];
		return lines.join("\n");
	}

	peersReport(workId?: string): string {
		if (workId !== undefined && (!workId || !validWork({ workId }))) {
			throw new Error("Usage: /herald peers [workId]");
		}
		const peers = this.peers;
		const messages = peers.list(workId);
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
				const cursors = peers.cursors(wid);
				const summary = formatPeerSummary(wid, msgs, cursors);
				const lines = msgs.map(formatPeerMessageLine);
				return `${summary}\n${lines.join("\n")}`;
			})
			.join("\n\n");
	}

	peerSummaryForWork(workId: string): string | undefined {
		const peers = this.peers;
		const messages = peers.list(workId);
		if (messages.length === 0) return undefined;
		return formatPeerSummary(workId, messages, peers.cursors(workId));
	}

	schedulePeerPumpThrottled(workId: string): void {
		const peers = this.peers;
		if (this.host.guard.closing || !peers.hasDatabase()) return;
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
			if (peers.readyTargets(workId).length > 0) this.schedulePeerPump(workId);
			return;
		}
		if (this.midRunPeerTimers.has(workId)) return;
		const timer = setTimeout(() => {
			this.midRunPeerTimers.delete(workId);
			this.midRunPeerPumpAt.set(workId, Date.now());
			const currentPeers = this.peers;
			if (!this.host.guard.closing && currentPeers.hasDatabase() && currentPeers.readyTargets(workId).length > 0) {
				this.schedulePeerPump(workId);
			}
		}, 200 - elapsed);
		timer.unref?.();
		this.midRunPeerTimers.set(workId, timer);
	}

	schedulePeerPump(workId?: string): Promise<void> {
		this.peerPumpDepth++;
		const next = this.peerPump
			.catch(() => {})
			.then(() => this.pumpPeerContinuations(workId))
			.catch((err) => this.host.warn(err))
			.finally(() => {
				this.peerPumpDepth--;
				this.host.notifyWaiters();
			});
		this.peerPump = next;
		this.host.trackExecution(next);
		return next;
	}

	private async retainJobRevisionForPeer(job: Job, origin: string): Promise<string | undefined> {
		if (job.entry.revision && REVISION_REF.test(job.entry.revision)) return job.entry.revision;
		if (!this.host.savableTree(job, origin)) return undefined;
		const { agentId } = this.host.requireWorktreeAgent(job);
		const generation = this.host.guard.branchGeneration;
		const assertCurrent = this.host.guard.createAssertCurrent({
			origin,
			generation,
			mismatchMessage: "Peer revision capture aborted because session or branch changed.",
		});
		const baseDir = this.host.baseDir();
		return this.host.withRevisionLeases(
			[job],
			async () => {
				const owner = { parentId: this.host.guard.parentId, origin, runId: job.id, agentId };
				const plan = await prepareRetention(baseDir, owner, assertCurrent);
				if (!plan.saved) await retainPrepared(baseDir, plan, assertCurrent);
				return plan.ref;
			},
			true,
		);
	}

	async settlePeerAttachments(job: Job): Promise<void> {
		const peers = this.peers;
		if (!peers.hasPendingAttachmentsForRun(job.id)) return;
		let ref: string | undefined;
		if (
			!this.host.guard.closing &&
			this.host.guard.ctx.isProjectTrusted() &&
			job.entry.status === "completed" &&
			entryOutcome(job.entry) === "done"
		) {
			const origin = realpathSync(this.host.guard.ctx.cwd);
			ref = await this.retainJobRevisionForPeer(job, origin).catch((error) => {
				this.host.warn(error);
				return undefined;
			});
		}
		peers.resolveRunAttachments(job.id, ref);
	}

	private async peerMergeRevisions(
		refs: readonly string[],
		origin: string,
		preferredFallback?: string,
	): Promise<{ ref: string; merged: boolean; conflictPaths?: string[] }> {
		const unique = [...new Set(refs)];
		if (unique.length === 1 && unique[0]) return { ref: unique[0], merged: true };
		const generation = this.host.guard.branchGeneration;
		const assertCurrent = this.host.guard.createAssertCurrent({
			origin,
			generation,
			mismatchMessage: "Peer revision merge aborted because session or branch changed.",
		});
		const records = await this.host.visibleRevisions(origin);
		assertCurrent();
		const ancestorMap = new Map(unique.map((ref) => [ref, revisionAncestors(records, ref)]));
		const minimal = unique.filter((ref) => !unique.some((other) => other !== ref && ancestorMap.get(other)?.has(ref)));
		const firstMinimal = minimal[0];
		if (!firstMinimal) throw new Error("Expected at least one peer revision.");
		if (minimal.length === 1) return { ref: firstMinimal, merged: true };
		const fallbackRef = preferredFallback ?? firstMinimal;

		const sources: RevisionSource[] = [];
		const leaseJobs = new Map<string, Job>();
		for (const ref of minimal) {
			const item = findRevision(records, ref);
			this.host.requireConfirmedRevision(item);
			const owner = this.host.revisionOwner(item, origin);
			const runId = "inputs" in item ? item.inputs[0]?.runId : item.runId;
			if (!runId) throw new Error("Missing revision source run.");
			sources.push({ owner, runId, ref });
			for (const input of "inputs" in item ? item.inputs : [item]) {
				const job = this.host.lookup(input.runId);
				leaseJobs.set(job.id, job);
			}
		}

		try {
			const composed = await this.host.withRevisionLeases([...leaseJobs.values()], () =>
				composeRevisionSources(this.host.baseDir(), sources, assertCurrent),
			);
			if (composed.kind === "composed") return { ref: composed.item.ref, merged: true };
			if (composed.kind === "conflict") {
				return { ref: fallbackRef, merged: false, conflictPaths: composed.paths };
			}
			return { ref: fallbackRef, merged: false };
		} catch (error) {
			if (errorMessage(error) === "Revisions must have the same captured Git base.") {
				return { ref: fallbackRef, merged: false };
			}
			throw error;
		}
	}

	private async pumpPeerContinuations(filterWorkId?: string): Promise<void> {
		if (this.host.guard.closing || this.host.guard.planning || !this.host.guard.ctx.isProjectTrusted()) return;
		const origin = realpathSync(this.host.guard.ctx.cwd);
		const generation = this.host.guard.branchGeneration;
		const peers = this.peers;
		const targets = peers.readyTargets(filterWorkId);

		for (const { workId, toName, continuations } of targets) {
			if (this.host.guard.closing || this.host.guard.planning || generation !== this.host.guard.branchGeneration) break;
			if (continuations >= MAX_PEER_CONTINUATIONS) continue;

			const matching = this.host
				.visibleJobs()
				.filter((job) => admitted(job.entry) && job.entry.workId === workId && job.entry.name === toName);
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
			if (activeGrant?.maxUsd !== undefined && this.knownWorkUsd(workId) >= activeGrant.maxUsd) {
				continue;
			}

			const claimId = `pending:${randomUUID()}`;
			const claimed = peers.claimForContinuation(workId, toName, claimId);
			if (claimed.length === 0) continue;

			const revisionRefs = [
				...new Set(claimed.map((msg) => msg.revisionRef).filter((ref): ref is string => Boolean(ref))),
			];
			const isReadOnly = targetJob.entry.scope?.access === "read";
			const targetPeers = targetJob.entry.peers?.length ? targetJob.entry.peers : undefined;
			const targetChecks = !isReadOnly && targetJob.entry.checks?.length ? targetJob.entry.checks : undefined;

			let batch: BatchDetails;
			try {
				if (revisionRefs.length === 0 && !targetJob.entry.base && this.host.canResumeJob(targetJob)) {
					batch = await this.host.startBatch(
						[
							{
								resume: targetJob.id,
								workId,
								...(targetPeers ? { peers: targetPeers } : {}),
								...(targetChecks ? { checks: targetChecks } : {}),
								task: formatPeerMessagesForPrompt(workId, claimed),
							},
						],
						true,
						this.host.guard.ctx,
						this.host.guard.verificationLifetime.signal,
						undefined,
						undefined,
						true,
					);
				} else {
					let nextBase: string | undefined;
					let mergedRevision = false;
					let conflictPaths: string[] | undefined;
					if (revisionRefs.length > 0 || targetJob.entry.base) {
						if (isReadOnly) {
							const refs = revisionRefs.length > 0 ? revisionRefs : [targetJob.entry.base as string];
							const merged = await this.peerMergeRevisions(refs, origin);
							nextBase = merged.ref;
							mergedRevision = revisionRefs.length > 0 && merged.merged;
							conflictPaths = merged.conflictPaths;
						} else {
							const targetRef =
								targetJob.entry.revision ??
								targetJob.entry.base ??
								(await this.retainJobRevisionForPeer(targetJob, origin));
							const combined = [...new Set([...revisionRefs, ...(targetRef ? [targetRef] : [])])];
							if (combined.length > 0) {
								const merged = await this.peerMergeRevisions(combined, origin, targetRef);
								nextBase = merged.ref;
								mergedRevision = revisionRefs.length > 0 && merged.merged;
								conflictPaths = merged.conflictPaths;
							}
						}
					}

					const basePrompt = formatPeerMessagesForPrompt(workId, claimed, mergedRevision ? nextBase : undefined);
					const conflictNote = conflictPaths?.length
						? `\n\nAutomatic 3-way merge reported conflicts on: ${conflictPaths.join(", ")}. Starting from ${nextBase}; inspect the peer messages above and reconcile those paths.`
						: "";
					const request: TaskRequest = {
						name: toName,
						workId,
						...(nextBase ? { base: nextBase } : {}),
						...(targetJob.entry.profile ? { profile: targetJob.entry.profile } : {}),
						...(targetJob.entry.plan
							? { model: `${targetJob.entry.plan.provider}/${targetJob.entry.plan.model}` }
							: {}),
						...(targetJob.entry.plan?.thinking ? { thinking: targetJob.entry.plan.thinking } : {}),
						...(targetJob.entry.scope ? { scope: cloneScope(targetJob.entry.scope) } : {}),
						...(targetChecks ? { checks: targetChecks } : {}),
						...(targetPeers ? { peers: targetPeers } : {}),
						task: `${basePrompt}${conflictNote}`,
					};
					batch = await this.host.startBatch(
						[request],
						true,
						this.host.guard.ctx,
						this.host.guard.verificationLifetime.signal,
						undefined,
						undefined,
						true,
					);
				}
			} catch (error) {
				peers.releaseContinuationClaim(workId, toName, claimId);
				this.host.warn(error);
				continue;
			}

			const launched = batch.tasks[0];
			if (!launched?.runId || launched.failureKind === "rejected") {
				peers.releaseContinuationClaim(workId, toName, claimId);
				if (launched?.error) this.host.warn(launched.error);
				continue;
			}
			peers.finalizeContinuationClaim(claimId, launched.runId);
		}
	}
}
