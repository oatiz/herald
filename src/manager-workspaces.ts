import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { checkpoint } from "./checkpoint.ts";
import { type EmacsExecRunner, openDiffInEmacs } from "./emacs.ts";
import { errorMessage, readJson } from "./io.ts";
import {
	type Batch,
	DEFAULT_RETAINED_FINISHED_TERMINALS,
	type DetachedModeContext,
	type Job,
	persistRunState,
	type TaskRequest,
} from "./manager-types.ts";
import { requestSteer } from "./steering.ts";
import {
	acquireLease,
	branchBatchIds,
	exited,
	handoffExited,
	leasedRuns,
	releaseCoreTerminal,
	restoreBatch,
	sendCoreTerminalInput,
	sessionDirectory,
} from "./storage.ts";
import { entryOutcome, type WorkspaceLifecycleState } from "./types.ts";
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
import { operationId, type WriteJournal, type WriteRequest } from "./writeback-store.ts";

export interface WorkspaceHost {
	baseDir(): string;
	parentId(): string;
	isClosing(): boolean;
	detachedMode(): DetachedModeContext | undefined;
	jobsByRunId(): ReadonlyMap<string, Job>;
	visibleJobs(): readonly Job[];
	visibleByRunId(): ReadonlyMap<string, Job>;
	visibleByAgentId(): ReadonlyMap<string, Job>;
	releasedTerminals(): Set<string>;
	journal(): WriteJournal;
	hasWriteMarkers(): boolean;
	worktreeConfig(): Parameters<typeof discoverWorkspaceTargets>[1];
	canResumeJob(job: Job): boolean;
	dispatchResume(
		request: TaskRequest,
		ctx: ExtensionContext,
	): Promise<{ error?: string; name?: string; runId?: string } | undefined>;
	onChange(): void;
	warn(error: unknown): void;
}

export class WorkspaceService {
	private readonly sharedDirLeases = new Map<
		string,
		{ count: number; release: Awaited<ReturnType<typeof acquireLease>> }
	>();
	private readonly pendingSharedAcquires = new Map<string, Promise<void>>();

	constructor(private readonly host: WorkspaceHost) {}
	static sessionDir(root: string, parentId: string): string {
		return sessionDirectory(root, parentId);
	}

	loadLeasedRuns() {
		return leasedRuns(this.host.baseDir());
	}

	branchBatchIds(ctx: ExtensionContext): string[] {
		return branchBatchIds(ctx, this.host.parentId());
	}

	restoreBatch(batchId: string): Promise<Batch> {
		return restoreBatch(this.host.baseDir(), this.host.parentId(), batchId, (msg) => this.host.warn(msg));
	}

	createSnapshotCache(): BaseSnapshotCache {
		return createBaseSnapshotCache();
	}

	releaseUnusedSnapshots(cache: BaseSnapshotCache): Promise<void> {
		return releaseUnusedBaseSnapshots(cache);
	}

	async discoverAndValidateTargets(
		originCwd: string,
		scopePaths: string[] | undefined,
		signal?: AbortSignal,
	): Promise<DiscoveredWorkspaceTargets> {
		const cfg = this.host.worktreeConfig();
		const targets = await discoverWorkspaceTargets(originCwd, cfg, scopePaths);
		await validateWorkspacePreflight(targets, cfg, signal);
		return targets;
	}

	primeSnapshots(
		targets: DiscoveredWorkspaceTargets,
		cache: BaseSnapshotCache,
		signal?: AbortSignal,
	): Promise<string[]> {
		return primeWorkspaceSnapshots(targets, this.host.worktreeConfig(), cache, signal);
	}

	prepareWorkspace(params: {
		seed?: Parameters<typeof prepareAgentWorkspace>[0]["seed"];
		agentId: string;
		agentDir: string;
		runDir: string;
		cwd: string;
		scopePaths?: string[];
		baseSnapshotCache?: BaseSnapshotCache;
		signal?: AbortSignal;
	}) {
		return prepareAgentWorkspace({
			...params,
			baseDir: this.host.baseDir(),
			config: this.host.worktreeConfig(),
		});
	}

	markWorkspaceActive(agentDir: string) {
		return markAgentWorkspaceActive(agentDir);
	}

	readWorkspace(agentDir: string) {
		return readWorkspaceRecord(agentDir);
	}

	settleWorkspace(agentDir: string, runDir: string, runId: string) {
		return settleAgentWorkspace(agentDir, runDir, { runId });
	}

