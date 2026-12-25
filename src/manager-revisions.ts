import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { errorMessage, readJson, writeJsonAtomic } from "./io.ts";
import { prepareJointCandidate } from "./joint.ts";
import type { DetachedModeContext, Job, RevisionBase, TaskRequest } from "./manager-types.ts";
import {
	claimRepair,
	originalPaths,
	type RepairAuthorization,
	type RepairOptions,
	repairPrompt,
	repairSpent,
	repairTask,
} from "./repair.ts";
import {
	composeRevisions,
	diffRevisionStep,
	findRevision,
	inspectCandidate,
	NO_REVISION,
	type Owner,
	type RevisionConfirm,
	type RevisionEntry,
	type RevisionRequest,
	repairFiles,
	retainRevision,
	revisionIndex,
	useRevision,
	withCandidate,
} from "./revision.ts";
import type { SessionEpochGuard } from "./session-guard.ts";
import type { WorkStrategy } from "./strategy.ts";
import { admitted, type BatchDetails, entryOutcome, type WorkspaceReport } from "./types.ts";
import {
	CANDIDATE_CHECK,
	type CandidatePlan,
	type CheckExecutor,
	candidateEvidence,
	declaredCommands,
	planChecks,
	VERIFY_ENTRY,
	type VerificationPlan,
	verificationHistory,
	verifyIntegration,
} from "./verification.ts";
import {
	type Integration,
	integrationDecision,
	type JointPlan,
	revisionReviewEvidence,
	workReport,
	workSummary,
} from "./work.ts";
import { currentReceipt, receipt } from "./writeback.ts";
import type { Operation } from "./writeback-store.ts";

export interface RevisionHost {
	readonly pi: ExtensionAPI;
	readonly guard: SessionEpochGuard;
	baseDir(): string;
	detachedMode(): DetachedModeContext | undefined;
	visibleJobs(): readonly Job[];
	visibleByRunId(): ReadonlyMap<string, Job>;
	lookup(key: string): Job;
	isLatestRunForAgent(job: Job): boolean;
	requireWorktreeAgent(job: Job): { agentId: string; agentDir: string; sessionDir: string };
	savableTree(job: Job, origin: string): WorkspaceReport | undefined;
	withRevisionLeases<T>(jobs: Job[], use: () => Promise<T>, lockTrees?: boolean): Promise<T>;
	visibleWrites(origin: string): Operation[];
	allJournalWrites(): Operation[];
	writeEvidence(item: RevisionEntry, review: boolean, expected: string): { evidence: string; summary: string };
	savedHead(): { file: string; offset: number; identity: string };
	scheduleMainVerify<T>(cwd: string, signal: AbortSignal, use: () => Promise<T>): Promise<T>;
	workStrategy(): WorkStrategy | undefined;
	activeGrantSummary(origin: string, workId: string): string | undefined;
	peerSummary(workId: string): string | undefined;
	consumeGrantCheck(origin: string, workId: string, commands: readonly string[]): boolean;
	confirmWriteback(
		ctx: ExtensionContext,
		title: string,
		body: string,
		signal: AbortSignal,
		mode?: "joint" | "repair",
	): Promise<boolean>;
	startBatch(
		requests: TaskRequest[],
		background: boolean,
		ctx: ExtensionContext,
		signal?: AbortSignal,
		onUpdate?: (details: BatchDetails) => void,
		repair?: RepairAuthorization,
		peerAuthorized?: boolean,
	): Promise<BatchDetails>;
	activeExecutions(): Set<Promise<unknown>>;
	onChange(): void;
}

export class RevisionService {
	private candidateCheckDiskWrite: Promise<void> = Promise.resolve();

	constructor(private readonly host: RevisionHost) {}
	declaredCommands(entries: ReadonlyArray<{ checks?: string[] }>): string[] {
		return declaredCommands(entries);
	}

	latestWorkId(): string | undefined {
		return this.host.visibleJobs().findLast(({ entry }) => entry.workId && admitted(entry))?.entry.workId;
	}

	async work(workId?: string): Promise<string> {
		const entries = this.host.visibleJobs().map((job) => job.entry);
		if (!workId || !entries.some((entry) => admitted(entry) && entry.workId === workId)) {
			return workSummary(entries, workId);
		}
		const generation = this.host.guard.branchGeneration;
		const assessment = await this.inspectWork(workId);
		if (this.host.guard.closing || generation !== this.host.guard.branchGeneration) {
			throw new Error("Branch changed during work inspection.");
		}
		return workSummary(
			this.host.visibleJobs().map((job) => job.entry),
			workId,
			assessment,
		);
	}

