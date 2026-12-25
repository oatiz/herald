import type { WorkStrategy } from "./strategy.ts";
import {
	admitted,
	type BatchEntry,
	checkStatus,
	checkSummary,
	entryOutcome,
	entryReview,
	formatUsage,
	isTerminal,
	reportTruncated,
	runLabel,
	sanitizeInline,
	textPrefix,
	UsageAccumulator,
	validWork,
	workGoalFor,
} from "./types.ts";
import type { CandidateEvidence, VerificationResult } from "./verification.ts";
import type { Operation } from "./writeback-store.ts";

export interface WorkGroup {
	goal?: string;
	key: string;
	label: string;
	runs: BatchEntry[];
	focus: BatchEntry;
	state: string;
	next: string;
}

type Decision = Pick<WorkGroup, "focus" | "state" | "next">;

function isWriter(run: BatchEntry): boolean {
	return run.purpose !== "review" && run.scope?.access !== "read";
}

function normalizeWorkPath(raw: string): string {
	const trimmed = raw.replaceAll("\\", "/").replace(/\/+$/u, "");
	return trimmed || "/";
}

function joinWorkPath(base: string, rel: string): string {
	const root = normalizeWorkPath(base);
	const parts = rel
		.replaceAll("\\", "/")
		.split("/")
		.filter((part) => part.length > 0 && part !== ".");
	if (parts.length === 0) return root;
	return root === "/" ? `/${parts.join("/")}` : `${root}/${parts.join("/")}`;
}

function entryTargetRoots(run: BatchEntry): string[] | undefined {
	if (!run.base && run.workspaceMode !== "worktree" && run.workspaceRoots?.length) {
		return run.workspaceRoots.map(normalizeWorkPath);
	}
	const base = run.originCwd ?? run.details?.cwd;
	if (!base) return undefined;
	const root = normalizeWorkPath(base);
	const paths = run.scope?.paths;
	if (!paths?.length || paths.includes(".")) return [root];
	return paths.map((rel) => joinWorkPath(root, rel));
}

function pathContains(parent: string, child: string): boolean {
	return parent === child || parent === "/" || child.startsWith(`${parent}/`);
}

function targetsOverlap(a: BatchEntry, b: BatchEntry): boolean {
	const rootsA = entryTargetRoots(a);
	const rootsB = entryTargetRoots(b);
	if (!rootsA || !rootsB) return true;
	return rootsA.some((ra) => rootsB.some((rb) => pathContains(ra, rb) || pathContains(rb, ra)));
}

function targetCovers(covering: BatchEntry, target: BatchEntry): boolean {
	const rootsCovering = entryTargetRoots(covering);
	if (!rootsCovering) return true;
	const rootsTarget = entryTargetRoots(target);
	if (!rootsTarget)
		return rootsCovering.length === 1 && (!covering.scope?.paths?.length || covering.scope.paths.includes("."));
	return rootsTarget.every((rt) => rootsCovering.some((rc) => pathContains(rc, rt)));
}

function isSupersededAttempt(earlier: BatchEntry, later: BatchEntry, checkCoverage: boolean): boolean {
	if (earlier.batchId !== undefined && later.batchId !== undefined && earlier.batchId === later.batchId) {
		return false;
	}
	if (checkCoverage && !targetCovers(later, earlier)) return false;
	const earlierSettled = earlier.settledAt ?? earlier.details?.finishedAt;
	if (later.admittedAt !== undefined) {
		return earlierSettled !== undefined && later.admittedAt >= earlierSettled;
	}
	return (
		earlier.details?.finishedAt !== undefined &&
		later.details?.startedAt !== undefined &&
		later.details.startedAt >= earlier.details.finishedAt
	);
}

function obstacle(focus: BatchEntry): Decision | undefined {
	if (focus.status === "failed") return { focus, state: "failed", next: "Inspect the failure before retrying." };
	if (focus.handoff && focus.details?.worktree?.state !== "applied") {
		return { focus, state: "handed off", next: "Inspect the detached session." };
	}
	const outcome = entryOutcome(focus);
	if (outcome === "blocked" || focus.details?.handback?.attention) {
		return { focus, state: "blocked", next: "Resolve the blocker and resume the work." };
	}
	if (outcome !== "done") return { focus, state: "incomplete", next: "Inspect the run and finish the work." };
}

function currentWriters(writers: BatchEntry[], writer?: BatchEntry): BatchEntry[] {
	if (!writer) return [];
	const started = writer.details?.startedAt;
	const paths = writer.scope?.paths;
	const cwd = writer.originCwd ?? writer.details?.cwd;
	const latest = new Map(writers.map((run) => [run.agentId, run]));
	return [...latest.values()].filter((run) => {
		if (run.base) return false;
		const state = run.details?.worktree?.state;
		if (state === "discarded") return false;
		if (run === writer || (run.handoff && state !== "applied") || state === "ready") return true;
		if (started !== undefined && run.details?.finishedAt !== undefined && run.details.finishedAt > started) return true;
		const otherCwd = run.originCwd ?? run.details?.cwd;
		if (otherCwd && cwd && otherCwd !== cwd) return true;
		if (!paths || paths.includes(".")) return false;
		return (run.scope?.paths ?? ["."]).some((old) => !paths.some((path) => old === path || old.startsWith(`${path}/`)));
	});
}

export type Integration = VerificationResult | { state: "unavailable"; text: string };