	async steer(job: Job, message: string, signal?: AbortSignal): Promise<string> {
		if (job.entry.approvedRepair) {
			return "Undelivered: approved repair instructions are fixed. Stop the worker to change the plan.";
		}
		if (job.entry.status !== "running") {
			return `Undelivered: agent is ${job.entry.status}. Use resume after it stops.`;
		}
		const { id, state, reason } = await requestSteer(job.dir, message, signal);
		return reason ? `Steer ${id} ${state}: ${reason}` : `Steer ${id} ${state}.`;
	}

	async resolveJobInput(
		job: Job,
		response: string,
		ctx: ExtensionContext,
		options?: { reject?: boolean; client?: Parameters<typeof sendCoreTerminalInput>[2] },
	): Promise<{ message: string; resumedJob?: Job }> {
		if (job.entry.approvedRepair) {
			throw new Error("Approved repair instructions are fixed. Stop the worker to change the plan.");
		}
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

		if (!this.host.canResumeJob(job)) {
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

		const launched = await this.host.dispatchResume({ resume: job.id, task }, ctx);
		if (launched?.error) throw new Error(launched.error);
		const resumedJob = launched?.runId ? this.host.visibleByRunId().get(launched.runId) : undefined;
		return {
			message: options?.reject
				? `Sent changes requested to ${launched?.name ?? label} (resumed in background).`
				: `Replied to ${launched?.name ?? label} (resumed in background).`,
			resumedJob,
		};
	}

	isLatestRunForAgent(job: Job): boolean {
		return job.entry.agentId ? this.host.visibleByAgentId().get(job.entry.agentId) === job : true;
	}

	requireWorktreeAgent(job: Job): { agentId: string; agentDir: string; sessionDir: string } {
		if (job.entry.base) {
			throw new Error("Revision workers do not produce applicable patches. Use /herald revision list.");
		}
		const agentId = job.entry.agentId;
		if (!agentId || job.entry.workspaceMode !== "worktree") {
			throw new Error(`Agent '${job.entry.name ?? job.id}' does not use an isolated worktree.`);
		}
		const agentDir = path.join(this.host.baseDir(), "agents", agentId);
		return { agentId, agentDir, sessionDir: path.join(agentDir, "session") };
	}

	async assertRunHead(job: Job, sessionDir: string): Promise<void> {
		const head = await readJson<{ runId: string }>(path.join(sessionDir, "head.json"));
		if (head?.runId !== job.id || this.host.visibleByRunId().get(job.id) !== job || this.host.isClosing()) {
			throw new Error("Child session changed. Select the latest run on its owning branch.");
		}
	}

	async assertHandoffExited(job: Job): Promise<void> {
		if (!(await handoffExited(job.dir))) {
			throw new Error(
				`Handoff terminal exit unconfirmed for ${job.entry.name ?? job.id}. Exit the detached terminal and retry with Core connected.`,
			);
		}
	}

	async assertAgentIdleForWorkspaceOp(agentId: string): Promise<void> {
		for (const candidate of this.host.jobsByRunId().values()) {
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

	async updateAgentWorktreeState(agentId: string, state: WorkspaceLifecycleState): Promise<void> {
		const writes: Array<Promise<void>> = [];
		for (const candidate of this.host.jobsByRunId().values()) {
			if (candidate.entry.agentId !== agentId || !candidate.entry.details?.worktree) continue;
			candidate.entry = {
				...candidate.entry,
				details: {
					...candidate.entry.details,
					worktree: { ...candidate.entry.details.worktree, state },
				},
			};
			writes.push(persistRunState(candidate).catch((err) => this.host.warn(err)));
		}
		await Promise.all(writes);
	}

	savableTree(job: Job, origin: string) {
		const tree = job.entry.details?.worktree;
		if (
			job.ready &&
			entryOutcome(job.entry) === "done" &&
			!job.entry.handoff &&
			tree?.state === "ready" &&
			(tree.backend === "git" || (tree.backend === "jj" && existsSync(path.join(origin, ".git")))) &&
			tree.kind === "single-repo" &&
			job.entry.originCwd === origin
		) {
			return tree;
		}
		return undefined;
	}

	siblingReadyWorktrees(job: Job): Job[] {
		const { candidateGroupId, agentId } = job.entry;
		const state = job.entry.details?.worktree?.state;
		if (!candidateGroupId || !agentId || !job.ready || !this.isLatestRunForAgent(job)) return [];
		if (state !== "ready" && state !== "applied") return [];
		const siblings: Job[] = [];
		for (const other of this.host.visibleByAgentId().values()) {
			if (other.entry.agentId === agentId || other.entry.candidateGroupId !== candidateGroupId) continue;
			if (!other.ready || other.entry.details?.worktree?.state !== "ready") continue;
			siblings.push(other);
		}
		return siblings;
	}

	async isCurrentCandidate(job: Job): Promise<boolean> {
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

	private async acquireSharedDirLease(dir: string): Promise<() => Promise<void>> {
		while (this.pendingSharedAcquires.has(dir)) {
			await this.pendingSharedAcquires.get(dir);
		}
		const existing = this.sharedDirLeases.get(dir);
		if (existing) {
			existing.count++;
		} else {
			let done!: () => void;
			const gate = new Promise<void>((resolve) => {
				done = resolve;
			});
			this.pendingSharedAcquires.set(dir, gate);
			try {
				const release = await acquireLease(dir, dir);
				this.sharedDirLeases.set(dir, { count: 1, release });
			} finally {
				if (this.pendingSharedAcquires.get(dir) === gate) this.pendingSharedAcquires.delete(dir);
				done();
			}
		}
		let released = false;
		return async () => {
			if (released) return;
			released = true;
			await this.releaseSharedDirLease(dir);
		};
	}

	private async releaseSharedDirLease(dir: string): Promise<void> {
		while (this.pendingSharedAcquires.has(dir)) {
			await this.pendingSharedAcquires.get(dir);
		}
		const existing = this.sharedDirLeases.get(dir);
		if (!existing) return;
		if (existing.count > 1) {
			existing.count--;
			return;
		}
		let done!: () => void;
		const gate = new Promise<void>((resolve) => {
			done = resolve;
		});
		this.pendingSharedAcquires.set(dir, gate);
		this.sharedDirLeases.delete(dir);
		try {
			await existing.release(false);
		} finally {
			if (this.pendingSharedAcquires.get(dir) === gate) this.pendingSharedAcquires.delete(dir);
			done();
		}
	}

	async withSharedRevisionReadLeases<T>(sourceJobs: Job[], ownJob: Job, use: () => Promise<T>): Promise<T> {
		const releases: Array<() => Promise<void>> = [];
		try {
			const uniqueSources = new Map<string, Job>();
			for (const source of sourceJobs) {
				if (source.dir !== ownJob.dir) uniqueSources.set(source.dir, source);
			}
			const targets: Array<{ id: string; dir: string; shared: boolean }> = [
				...[...uniqueSources.values()].map((job) => ({ id: job.id, dir: job.dir, shared: true })),
				{ id: ownJob.id, dir: ownJob.dir, shared: false },
			].toSorted((a, b) => a.id.localeCompare(b.id));
			for (const target of targets) {
				if (target.shared) {
					releases.push(await this.acquireSharedDirLease(target.dir));
				} else {
					if (this.sharedDirLeases.has(target.dir) || this.pendingSharedAcquires.has(target.dir)) {
						throw new Error(
							`Previous worker may still be running. Inspect ${path.join(target.dir, ".running")} before resuming.`,
						);
					}
					const release = await acquireLease(target.dir, target.dir);
					releases.push(() => release(false));
				}
			}
			return await use();
		} finally {
			for (const release of releases.reverse()) {
				await release().catch((err) => this.host.warn(err));
			}
		}
	}

	async withRevisionLeases<T>(jobs: Job[], use: () => Promise<T>, lockTrees = false): Promise<T> {
		const releases: Array<Awaited<ReturnType<typeof acquireLease>>> = [];
		try {
			const ordered = jobs.toSorted((a, b) => a.id.localeCompare(b.id));
			for (const job of ordered) {
				if (this.sharedDirLeases.has(job.dir) || this.pendingSharedAcquires.has(job.dir)) {
					throw new Error(
						`Previous worker may still be running. Inspect ${path.join(job.dir, ".running")} before resuming.`,
					);
				}
				releases.push(await acquireLease(job.dir, job.dir));
			}
			if (lockTrees) {
				for (const job of ordered) {
					const { agentId, sessionDir } = this.requireWorktreeAgent(job);
					await this.assertAgentIdleForWorkspaceOp(agentId);
					releases.push(await acquireLease(sessionDir, job.dir));
					await this.assertRunHead(job, sessionDir);
				}
			}
			return await use();
		} finally {
			for (const release of releases.reverse()) {
				await release(false).catch((err) => this.host.warn(err));
			}
		}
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
				this.host.onChange();
			}
			return message;
		} finally {
			await release(false).catch((err) => this.host.warn(err));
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
		if (this.host.detachedMode()) {
			throw new Error(
				"Detached background runs cannot preview or apply to Main; use /herald detach adopt in an interactive TUI.",
			);
		}
		if (options?.discardOthers && (options.paths || options.hunks || options.dryRun)) {
			throw new Error("Only a full apply can discard alternatives.");
		}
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
					this.host.onChange();
				}
			}
			if (job.entry.details?.worktree?.state === "empty") {
				return "No changes to apply. The empty workspace was removed.";
			}
			let manual: WriteRequest | undefined;
			const journal = this.host.journal();
			const report = await applyAgentWorkspace(agentDir, {
				...options,
				beforeWrite: (origin, files) => {
					const op = journal.start(
						{
							kind: "manual",
							id: operationId(),
							parent: this.host.parentId(),
							origin,
							runIds: [job.id],
							...(job.entry.workId && { workId: job.entry.workId }),
							selection: Boolean(options?.paths),
							paths: files.map((file) => file.path),
							...(options?.hunks && { hunks: options.hunks }),
						},
						this.host.hasWriteMarkers(),
					);
					manual = op.request;
				},
			}).catch((error) => {
				if (manual) journal.finish(manual, "uncertain", errorMessage(error));
				throw error;
			});
			if (manual) journal.finish(manual, "applied");
			if (options?.dryRun) {
				return [`Preview only: ${report.changedFiles.length} changed files. No changes applied.`, report.previewDiff]
					.filter(Boolean)
					.join("\n");
			}
			if (options?.paths) {
				return `Applied selection from ${job.entry.name ?? job.id}. Original patch retained for further picks. Check the resulting diff before discarding it.`;
			}
			await this.updateAgentWorktreeState(agentId, report.state);
			this.host.onChange();
			if (!options?.keepWorkspace) {
				this.releaseAgentFinishedTerminals(agentId);
			}
			summary = `Applied ${report.changedFiles.length} file(s) (+${report.additions} -${report.deletions}) from ${job.entry.name ?? agentId}.`;
		} finally {
			await release(false).catch((err) => this.host.warn(err));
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
			this.host.onChange();
			this.releaseAgentFinishedTerminals(agentId);
			return true;
		} finally {
			await release(false).catch((err) => this.host.warn(err));
		}
	}