	async inspectWork(workId = this.latestWorkId(), paths?: string[]): Promise<string> {
		if (paths || !workId) return this.verify(this.verificationPlan(workId, paths));
		return (await this.workDetail(workId)).text;
	}

	async workDetail(workId: string) {
		let plan: VerificationPlan;
		try {
			plan = this.verificationPlan(workId);
		} catch (error) {
			return this.assessment(workId, { state: "unavailable", text: `Integration unavailable: ${errorMessage(error)}` });
		}
		const signal = this.host.guard.verificationLifetime.signal;
		const result = await this.checkMain(plan, signal);
		signal.throwIfAborted();
		return this.assessment(workId, result);
	}

	async report(workId: string, save = false): Promise<string> {
		const generation = this.host.guard.branchGeneration;
		const integration = await this.inspectWork(workId);
		if (this.host.guard.closing || generation !== this.host.guard.branchGeneration) {
			throw new Error("Branch changed during export.");
		}
		const markdown = workReport(
			this.host.visibleJobs().map((job) => job.entry),
			workId,
			integration,
		);
		if (!save) return markdown;
		const dir = path.join(this.host.baseDir(), "reports");
		await mkdir(dir, { recursive: true, mode: 0o700 });
		const file = path.join(dir, `${workId}-${randomUUID()}.md`);
		await writeFile(file, markdown, { flag: "wx", mode: 0o600 });
		return file;
	}

	verificationPlan(workId = this.latestWorkId(), paths?: string[]): VerificationPlan {
		const origin = realpathSync(this.host.guard.ctx.cwd);
		const writes =
			workId && this.host.guard.ctx.isProjectTrusted()
				? this.host.visibleWrites(origin).filter((o) => o.request.workId === workId)
				: [];
		if (writes.some((o) => o.phase === "uncertain" || o.phase === "armed")) {
			throw new Error("Reconcile the write-back before integration verification.");
		}
		const applied = writes.find((o) => o.request.kind === "revision" && o.phase === "applied")?.request;
		return planChecks(
			this.host.visibleJobs().map((job) => job.entry),
			origin,
			workId,
			paths,
			applied?.kind === "revision" ? applied : undefined,
		);
	}

	private async checkMain(plan: VerificationPlan, signal: AbortSignal, execute?: CheckExecutor) {
		const assertCurrent = this.host.guard.createAssertCurrent({
			signal,
			requireTrusted: Boolean(execute),
			mismatchMessage: "Verification requires an open, trusted project.",
			extraCheck: () => {
				if (JSON.stringify(plan) !== JSON.stringify(this.verificationPlan(plan.workId, plan.paths))) {
					throw new Error("Work changed. Inspect the new verification plan.");
				}
			},
		});
		assertCurrent();
		const history = () => {
			const records = this.host.guard.ctx.sessionManager
				.getBranch()
				.toReversed()
				.flatMap((entry) => (entry.type === "custom" && entry.customType === VERIFY_ENTRY ? [entry.data] : []));
			return verificationHistory(plan, records);
		};
		const result = await verifyIntegration(plan, history, signal, execute);
		assertCurrent();
		if (execute && result.record) this.host.pi.appendEntry(VERIFY_ENTRY, result.record);
		return result;
	}

	async verify(plan: VerificationPlan, execute?: CheckExecutor): Promise<string> {
		const signal = this.host.guard.verificationLifetime.signal;
		const check = async () => {
			const result = await this.checkMain(plan, signal, execute);
			signal.throwIfAborted();
			if (plan.paths) return result.text;
			return (await this.assessment(plan.workId, result)).text;
		};
		if (!execute) return check();
		const pending = this.host.scheduleMainVerify(plan.cwd, signal, check);
		const executions = this.host.activeExecutions();
		executions.add(pending);
		try {
			return await pending;
		} finally {
			executions.delete(pending);
		}
	}

	waitForCandidateCheckWrites(): Promise<void> {
		return this.candidateCheckDiskWrite.catch(() => {});
	}

	recordCandidateCheckDisk(entry: unknown): Promise<void> {
		const next = this.candidateCheckDiskWrite
			.catch(() => {})
			.then(async () => {
				const baseDir = this.host.baseDir();
				await mkdir(baseDir, { recursive: true, mode: 0o700 });
				const file = path.join(baseDir, "candidate-checks.json");
				const existing = (await readJson<unknown[]>(file)) ?? [];
				const list = Array.isArray(existing) ? existing : [];
				list.push(entry);
				await writeJsonAtomic(file, list);
			});
		this.candidateCheckDiskWrite = next;
		return next;
	}