function decide(runs: BatchEntry[], integration?: Integration): Decision {
	const latest = runs[runs.length - 1];
	if (latest.failureKind === "rejected") return { focus: latest, state: "rejected", next: "Correct the request." };

	const prompt = runs.findLast((r) => r.status === "blocked");
	if (prompt) return { focus: prompt, state: "blocked", next: "Answer the worker prompt." };
	const latestRuns = new Map(runs.map((run) => [run.agentId, run]));
	const uncertain = [...latestRuns.values()].find((run) => run.failureKind === "exit-unconfirmed");
	if (uncertain) return { focus: uncertain, state: "exit unconfirmed", next: "Confirm terminal exit before retrying." };

	const writers = runs.filter(isWriter);
	const writer = writers.findLast((r) => r.details?.worktree?.state !== "discarded");
	const lastWrite = writer ? runs.lastIndexOf(writer) : -1;
	const active = runs.filter((r) => !isTerminal(r.status));
	const live = active.findLast((r) => isWriter(r) || r.purpose === "review");
	if (live) return { focus: live, state: "active", next: "Wait for the run to settle." };
	const afterWrite = runs.slice(lastWrite + 1);
	const reviews = runs.filter((run, index) => {
		if (run.purpose !== "review" || run.base) return false;
		return !runs
			.slice(index + 1)
			.some((later) => isWriter(later) && later.details?.worktree?.state !== "discarded" && targetsOverlap(run, later));
	});
	const review = reviews.at(-1);
	const lookups = new Map<string | undefined, BatchEntry>();
	for (const run of afterWrite) {
		if (run.purpose !== "review" && !isWriter(run)) lookups.set(run.agentId, run);
	}
	for (const run of lookups.values()) {
		if (!isTerminal(run.status)) continue;
		const issue = obstacle(run);
		if (issue) return issue;
	}
	if (writer?.base) {
		const issue = obstacle(writer);
		if (issue) return { ...issue, next: "Inspect the run files. Start a new task from the saved base when ready." };
		return {
			focus: writer,
			state: "isolated result",
			next: `Inspect recorded revision ${writer.revision ?? writer.base} and its write-back history.`,
		};
	}
	if (!writer && writers.length) {
		return {
			focus: writers[writers.length - 1],
			state: "incomplete",
			next: "Inspect the target diff for any earlier partial application.",
		};
	}

	const current = currentWriters(writers, writer);
	const integrated = integration?.state === "passed" ? integration.record : undefined;
	const revision = integrated?.revision ?? writer?.details?.postEditCheck?.revision;
	for (const focus of current) {
		const issue = obstacle(focus);
		if (issue) return issue;
	}
	const ready = current.filter((run) => run.details?.worktree?.state === "ready");
	if (ready.length) {
		return {
			focus: ready[0],
			state: "worktree ready",
			next: composableGitReady(ready)
				? "Save two inputs with /herald revision save. If they share a base, try /herald revision compose and /herald revision check before applying."
				: "Inspect and apply or discard the patch.",
		};
	}
	for (const focus of current) {
		const tree = focus.details?.worktree;
		if ((tree || focus.workspaceMode === "worktree") && tree?.state !== "applied" && tree?.state !== "empty") {
			return { focus, state: "incomplete", next: "Check the isolated worktree." };
		}
	}

	for (const audit of reviews) {
		const report = audit.details?.handback?.review;
		if (audit.status !== "completed" || reportTruncated(audit.details)) continue;
		const count = report?.findings?.filter((item) => item.blocking).length ?? 0;
		if (report?.verdict === "changes-requested" || count) {
			return {
				focus: audit,
				state: "changes requested",
				next: count
					? `Resolve ${count} blocking finding${count === 1 ? "" : "s"} before review.`
					: "Address the review findings.",
			};
		}
	}
	const currentReviews = reviews.filter(
		(audit, index) => !reviews.slice(index + 1).some((later) => isSupersededAttempt(audit, later, true)),
	);
	for (const audit of currentReviews) {
		const issue = obstacle(audit);
		if (issue) return issue;
	}
	for (const audit of currentReviews) {
		if (audit.details?.handback?.review?.verdict !== "pass") {
			return { focus: audit, state: "review inconclusive", next: "Obtain a conclusive review." };
		}
	}
	const lookup = active.at(-1);
	if (lookup) return { focus: lookup, state: "active", next: "Wait for the lookup." };
	if (writer && integration && !integrated) {
		switch (integration.state) {
			case "conflicting evidence":
				return {
					focus: writer,
					state: "conflicting evidence",
					next: "Inspect the later partial check before accepting the full result.",
				};
			case "failed":
				return { focus: writer, state: "checks failed", next: "Inspect the failed integration checks." };
			case "stale":
				return { focus: writer, state: "stale", next: "Check the current checkout again." };
			case "not run":
				return { focus: writer, state: "unverified", next: "Review the integration plan before running it." };
			default:
				return { focus: writer, state: "unverified", next: "Resolve the missing integration evidence." };
		}
	}
	for (const focus of integrated ? [] : current) {
		const check = focus.details?.postEditCheck;
		const status = checkStatus(check);
		if (status === "failed") return { focus, state: "checks failed", next: "Fix the failing checks." };
		const declared = focus.checks;
		const complete =
			declared?.length &&
			declared.length === check?.results?.length &&
			declared.every((command, i) => check.results?.[i]?.command === command);
		if (!complete || status !== "passed" || check?.revision !== revision) {
			return {
				focus,
				state: "unverified",
				next: declared?.length
					? "Run the declared checks on the current revision."
					: "Specify checks on the next write task and verify the change.",
			};
		}
	}
	if (review && revision) {
		const isIndependentPass = (audit: BatchEntry) => {
			const reviewStart = audit.details?.startedAt;
			const independent =
				(!integrated || (reviewStart !== undefined && reviewStart >= integrated.finishedAt)) &&
				audit.scope?.access === "read" &&
				!audit.details?.postEditCheck?.edited &&
				!runs.some((run) => run.agentId === audit.agentId && run.forkedFrom) &&
				!writers.some(
					(r) =>
						r.agentId === audit.agentId ||
						(r.details?.worktree?.state !== "discarded" &&
							reviewStart !== undefined &&
							r.details?.finishedAt !== undefined &&
							r.details.finishedAt > reviewStart &&
							targetsOverlap(audit, r)),
				);
			return (
				independent && audit.details?.reviewRevision === revision && audit.details?.handback?.review?.verdict === "pass"
			);
		};
		const activeAgentIds = new Set(current.map((w) => w.agentId).filter(Boolean));
		const requiredWriters = writers.filter(
			(w) =>
				!w.base &&
				w.details?.worktree?.state !== "discarded" &&
				(current.includes(w) || (w.agentId !== undefined && activeAgentIds.has(w.agentId))),
		);
		if (
			currentReviews.length > 0 &&
			currentReviews.every(isIndependentPass) &&
			requiredWriters.every((w) =>
				currentReviews.some((r) => runs.indexOf(r) > runs.indexOf(w) && targetCovers(r, w) && isIndependentPass(r)),
			)
		) {
			return {
				focus: review,
				state: "review passed",
				next: "Compare the current diff with the checked version for human review.",
			};
		}
	}
	if (review && !writer) {
		return { focus: review, state: "review only", next: "Inspect the verdict. No implementation is linked." };
	}
	const focus = review ?? writer;
	if (focus) {
		return { focus, state: "needs review", next: "Request independent review of the checked revision." };
	}
	return obstacle(latest) ?? { focus: latest, state: "read-only", next: "Inspect the findings." };
}

