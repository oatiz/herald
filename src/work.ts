import {
	admitted,
	type BatchEntry,
	checkStatus,
	checkSummary,
	entryOutcome,
	formatUsage,
	isTerminal,
	reportTruncated,
	runLabel,
	sanitizeInline,
	textPrefix,
	UsageAccumulator,
	validWork,
} from "./types.ts";

export interface WorkGroup {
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

function decide(runs: BatchEntry[], integrated?: { revision: string; finishedAt: number }): Decision {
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
	const reviews = afterWrite.filter((run) => run.purpose === "review");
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
	if (!writer && writers.length) {
		return {
			focus: writers[writers.length - 1],
			state: "incomplete",
			next: "Start a new writer. Changes were discarded.",
		};
	}

	const current = currentWriters(writers, writer);
	const revision = integrated?.revision ?? writer?.details?.postEditCheck?.revision;
	for (const focus of current) {
		const issue = obstacle(focus);
		if (issue) return issue;
		const tree = focus.details?.worktree;
		if (tree?.state === "ready")
			return { focus, state: "worktree ready", next: "Inspect and apply or discard the patch." };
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
	if (review) {
		const issue = obstacle(review);
		if (issue) return issue;
		if (review.details?.handback?.review?.verdict !== "pass") {
			return { focus: review, state: "review inconclusive", next: "Obtain a conclusive review." };
		}
	}
	const lookup = active.at(-1);
	if (lookup) return { focus: lookup, state: "active", next: "Wait for the lookup." };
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
	if (review) {
		const reviewStart = review.details?.startedAt;
		const independent =
			(!integrated || (reviewStart !== undefined && reviewStart >= integrated.finishedAt)) &&
			review.scope?.access === "read" &&
			!review.details?.postEditCheck?.edited &&
			!runs.some((run) => run.agentId === review.agentId && run.forkedFrom) &&
			!writers.some(
				(r) =>
					r.agentId === review.agentId ||
					(reviewStart !== undefined && r.details?.finishedAt !== undefined && r.details.finishedAt > reviewStart),
			);
		if (independent && revision && review.details?.reviewRevision === revision) {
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

export function integrationDecision(
	entries: BatchEntry[],
	workId: string,
	revision: string,
	finishedAt: number,
): string {
	const runs = entries.filter((entry) => admitted(entry) && entry.workId === workId);
	const { state, next } = decide(runs, { revision, finishedAt });
	return `Integrated work: ${state} · ${next}`;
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
		return { key, label: sanitizeInline(label), runs, ...decide(runs) };
	});
}

function clipWorkField(text: string): string {
	return textPrefix(sanitizeInline(text).trim(), 180, 1);
}

function formatWorkRunLine(entry: BatchEntry, isResumed: boolean): string {
	const handback = entry.status === "completed" ? entry.details?.handback : undefined;
	const review = handback?.review;
	const profile = entry.profile ?? entry.details?.profile ?? "default";

	const segments = [`${entry.runId} · ${profile} · ${runLabel(entry)}`];
	if (isResumed) segments.push("resumed");
	if (entry.handoff) segments.push("handoff");
	if (entry.forkedFrom) segments.push(`forked: ${clipWorkField(entry.forkedFrom)}`);
	const choice = entry.details?.observed ?? entry.details?.selected ?? entry.plan;
	if (choice) segments.push(`${choice.provider}/${choice.model}`);
	if (entry.details?.worktree) {
		segments.push(
			`wt:${entry.details.worktree.state}(+${entry.details.worktree.additions}/-${entry.details.worktree.deletions})`,
		);
	}
	if (entry.details?.postEditCheck) segments.push(`check: ${checkSummary(entry.details.postEditCheck)}`);
	if (reportTruncated(entry.details)) segments.push("truncated");
	if (entry.details?.supersededReports) segments.push(`superseded: ${entry.details.supersededReports}`);
	const count = review?.findings?.filter((finding) => finding.blocking).length;
	if (count) segments.push(`${count} blocking`);
	if (review?.reviewedRevision) segments.push(`reviewed: ${clipWorkField(review.reviewedRevision)}`);
	if (handback?.attention) segments.push(`attention: ${clipWorkField(handback.attention.question)}`);
	if (handback?.blockers?.length) segments.push(`blockers: ${clipWorkField(handback.blockers.slice(0, 3).join("; "))}`);
	if (handback?.verification?.length) {
		segments.push(`reported checks: ${clipWorkField(handback.verification.slice(0, 3).join("; "))}`);
	}
	return segments.join(" · ");
}

export function workSummary(entries: readonly BatchEntry[], workId?: string): string {
	if (!validWork({ workId })) throw new Error("Invalid workId. Use a short outcome alias.");
	const groups = projectWork(entries).filter((group) => !workId || group.key === `work:${workId}`);
	if (!groups.length) return "No Herald runs for this work on this branch.";

	const lines = ["Herald work on this branch (latest first):"];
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
		lines.push(`${state} · ${next} · focus: ${focus.runId ?? "-"}`);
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
		`    ${group.state} · ${group.next}`,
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
		const review = details?.handback?.review;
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