	async visibleRevisions(origin: string): Promise<RevisionEntry[]> {
		const records = await revisionIndex(this.host.baseDir(), origin);
		const byRunId = this.host.visibleByRunId();
		const visible = (input: { runId: string }) => byRunId.get(input.runId)?.entry.originCwd === origin;
		return records.filter((record) => ("inputs" in record ? record.inputs.every(visible) : visible(record)));
	}

	confirmedRevision(item: RevisionEntry): boolean {
		if (!("parentRef" in item)) return true;
		const { ready, entry } = this.host.lookup(item.runId);
		return ready && entry.base === item.parentRef && entry.revision === item.ref && entryOutcome(entry) === "done";
	}

	requireConfirmedRevision(item: RevisionEntry): void {
		if (!this.confirmedRevision(item)) {
			throw new Error("Unconfirmed revision. Inspect the producing run and exported files first.");
		}
	}

	revisionOwner(item: RevisionEntry, origin: string): Owner {
		const context = { parentId: this.host.guard.parentId, origin };
		if ("inputs" in item) return { ...context, inputs: item.inputs };
		const { agentId, base } = this.host.lookup(item.runId).entry;
		const parentRef = "parentRef" in item ? item.parentRef : undefined;
		if (!agentId || base !== parentRef) throw new Error(NO_REVISION);
		return { ...context, runId: item.runId, agentId, parentRef };
	}

	async revisionBase(
		ref: string,
		ctx: ExtensionContext,
		origin: string,
		signal?: AbortSignal,
		peerAuthorized = false,
	): Promise<RevisionBase> {
		if (!peerAuthorized && !this.host.detachedMode() && ctx.mode !== "tui") {
			throw new Error("Starting from a revision requires trusted project TUI confirmation.");
		}
		const assertCurrent = this.host.guard.createAssertCurrent({
			ctx,
			origin,
			disallowPlanning: true,
			mismatchMessage: "Revision requires the same trusted project and branch.",
			planningMessage: "Revision tasks create a private checkout. Finish planning before dispatching one.",
		});
		assertCurrent();
		const item = findRevision(await this.visibleRevisions(origin), ref);
		this.requireConfirmedRevision(item);
		const owner = this.revisionOwner(item, origin);
		const jobs = ("inputs" in item ? item.inputs : [item]).map((input) => this.host.lookup(input.runId));
		await inspectCandidate(this.host.baseDir(), owner, ref);
		assertCurrent();
		return {
			ref,
			owner,
			jobs,
			assertCurrent,
			signal: this.host.guard.combinedSignal(signal),
		};
	}

	candidatePlan(candidate: RevisionEntry): CandidatePlan {
		const writers = "inputs" in candidate ? candidate.inputs.map((input) => input.runId) : [candidate.runId];
		const entries = writers.map((id) => this.host.lookup(id).entry);
		return {
			ref: candidate.ref,
			workId: entries[0]?.workId ?? candidate.ref,
			inputs:
				"inputs" in candidate
					? candidate.inputs.map((i) => i.ref)
					: "parentRef" in candidate
						? [candidate.parentRef]
						: [`run ${candidate.runId}`],
			writers,
			commands: declaredCommands(entries),
		};
	}

	candidateReceipts(): unknown[] {
		return this.host.guard.ctx.sessionManager
			.getBranch()
			.toReversed()
			.flatMap((entry) => (entry.type === "custom" && entry.customType === CANDIDATE_CHECK ? [entry.data] : []));
	}