export function revisionReviewEvidence(entries: readonly BatchEntry[], ref: string) {
	const attempts = entries.filter((run) => admitted(run) && run.base === ref && run.purpose === "review");
	const changesReq = attempts.findLast((run) => entryReview(run)?.verdict === "changes-requested");
	const activeRun = attempts.findLast((run) => !isTerminal(run.status));
	const currentAttempts = attempts.filter(
		(audit, idx) => !attempts.slice(idx + 1).some((later) => isSupersededAttempt(audit, later, false)),
	);
	const nonPass = currentAttempts.find(
		(run) =>
			entries.some((other) => admitted(other) && other.agentId === run.agentId && isWriter(other)) ||
			entryReview(run)?.verdict !== "pass",
	);
	const run = changesReq ?? activeRun ?? nonPass ?? currentAttempts.at(-1) ?? attempts.at(-1);
	const reused = run && entries.some((other) => admitted(other) && other.agentId === run.agentId && isWriter(other));
	const review = run && !reused ? entryReview(run) : undefined;
	const state = !run ? "not run" : !isTerminal(run.status) ? "active" : (review?.verdict ?? "unconfirmed");
	const lines = [`Revision ${ref} · independent review: ${state}${run ? ` · run ${run.runId}` : ""}`];
	if (reused) lines.push("A writer cannot review its own work.");
	if (run?.error) lines.push(clipWorkField(run.error));
	if (review?.missingEvidence) lines.push(`Missing evidence: ${clipWorkField(review.missingEvidence)}`);
	for (const finding of review?.findings ?? []) {
		const location = finding.evidence ? ` · ${clipWorkField(finding.evidence)}` : "";
		lines.push(`${finding.blocking ? "Blocking" : "Note"}: ${clipWorkField(finding.description)}${location}`);
	}
	return { ref, state, run, blocking: review?.findings?.find((f) => f.blocking)?.description, text: lines.join("\n") };
}

function composableGitReady(ready: readonly BatchEntry[]): boolean {
	if (ready.length < 2) return false;
	const origins = new Set<string>();
	const backends = new Set<string>();
	for (const run of ready) {
		const tree = run.details?.worktree;
		if (tree?.state !== "ready" || (tree.backend !== "git" && tree.backend !== "jj") || tree.kind !== "single-repo") {
			return false;
		}
		if (run.candidateGroupId) return false;
		if (run.originCwd) origins.add(run.originCwd);
		backends.add(tree.backend);
	}
	return origins.size <= 1 && backends.size <= 1;
}

export interface JointInput {
	runId: string;
	ref?: string;
}

export interface JointPlan {
	kind: "joint";
	workId: string;
	inputs: [JointInput, JointInput];
}

export type NextStep =
	| JointPlan
	| { kind: "agent" | "evidence" | "choose" | "main" }
	| { kind: "save"; runId: string }
	| { kind: "compose"; left: string; right: string }
	| { kind: "check" | "repair" | "fix" | "review" | "preview" | "version"; ref: string }
	| { kind: "apply" | "cancel" | "reconcile"; preview: string };

export interface WorkShortcuts {
	joint?: JointPlan;
	repair?: string;
	review?: string;
}

export interface WorkGuide {
	summary: string;
	reason: string;
	next: NextStep;
}

export interface WorkChoices {
	strategy?: WorkStrategy;
	joint?: boolean;
	ready: readonly { id: string; name: string }[];
	saved: readonly { runId: string; ref: string }[];
	previewProblem?: string;
}

export type WorkCandidate = CandidateEvidence & { hasChecks?: boolean; canRepair?: boolean };

export type CandidateStage =
	| { kind: "review-active"; ref: string; summary: string }
	| { kind: "fix"; ref: string; summary: string }
	| { kind: "repair"; ref: string; summary: string }
	| { kind: "review-unconfirmed"; ref: string; summary: string }
	| { kind: "check"; ref: string; summary: string }
	| { kind: "check-incomplete"; ref: string; summary: string }
	| { kind: "review"; ref: string; summary: string }
	| { kind: "preview"; ref: string; summary: string };

export type IntegrationStage =
	| { kind: "write-unconfirmed"; preview: string }
	| { kind: "write-reserved" }
	| { kind: "preview-invalid"; preview: string; problem: string }
	| { kind: "run-obstacle"; state: string; next: string }
	| { kind: "preview-stale-inputs"; preview: string }
	| { kind: "preview-ready"; preview: string }
	| { kind: "delivered-partial" }
	| { kind: "delivered"; mainState: Integration["state"] }
	| { kind: "isolated-unchanged"; base: string }
	| { kind: "isolated-missing" }
	| { kind: "multiple-candidates" }
	| { kind: "candidate-stale-inputs"; ref: string }
	| { kind: "candidate"; candidate: CandidateStage }
	| { kind: "review-attention"; ref: string; reviewState: string }
	| { kind: "joint-ready"; plan: JointPlan; allSaved: boolean }
	| { kind: "compose-ready"; left: string; right: string }
	| { kind: "choose-pair" }
	| { kind: "save-worktree"; runId: string; name: string }
	| { kind: "saved-single"; ref: string }
	| { kind: "main-check-needed"; state: string }
	| { kind: "fallback"; state: string; next: string; integrationUnavailable: boolean };

