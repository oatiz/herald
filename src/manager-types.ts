import { copyFile, lstat } from "node:fs/promises";
import * as path from "node:path";
import { type HeraldConfig, TASK_THINKING_LEVELS, type TaskThinkingLevel } from "./config.ts";
import type { ContextPack } from "./context.ts";
import type { CoreLaunch } from "./core.ts";
import { writeJsonAtomic } from "./io.ts";
import { NO_REVISION, type Owner, type RevisionEntry } from "./revision.ts";
import { type Agent, type DetachedCoordinatorLauncher, exited, type RpcClient } from "./storage.ts";
import {
	admitted,
	type BatchDetails,
	type BatchEntry,
	type ChildFailureKind,
	checkStatus,
	entryOutcome,
	entryReview,
	type FailureKind,
	isTerminal,
	REVISION_REF,
	type TaskPurpose,
	type TaskScope,
	uuid,
	type WorkspaceMode,
} from "./types.ts";
import type { AgentWorkspaceRecord, BaseSnapshotCache, DiscoveredWorkspaceTargets } from "./worktree.ts";

export const HERALD_BRANCH_MODELS_ENTRY = "herald:branch-models";

export interface Receipt {
	heraldReads: string[];
	provisionalReads?: string[];
	via: "result" | "wait" | "notification";
}

export interface TaskRequest {
	base?: string;
	fromCheckpoint?: { agent: string; name: string };
	fromWorktree?: string;
	context?: ContextPack;
	after?: string[];
	checks?: string[];
	peers?: string[];
	task: string;
	purpose?: TaskPurpose;
	workId?: string;
	workGoal?: string;
	name?: string;
	resume?: string;
	fork?: boolean | string;
	handoff?: boolean;
	split?: boolean;
	candidates?: CandidateSpec[];
	profile?: string;
	cwd?: string;
	scope?: TaskScope;
	workspace?: WorkspaceMode;
	preset?: string;
	provider?: string;
	model?: string;
	thinking?: TaskThinkingLevel;
}

export interface CandidateObjectSpec {
	name?: string;
	profile?: string;
	preset?: string;
	provider?: string;
	model?: string;
	thinking?: TaskThinkingLevel;
}

export type CandidateSpec = string | CandidateObjectSpec;

export interface Job {
	id: string;
	dir: string;
	entry: BatchEntry;
	background: boolean;
	ready: boolean;
	consumed: boolean;
	controller?: AbortController;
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

export interface RevisionBase {
	ref: string;
	owner: Owner;
	jobs: Job[];
	assertCurrent: () => void;
	signal: AbortSignal;
}

export interface AdmittedPlan {
	base?: RevisionBase;
	seed?: (record: AgentWorkspaceRecord) => Promise<void>;
	dependencies: Job[];
	agent: Agent;
	launch: CoreLaunch;
	work: Pick<BatchEntry, "workId" | "workGoal" | "candidateGroupId">;
	workspaceMode: WorkspaceMode;
	forkedFrom?: string;
	handoff?: boolean;
	needsWorkspacePrepare?: boolean;
	workspaceTargets?: DiscoveredWorkspaceTargets;
	baseSnapshotCache?: BaseSnapshotCache;
	predecessors?: ReadonlySet<string>;
	logicalRoots?: string[];
	saveAgent?: () => Promise<void>;
}

export const RESUME_ALLOWED_KEYS = new Set([
	"context",
	"after",
	"checks",
	"peers",
	"resume",
	"purpose",
	"task",
	"model",
	"provider",
	"thinking",
	"preset",
	"scope",
	"workspace",
	"workId",
	"workGoal",
]);

export const AGENT_NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,63}$/u;
export const DEFAULT_RETAINED_FINISHED_TERMINALS = 4;
const THINKING_LEVEL_SET = new Set<string>(TASK_THINKING_LEVELS);

export function sanitizeAgentSlug(raw: string): string {
	const cleaned = raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[-._]+|[-._]+$/g, "");
	return (cleaned || "cand").slice(0, 24);
}

export function revisionAncestors(
	records: readonly RevisionEntry[],
	ref: string,
	seen = new Set<string>(),
): Set<string> {
	if (seen.has(ref)) return seen;
	seen.add(ref);
	const item = records.find((record) => record.ref === ref);
	if (!item) return seen;
	if ("parentRef" in item) {
		revisionAncestors(records, item.parentRef, seen);
	} else if ("inputs" in item) {
		for (const input of item.inputs) revisionAncestors(records, input.ref, seen);
	}
	return seen;
}