	async assessment(workId: string, integration: Integration) {
		const signal = this.host.guard.verificationLifetime.signal;
		const entries = this.host.visibleJobs().map((job) => job.entry);
		const runs = entries.filter((entry) => admitted(entry) && entry.workId === workId);
		if (!runs.length) throw new Error("Specify a workId on this branch.");
		const origin = this.host.guard.ctx.isProjectTrusted() ? realpathSync(this.host.guard.ctx.cwd) : undefined;
		const records =
			origin && runs.some((entry) => entry.workspaceMode === "worktree") ? await this.visibleRevisions(origin) : [];
		signal.throwIfAborted();
		const receipts = records.length ? this.candidateReceipts() : [];
		const baseDir = this.host.baseDir();
		const sessionFile = this.host.guard.ctx.sessionManager.getSessionFile() ?? "";

		const versions = records
			.filter(
				(item) =>
					this.confirmedRevision(item) &&
					("inputs" in item ? item.inputs : [item]).every(
						(input) => this.host.lookup(input.runId).entry.workId === workId,
					),
			)
			.map((item) => {
				const plan = this.candidatePlan(item);
				const inputs = plan.writers.map((id) => this.host.lookup(id).entry);
				const check = candidateEvidence(plan, receipts);
				const canRepair =
					"inputs" in item &&
					check.state === "failed" &&
					!this.host.guard.planning &&
					existsSync(sessionFile) &&
					!repairSpent(baseDir, item) &&
					originalPaths(inputs).size > 0;
				return {
					ref: item.ref,
					item,
					kind:
						"inputs" in item ? ("combined" as const) : "parentRef" in item ? ("derived" as const) : ("saved" as const),
					names: inputs.map((run) => run.name ?? run.runId?.slice(0, 8)).join(" + "),
					group: inputs[0]?.candidateGroupId,
					author: inputs[0]?.agentId,
					check,
					canRepair,
					hasChecks: plan.commands.length > 0,
					review: revisionReviewEvidence(runs, item.ref),
				};
			});

		const saved = new Set(versions.flatMap(({ item }) => ("inputs" in item ? [] : [item.runId])));
		const ready = runs.flatMap((entry) => {
			if (!origin || !entry.runId || saved.has(entry.runId)) return [];
			const job = this.host.lookup(entry.runId);
			const tree = this.host.savableTree(job, origin);
			if (!tree || !this.host.isLatestRunForAgent(job)) return [];
			return [
				{
					id: job.id,
					name: entry.name ?? job.id.slice(0, 8),
					files: tree.changedFiles.length,
					additions: tree.additions,
					deletions: tree.deletions,
				},
			];
		});

		const writes = origin ? this.host.visibleWrites(origin).filter((op) => op.request.workId === workId) : [];
		const lines: string[] = [];
		const latest = writes.find((op) => op.phase === "armed" || op.phase === "uncertain") ?? writes[0];
		const observed = latest ? await currentReceipt(latest) : undefined;
		signal.throwIfAborted();

		let previewProblem: string | undefined;
		if (latest?.phase === "preview" && latest.request.kind === "revision") {
			const request = latest.request;
			if (!observed?.matches) {
				previewProblem = observed?.matches === false ? "Target changed since preview" : "Target unconfirmed";
			} else {
				const selected = versions.find((v) => v.ref === request.ref);
				try {
					if (
						!selected ||
						this.host.writeEvidence(selected.item, request.review, request.expected).evidence !== request.evidence
					) {
						previewProblem = "Evidence changed since preview";
					}
				} catch {
					previewProblem = "Evidence unavailable or no longer valid";
				}
			}
		}
		if (observed) lines.push(`Work ${workId} · ${previewProblem ? observed.text.split("\n")[0] : observed.text}`);

		const strategy = this.host.workStrategy();
		const decision = integrationDecision(
			entries,
			workId,
			integration,
			versions
				.filter((v) => v.kind !== "saved")
				.map((v) => ({ ...v.check, hasChecks: v.hasChecks, canRepair: v.canRepair })),
			versions.filter((v) => v.review.run).map((v) => v.item),
			writes,
			{
				joint: Boolean(origin) && !this.host.guard.planning,
				strategy,
				ready,
				saved: versions.flatMap(({ item }) => ("inputs" in item || "parentRef" in item ? [] : [item])),
				previewProblem,
			},
		);
		lines.push(decision.text);

		const grantText = origin ? this.host.activeGrantSummary(origin, workId) : undefined;
		if (grantText) lines.push(grantText);

		const peerText = this.host.peerSummary(workId);
		if (peerText) lines.push(peerText);

		const earlier = writes.filter((op) => op !== latest && op.phase !== "superseded");
		if (earlier.length) lines.push("Earlier write-back requests (history only):", ...earlier.map(receipt));

		return {
			workId,
			text: lines.join("\n"),
			guide: decision.guide,
			shortcuts: decision.shortcuts,
			strategy: strategy?.name,
			goal: decision.goal,
			focus: decision.focus,
			integration,
			ready,
			versions,
			writes,
			observed,
			latest,
			origin,
		};
	}