export interface IntegrationStageInput {
	readonly workId: string;
	readonly state: string;
	readonly next: string;
	readonly focus: BatchEntry;
	readonly integration: Integration;
	readonly writers: readonly BatchEntry[];
	readonly writer?: BatchEntry;
	readonly relevant: readonly BatchEntry[];
	readonly readyWriters: readonly BatchEntry[];
	readonly composable: boolean;
	readonly pending: boolean;
	readonly isolated: boolean;
	readonly candidates: readonly WorkCandidate[];
	readonly current?: WorkCandidate;
	readonly audit?: { ref: string; state: string };
	readonly writes: readonly Operation[];
	readonly deliveredRequest?: Extract<Operation["request"], { kind: "revision" }>;
	readonly deliveredFocus: boolean;
	readonly choices?: WorkChoices;
}

export interface VersionCapabilities {
	readonly delivered: boolean;
	readonly blocked: boolean;
	readonly failed: boolean;
	readonly active: boolean;
	readonly canCheck: boolean;
	readonly canFix: boolean;
	readonly canRepair: boolean;
	readonly canReview: boolean;
	readonly canRequestChanges: boolean;
	readonly canPreview: boolean;
}

export function pendingPreviewId(writes: readonly Operation[]): string | undefined {
	return writes.find((op) => op.phase === "preview")?.request.id;
}

export function evaluateVersionCapabilities(
	version: { ref: string; hasChecks: boolean; checkState: string; reviewState: string },
	writes: readonly Operation[],
	repairShortcut?: string,
): VersionCapabilities {
	const delivered = writes.some(
		(op) => op.request.kind === "revision" && op.request.ref === version.ref && op.phase === "applied",
	);
	const blocked = writes.some((op) => ["armed", "uncertain", "preview", "reserved"].includes(op.phase));
	const failed = version.checkState === "failed" || version.reviewState === "changes-requested";
	const active = version.reviewState === "active";
	return {
		delivered,
		blocked,
		failed,
		active,
		canCheck: version.hasChecks && !active,
		canFix: repairShortcut === version.ref,
		canRepair: failed && !delivered && !active,
		canReview: !failed && !delivered && !active && version.reviewState !== "pass",
		canRequestChanges: !failed && !delivered && !active,
		canPreview:
			!delivered &&
			!blocked &&
			(!version.hasChecks || version.checkState === "passed") &&
			(version.reviewState === "pass" || version.reviewState === "not run"),
	};
}

export function workDeskTone(
	next: NextStep,
	integrationState: Integration["state"],
): "error" | "warning" | "success" | "text" {
	const issue =
		next.kind === "reconcile" || next.kind === "repair" || next.kind === "fix" || integrationState === "failed";
	if (issue) return "error";
	if (next.kind === "cancel" || integrationState === "stale" || integrationState === "conflicting evidence")
		return "warning";
	if (integrationState === "passed") return "success";
	return "text";
}

export function workDeskStepAdvice(
	workGuide: WorkGuide,
	context: {
		readonly ready: readonly { id: string; name: string; files: number; additions: number; deletions: number }[];
		readonly versions: readonly { ref: string; names: string }[];
	},
): string[] {
	const { next } = workGuide;
	switch (next.kind) {
		case "joint": {
			const lines: string[] = [];
			for (const input of next.inputs) {
				const run = context.ready.find((r) => r.id === input.runId);
				if (run) {
					lines.push(
						`Save ${run.name} · ${run.files} ${run.files === 1 ? "file" : "files"} (+${run.additions} -${run.deletions})`,
					);
				} else {
					lines.push(`Reuse ${context.versions.find((v) => v.ref === input.ref)?.names} · ${input.ref}`);
				}
			}
			lines.push("Combine the results and run local checks in a fresh copy. Review the plan first. No write-back.");
			return lines;
		}
		case "compose":
			return ["Combine the two saved results in a private copy. Check the result before writing to Main."];
		case "save":
			return ["Keep this result before removing its worktree. Saving does not change Main."];
		case "fix":
			return ["Choose a changed file, then review one worker and the original checks. No write-back."];
		case "repair":
			return ["Draft a repair from the exact version above. Review the request before sending."];
		case "review":
			return ["Ask a fresh reviewer to inspect this version, or open it to compare the changes yourself."];
		case "check":
			return ["Run the declared commands together in a fresh copy. This does not test Main."];
		case "preview":
			return ["Review the complete change before deciding whether to write it to Main."];
		case "apply":
			return ["Review the exact files and approve once, or cancel this preview."];
		case "cancel":
			return ["Cancel the outdated preview. This will not change files."];
		default:
			return [workGuide.reason];
	}
}

function guide(summary: string, reason: string, next: NextStep = { kind: "evidence" }): WorkGuide {
	return { summary, reason, next };
}

function preferredGuide(base: WorkGuide, candidates: WorkCandidate[], choices?: WorkChoices): WorkGuide {
	const prefer = choices?.strategy?.prefer;
	if (!prefer) return base;
	const { next } = base;
	const swap = (reason: string, step: NextStep) => guide(base.summary, reason, step);
	if (next.kind === "joint" && prefer.readyPair === "manual") {
		const [a, b] = next.inputs;
		if (a.ref && b.ref)
			return swap(`Compare the inputs, then use /herald revision compose ${a.ref} ${b.ref}.`, {
				kind: "compose",
				left: a.ref,
				right: b.ref,
			});
		const { runId } = a.ref ? b : a;
		return swap(`Use /herald revision save ${runId} to keep the next input before cleanup.`, { kind: "save", runId });
	}
	if (next.kind === "fix" && prefer.failedCheck === "draft")
		return swap(`In /herald work draft a repair request from ${next.ref}. Review it before sending.`, {
			kind: "repair",
			ref: next.ref,
		});
	if (
		next.kind === "review" &&
		prefer.passedCheck === "inspect" &&
		candidates.some((item) => item.ref === next.ref && item.state === "passed")
	)
		return swap(`Inspect /herald revision diff ${next.ref} before requesting an independent review.`, {
			kind: "version",
			ref: next.ref,
		});
	return base;
}