	async discardReadySiblings(job: Job): Promise<string[]> {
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
		const eligible = this.host
			.visibleJobs()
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

		const releasedSet = this.host.releasedTerminals();
		let removed = 0;
		let alreadyRemoved = 0;
		let skipped = 0;
		for (const job of targets) {
			const outcome = await releaseCoreTerminal(job.dir, { force: options.force }, client).catch(
				() => "skipped" as const,
			);
			if (outcome === "removed") {
				removed++;
				releasedSet.add(job.id);
			} else if (outcome === "already-removed") {
				alreadyRemoved++;
				releasedSet.add(job.id);
			} else {
				skipped++;
			}
		}
		return `Terminal cleanup: removed ${removed}, already removed ${alreadyRemoved}, skipped ${skipped}.`;
	}

	releaseAgentFinishedTerminals(agentId: string): void {
		const releasedSet = this.host.releasedTerminals();
		for (const candidate of this.host.jobsByRunId().values()) {
			if (candidate.entry.agentId !== agentId || !candidate.ready || candidate.entry.handoff) continue;
			if (releasedSet.has(candidate.id)) continue;
			releasedSet.add(candidate.id);
			void releaseCoreTerminal(candidate.dir)
				.then((result) => {
					if (result === "skipped") releasedSet.delete(candidate.id);
				})
				.catch(() => {
					releasedSet.delete(candidate.id);
				});
		}
	}

	pruneRetainedTerminals(): void {
		const releasedSet = this.host.releasedTerminals();
		const settled = [...this.host.jobsByRunId().values()]
			.filter(
				(job) =>
					job.ready &&
					job.entry.status === "completed" &&
					!job.entry.handoff &&
					job.entry.details?.worktree?.state !== "ready",
			)
			.sort((a, b) => (b.entry.details?.finishedAt ?? 0) - (a.entry.details?.finishedAt ?? 0));

		for (const oldJob of settled.slice(DEFAULT_RETAINED_FINISHED_TERMINALS)) {
			if (releasedSet.has(oldJob.id)) continue;
			releasedSet.add(oldJob.id);
			void releaseCoreTerminal(oldJob.dir)
				.then((result) => {
					if (result === "skipped") releasedSet.delete(oldJob.id);
				})
				.catch(() => {
					releasedSet.delete(oldJob.id);
				});
		}
	}
}
