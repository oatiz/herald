import { createHash } from "node:crypto";
import type { HeraldManager, Job } from "./manager.ts";
import {
	admitted,
	type BatchEntry,
	checkStatus,
	checkSummary,
	entryReview,
	formatDuration,
	measurePrefix,
	runLabel,
	sanitizeInline,
} from "./types.ts";

function inline(value: string, bytes = 320): string {
	const { text, complete } = measurePrefix(sanitizeInline(value), bytes, 1);
	return complete ? text : `${text}…`;
}

function checks(entry: BatchEntry, blind: boolean): string {
	const declared = entry.checks;
	if (!declared?.length) return "unknown (no declared checks)";
	const check = entry.details?.postEditCheck;
	const results = declared.map((command, i) => {
		const result = check?.results?.[i];
		return result?.command === command ? result : { command };
	});
	const passed = results.filter((r) => check?.revision && r.revision === check.revision && r.exitCode === 0).length;
	const coverage =
		check?.revision && results.some((r) => r.exitCode !== undefined)
			? `${passed}/${declared.length} verified`
			: `unknown (${declared.length} declared)`;
	const evidence = { edited: false, verified: false, ...check, results };
	return `${coverage} · ${blind ? checkStatus(evidence) : inline(checkSummary(evidence), 480)}`;
}

function blockingReviews(candidate: Job, latest: Job[]): string {
	const { workId, details } = candidate.entry;
	const revision = details?.postEditCheck?.revision;
	if (!workId || !revision) return "unknown";
	let linked = 0;
	let blocking = 0;
	let findings = 0;
	for (const { entry } of latest.slice(latest.indexOf(candidate) + 1)) {
		if (
			entry.base ||
			entry.purpose !== "review" ||
			entry.workId !== workId ||
			entry.details?.reviewRevision !== revision
		)
			continue;
		const review = entryReview(entry);
		if (!review) continue;
		linked++;
		const count = review.findings?.filter((f) => f.blocking).length ?? 0;
		if (count || review.verdict === "changes-requested") blocking++;
		findings += count;
	}
	return linked
		? `${blocking} of ${linked} on recorded revision · ${findings} blocking finding${findings === 1 ? "" : "s"}`
		: "unknown";
}

function identity(entry: BatchEntry): string {
	const { details } = entry;
	const model = details?.observed ?? details?.selected ?? entry.plan ?? details;
	const choice = model?.model ? `${model.provider}/${model.model}` : "unknown model";
	return `${inline(entry.name ?? "unnamed", 96)} · ${inline(choice, 160)} · run ${inline(entry.runId ?? "unknown", 64)}`;
}

function metrics(entry: BatchEntry): string {
	const { usage, startedAt, finishedAt } = entry.details ?? {};
	const cost = usage?.estimatedCostUsd;
	const price = cost == null ? "unknown" : `≈$${cost}${usage?.settled ? "" : " (provisional)"}`;
	const duration = finishedAt === undefined ? undefined : formatDuration(startedAt, finishedAt);
	return `Cost: ${price} · Duration: ${duration ?? "unknown"}`;
}

function settledTree(job: Job) {
	const tree = job.entry.details?.worktree;
	return job.ready && tree?.state !== "active" && tree?.state !== "creating" ? tree : undefined;
}

const COLUMN_WIDTH = 52;

async function patchLines(manager: HeraldManager, job: Job, blind: boolean): Promise<string[]> {
	const tree = settledTree(job);
	if (!tree) return ["Diff unavailable"];
	if (tree.state === "empty") return ["No changes"];
	let patch: string;
	try {
		patch = await manager.diff(job);
	} catch {
		return ["Diff unavailable"];
	}
	return diffExcerpt(patch, blind);
}