function evaluateCandidateStage({ ref, state, hasChecks, canRepair }: WorkCandidate, review?: string): CandidateStage {
	const summary = `Isolated checks ${hasChecks === false ? "not declared" : state}${review ? ` · independent review: ${review}` : ""}`;
	if (review === "active") return { kind: "review-active", ref, summary };
	if (canRepair && state === "failed" && !review) return { kind: "fix", ref, summary };
	if (review === "changes-requested" || state === "failed")
		return { kind: "repair", ref, summary: review === "changes-requested" ? "Changes requested" : summary };
	if (review && review !== "pass") return { kind: "review-unconfirmed", ref, summary };
	if (state === "not run" && hasChecks !== false) return { kind: "check", ref, summary };
	if (state !== "passed" && hasChecks !== false) return { kind: "check-incomplete", ref, summary };
	if (!review) return { kind: "review", ref, summary };
	return { kind: "preview", ref, summary };
}

function candidateStageGuide(stage: CandidateStage): WorkGuide {
	switch (stage.kind) {
		case "review-active":
			return guide(stage.summary, "Wait for the review. Refresh to see the verdict.", {
				kind: "version",
				ref: stage.ref,
			});
		case "fix":
			return guide(
				stage.summary,
				`In /herald work choose one changed file to repair from ${stage.ref} and recheck once. Review the plan first, or draft a request.`,
				{ kind: "fix", ref: stage.ref },
			);
		case "repair":
			return guide(stage.summary, `Inspect /herald revision diff ${stage.ref} and fix from base ${stage.ref}.`, {
				kind: "repair",
				ref: stage.ref,
			});
		case "review-unconfirmed":
			return guide(stage.summary, `Inspect /herald revision verify ${stage.ref} before requesting a new review.`, {
				kind: "version",
				ref: stage.ref,
			});
		case "check":
			return guide(stage.summary, `Run /herald revision check ${stage.ref} in an isolated copy.`, {
				kind: "check",
				ref: stage.ref,
			});
		case "check-incomplete":
			return guide(stage.summary, `Inspect /herald revision verify ${stage.ref} before retrying.`, {
				kind: "version",
				ref: stage.ref,
			});
		case "review":
			return guide(
				stage.summary,
				`Request an independent review with purpose: review and base ${stage.ref}. Or inspect /herald revision diff ${stage.ref} before /herald revision preview ${stage.ref}.`,
				{ kind: "review", ref: stage.ref },
			);
		case "preview":
			return guide(
				stage.summary,
				`Inspect /herald revision diff ${stage.ref} or /herald revision preview ${stage.ref} --review.`,
				{ kind: "preview", ref: stage.ref },
			);
	}
}

export function evaluateIntegrationStage(input: IntegrationStageInput): IntegrationStage {
	const {
		workId,
		state,
		next,
		focus,
		integration,
		writers,
		writer,
		relevant,
		readyWriters,
		composable,
		pending,
		isolated,
		candidates,
		current,
		audit,
		writes,
		deliveredRequest,
		deliveredFocus,
		choices,
	} = input;
	const coversCurrent = (ids: string[]) => relevant.every((run) => run.runId && ids.includes(run.runId));

	const issue = writes.find((op) => op.phase === "armed" || op.phase === "uncertain");
	if (issue) return { kind: "write-unconfirmed", preview: issue.request.id };
	if (writes.some((op) => op.phase === "reserved")) return { kind: "write-reserved" };

	const open = writes.find((op) => op.phase === "preview")?.request;
	const preview = open?.id;
	if (preview && choices?.previewProblem) {
		return { kind: "preview-invalid", preview, problem: choices.previewProblem };
	}
	if (["blocked", "active", "exit unconfirmed", "failed", "rejected"].includes(state)) {
		return { kind: "run-obstacle", state, next };
	}
	if (open?.kind === "revision" && (!coversCurrent(open.covered) || (writer?.base && writer.revision !== open.ref))) {
		return { kind: "preview-stale-inputs", preview: open.id };
	}
	if (preview) return { kind: "preview-ready", preview };
	if (deliveredFocus && deliveredRequest && !coversCurrent(deliveredRequest.covered)) {
		return { kind: "delivered-partial" };
	}
	if (deliveredFocus) return { kind: "delivered", mainState: integration.state };

	if (isolated) {
		if (focus.revision === focus.base) return { kind: "isolated-unchanged", base: focus.base ?? "" };
		if (!current) return { kind: "isolated-missing" };
		return { kind: "candidate", candidate: evaluateCandidateStage(current, audit?.state) };
	}
	if (pending) {
		if (candidates.length !== 1) return { kind: "multiple-candidates" };
		const selected = candidates[0];
		const heads = new Set(new Map(writers.map((run) => [run.agentId, run.runId])).values());
		if (!coversCurrent(selected.writers) || selected.writers.some((id) => !heads.has(id))) {
			return { kind: "candidate-stale-inputs", ref: selected.ref };
		}
		return { kind: "candidate", candidate: evaluateCandidateStage(selected, audit?.state) };
	}
	if (audit && audit.state !== "pass") {
		return { kind: "review-attention", ref: audit.ref, reviewState: audit.state };
	}
	if (composable && choices) {
		const inputs = readyWriters.flatMap((run) => choices.saved.filter((v) => v.runId === run.runId));
		const commands = new Set(readyWriters.flatMap((run) => run.checks ?? []));
		if (
			choices.joint &&
			commands.size > 0 &&
			commands.size <= 32 &&
			readyWriters.length === 2 &&
			relevant.length === 2 &&
			!candidates.length &&
			!writes.some((w) => w.phase === "applied")
		) {
			const select = (run: BatchEntry): JointInput | undefined => {
				const saved = inputs.filter((item) => item.runId === run.runId);
				if (saved.length) return saved.length === 1 ? saved[0] : undefined;
				if (run.runId && choices.ready.some((item) => item.id === run.runId)) return { runId: run.runId };
			};
			const left = select(readyWriters[0]);
			const right = select(readyWriters[1]);
			if (left && right) {
				return {
					kind: "joint-ready",
					plan: { kind: "joint", workId, inputs: [left, right] },
					allSaved: inputs.length === 2,
				};
			}
		}
		if (readyWriters.length === 2 && inputs.length === 2 && new Set(inputs.map((v) => v.runId)).size === 2) {
			const [a, b] = inputs;
			return { kind: "compose-ready", left: a.ref, right: b.ref };
		}
		if (readyWriters.length > 2 && inputs.length >= 2) return { kind: "choose-pair" };
	}
	if (state === "worktree ready" && choices) {
		const run = choices.ready.find((item) => readyWriters.some((r) => r.runId === item.id));
		if (run) return { kind: "save-worktree", runId: run.id, name: run.name };
		const saved = choices.saved.filter((item) => readyWriters.some((r) => r.runId === item.runId));
		if (saved.length === 1 && readyWriters.length === 1) return { kind: "saved-single", ref: saved[0].ref };
	}
	if (integration.state === "not run" || integration.state === "stale") {
		return { kind: "main-check-needed", state };
	}
	return { kind: "fallback", state, next, integrationUnavailable: integration.state === "unavailable" };
}