	async jointCheck(
		request: JointPlan,
		ctx: ExtensionContext,
		execute: CheckExecutor,
		dialog?: AbortSignal,
		onProgress?: (message: string) => void,
	) {
		const signal = this.host.guard.verificationLifetime.signal;
		const origin = realpathSync(this.host.guard.ctx.cwd);
		const { workId } = request;
		const jobs = request.inputs.map((input) => this.host.lookup(input.runId));
		const membership = () =>
			this.host
				.visibleJobs()
				.filter(
					({ entry }) =>
						admitted(entry) &&
						entry.workId === workId &&
						(entry.scope?.access !== "read" || entry.purpose === "review"),
				)
				.map((j) => j.id);
		const sessionFile = this.host.guard.ctx.sessionManager.getSessionFile();
		let identity: string | undefined;
		const members = membership();
		const commands = declaredCommands(jobs.map((j) => j.entry));

		const assertCurrent = this.host.guard.createAssertCurrent({
			signal,
			ctx,
			origin,
			requireTui: true,
			requireUi: true,
			requireSameSessionId: true,
			disallowPlanning: true,
			mismatchMessage: "Joint checks require the trusted project TUI on the same branch.",
			planningMessage: "Finish planning before starting a joint check.",
			extraCheck: () => {
				if (sessionFile && (identity || existsSync(sessionFile))) {
					try {
						const saved = this.host.savedHead();
						identity ??= saved.identity;
						if (saved.identity !== identity) throw new Error("Session replaced.");
					} catch {
						throw new Error("Saved session changed. Reopen it before running the joint check.");
					}
				}
				if (
					!isDeepStrictEqual(members, membership()) ||
					!isDeepStrictEqual(commands, declaredCommands(jobs.map((j) => j.entry))) ||
					jobs.some((j) => !this.host.isLatestRunForAgent(j) || !this.host.savableTree(j, origin))
				) {
					throw new Error("Joint inputs or commands changed. Refresh Work.");
				}
			},
		});
		assertCurrent();

		const pending = this.host.withRevisionLeases(
			jobs,
			async () => {
				const checkSelection = async () => {
					assertCurrent();
					const detail = await this.workDetail(workId);
					assertCurrent();
					if (!isDeepStrictEqual(detail.shortcuts.joint, request) || !commands.length) {
						throw new Error("Joint check no longer available. Refresh Work.");
					}
					return detail;
				};
				const detail = await checkSelection();
				const input = (i: 0 | 1) => {
					const targetJob = jobs[i];
					if (!targetJob) throw new Error("Joint check inputs unavailable.");
					return {
						runId: targetJob.id,
						agentId: this.host.requireWorktreeAgent(targetJob).agentId,
						name: targetJob.entry.name ?? targetJob.id,
						ref: request.inputs[i].ref,
					};
				};
				const result = await prepareJointCandidate({
					session: this.host.baseDir(),
					parentId: this.host.guard.parentId,
					origin,
					workId,
					goal: detail.goal,
					commands,
					inputs: [input(0), input(1)],
					onProgress,
					assertCurrent,
					confirm: async (title, body) => {
						const prompt = this.host.guard.combinedSignal(signal, dialog);
						if (prompt.aborted || !(await this.host.confirmWriteback(ctx, title, body, prompt, "joint"))) {
							return false;
						}
						prompt.throwIfAborted();
						await checkSelection();
						return true;
					},
				});
				assertCurrent();
				if (result.kind !== "composed") return result;
				if (result.existing) throw new Error("This version already exists. Inspect it before running more checks.");
				const plan = this.candidatePlan(result.item);
				if (!isDeepStrictEqual(plan.commands, commands) || plan.workId !== workId) {
					throw new Error("Check plan changed. No commands ran.");
				}
				let step = 0;
				return this.executeCandidateCheck(
					result.item,
					plan,
					origin,
					(cmd, cwd, abort) => {
						onProgress?.(`Isolated check ${++step} of ${commands.length}`);
						return execute(cmd, cwd, abort);
					},
					assertCurrent,
					signal,
					true,
				);
			},
			true,
		);

		const executions = this.host.activeExecutions();
		executions.add(pending);
		try {
			return await pending;
		} finally {
			executions.delete(pending);
			this.host.onChange();
		}
	}

	async repairOptions(workId: string, ref: string): Promise<RepairOptions> {
		const signal = this.host.guard.verificationLifetime.signal;
		const { origin, shortcuts, versions } = await this.workDetail(workId);
		const target = versions.find((v) => v.ref === ref);
		if (
			this.host.guard.planning ||
			!origin ||
			shortcuts.repair !== ref ||
			!target ||
			!("inputs" in target.item) ||
			target.check.state !== "failed" ||
			!target.check.record ||
			target.review.state !== "not run"
		) {
			throw new Error("Repair available only for the current failed combined version, before review.");
		}
		if (repairSpent(this.host.baseDir(), target.item)) {
			throw new Error("Repair already used for this pair. Inspect the previous attempt or draft a request.");
		}
		const writers = target.item.inputs.map((input) => this.host.lookup(input.runId).entry);
		const paths = await repairFiles(
			this.host.baseDir(),
			this.revisionOwner(target.item, origin),
			ref,
			originalPaths(writers),
		);
		signal.throwIfAborted();
		if (!paths.length) {
			throw new Error("No eligible changed file within the original scopes. Draft a repair request instead.");
		}
		return { ...target.item, workId, origin, paths, record: target.check.record };
	}