function diffExcerpt(patch: string, blind: boolean) {
	const excerpt = measurePrefix(patch, 128 * 1024, 2048);
	const lines: string[] = [];
	let inHunk = false;
	let inWorkspaceHeader = patch.startsWith("# Workspace ");
	for (const line of excerpt.text.split("\n")) {
		if (lines.length >= 44) return [...lines, "[diff truncated]"];
		if (line.startsWith("diff --git ")) inWorkspaceHeader = false;
		if (inWorkspaceHeader) continue;
		if (line.startsWith("\\ No newline")) continue;
		if (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(line)) {
			inHunk = true;
			lines.push(blind ? "@@" : inline(line, COLUMN_WIDTH - 1));
		} else if (inHunk && /^[ +-]/.test(line)) {
			const attribution = /^[ +-][\s/#*]*(?:co-authored-by|signed-off-by|author|generated[- ]by|model):/i;
			lines.push(blind && attribution.test(line) ? "[attribution hidden]" : inline(line, COLUMN_WIDTH - 1));
		} else {
			inHunk = false;
			if (!blind && line.startsWith("diff --git ")) lines.push(inline(line, COLUMN_WIDTH - 1));
		}
	}
	if (!excerpt.complete) lines.push("[diff truncated]");
	return lines.length ? lines : ["No text diff available"];
}

function labelCandidates(latest: Job[], group: string) {
	return latest
		.filter((item) => item.entry.candidateGroupId === group)
		.map((item) => ({ job: item, key: createHash("sha256").update(`${group}:${item.entry.agentId}`).digest("hex") }))
		.sort((a, b) => a.key.localeCompare(b.key))
		.map(({ job }, i) => ({ job, label: `Candidate ${String.fromCharCode(65 + i)}` }));
}

export async function compareCandidates(
	manager: HeraldManager,
	job: Job,
	{ blind = false, diff = false }: { blind?: boolean; diff?: boolean } = {},
): Promise<string> {
	const group = job.entry.candidateGroupId;
	if (!group) return "No candidate group recorded for this run.";
	const visible = manager.jobs();
	if (!visible.includes(job)) return "Candidate is not visible on this branch.";
	const latest = visible.filter((item) => admitted(item.entry) && manager.isLatestRunForAgent(item));
	const candidates = labelCandidates(latest, group);
	if (candidates.length < 2) return "Fewer than two candidates are visible in this group.";
	const files = new Map<string, number>();
	const complete = candidates.every(({ job }) => settledTree(job));
	for (const { job } of candidates) {
		for (const file of settledTree(job)?.changedFiles ?? []) files.set(file.path, (files.get(file.path) ?? 0) + 1);
	}

	const lines = [
		blind
			? "Blind comparison. Source text may identify its author. Cost and duration are hidden until reveal."
			: "Candidate comparison",
	];
	for (const { job, label } of candidates) {
		const { entry } = job;
		const tree = settledTree(job);
		lines.push("", `${label}${blind ? "" : ` · ${identity(entry)}`} · ${runLabel(entry)}`);
		if (!blind) lines.push(metrics(entry));
		if (tree) {
			const count = tree.changedFiles.length;
			lines.push(
				`Changes: ${count} file${count === 1 ? "" : "s"} (+${tree.additions} -${tree.deletions}) · ${tree.state}`,
			);
			const unique = tree.changedFiles.filter((file) => files.get(file.path) === 1);
			const other = complete ? tree.changedFiles.filter((file) => files.get(file.path) !== 1) : tree.changedFiles;
			const list = (changes: typeof tree.changedFiles) =>
				blind
					? changes.length
					: inline(changes.map((f) => `${f.status} ${f.path} (+${f.additions} -${f.deletions})`).join(", ")) || "none";
			lines.push(`Unique files: ${complete ? list(unique) : "unknown"}`);
			if (other.length) lines.push(`${complete ? "Shared files" : "Files"}: ${list(other)}`);
		} else lines.push("Changes: unknown");
		lines.push(`Checks: ${checks(entry, blind)}`, `Blocking reviews: ${blockingReviews(job, latest)}`);
		if (!blind) lines.push(`Approach: ${inline(entry.details?.handback?.summary ?? "") || "unknown"}`);
	}
	if (diff) {
		lines.push("", "Diff excerpts (each against the base)");
		for (let i = 0; i < candidates.length; i += 2) {
			const [left, right] = await Promise.all(
				candidates.slice(i, i + 2).map(async ({ job, label }) => [label, ...(await patchLines(manager, job, blind))]),
			);
			lines.push("");
			for (let row = 0; row < Math.max(left.length, right?.length ?? 0); row++) {
				lines.push(right ? `${(left[row] ?? "").padEnd(COLUMN_WIDTH)} | ${right[row] ?? ""}` : left[row]);
			}
		}
	}
	const output = measurePrefix(lines.join("\n"), 30000, 400);
	return output.complete ? output.text : `${output.text}\n[comparison truncated]`;
}