function guideForIntegrationStage(stage: IntegrationStage, workId: string, integration: Integration): WorkGuide {
	switch (stage.kind) {
		case "write-unconfirmed":
			return guide("Write unconfirmed", `Do not retry. Inspect /herald revision reconcile ${stage.preview}.`, {
				kind: "reconcile",
				preview: stage.preview,
			});
		case "write-reserved":
			return guide("Write reserved", "Check the owner and receipt before taking further action.");
		case "preview-invalid":
			return guide(
				stage.problem,
				`Inspect the target. Use /herald revision cancel ${stage.preview} before starting again.`,
				{ kind: "cancel", preview: stage.preview },
			);
		case "run-obstacle":
			return guide(stage.state, stage.next, { kind: "agent" });
		case "preview-stale-inputs":
			return guide(
				"Different inputs",
				"The preview does not cover the current writers. Compare inputs before selecting a new preview.",
				{ kind: "cancel", preview: stage.preview },
			);
		case "preview-ready":
			return guide(
				"Preview selected · no write authorized",
				`Inspect /herald revision apply ${stage.preview}. Only the user can approve this write.`,
				{ kind: "apply", preview: stage.preview },
			);
		case "delivered-partial":
			return guide(
				"Additional work pending",
				"The earlier delivery does not cover all current writers. Compare the remaining inputs.",
				{ kind: "choose" },
			);
		case "delivered":
			return guide(`Main checks: ${stage.mainState}`, deliveredAdvice(workId, integration), {
				kind: stage.mainState === "not run" || stage.mainState === "stale" ? "main" : "evidence",
			});
		case "isolated-unchanged":
			return guide("Unchanged", `Unchanged from ${stage.base}. No new candidate or checks.`);
		case "isolated-missing":
			return guide("Isolated result unavailable", "Inspect /herald revision list.");
		case "multiple-candidates":
			return guide("Multiple isolated candidates", "Compare their diffs and checks before choosing one.", {
				kind: "choose",
			});
		case "candidate-stale-inputs":
			return guide(
				"Different inputs",
				`Candidate ${stage.ref} does not cover all current writers. Compare inputs before proceeding.`,
				{ kind: "choose" },
			);
		case "candidate":
			return candidateStageGuide(stage.candidate);
		case "review-attention":
			return guide(
				stage.reviewState === "changes-requested" ? "Changes requested" : `Independent review ${stage.reviewState}`,
				`Inspect /herald revision verify ${stage.ref}.`,
				{ kind: stage.reviewState === "changes-requested" ? "repair" : "version", ref: stage.ref },
			);
		case "joint-ready": {
			const [left, right] = stage.plan.inputs;
			return guide(
				stage.allSaved ? "2 inputs saved" : "Two contributions ready",
				`Open /herald work and choose Start joint check for ${left.ref ?? left.runId} + ${right.ref ?? right.runId}. Review the inputs and commands before approval.`,
				stage.plan,
			);
		}
		case "compose-ready":
			return guide(
				"2 inputs saved",
				`If they share a base, try /herald revision compose ${stage.left} ${stage.right}. Then check the combined version.`,
				{ kind: "compose", left: stage.left, right: stage.right },
			);
		case "choose-pair":
			return guide("Choose two inputs", "Open a saved result and choose a partner. Compare their bases first.", {
				kind: "choose",
			});
		case "save-worktree":
			return guide(
				"Worktree ready",
				`Save ${sanitizeInline(stage.name)} with /herald revision save ${stage.runId} before cleanup.`,
				{ kind: "save", runId: stage.runId },
			);
		case "saved-single":
			return guide("Saved input", `Inspect /herald revision verify ${stage.ref}.`, {
				kind: "version",
				ref: stage.ref,
			});
		case "main-check-needed":
			return guide(stage.state, `Run /herald verify --run ${workId} to check the current checkout.`, { kind: "main" });
		case "fallback":
			return guide(stage.state, stage.next, { kind: stage.integrationUnavailable ? "agent" : "evidence" });
	}
}

function deliveredAdvice(workId: string, integration: Integration): string {
	switch (integration.state) {
		case "not run":
			return `Check Main separately with /herald verify --run ${workId}.`;
		case "passed":
			return "Inspect the current Main diff before accepting the change.";
		case "failed":
			return "Delivered to Main, but Main checks failed. Inspect the failed Main checks before continuing.";
		case "stale":
			return `Delivered to Main, but Main changed since the last check. Run /herald verify --run ${workId} to re-check Main.`;
		case "conflicting evidence":
			return "Delivered to Main, with conflicting Main check evidence. Inspect the later partial check before accepting the full result.";
		default:
			return "Delivered to Main. Inspect the current Main diff and check Main separately.";
	}
}