	async repairOnce(
		options: RepairOptions,
		file: string,
		ctx: ExtensionContext,
		execute: CheckExecutor,
		dialog?: AbortSignal,
		progress?: (text: string) => void,
	) {
		const signal = this.host.guard.verificationLifetime.signal;
		const { ref, workId, origin, record } = options;
		const members = () =>
			this.host
				.visibleJobs()
				.filter((j) => admitted(j.entry) && j.entry.workId === workId)
				.map((j) => j.id);
		const before = members();
		const session = this.host.savedHead().identity;
		let runId: string | undefined;

		const assertCurrent = this.host.guard.createAssertCurrent({
			signal,
			ctx,
			origin,
			requireTui: true,
			requireUi: true,
			requireSameSessionId: true,
			disallowPlanning: true,
			mismatchMessage: "Repair requires the same trusted project and saved TUI session.",
			planningMessage: "Finish planning before starting a repair.",
			extraCheck: () => {
				if (this.host.savedHead().identity !== session) {
					throw new Error("Repair requires the same trusted project and saved TUI session.");
				}
				const current = this.candidatePlan(options);
				const evidence = candidateEvidence(current, this.candidateReceipts());
				if (
					!isDeepStrictEqual(
						before,
						members().filter((id) => id !== runId),
					) ||
					evidence.state !== "failed" ||
					!isDeepStrictEqual(record, evidence.record)
				) {
					throw new Error("Repair inputs or evidence changed. Refresh Work.");
				}
			},
		});

		const validate = async () => {
			assertCurrent();
			if (!isDeepStrictEqual(await this.repairOptions(workId, ref), options)) {
				throw new Error("Repair plan changed. Refresh Work.");
			}
			if (!options.paths.includes(file)) throw new Error("Choose one changed file inside the original scope.");
			assertCurrent();
		};

		const declined = new Error("Repair cancelled.");
		const authorize: RepairAuthorization = {
			path: file,
			assertCurrent,
			approve: async (launch) => {
				const jobs = options.inputs.map((i) => this.host.lookup(i.runId));
				await this.host.withRevisionLeases(jobs, async () => {
					await validate();
					if (!isDeepStrictEqual(launch.checks, record.plan.commands)) throw new Error("Repair commands changed.");
					const prompt = this.host.guard.combinedSignal(dialog, signal);
					if (
						prompt.aborted ||
						!(await this.host.confirmWriteback(
							ctx,
							"Repair once and recheck?",
							repairPrompt(options, file, launch),
							prompt,
							"repair",
						))
					) {
						throw declined;
					}
					prompt.throwIfAborted();
					await validate();
					runId = path.basename(launch.runDir);
					claimRepair(this.host.baseDir(), options, file, runId);
				});
			},
		};

		const task: TaskRequest = {
			base: ref,
			workId,
			task: repairTask(options, file),
			scope: { access: "write", paths: [file] },
		};

		const run = async () => {
			assertCurrent();
			const batch = await this.host.startBatch(
				[task],
				false,
				ctx,
				signal,
				(details) => progress?.(`Repair · ${details.tasks[0]?.name} · ${details.tasks[0]?.status}`),
				authorize,
			);
			const [entry] = batch.tasks;
			if (
				!entry ||
				!runId ||
				entry.runId !== runId ||
				entryOutcome(entry) !== "done" ||
				!entry.revision ||
				entry.revision === ref
			) {
				return {
					kind: "stopped" as const,
					message:
						entry?.error ??
						(entry?.revision === ref
							? "No source change. No checks ran."
							: "Repair did not finish. Inspect the worker report. No checks ran."),
				};
			}
			assertCurrent();
			const job = this.host.lookup(runId);
			const item = { ref: entry.revision, runId, parentRef: ref };
			return this.host.withRevisionLeases([job, ...options.inputs.map((i) => this.host.lookup(i.runId))], async () => {
				assertCurrent();
				this.requireConfirmedRevision(item);
				const plan = this.candidatePlan(item);
				if (
					!isDeepStrictEqual(plan.commands, record.plan.commands) ||
					candidateEvidence(plan, this.candidateReceipts()).state !== "not run"
				) {
					throw new Error("Check plan or evidence changed. Inspect the new version.");
				}
				progress?.("Checking the repaired version");
				return this.executeCandidateCheck(item, plan, origin, execute, assertCurrent, signal, true);
			});
		};

		const pending = run();
		const executions = this.host.activeExecutions();
		executions.add(pending);
		try {
			return await pending;
		} catch (error) {
			if (error === declined) return { kind: "declined" as const };
			throw error;
		} finally {
			executions.delete(pending);
			this.host.onChange();
		}
	}