export function selectLatestRevisionRef(
	records: readonly RevisionEntry[],
	runOrder?: ReadonlyMap<string, number>,
): string | undefined {
	if (records.length === 0) return undefined;
	const referenced = new Set<string>();
	for (const record of records) {
		if ("inputs" in record) {
			for (const input of record.inputs) referenced.add(input.ref);
		} else if ("parentRef" in record) {
			referenced.add(record.parentRef);
		}
	}
	const tips = records.filter((record) => !referenced.has(record.ref));
	const pool = tips.length > 0 ? tips : records;
	const rankKind = (record: RevisionEntry) => ("parentRef" in record ? 3 : "inputs" in record ? 2 : 1);
	const rankRun = (record: RevisionEntry) => {
		if (!runOrder) return 0;
		if ("inputs" in record) return Math.max(...record.inputs.map((input) => runOrder.get(input.runId) ?? -1));
		return runOrder.get(record.runId) ?? -1;
	};
	return [...pool]
		.sort((a, b) => rankKind(b) - rankKind(a) || rankRun(b) - rankRun(a) || b.ref.localeCompare(a.ref))
		.at(0)?.ref;
}

export function orderRevisionsTopologically(records: readonly RevisionEntry[]): RevisionEntry[] {
	const byRef = new Map(records.map((record) => [record.ref, record]));
	const ordered: RevisionEntry[] = [];
	const state = new Map<string, "visiting" | "visited">();
	const visit = (item: RevisionEntry) => {
		const current = state.get(item.ref);
		if (current === "visited") return;
		if (current === "visiting") throw new Error("Cycle detected in detached revision archive.");
		state.set(item.ref, "visiting");
		if ("inputs" in item) {
			for (const input of item.inputs) {
				const dep = byRef.get(input.ref);
				if (dep) visit(dep);
			}
		} else if ("parentRef" in item) {
			const dep = byRef.get(item.parentRef);
			if (dep) visit(dep);
		}
		state.set(item.ref, "visited");
		ordered.push(item);
	};
	for (const item of records.filter((r) => !("inputs" in r) && !("parentRef" in r))) visit(item);
	for (const item of records.filter((r) => "inputs" in r)) visit(item);
	for (const item of records.filter((r) => "parentRef" in r)) visit(item);
	return ordered;
}

export async function copyRegularFileIfPresent(src: string, dest: string): Promise<void> {
	const info = await lstat(src).catch(() => undefined);
	if (!info?.isFile() || info.isSymbolicLink()) return;
	await copyFile(src, dest);
}

