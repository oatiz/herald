import { realpathSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { isPlainRecord } from "./io.ts";
import type { DetachedModeContext, Job } from "./manager-types.ts";
import { findRevision, type Owner, type RevisionEntry, withRevisionPack } from "./revision.ts";
import type { SessionEpochGuard } from "./session-guard.ts";
import { admitted, entryReview } from "./types.ts";
import { type CandidatePlan, candidateEvidence } from "./verification.ts";
import { revisionReviewEvidence } from "./work.ts";
import { withRepoLock } from "./worktree.ts";
import {
	type PreparedWrite,
	previewText,
	receipt,
	WRITEBACK_ENTRY,
	type WritebackRequest,
	writeback,
} from "./writeback.ts";
import { planWriteback } from "./writeback-git.ts";
import {
	checkAnchor,
	checkSessionTail,
	fingerprint,
	type Operation,
	type RevisionWrite,
	sessionStamp,
	WriteJournal,
} from "./writeback-store.ts";

export interface WritebackHost {
	readonly pi: ExtensionAPI;
	readonly guard: SessionEpochGuard;
	baseDir(): string;
	detachedMode(): DetachedModeContext | undefined;
	visibleJobs(): readonly Job[];
	visibleByRunId(): ReadonlyMap<string, Job>;
	lookup(key: string): Job;
	visibleRevisions(origin: string): Promise<RevisionEntry[]>;
	requireConfirmedRevision(item: RevisionEntry): void;
	revisionOwner(item: RevisionEntry, origin: string): Owner;
	candidatePlan(candidate: RevisionEntry): CandidatePlan;
	candidateReceipts(): unknown[];
	withRevisionLeases<T>(jobs: Job[], use: () => Promise<T>, lockTrees?: boolean): Promise<T>;
	allowGrantPreview(origin: string, workId: string): boolean;
	confirmWriteback(
		ctx: ExtensionContext,
		title: string,
		body: string,
		signal: AbortSignal,
		mode?: "joint" | "repair",
	): Promise<boolean>;
	scheduleWriteLock<T>(origin: string, signal: AbortSignal, use: () => Promise<T>): Promise<T>;
	activeExecutions(): Set<Promise<unknown>>;
	onChange(): void;
}

export class WritebackService {
	readonly journal: WriteJournal;

	constructor(
		private readonly host: WritebackHost,
		initialBaseDir: string,
	) {
		this.journal = new WriteJournal(initialBaseDir);
	}

	close(): void {
		this.journal.close();
	}

	allOperations(): Operation[] {
		return this.journal.list(this.host.guard.parentId, this.writeMarkers().size > 0);
	}

	writeMarkers(): Map<string, { seal: string; offset: number; entry: SessionEntry }> {
		const markers = new Map<string, { seal: string; offset: number; entry: SessionEntry }>();
		for (const entry of this.host.guard.ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== WRITEBACK_ENTRY) continue;
			const data: unknown = entry.data;
			if (
				isPlainRecord(data) &&
				data.parent === this.host.guard.parentId &&
				typeof data.id === "string" &&
				typeof data.seal === "string" &&
				typeof data.offset === "number"
			) {
				markers.set(data.id, { seal: data.seal, offset: data.offset, entry });
			}
		}
		return markers;
	}

	savedHead() {
		const session = this.host.guard.ctx.sessionManager;
		return checkSessionTail(session.getSessionFile(), session.getEntries().at(-1));
	}

	assertWriteAnchor(request: RevisionWrite): void {
		const marker = this.writeMarkers().get(request.id);
		if (!marker || marker.seal !== fingerprint(request)) throw new Error("Preview is not on this branch.");
		checkAnchor(this.host.guard.ctx.sessionManager.getSessionFile(), request.session, marker.offset, marker.entry);
		this.savedHead();
	}

	visibleWrites(origin: string): Operation[] {
		const markers = this.writeMarkers();
		const visibleByRun = this.host.visibleByRunId();
		return this.journal.list(this.host.guard.parentId, markers.size > 0).filter(({ request: r }) => {
			if (!r.runIds.every((id) => visibleByRun.has(id))) return false;
			if (r.kind === "manual") {
				const firstRunId = r.runIds[0];
				return r.origin === origin || (Boolean(firstRunId) && this.host.lookup(firstRunId).entry.originCwd === origin);
			}
			return r.origin === origin && markers.get(r.id)?.seal === fingerprint(r);
		});
	}

	writeInventory(): string[] {
		if (!this.host.guard.ctx.isProjectTrusted()) return [];
		return this.visibleWrites(realpathSync(this.host.guard.ctx.cwd))
			.filter((op) => ["preview", "reserved", "armed", "uncertain"].includes(op.phase))
			.map(receipt);
	}

	writeEvidence(item: RevisionEntry, review: boolean, expected: string): { evidence: string; summary: string } {
		const plan = this.host.candidatePlan(item);
		const check = candidateEvidence(plan, this.host.candidateReceipts());
		const audit = revisionReviewEvidence(
			this.host.visibleJobs().map((j) => j.entry),
			item.ref,
		);
		if (plan.commands.length && check.state === "failed") {
			throw new Error(
				`Isolated checks failed. Inspect /herald revision verify ${item.ref} and fix the failed version before previewing.`,
			);
		}
		if (plan.commands.length && (check.state !== "passed" || check.record?.revision !== expected)) {
			throw new Error(
				`Isolated checks ${check.state} or source mismatch. Run /herald revision check ${item.ref} first.`,
			);
		}
		if (audit.state !== "pass" && (review || audit.state !== "not run")) {
			throw new Error(`Independent review: ${audit.state}. Inspect /herald revision verify ${item.ref}.`);
		}
		if (audit.run && audit.run.reviewProof?.revision !== expected) {
			throw new Error("Reviewed source differs from this revision.");
		}
		const evidence = fingerprint([plan, check.record, audit.run?.reviewProof, audit.run && entryReview(audit.run)]);
		return {
			evidence,
			summary: `Isolated checks: ${plan.commands.length ? check.state : "none declared"}. Independent review: ${audit.state}. These are not Main checks.`,
		};
	}

	private async prepareWrite<T>(
		origin: string,
		ref: string,
		id: string,
		review: boolean,
		assertCurrent: () => void,
		use: (value: PreparedWrite) => Promise<T>,
	): Promise<T> {
		assertCurrent();
		const versions = await this.host.visibleRevisions(origin);
		const item = findRevision(versions, ref);
		this.host.requireConfirmedRevision(item);
		const jobs = ("inputs" in item ? item.inputs : [item]).map((input) => this.host.lookup(input.runId));
		const covered: string[] = [];
		let ancestor = item;
		while ("parentRef" in ancestor) {
			if (covered.includes(ancestor.runId)) throw new Error("Invalid revision ancestry.");
			covered.push(ancestor.runId);
			ancestor = findRevision(versions, ancestor.parentRef);
		}
		covered.push(...("inputs" in ancestor ? ancestor.inputs : [ancestor]).map((input) => input.runId));
		const workId = jobs[0]?.entry.workId;
		const inspect = () => {
			assertCurrent();
			for (const job of this.host.visibleJobs()) {
				if (!admitted(job.entry) || (job.ready && job.entry.failureKind !== "exit-unconfirmed")) continue;
				if (
					(workId && job.entry.workId === workId) ||
					job.entry.base === ref ||
					(job.entry.workspaceMode !== "worktree" && job.entry.scope?.access !== "read")
				) {
					throw new Error("Wait for active writers and reviews and confirm worker exits before writing back.");
				}
			}
		};
		inspect();
		return this.host.withRevisionLeases(jobs, () =>
			withRevisionPack(this.host.baseDir(), this.host.revisionOwner(item, origin), ref, async (archive, scratch) => {
				const plan = await planWriteback(archive, origin, scratch);
				inspect();
				const { target, expected, changes, diff } = plan;
				const { evidence, summary } = this.writeEvidence(item, review, expected);
				const proposal = {
					kind: "revision" as const,
					session: sessionStamp(this.host.guard.ctx.sessionManager.getSessionFile()).identity,
					covered,
					id,
					parent: this.host.guard.parentId,
					origin,
					ref,
					review,
					...(workId && { workId }),
					runIds: jobs.map((j) => j.id),
					target,
					expected,
					changes,
					diff: fingerprint(diff),
					evidence,
				};
				const view = previewText(proposal, summary, plan);
				const request = { ...proposal, presentation: fingerprint(view) };
				return use({
					plan,
					request,
					view,
					recheck: () => {
						inspect();
						this.assertWriteAnchor(request);
						if (this.writeEvidence(item, review, expected).evidence !== evidence) {
							throw new Error("Preview branch or evidence changed.");
						}
					},
				});
			}),
		);
	}

	async execute(
		request: WritebackRequest,
		ctx: ExtensionContext,
		{ cancel, dialog }: { cancel?: AbortSignal; dialog?: AbortSignal } = {},
	): Promise<string> {
		if (this.host.detachedMode()) {
			throw new Error(
				"Detached background runs cannot preview or apply to Main; use /herald detach adopt in an interactive TUI.",
			);
		}
		const signal = this.host.guard.combinedSignal(cancel);
		const origin = realpathSync(this.host.guard.ctx.cwd);
		const disallowPlanning =
			request.action !== "status" &&
			request.action !== "cancel" &&
			!(request.action === "reconcile" && !request.accept);

		const assertCurrent = this.host.guard.createAssertCurrent({
			signal,
			ctx,
			origin,
			requireTui: true,
			requireSameSessionId: true,
			disallowPlanning,
			mismatchMessage: "Write-back requires the trusted project TUI on the same branch.",
			planningMessage: "Finish planning before write-back.",
		});
		assertCurrent();

		if (request.action === "preview" && request.proposed) {
			const { ref } = request;
			const versions = await this.host.visibleRevisions(origin);
			assertCurrent();
			const item = versions.find((version) => version.ref === ref);
			if (item) {
				const firstRunId = "inputs" in item ? item.inputs[0]?.runId : item.runId;
				const workId = firstRunId ? this.host.lookup(firstRunId).entry.workId : undefined;
				if (
					workId &&
					this.host.allowGrantPreview(origin, workId) &&
					!this.visibleWrites(origin).some((op) => op.phase === "preview" && op.request.workId !== workId)
				) {
					request = { ...request, proposed: false };
				}
			}
		}

		const journal = this.journal;
		const pending = writeback(
			{
				journal,
				assertCurrent,
				confirm: (title, body) =>
					this.host.confirmWriteback(ctx, title, body, this.host.guard.combinedSignal(signal, dialog)),
				operations: () => this.visibleWrites(origin),
				record: (proposal) => {
					assertCurrent();
					const required = this.writeMarkers().size > 0;
					const { offset } = this.savedHead();
					const marker = { id: proposal.id, seal: fingerprint(proposal), parent: this.host.guard.parentId, offset };
					this.host.pi.appendEntry(WRITEBACK_ENTRY, marker);
					assertCurrent();
					this.assertWriteAnchor(proposal);
					journal.start(proposal, required);
				},
				prepare: (ref, id, review, use) => this.prepareWrite(origin, ref, id, review, assertCurrent, use),
				schedule: (use) => this.host.scheduleWriteLock(origin, signal, () => withRepoLock(origin, use)),
			},
			request,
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
}