	private async checkCandidate(
		item: RevisionEntry,
		plan: CandidatePlan,
		origin: string,
		confirm: RevisionConfirm,
		execute: CheckExecutor,
		assertCurrent: () => void,
		signal: AbortSignal,
	): Promise<string> {
		if (!plan.commands.length) throw new Error("No checks declared on these inputs.");
		const entries = plan.writers.map((id) => this.host.lookup(id).entry);
		const workId =
			entries[0]?.workId && entries.every((entry) => entry.workId === entries[0]?.workId)
				? entries[0].workId
				: undefined;
		const autoApproved = Boolean(workId && this.host.consumeGrantCheck(origin, workId, plan.commands));

		if (!autoApproved) {
			if (this.host.detachedMode()) {
				throw new Error(
					"Detached grant allowance exhausted or command not pre-authorized. Adopt this work in an interactive TUI to continue.",
				);
			}
			const message = [
				`${plan.ref} · ${plan.inputs.join(" + ")}`,
				origin,
				"Run these Bash commands in a fresh local copy without installed dependencies or Git history. This is not a sandbox. Commands can access other files, credentials and the network. A short failure diagnostic may be saved in this session.",
				...plan.commands.map((cmd) => `$ ${cmd}`),
			].join("\n");
			if (!(await confirm("Check isolated candidate?", message))) return "Cancelled. No commands ran.";
		}
		return (await this.executeCandidateCheck(item, plan, origin, execute, assertCurrent, signal, false)).text;
	}

	private async executeCandidateCheck(
		item: RevisionEntry,
		plan: CandidatePlan,
		origin: string,
		execute: CheckExecutor,
		assertCurrent: () => void,
		signal: AbortSignal,
		stopOnFailure: boolean,
	) {
		assertCurrent();
		const owner = this.revisionOwner(item, origin);
		let persistStart: Promise<void> = Promise.resolve();
		const result = await withCandidate(this.host.baseDir(), owner, item.ref, (cwd) => {
			assertCurrent();
			const { workId, writers, commands } = plan;
			const checkout = { workId, writers, commands, cwd };
			let started = false;
			return verifyIntegration(
				checkout,
				undefined,
				signal,
				(cmd, dir, abort) => {
					assertCurrent();
					if (!started) {
						const startEntry = { ref: item.ref, plan: checkout, startedAt: Date.now() };
						this.host.pi.appendEntry(CANDIDATE_CHECK, startEntry);
						persistStart = this.recordCandidateCheckDisk(startEntry);
						started = true;
					}
					return execute(cmd, dir, abort);
				},
				stopOnFailure,
			);
		});
		await persistStart;
		assertCurrent();
		if (!result.record) throw new Error("Check did not produce a receipt.");
		const receiptRecord = { ref: item.ref, ...result.record };
		this.host.pi.appendEntry(CANDIDATE_CHECK, receiptRecord);
		await this.recordCandidateCheckDisk(receiptRecord);
		const evidence = candidateEvidence(plan, [receiptRecord]);
		return {
			kind: "checked" as const,
			ref: item.ref,
			state: evidence.state,
			text: [evidence.text, ...result.errors].join("\n"),
		};
	}