export function integrationDecision(
	entries: readonly BatchEntry[],
	workId: string,
	integration: Integration,
	candidates: WorkCandidate[] = [],
	reviewed: readonly { ref: string; runId?: string }[] = [],
	writes: readonly Operation[] = [],
	choices?: WorkChoices,
): { guide: WorkGuide; shortcuts: WorkShortcuts; text: string; goal?: string; focus: string | undefined } {
	const runs = entries.filter((entry) => admitted(entry) && entry.workId === workId);
	if (!runs.length) throw new Error("Specify a workId on this branch.");
	const { state, next, focus } = decide(runs, integration);
	const title = integration.state === "unavailable" ? `Work ${workId}` : "Integrated work";
	const writers = runs.filter(isWriter);
	const writer = writers.findLast((r) => r.details?.worktree?.state !== "discarded");
	const relevant = currentWriters(writers, writer);
	const readyWriters = relevant.filter((run) => run.details?.worktree?.state === "ready");
	const composable = state === "worktree ready" && composableGitReady(readyWriters);
	const discarded = writers.length > 0 && writers.every((run) => run.details?.worktree?.state === "discarded");
	const pending =
		candidates.length > 0 &&
		integration.state === "unavailable" &&
		(state === "worktree ready" || (discarded && state === "incomplete"));
	const current = candidates.find((c) => c.ref === focus.revision);
	const reviews = reviewed.map(({ ref }) => revisionReviewEvidence(runs, ref));
	const ready = state === "worktree ready" ? reviewed.find((item) => item.runId === focus.runId) : undefined;
	const target = current ?? (pending && candidates.length === 1 ? candidates[0] : ready);
	const audit = reviews.find((r) => r.ref === target?.ref);
	const isolated = state === "isolated result";
	const lines: string[] = [];
	const delivered = writes.find((op) => op.request.kind === "revision" && op.phase === "applied");
	const deliveredRequest = delivered?.request.kind === "revision" ? delivered.request : undefined;
	const uncertain = writes.some((op) => op.phase === "armed" || op.phase === "uncertain");
	const deliveredFocus =
		deliveredRequest &&
		(deliveredRequest.ref === (target?.ref ?? focus.revision) ||
			(state === "worktree ready" &&
				readyWriters.some((run) => run.runId && deliveredRequest.covered.includes(run.runId))));
	const stage = evaluateIntegrationStage({
		workId,
		state,
		next,
		focus,
		integration,
		writers,
		writer,
		relevant,
		readyWriters,
		composable,
		pending,
		isolated,
		candidates,
		current,
		audit,
		writes,
		deliveredRequest,
		deliveredFocus: Boolean(deliveredFocus),
		choices,
	});
	const standard = guideForIntegrationStage(stage, workId, integration);
	const shortcuts: WorkShortcuts = {};
	if (standard.next.kind === "joint") shortcuts.joint = standard.next;
	if (standard.next.kind === "fix") shortcuts.repair = standard.next.ref;
	if (standard.next.kind === "review") shortcuts.review = standard.next.ref;
	const recommendation = preferredGuide(standard, candidates, choices);
	lines.push(`${deliveredFocus ? "" : `${title}: `}${recommendation.summary}. ${recommendation.reason}`);
	const goal = workGoalFor(runs, workId);
	if (goal) lines.push(`Goal: ${JSON.stringify(goal)}`);
	if (choices?.strategy) lines.push(`Strategy: ${choices.strategy.name}`);
	const result = () => ({ guide: recommendation, shortcuts, goal, focus: focus.runId, text: lines.join("\n") });
	if (!writers.length) return result();
	const evidence: string[] = [];
	if (candidates.length || reviews.length) {
		evidence.push("Isolated checks and reviews do not verify the main checkout.");
		if (audit) evidence.push(audit.text);
		if (current) evidence.push(current.text);
		for (const candidate of candidates) if (candidate !== current) evidence.push(candidate.text);
		for (const review of reviews) if (review !== audit) evidence.push(review.text);
	}
	const targets = new Set<string>();
	for (const run of writers) {
		if (run.base) continue;
		const tree = run.details?.worktree?.state;
		const target = run.originCwd ?? (run.workspaceMode !== "worktree" && !tree ? run.details?.cwd : undefined);
		const where = target ? sanitizeInline(target) : "unknown target";
		const recorded = writes.some(
			(op) => op.request.kind === "manual" && op.request.selection && op.request.runIds.includes(run.runId ?? ""),
		);
		if (run.runId && deliveredRequest?.covered.includes(run.runId))
			targets.add(`Revision input · original worktree ${tree ?? "unknown"} · ${where}`);
		else if (recorded && (tree === "discarded" || tree === "ready"))
			targets.add(`${tree === "discarded" ? "Worktree discarded" : "Patch ready"} · partial write recorded · ${where}`);
		else if (tree === "discarded") targets.add(`Worktree discarded · prior partial writes unknown · ${where}`);
		else if (tree === "applied") targets.add(`Recorded application target: ${where}`);
		else if (tree === "ready") targets.add(`Patch ready · prior partial writes unknown · ${where}`);
		else if (integration.state === "unavailable") targets.add(`Writer target: ${where}`);
	}
	const showIntegration = integration.state !== "unavailable" || (!pending && !isolated && !discarded && !composable);
	if (deliveredFocus && !uncertain) {
		if (showIntegration) lines.push(integration.text);
		lines.push(...targets);
		lines.push(...evidence);
	} else {
		lines.push(...evidence);
		lines.push(...targets);
		if (showIntegration) lines.push(integration.text);
	}
	return result();
}

export function projectWork(entries: readonly BatchEntry[]): WorkGroup[] {
	const groups = new Map<string, BatchEntry[]>();
	for (let i = entries.length - 1; i >= 0; i--) {
		const run = entries[i];
		const key = admitted(run) && run.workId ? `work:${run.workId}` : `run:${run.runId ?? i}`;
		const group = groups.get(key);
		if (group) group.push(run);
		else groups.set(key, [run]);
	}
	return Array.from(groups, ([key, runs]) => {
		const latest = runs[0];
		const label =
			(admitted(latest) && latest.workId) || latest.name || latest.requestedName || latest.runId?.slice(0, 8) || "Run";
		runs.reverse();
		const decision = decide(runs);
		if (
			key.startsWith("work:") &&
			(["unverified", "checks failed", "needs review", "review passed"].includes(decision.state) ||
				(["worktree ready", "isolated result"].includes(decision.state) &&
					runs.some((run) => run.base && run.purpose === "review")))
		) {
			decision.next = `Use /herald work ${label} for the current assessment.`;
		}
		const goal = key.startsWith("work:") ? workGoalFor(runs, label) : undefined;
		return { key, goal, label: sanitizeInline(label), runs, ...decision };
	});
}