export function expandCandidateRequest(
	request: TaskRequest,
	config: HeraldConfig,
	batchId: string,
	peerAuthorized = false,
): TaskRequest[] {
	if (request.base !== undefined) {
		if (typeof request.base !== "string" || !REVISION_REF.test(request.base)) throw new Error(NO_REVISION);
		if (
			(request.workspace !== undefined && request.workspace !== "worktree") ||
			(!peerAuthorized && request.purpose !== "review" && request.scope?.access === "read") ||
			[
				request.resume,
				request.cwd,
				request.fromCheckpoint,
				request.fromWorktree,
				request.candidates,
				request.after,
				request.fork,
				request.handoff,
				request.split,
			].some((value) => value !== undefined)
		) {
			throw new Error("base requires a fresh writer or review without other workspace or history sources.");
		}
		if (
			request.purpose === "review" &&
			(request.scope?.access === "write" || request.scope?.paths !== undefined || request.checks !== undefined)
		) {
			throw new Error("A revision review covers the full result. Omit paths, write access and checks.");
		}
		return [{ ...request, workspace: "worktree" }];
	}
	if (request.candidates === undefined) return [request];
	if (!Array.isArray(request.candidates) || request.candidates.length < 2 || request.candidates.length > 6) {
		throw new Error("candidates requires 2 to 6 candidate specs.");
	}
	if (request.resume !== undefined) {
		throw new Error("Cannot combine candidates with resume.");
	}
	if (request.handoff) {
		throw new Error("Cannot combine candidates with handoff.");
	}
	if (request.peers !== undefined) {
		throw new Error("Competition candidates cannot use peers.");
	}
	if (request.purpose === "review" || request.scope?.access === "read") {
		throw new Error(
			"candidates requires writable worktree execution and cannot be used with read-only or review tasks.",
		);
	}
	if (request.workspace === "inherit") {
		throw new Error('candidates requires isolated worktrees and cannot use workspace: "inherit".');
	}
	if (request.preset !== undefined || request.model !== undefined || request.provider !== undefined) {
		throw new Error("Specify preset, model, or provider inside each candidate entry instead of the parent task.");
	}

	const sharedWorkId = request.workId ?? `bestof-${batchId.slice(0, 8)}`;
	const basePrefix = sanitizeAgentSlug(request.name ?? "cand");
	const { candidates, ...baseRequest } = request;

	return candidates.map((cand, index) => {
		if (typeof cand === "string") {
			const trimmed = cand.trim();
			if (!trimmed) throw new Error(`Candidate #${index + 1} cannot be empty.`);
			if (config.modelPresets && Object.hasOwn(config.modelPresets, trimmed)) {
				const slug = sanitizeAgentSlug(trimmed);
				return {
					...baseRequest,
					workId: sharedWorkId,
					workspace: "worktree",
					name: `${basePrefix}-${index + 1}-${slug}`.slice(0, 64),
					preset: trimmed,
				};
			}
			if (Object.hasOwn(config.profiles, trimmed)) {
				const slug = sanitizeAgentSlug(trimmed);
				return {
					...baseRequest,
					workId: sharedWorkId,
					workspace: "worktree",
					name: `${basePrefix}-${index + 1}-${slug}`.slice(0, 64),
					profile: trimmed,
				};
			}
			let model = trimmed;
			let thinking: TaskThinkingLevel | undefined;
			const lastColon = trimmed.lastIndexOf(":");
			if (lastColon > 0) {
				const suffix = trimmed.slice(lastColon + 1);
				if (THINKING_LEVEL_SET.has(suffix)) {
					model = trimmed.slice(0, lastColon);
					thinking = suffix as TaskThinkingLevel;
				}
			}
			const slug = sanitizeAgentSlug(model.split("/").pop() ?? model);
			return {
				...baseRequest,
				workId: sharedWorkId,
				workspace: "worktree",
				name: `${basePrefix}-${index + 1}-${slug}`.slice(0, 64),
				model,
				...(thinking ? { thinking } : {}),
			};
		}

		if (
			cand.preset === undefined &&
			cand.profile === undefined &&
			cand.model === undefined &&
			cand.provider === undefined
		) {
			throw new Error(`Candidate #${index + 1} must specify a preset, profile, provider, or model.`);
		}
		const slugSource = cand.name ?? cand.preset ?? cand.profile ?? cand.model?.split("/").pop() ?? cand.provider ?? "m";
		const slug = sanitizeAgentSlug(slugSource);
		return {
			...baseRequest,
			workId: sharedWorkId,
			workspace: "worktree",
			name: cand.name ?? `${basePrefix}-${index + 1}-${slug}`.slice(0, 64),
			...(cand.profile !== undefined ? { profile: cand.profile } : {}),
			...(cand.preset !== undefined ? { preset: cand.preset } : {}),
			...(cand.provider !== undefined ? { provider: cand.provider } : {}),
			...(cand.model !== undefined ? { model: cand.model } : {}),
			...(cand.thinking !== undefined ? { thinking: cand.thinking } : {}),
		};
	});
}

export function persistRunState(job: Job, entry = job.entry): Promise<void> {
	return writeJsonAtomic(path.join(job.dir, "state.json"), entry);
}

export function cloneScope(scope?: TaskScope): TaskScope | undefined {
	if (!scope) return undefined;
	return { access: scope.access, ...(scope.paths && { paths: [...scope.paths] }) };
}

export function batchSnapshot(batch: Batch): BatchDetails {
	return {
		batchId: batch.id,
		background: batch.background,
		tasks: batch.jobs.map((job) => job.entry),
	};
}