	async manageRevision(request: RevisionRequest, ask: RevisionConfirm): Promise<string> {
		const signal = this.host.guard.verificationLifetime.signal;
		const confirm = (title: string, body: string) => ask(title, body, signal);
		const origin = realpathSync(this.host.guard.ctx.cwd);
		const context = { parentId: this.host.guard.parentId, origin };
		const disallowPlanning = !["list", "diff", "verify"].includes(request.action);

		const assertCurrent = this.host.guard.createAssertCurrent({
			signal,
			origin,
			disallowPlanning,
			mismatchMessage: "Revision requires the same trusted project and branch.",
			planningMessage: "Finish planning before saving, combining, checking, exporting or releasing revisions.",
		});
		assertCurrent();

		if (request.action === "save") {
			const job = this.host.lookup(request.agent);
			const { agentId } = this.host.requireWorktreeAgent(job);
			if (!this.host.savableTree(job, origin)) {
				throw new Error("Save a finished, successful Git or colocated jj worktree from the current repository root.");
			}
			return this.host.withRevisionLeases(
				[job],
				() => retainRevision(this.host.baseDir(), { ...context, runId: job.id, agentId }, confirm, assertCurrent),
				true,
			);
		}

		const records = await this.visibleRevisions(origin);
		assertCurrent();
		const find = (ref: string) => findRevision(records, ref);

		if (request.action === "list") {
			return (
				records
					.map((record) => {
						if ("inputs" in record) {
							return `${record.ref} · composed from ${record.inputs.map((input) => input.ref).join(" + ")}`;
						}
						const { name, workId } = this.host.lookup(record.runId).entry;
						return [
							record.ref,
							"parentRef" in record && `from ${record.parentRef}`,
							!this.confirmedRevision(record) && "unconfirmed · inspect only",
							workId && `work ${workId}`,
							name,
							`run ${record.runId}`,
						]
							.filter(Boolean)
							.join(" · ");
					})
					.join("\n") || "No saved revisions on this branch."
			);
		}

		if (request.action === "compose") {
			if (request.refs.length < 2 || request.refs.length > 16 || new Set(request.refs).size !== request.refs.length) {
				throw new Error("Choose 2 to 16 distinct independent run revisions.");
			}
			const input = (ref: string) => {
				const record = find(ref);
				if ("inputs" in record || "parentRef" in record) {
					throw new Error("Compose independent run revisions, not another candidate.");
				}
				const job = this.host.lookup(record.runId);
				return { job, source: { ...context, ...record, agentId: this.host.requireWorktreeAgent(job).agentId } };
			};
			const items = request.refs.map(input);
			if (new Set(items.map((item) => item.source.agentId)).size !== items.length) {
				throw new Error("Choose different agents' revisions.");
			}
			if (items.some((item) => item.job.entry.workId !== items[0]?.job.entry.workId)) {
				throw new Error("Choose revisions for the same work.");
			}
			const groups = new Set<string>();
			for (const item of items) {
				const group = item.job.entry.candidateGroupId;
				if (!group) continue;
				if (groups.has(group)) throw new Error("Choose only one alternative from a competition.");
				groups.add(group);
			}
			return this.host.withRevisionLeases(
				items.map((item) => item.job),
				() =>
					composeRevisions(
						this.host.baseDir(),
						items.map((item) => item.source),
						assertCurrent,
					),
			);
		}

		const item = find(request.ref);
		if (request.action === "verify") {
			this.requireConfirmedRevision(item);
			await inspectCandidate(this.host.baseDir(), this.revisionOwner(item, origin), item.ref);
			assertCurrent();
			const review = revisionReviewEvidence(
				this.host.visibleJobs().map((job) => job.entry),
				item.ref,
			);
			return [candidateEvidence(this.candidatePlan(item), this.candidateReceipts()).text, review.text].join("\n");
		}

		const jobs = ("inputs" in item ? item.inputs : [item]).map(({ runId }) => this.host.lookup(runId));
		const pending = this.host.withRevisionLeases(jobs, async () => {
			assertCurrent();
			if (request.action === "check") {
				this.requireConfirmedRevision(item);
				if (!("inputs" in item || "parentRef" in item) && !jobs[0]?.entry.checks?.length) {
					throw new Error("No checks declared. Choose a composed or derived revision with checks.");
				}
				return this.checkCandidate(
					item,
					this.candidatePlan(item),
					origin,
					confirm,
					request.execute,
					assertCurrent,
					signal,
				);
			}
			const owner = this.revisionOwner(item, origin);
			if (request.action === "diff" && request.step) {
				if (!("parentRef" in item)) throw new Error("Use --step only on a derived revision.");
				return diffRevisionStep(
					this.host.baseDir(),
					owner,
					this.revisionOwner(find(item.parentRef), origin),
					item,
					assertCurrent,
				);
			}
			if (
				request.action === "release" &&
				this.host
					.allJournalWrites()
					.some(
						({ request: r, phase }) =>
							r.kind === "revision" &&
							r.ref === item.ref &&
							["preview", "reserved", "armed", "uncertain"].includes(phase),
					)
			) {
				throw new Error("Revision is pinned by a write-back. Cancel the preview or reconcile the operation first.");
			}
			return useRevision(this.host.baseDir(), owner, request, confirm, assertCurrent);
		});

		if (request.action !== "check") return pending;
		const executions = this.host.activeExecutions();
		executions.add(pending);
		try {
			return await pending;
		} finally {
			executions.delete(pending);
		}
	}
}