function clipWorkField(text: string): string {
	return textPrefix(sanitizeInline(text).trim(), 180, 1);
}

function formatWorkRunLine(entry: BatchEntry, isResumed: boolean): string {
	const handback = entry.status === "completed" ? entry.details?.handback : undefined;
	const review = entryReview(entry);
	const profile = entry.profile ?? entry.details?.profile ?? "default";

	const segments = [`${entry.runId} · ${profile} · ${runLabel(entry)}`];
	if (isResumed) segments.push("resumed");
	if (entry.handoff) segments.push("handoff");
	if (entry.base)
		segments.push(
			entry.purpose === "review"
				? `isolated target: ${entry.base}`
				: `${entry.base} → ${entry.revision ?? "no confirmed revision"}`,
		);
	if (entry.forkedFrom) segments.push(`forked: ${clipWorkField(entry.forkedFrom)}`);
	const choice = entry.details?.observed ?? entry.details?.selected ?? entry.plan;
	if (choice) segments.push(`${choice.provider}/${choice.model}`);
	if (entry.details?.worktree) {
		segments.push(
			`wt:${entry.details.worktree.state}(+${entry.details.worktree.additions}/-${entry.details.worktree.deletions})`,
		);
	}
	if (entry.details?.postEditCheck) segments.push(`worker bash: ${checkSummary(entry.details.postEditCheck)}`);
	if (reportTruncated(entry.details)) segments.push("truncated");
	if (entry.details?.supersededReports) segments.push(`superseded: ${entry.details.supersededReports}`);
	const count = review?.findings?.filter((finding) => finding.blocking).length;
	if (count) segments.push(`${count} blocking`);
	if (review?.reviewedRevision) segments.push(`reviewed: ${clipWorkField(review.reviewedRevision)}`);
	if (handback?.attention) segments.push(`attention: ${clipWorkField(handback.attention.question)}`);
	if (handback?.blockers?.length) segments.push(`blockers: ${clipWorkField(handback.blockers.slice(0, 3).join("; "))}`);
	if (handback?.verification?.length) {
		segments.push(`self-reported: ${clipWorkField(handback.verification.slice(0, 3).join("; "))}`);
	}
	return segments.join(" · ");
}

export function workSummary(entries: readonly BatchEntry[], workId?: string, assessment?: string): string {
	if (!validWork({ workId })) throw new Error("Invalid workId. Use a short outcome alias.");
	const groups = projectWork(entries).filter((group) => !workId || group.key === `work:${workId}`);
	if (!groups.length) return "No Herald runs for this work on this branch.";

	const lines = assessment
		? [assessment, "\nRecorded work history (latest first):"]
		: ["Herald work on this branch (recorded history, latest first):"];
	for (const group of groups) {
		const { runs, focus, next, state } = group;
		const usage = new UsageAccumulator();
		const seen = new Set<string>();
		const resumed = new Set<BatchEntry>();
		for (const run of runs) {
			if (run.details?.usage) usage.addTaskUsage(run.details.usage);
			if (!run.agentId) continue;
			if (seen.has(run.agentId)) resumed.add(run);
			seen.add(run.agentId);
		}

		const label = `${group.key.startsWith("work:") ? "Work" : "Run"} ${sanitizeInline(group.label)}`;
		const usageText = formatUsage(usage.snapshot()) ?? "none";
		lines.push(
			`\n${label} · ${runs.length} ${runs.length === 1 ? "run" : "runs"} · usage: ${usageText} (${usage.reportedCount}/${runs.length})`,
		);
		if (!assessment && group.goal) lines.push(`Goal: ${JSON.stringify(group.goal)}`);
		if (!assessment) lines.push(`${state} · ${next} · focus: ${focus.runId ?? "-"}`);
		for (const run of (workId ? runs : runs.slice(-5)).toReversed()) {
			lines.push(formatWorkRunLine(run, resumed.has(run)));
		}
	}
	return textPrefix(lines.join("\n"), 24 * 1024, 500);
}

export function workReport(entries: readonly BatchEntry[], workId: string, integration: string): string {
	const group = projectWork(entries).find((g) => g.key === `work:${workId}`);
	if (!group || !validWork({ workId })) throw new Error("Specify a workId on this branch.");
	const rows = [
		`# Herald work: ${workId}`,
		"",
		"## Integrated checkout",
		"",
		...integration.split("\n").map((s) => `    ${sanitizeInline(s)}`),
		"",
		"## Recorded work history",
		"",
		"Historical results do not verify later edits.",
	];
	const usage = new UsageAccumulator();
	const seen = new Set<string>();
	for (const [index, run] of group.runs.entries()) {
		const details = run.details;
		if (details?.usage) usage.addTaskUsage(details.usage);
		rows.push(
			"",
			`### Attempt ${index + 1}`,
			"",
			`    ${formatWorkRunLine(run, !!run.agentId && seen.has(run.agentId))}`,
		);
		if (run.agentId) seen.add(run.agentId);
		const review = entryReview(run);
		for (const line of [
			run.error,
			details?.handback?.summary,
			details?.postEditCheck?.revision && `Checked snapshot: ${details.postEditCheck.revision}`,
			review && `Verdict: ${review.verdict}`,
			details?.reviewRevision && `Review snapshot: ${details.reviewRevision}`,
			...(review?.findings?.map((f) => `${f.blocking ? "Blocking" : "Note"}: ${f.description} ${f.evidence ?? ""}`) ??
				[]),
			...(details?.worktree?.changedFiles.map((f) => `${f.status} ${f.path}`) ?? []),
		]) {
			if (line) rows.push(`    ${sanitizeInline(line)}`);
		}
	}
	rows.push(
		"",
		"## Recorded usage",
		"",
		`    ${formatUsage(usage.snapshot()) ?? "unknown"} (${usage.reportedCount}/${group.runs.length})`,
		"",
	);
	return rows.join("\n");
}