export function resolveDependencies(
	request: TaskRequest,
	names: Map<string, number | "ambiguous">,
	batch: Job[],
	visible: Job[],
): Job[] {
	const { after } = request;
	if (after === undefined) return [];
	if (!Array.isArray(after) || !after.length || new Set(after).size !== after.length) {
		throw new Error("after requires a non-empty list of distinct agent names.");
	}
	if (request.handoff) throw new Error("Handoffs cannot wait for dependencies. Use a managed task.");
	return Array.from(after, (name) => {
		if (typeof name !== "string" || !AGENT_NAME_PATTERN.test(name) || uuid.test(name)) {
			throw new Error("Use only valid agent names in after, not IDs.");
		}
		const index = names.get(name);
		const prior =
			index === undefined ? visible.filter(({ entry }) => entry.name === name || entry.requestedName === name) : [];
		if (index === "ambiguous" || prior.length > 1) {
			throw new Error(`Ambiguous dependency '${name}'. Use a unique name.`);
		}
		const job = index === undefined ? prior[0] : batch[index];
		if (!job) throw new Error(`Unknown or forward dependency '${name}'. Name an earlier task in after.`);
		if (!admitted(job.entry) || job.entry.name !== name) {
			throw new Error(`Dependency '${name}' was rejected. Correct it before retrying.`);
		}
		if (job.entry.handoff) throw new Error(`Dependency '${name}' is a handoff. Use a managed task instead.`);
		return job;
	});
}

export function dependencyFailure(entry: BatchEntry): string | undefined {
	if (entry.status !== "completed" || entry.details?.status !== "completed") {
		return `did not complete (${entry.status})`;
	}
	const outcome = entryOutcome(entry);
	if (outcome !== "done") return `reported ${outcome}`;
	if (entry.base) return "has an isolated revision, not a change in Main";
	const tree = entry.details.worktree;
	if ((tree || entry.workspaceMode === "worktree") && tree?.state !== "applied" && tree?.state !== "empty") {
		return tree?.state === "ready" ? "has a pending patch. Apply it first" : "has no confirmed worktree result";
	}
	const review = entryReview(entry);
	if ((entry.purpose === "review" || review) && review?.verdict !== "pass") return "did not pass review";
	const check = entry.details.postEditCheck;
	const status = checkStatus(check);
	if (status === "failed") return "failed checks";
	if (
		entry.checks?.length &&
		(status !== "passed" ||
			entry.checks.length !== check?.results?.length ||
			entry.checks.some((command, i) => command !== check.results?.[i]?.command))
	) {
		return "has unverified declared checks";
	}
	return undefined;
}

export function classifyWorkAction(entry: Pick<BatchEntry, "purpose" | "scope">): "review" | "lookup" | "write" {
	if (entry.purpose === "review") return "review";
	if (entry.scope?.access === "read") return "lookup";
	return "write";
}

export async function validateWorkConstraints(
	workId: string | undefined,
	request: Pick<BatchEntry, "purpose" | "scope" | "agentId"> & { forkSourceAgentId?: string },
	dependencies: Job[],
	existingJobs: Job[],
	overlapsExisting: (job: Job) => boolean = () => true,
): Promise<void> {
	const action = classifyWorkAction(request);
	if (action === "review" && request.scope?.access !== "read") {
		throw new Error("Review tasks require read-only scope.");
	}
	if (!workId || action === "lookup") return;

	for (const job of existingJobs) {
		if (job.entry.workId !== workId || !admitted(job.entry)) continue;

		const previousAction = classifyWorkAction(job.entry);
		if (
			action === "review" &&
			previousAction === "write" &&
			(job.entry.agentId === request.agentId ||
				(request.forkSourceAgentId !== undefined && job.entry.agentId === request.forkSourceAgentId))
		) {
			throw new Error("A writer cannot review its own work. Start a fresh read-only reviewer.");
		}
		if (
			!job.ready &&
			!dependencies.includes(job) &&
			((action === "review" && previousAction === "write") || (action === "write" && previousAction === "review")) &&
			overlapsExisting(job)
		) {
			throw new Error(
				`Work ${workId} has a pending ${previousAction}. Wait for it to settle before dispatching a ${action}.`,
			);
		}
		if (
			job.entry.failureKind === "exit-unconfirmed" &&
			!(await exited(job.dir, { unconfirmed: true }).catch(() => false))
		) {
			throw new Error(`Worker exit unconfirmed for ${job.id}. Check its terminal before continuing this work.`);
		}
	}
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

export function effectiveProgressStatus(nextStatus: BatchEntry["status"], aborted: boolean): BatchEntry["status"] {
	if (aborted) return "stopping";
	if (isTerminal(nextStatus)) return "finalizing";
	return nextStatus;
}
