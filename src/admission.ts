import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { type AgentCatalog, type AgentDefinition, enforceAuthorityToolCeiling } from "./agent-catalog.ts";
import {
	OutputFileClaims,
	publishStagedOutputs,
	type QuarantinedArtifact,
	writeRunReportMarkdown,
} from "./artifacts.ts";
import { CHILD_EXCLUDED_TOOLS, type HeraldConfig, type PolicyTool, THINKING_LEVELS } from "./config.ts";
import type { CoreLaunch, Executor } from "./core.ts";
import {
	errorMessage,
	isNonBlankString,
	isPlainRecord,
	isWithinDirectory,
	readJson,
	writeJsonAtomic,
	writeJsonNew,
} from "./io.ts";
import {
	type CatalogModel,
	canAutoRetryOnQuota,
	QuotaCircuitBreaker,
	type RoutedModelPlan,
	type RoutedPanelSeat,
	routePanelModels,
	routeTaskModel,
} from "./model-router.ts";
import { isValidPeerAgentName, normalizePeerTargets } from "./peer.ts";
import type { ResourceClaim, RunQueue } from "./queue.ts";
import { isValidScope, overlaps, resolveScope } from "./scope.ts";
import type { HotWorktreeEntry } from "./snap-store.ts";
import {
	type Agent,
	acquireLease,
	claimHead,
	createForkSessionPlan,
	extractForkEntries,
	findSession,
	inferForkHistoryProvider,
	readAgentForkEntries,
} from "./storage.ts";
import {
	type ArtifactRecord,
	admitted,
	assignment,
	type BatchEntry,
	CAPABILITY_TIER_SET,
	type CapabilityTier,
	type ContextPack,
	DIVERSITY_POLICIES,
	type ExecutionEnv,
	entryOutcome,
	entryReview,
	type FailureKind,
	type GroupTopologyKind,
	type HeraldOutputV2,
	type HistorySpec,
	isSnapId,
	isTerminal,
	type ModelChoice,
	type ModelPlan,
	type ModelRequest,
	RequestRejected,
	type RunDetails,
	type RunReceiptV2,
	type SnapId,
	type SnapManifestV1,
	TASK_AUTHORITY_SET,
	type TargetRef,
	type TaskAuthority,
	type TaskPurpose,
	type TaskScope,
	UnconfirmedExit,
	validWork,
	type Workspace,
	type WorkspaceFileChange,
	type WorkspaceReport,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Constants & domain patterns
// ---------------------------------------------------------------------------

export const HERALD_GROUP_GOAL_ENTRY = "herald:group-goal-v1";
export const HERALD_CONTRACT_ENTRY = "herald:contract-v1";
export const PLANNING_MODE_ERROR =
	"pi-orchestrator is in planning mode: only fresh authority: 'read' exploration/review tasks are permitted until /orch exec or /orch off";

export const MIN_TOPOLOGY_SEATS = 2;
export const MAX_TOPOLOGY_SEATS = 6;
export const AGENT_NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,63}$/u;

const THINKING_LEVEL_SET = new Set<string>(THINKING_LEVELS);
const DIVERSITY_SET = new Set<string>(DIVERSITY_POLICIES);
const WORK_GOAL_MAX_CODE_POINTS = 160;
const WORK_GOAL_FORBIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const GIT_REF_FORBIDDEN = /[\s\0]/;

// ---------------------------------------------------------------------------
// Input, parsed spec, topology & port types
// ---------------------------------------------------------------------------

export type TopologySeatSpec =
	| string
	| (ModelRequest & {
			name?: string;
			agent?: string;
			profile?: string;
	  });

export interface TaskTopologySpec {
	kind: "race" | "panel";
	seats: ReadonlyArray<TopologySeatSpec>;
}

export interface TaskRequestV2 extends ModelRequest {
	task: string;
	name?: string;
	agent?: string;
	profile?: string;
	authority?: TaskAuthority;
	outputs?: string | readonly string[];
	space?: "shared" | "ephemeral" | "worktree" | { from: TargetRef } | { gitRef: string } | { snaps: readonly SnapId[] };
	from?: TargetRef;
	gitRef?: string;
	snaps?: readonly SnapId[];
	review?: boolean | { target?: TargetRef };
	purpose?: TaskPurpose;
	resume?: string;
	fork?: boolean | string;
	handoff?: boolean;
	split?: boolean;
	topology?: TaskTopologySpec;
	context?: ContextPack;
	checks?: readonly string[];
	after?: readonly string[];
	peers?: readonly string[];
	group?: string;
	workId?: string;
	goal?: string;
	workGoal?: string;
	cwd?: string;
	scopePaths?: readonly string[];
	scope?: TaskScope;
	preamble?: string | false;
	branchModelOverride?: { thinking: boolean };
}

export interface ExpandedTaskRequestV2 extends Omit<TaskRequestV2, "topology"> {
	groupTopology?: GroupTopologyKind;
	seatIndex?: number;
	preRoutedModel?: RoutedPanelSeat;
	candidateGroupId?: string;
}

export interface PriorAgentIdentity {
	agentId: string;
	runId?: string;
	name: string;
	agent?: string;
	profile?: string;
	authority?: TaskAuthority;
	purpose?: TaskPurpose;
	group?: string;
	workId?: string;
	contractHash?: string;
	forkedFrom?: string;
	candidateGroupId?: string;
	provider?: string;
	model?: string;
	thinking?: ModelThinkingLevel;
	baseline?: ModelChoice;
	cwd?: string;
	originCwd?: string;
	workspaceMode?: "inherit" | "worktree";
	snapId?: SnapId;
	outputs?: readonly string[];
	scope?: TaskScope;
}

export interface ParseTaskSpecOptions {
	catalog?: AgentCatalog | Readonly<Record<string, AgentDefinition>>;
	isProjectTrusted: boolean;
	isPlanning?: boolean;
	prior?: PriorAgentIdentity;
	activeContractHash?: string;
	groupTopology?: GroupTopologyKind;
	requireKnownAgent?: boolean;
	detachedGroup?: string;
}

export interface ParsedTaskSpecV2 {
	task: string;
	name?: string;
	agent?: string;
	agentDef?: AgentDefinition;
	env: ExecutionEnv;
	history: HistorySpec;
	outputs?: readonly string[];
	checks?: readonly string[];
	after: readonly string[];
	peers?: readonly string[];
	group?: string;
	goal?: string;
	groupTopology?: GroupTopologyKind;
	cwd?: string;
	scope?: TaskScope;
	context?: ContextPack;
	modelRequest: ModelRequest;
	handoff: boolean;
	split?: boolean;
	preamble?: string | false;
	purpose: TaskPurpose;
}

export interface ExpandTopologiesOptions {
	batchId: string;
	catalog?: AgentCatalog | Readonly<Record<string, AgentDefinition>>;
	config?: Pick<HeraldConfig, "modelPresets" | "allowCrossProviderResume">;
	parentModel: ModelChoice;
	catalogModels?: readonly CatalogModel[];
	breaker?: QuotaCircuitBreaker;
	isProjectTrusted: boolean;
	isPlanning?: boolean;
	detachedGroup?: string;
	nowMs?: number;
}

export interface BranchEntryAppender {
	appendEntry(customType: string, data?: unknown): void;
}

export interface BranchEntryLike {
	type: string;
	customType?: string;
	data?: unknown;
}

export interface BranchContractState {
	filePath: string;
	content: string;
	sha256: string;
}

export interface AdmissionJob {
	id: string;
	dir: string;
	entry: BatchEntry;
	background: boolean;
	ready: boolean;
	consumed: boolean;
	controller?: AbortController;
	logicalRoots?: string[];
	spaceKind?: "shared" | "ephemeral" | "worktree";
	autoQueuedBehind?: string[];
}

export interface AdmissionBatch {
	id: string;
	background: boolean;
	group?: string;
	groupTopology?: GroupTopologyKind;
	jobs: AdmissionJob[];
}

export interface AutoDependencyResolutionOptions {
	parsed: ParsedTaskSpecV2;
	logicalRoots: readonly string[];
	explicitDependencies: readonly AdmissionJob[];
	existingJobs: readonly AdmissionJob[];
	resumedAgentId?: string;
	fallbackRoot?: string;
}

export interface AutoDependencyResolutionResult {
	dependencies: AdmissionJob[];
	autoQueuedBehind: AdmissionJob[];
}

export interface PreparedWorktreeResult {
	agentDir: string;
	wsRoot: string;
	workerCwd: string;
	originRoot: string;
	reconstructedCheckout?: boolean;
	parentSnapId?: SnapId;
	baseGitRef?: string;
}

export interface PreparedEphemeralResult {
	runDir: string;
	checkoutDir: string;
	workerCwd: string;
	originRoot: string;
}

export interface MountedSnapInfo {
	snapId: SnapId;
	mountDir: string;
	label?: string;
	revision?: string;
}

export interface HotWorktreeCachePort {
	pin(agentId: string): void;
	unpin(agentId: string): void;
	register?(entry: HotWorktreeEntry): void;
	touch?(agentId: string): void;
	settleAndRegister(entry: HotWorktreeEntry, options?: { signal?: AbortSignal }): Promise<string[]>;
	evictIfNeeded?(options?: { signal?: AbortSignal }): Promise<string[]>;
}

export interface AdmissionSpacePort {
	readonly hotCache?: HotWorktreeCachePort;

	prepareWritableWorktree(options: {
		sessionDir: string;
		agentId: string;
		agentDir: string;
		runDir: string;
		originCwd: string;
		scopePaths?: readonly string[];
		signal?: AbortSignal;
	}): Promise<PreparedWorktreeResult>;

	resumeWritableWorktree?(options: {
		sessionDir: string;
		agentId: string;
		agentDir: string;
		runDir: string;
		originCwd: string;
		signal?: AbortSignal;
	}): Promise<PreparedWorktreeResult | undefined>;

	reconstructFromSnap(options: {
		sessionDir: string;
		snapId: SnapId;
		agentId: string;
		agentDir: string;
		runDir: string;
		originCwd: string;
		signal?: AbortSignal;
	}): Promise<PreparedWorktreeResult>;

	prepareFromGitRef(options: {
		sessionDir: string;
		gitRef: string;
		agentId: string;
		agentDir: string;
		runDir: string;
		originCwd: string;
		signal?: AbortSignal;
	}): Promise<PreparedWorktreeResult>;

	prepareEphemeral(options: {
		sessionDir: string;
		runId: string;
		runDir: string;
		originCwd: string;
		snapId?: SnapId;
		baseGitRef?: string;
		signal?: AbortSignal;
	}): Promise<PreparedEphemeralResult>;

	cleanupEphemeral(runDir: string, options?: { signal?: AbortSignal }): Promise<boolean>;

	exportMountedSnaps(
		snaps: readonly SnapId[],
		destRoot: string,
		options?: { sessionDir: string; signal?: AbortSignal },
	): Promise<MountedSnapInfo[]>;

	captureSettledSnap(options: {
		sessionDir: string;
		agentId: string;
		agentDir: string;
		runId: string;
		parentSessionId: string;
		originRoot: string;
		group?: string;
		parentSnapId?: SnapId;
		baseGitRef?: string;
		signal?: AbortSignal;
	}): Promise<SnapManifestV1>;
}

export interface AdmissionPlanV2 {
	job: AdmissionJob;
	parsed: ParsedTaskSpecV2;
	agent: Agent;
	agentDir: string;
	sessionDir: string;
	originCwd: string;
	isProjectTrusted: boolean;
	routedModel: RoutedModelPlan;
	dependencies: AdmissionJob[];
	explicitDependencyIds: ReadonlySet<string>;
	autoQueuedBehind: AdmissionJob[];
	logicalRoots: string[];
	workspace?: Workspace;
	exclusiveGroup?: string;
	sessionFile?: string;
	forked?: boolean;
	forkEntries?: SessionEntry[];
	forkParentSession?: string;
	contractFile?: string;
	contractHash?: string;
	stagedOutputsDir: string;
	baseTaskText: string;
	allowedTools?: string[];
	excludedTools: string[];
	systemPrompt?: string;
	preflightChecks?: string[];
	effectiveChecks?: string[];
	predecessors?: ReadonlySet<string>;
	saveAgent?: () => Promise<void>;
	priorSnapId?: SnapId;
	claims: OutputFileClaims;
}

export interface AdmissionCoordinatorOptions {
	sessionDir: string;
	parentSessionId: string;
	originCwd: string;
	isProjectTrusted: boolean;
	isPlanning?: boolean | (() => boolean);
	config?: Pick<HeraldConfig, "modelPresets" | "allowCrossProviderResume" | "sharedPrompt" | "worktree">;
	catalog?: AgentCatalog | Readonly<Record<string, AgentDefinition>>;
	parentModel: ModelChoice;
	catalogModels?: readonly CatalogModel[];
	availableHostTools?: readonly PolicyTool[];
	validateModel?: (
		choice: ModelChoice,
		options: { inherited: boolean; isResumeOrFork: boolean; priorProvider?: string },
	) => void;
	requireSessionFileOnResume?: boolean;
	outliveParent?: boolean;
	breaker?: QuotaCircuitBreaker;
	spacePort?: AdmissionSpacePort;
	queue?: Pick<RunQueue, "run">;
	execute: Executor;
	claims?: OutputFileClaims;
	groupGoals?: GroupGoalStore;
	contracts?: BranchContractStore;
	appender?: BranchEntryAppender;
	parentBranchEntries?: () => readonly SessionEntry[];
	parentSessionFile?: () => string | undefined;
	onProgress?: (job: AdmissionJob) => void;
	onWarn?: (error: unknown) => void;
	now?: () => number;
}

export interface AdmitBatchOptions {
	background?: boolean;
	isProjectTrusted?: boolean;
	isPlanning?: boolean;
	detachedGroup?: string;
	signal?: AbortSignal;
	nowMs?: number;
}

export interface AdmitBatchResult {
	batch: AdmissionBatch;
	plans: Map<AdmissionJob, AdmissionPlanV2>;
	output: HeraldOutputV2;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function resolveCatalogMap(
	catalog?: AgentCatalog | Readonly<Record<string, AgentDefinition>>,
): Readonly<Record<string, AgentDefinition>> | undefined {
	if (!catalog) return undefined;
	if ("agents" in catalog && isPlainRecord(catalog.agents) && Array.isArray(catalog.warnings)) {
		return catalog.agents as Readonly<Record<string, AgentDefinition>>;
	}
	return catalog as Readonly<Record<string, AgentDefinition>>;
}

function lookupAgentDef(
	catalog: AgentCatalog | Readonly<Record<string, AgentDefinition>> | undefined,
	name: string | undefined,
): AgentDefinition | undefined {
	if (!name || !catalog) return undefined;
	const map = resolveCatalogMap(catalog);
	if (!map || !Object.hasOwn(map, name)) return undefined;
	return map[name];
}

function normalizeGoalString(value: unknown): string | undefined {
	if (typeof value !== "string" || WORK_GOAL_FORBIDDEN.test(value)) return undefined;
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > WORK_GOAL_MAX_CODE_POINTS * 2) return undefined;
	if (Array.from(trimmed).length > WORK_GOAL_MAX_CODE_POINTS) return undefined;
	return trimmed;
}

function sanitizeSeatSlug(raw: string): string {
	const cleaned = raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[-._]+|[-._]+$/g, "");
	return (cleaned || "seat").slice(0, 24);
}

function normalizeOutputsInput(outputs: string | readonly string[] | undefined): string[] | undefined {
	if (outputs === undefined) return undefined;
	const rawList = typeof outputs === "string" ? [outputs] : outputs;
	if (!Array.isArray(rawList) || rawList.length === 0) {
		throw new Error("outputs must be a non-empty path or list of paths.");
	}
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of rawList) {
		if (!isNonBlankString(item)) {
			throw new Error("Each entry in outputs must be a non-empty string.");
		}
		const trimmed = item.trim();
		if (!seen.has(trimmed)) {
			seen.add(trimmed);
			out.push(trimmed);
		}
	}
	return out;
}

function normalizeChecksInput(checks: readonly string[] | undefined): string[] | undefined {
	if (checks === undefined) return undefined;
	if (!Array.isArray(checks) || checks.length === 0) {
		throw new Error("checks must be a non-empty list of commands when provided.");
	}
	const out: string[] = [];
	for (const cmd of checks) {
		if (!isNonBlankString(cmd)) {
			throw new Error("Each entry in checks must be a non-empty command string.");
		}
		out.push(cmd.trim());
	}
	return out;
}

function normalizeAfterInput(after: readonly string[] | undefined): string[] {
	if (after === undefined) return [];
	if (!Array.isArray(after) || after.length === 0) {
		throw new Error("after must be a non-empty array of task or run references.");
	}
	const seen = new Set<string>();
	const out: string[] = [];
	for (const ref of after) {
		if (!isNonBlankString(ref)) {
			throw new Error("Each entry in after must be a non-empty string.");
		}
		const trimmed = ref.trim();
		if (seen.has(trimmed)) {
			throw new Error(`Duplicate dependency in after: "${trimmed}".`);
		}
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out;
}

function validateGitRef(gitRef: string): string {
	const trimmed = gitRef.trim();
	if (!trimmed || trimmed.startsWith("-") || GIT_REF_FORBIDDEN.test(trimmed)) {
		throw new Error(`Invalid gitRef: ${JSON.stringify(gitRef)}.`);
	}
	return trimmed;
}

function validateModelRequestFields(request: ModelRequest): ModelRequest {
	const out: ModelRequest = {};
	if (request.preset !== undefined) {
		if (!isNonBlankString(request.preset)) throw new Error("preset must be a non-empty string.");
		out.preset = request.preset.trim();
	}
	if (request.provider !== undefined) {
		if (!isNonBlankString(request.provider)) throw new Error("provider must be a non-empty string.");
		out.provider = request.provider.trim();
	}
	if (request.model !== undefined) {
		if (!isNonBlankString(request.model)) throw new Error("model must be a non-empty string.");
		out.model = request.model.trim();
	}
	if (request.thinking !== undefined) {
		if (!THINKING_LEVEL_SET.has(request.thinking)) {
			throw new Error(`Invalid thinking level "${String(request.thinking)}".`);
		}
		out.thinking = request.thinking;
	}
	if (request.tier !== undefined) {
		if (!CAPABILITY_TIER_SET.has(request.tier)) {
			throw new Error(`Invalid capability tier "${String(request.tier)}".`);
		}
		out.tier = request.tier;
	}
	if (request.diversity !== undefined) {
		if (!DIVERSITY_SET.has(request.diversity)) {
			throw new Error(`Invalid diversity policy "${String(request.diversity)}".`);
		}
		out.diversity = request.diversity;
	}
	return out;
}

function sha256Text(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

async function writeTextAtomic(filePath: string, content: string, mode = 0o600): Promise<void> {
	await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
	const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
	await writeFile(tmpPath, content, { encoding: "utf8", mode });
	await rename(tmpPath, filePath);
}

// ---------------------------------------------------------------------------
// 1. Pure Boundary Parser: parseTaskSpecV2
// ---------------------------------------------------------------------------

/**
 * Parses and validates a flat v2 task request into a canonical `ParsedTaskSpecV2`
 * backed by the illegal-state-unrepresentable `ExecutionEnv` and `HistorySpec` unions.
 */
export function parseTaskSpecV2(request: TaskRequestV2, options: ParseTaskSpecOptions): ParsedTaskSpecV2 {
	if (!request || !isNonBlankString(request.task)) {
		throw new Error("Task must be a non-empty string.");
	}

	// Canonicalize agent / profile alias
	if (request.agent !== undefined && request.profile !== undefined && request.agent !== request.profile) {
		throw new Error(`Conflicting 'agent' ("${request.agent}") and 'profile' ("${request.profile}") values.`);
	}
	let requestedAgent = request.agent ?? request.profile;
	if (requestedAgent !== undefined) {
		if (!isNonBlankString(requestedAgent)) throw new Error("agent must be a non-empty string.");
		requestedAgent = requestedAgent.trim();
	}

	// Canonicalize group / workId alias
	if (request.group !== undefined && request.workId !== undefined && request.group !== request.workId) {
		throw new Error(`Conflicting 'group' ("${request.group}") and 'workId' ("${request.workId}") values.`);
	}
	const rawGroup = request.group ?? request.workId;

	// Canonicalize goal / workGoal alias
	if (request.goal !== undefined && request.workGoal !== undefined && request.goal !== request.workGoal) {
		throw new Error(`Conflicting 'goal' ("${request.goal}") and 'workGoal' ("${request.workGoal}") values.`);
	}
	const rawGoal = request.goal ?? request.workGoal;

	// Normalize review & purpose aliases
	if (request.purpose !== undefined && request.purpose !== "execute" && request.purpose !== "review") {
		throw new Error(`Invalid purpose "${String(request.purpose)}". Expected "execute" or "review".`);
	}
	if (request.review && request.purpose === "execute") {
		throw new Error('Cannot combine review: true with purpose: "execute".');
	}
	let reviewSpec: { target?: TargetRef } | undefined;
	if (request.review === true) {
		reviewSpec = {};
	} else if (isPlainRecord(request.review)) {
		const target = request.review.target;
		if (target !== undefined && !isNonBlankString(target)) {
			throw new Error("review.target must be a non-empty target reference.");
		}
		reviewSpec = target !== undefined ? { target: target.trim() } : {};
	} else if (request.purpose === "review" && request.review !== false) {
		reviewSpec = {};
	}
	const isReview = reviewSpec !== undefined;

	// Validate history spec (fresh | resume | fork)
	const hasResume = request.resume !== undefined;
	const hasFork = request.fork !== undefined && request.fork !== false;
	if (hasResume && hasFork) {
		throw new Error("Cannot combine 'resume' and 'fork'. Choose one.");
	}
	let history: HistorySpec;
	if (hasResume) {
		if (!isNonBlankString(request.resume)) {
			throw new Error("resume must be a non-empty agent or run reference.");
		}
		history = { kind: "resume", target: request.resume.trim() };
	} else if (hasFork) {
		if (request.fork === true) {
			history = { kind: "fork", from: "parent" };
		} else if (isNonBlankString(request.fork)) {
			history = { kind: "fork", from: request.fork.trim() };
		} else {
			throw new Error("fork must be true or a non-empty agent/run reference.");
		}
	} else {
		history = { kind: "fresh" };
	}

	// Resume idempotency (strip matching echoed identity) & no-privilege-escalation
	let requestedName = request.name;
	let requestedAuthority = request.authority;
	let effectiveGroup = rawGroup;

	if (history.kind === "resume") {
		if (options.isPlanning === true) {
			throw new Error(PLANNING_MODE_ERROR);
		}
		if (request.topology !== undefined) {
			throw new Error("Cannot combine 'resume' with 'topology'. Start fresh tasks for race or panel.");
		}
		if (request.handoff) {
			throw new Error("Cannot combine 'resume' with 'handoff'.");
		}
		if (request.from !== undefined || request.gitRef !== undefined || request.snaps !== undefined) {
			throw new Error("Cannot specify 'from', 'gitRef', or 'snaps' on resume.");
		}
		if (request.cwd !== undefined) {
			throw new Error("Cannot change 'cwd' on resume. Start a fresh agent.");
		}

		if (options.prior) {
			const prior = options.prior;
			const priorAgent = prior.agent ?? prior.profile;
			const priorAuthority: TaskAuthority = prior.authority ?? "write";
			const priorGroup = prior.group ?? prior.workId;

			// Contract hash consistency guard
			if (prior.contractHash !== options.activeContractHash) {
				throw new Error(
					"Active branch contract changed since this agent started. Spawn a fresh worker instead of resuming so session history stays consistent.",
				);
			}

			// Strip matching echoed name; reject mismatch
			if (requestedName !== undefined) {
				if (requestedName === prior.name) {
					requestedName = undefined;
				} else {
					throw new Error(
						`Cannot change agent name on resume (prior: "${prior.name}", requested: "${requestedName}"). Start a fresh agent.`,
					);
				}
			}

			// Strip matching echoed agent/profile; reject mismatch
			if (requestedAgent !== undefined) {
				if (priorAgent !== undefined && requestedAgent === priorAgent) {
					requestedAgent = undefined;
				} else {
					throw new Error(
						`Cannot change agent role on resume (prior: "${priorAgent ?? "none"}", requested: "${requestedAgent}"). Start a fresh agent.`,
					);
				}
			}

			// Strip matching echoed authority; reject any cross-mode change / privilege escalation
			if (requestedAuthority !== undefined) {
				if (requestedAuthority === priorAuthority) {
					requestedAuthority = undefined;
				} else {
					throw new Error(
						`Cannot change authority on resume (prior: "${priorAuthority}", requested: "${requestedAuthority}"). Start a fresh agent instead of escalating privileges.`,
					);
				}
			}

			// Group consistency on resume
			if (effectiveGroup !== undefined) {
				if (effectiveGroup !== priorGroup) {
					throw new Error(
						`Resume cannot change group (prior: "${priorGroup ?? "none"}", requested: "${effectiveGroup}"). Start a fresh agent.`,
					);
				}
			} else if (priorGroup !== undefined) {
				effectiveGroup = priorGroup;
			}
		}
	}

	// Resolve effective agent name & catalog definition
	const priorAgentName = history.kind === "resume" ? (options.prior?.agent ?? options.prior?.profile) : undefined;
	const effectiveAgentName = requestedAgent ?? priorAgentName;
	const catalogMap = resolveCatalogMap(options.catalog);
	const agentDef = lookupAgentDef(options.catalog, effectiveAgentName);
	if (effectiveAgentName !== undefined && catalogMap && !agentDef && options.requireKnownAgent !== false) {
		const available = Object.keys(catalogMap).sort().join(", ");
		throw new Error(`Unknown agent "${effectiveAgentName}".${available ? ` Available agents: ${available}.` : ""}`);
	}
	if (history.kind === "resume" && agentDef && agentDef.allowResume === false) {
		throw new RequestRejected({ code: "resume-disabled", profile: agentDef.name });
	}
	if (history.kind === "resume" && options.prior?.purpose === "review") {
		throw new RequestRejected({ code: "resume-disabled", profile: effectiveAgentName ?? "review" });
	}

	// Normalize outputs & checks
	const normalizedOutputs =
		request.outputs !== undefined
			? normalizeOutputsInput(request.outputs)
			: history.kind === "resume" && options.prior?.outputs?.length
				? [...options.prior.outputs]
				: undefined;
	const normalizedChecks = normalizeChecksInput(request.checks);
	const normalizedAfter = normalizeAfterInput(request.after);

	// Resolve authority across the 4-mode capability matrix
	if (requestedAuthority !== undefined && !TASK_AUTHORITY_SET.has(requestedAuthority)) {
		throw new Error(`Invalid authority "${String(requestedAuthority)}". Expected read, artifact, verify, or write.`);
	}
	let authority: TaskAuthority;
	if (history.kind === "resume" && options.prior?.authority !== undefined) {
		authority = options.prior.authority;
	} else if (requestedAuthority !== undefined) {
		authority = requestedAuthority;
	} else if (normalizedOutputs !== undefined && normalizedOutputs.length > 0) {
		authority = "artifact";
	} else if (isReview) {
		authority = "read";
	} else if (agentDef?.authority !== undefined) {
		authority = agentDef.authority;
	} else {
		authority = "write";
	}

	// Validate topology constraints if caller passed unexpanded topology directly into parseTaskSpecV2
	if (request.topology !== undefined) {
		const { kind, seats } = request.topology;
		if (kind !== "race" && kind !== "panel") {
			throw new Error(`Unknown topology kind "${String(kind)}". Expected "race" or "panel".`);
		}
		if (!Array.isArray(seats) || seats.length < MIN_TOPOLOGY_SEATS || seats.length > MAX_TOPOLOGY_SEATS) {
			throw new Error(`Topology "${kind}" requires between ${MIN_TOPOLOGY_SEATS} and ${MAX_TOPOLOGY_SEATS} seats.`);
		}
		if (request.peers && request.peers.length > 0) {
			throw new Error(`Topology "${kind}" cannot be combined with 'peers'.`);
		}
		if (request.handoff) {
			throw new Error(`Topology "${kind}" cannot be combined with 'handoff'.`);
		}
		if (kind === "race" && authority !== "write") {
			throw new Error(`Topology "race" requires authority: "write" (resolved "${authority}").`);
		}
		if (kind === "panel" && authority !== "read" && authority !== "verify") {
			throw new Error(`Topology "panel" requires authority: "read" or "verify" (resolved "${authority}").`);
		}
	}

	// pi-orchestrator planning gate
	if (options.isPlanning === true) {
		if (
			authority !== "read" ||
			history.kind !== "fresh" ||
			request.handoff === true ||
			request.topology?.kind === "race"
		) {
			throw new Error(PLANNING_MODE_ERROR);
		}
	}

	// Trust gate: artifact, verify, and write require trusted project; read works everywhere
	if ((authority === "artifact" || authority === "verify" || authority === "write") && !options.isProjectTrusted) {
		throw new Error(
			`Authority "${authority}" requires a trusted project. Only authority: "read" is permitted in untrusted projects.`,
		);
	}

	// Validate mutual exclusivity of space sources (from | gitRef | snaps)
	let spaceString: "shared" | "ephemeral" | "worktree" | undefined;
	let spaceFrom: TargetRef | undefined;
	let spaceGitRef: string | undefined;
	let spaceSnaps: readonly SnapId[] | undefined;
	if (typeof request.space === "string") {
		if (request.space !== "shared" && request.space !== "ephemeral" && request.space !== "worktree") {
			throw new Error(
				`Invalid space "${String(request.space)}". Expected "shared", "ephemeral", "worktree", or an object.`,
			);
		}
		spaceString = request.space;
	} else if (request.space !== undefined) {
		if (!isPlainRecord(request.space)) {
			throw new Error('space must be "shared", "ephemeral", "worktree", or { from | gitRef | snaps }.');
		}
		const spaceObj = request.space as Record<string, unknown>;
		const spaceKeys = Object.keys(spaceObj).filter((k) => spaceObj[k] !== undefined);
		if (spaceKeys.length !== 1) {
			throw new Error("Object-valued space must specify exactly one of 'from', 'gitRef', or 'snaps'.");
		}
		const key = spaceKeys[0];
		if (key === "from") {
			spaceFrom = spaceObj.from as TargetRef;
		} else if (key === "gitRef") {
			spaceGitRef = spaceObj.gitRef as string;
		} else if (key === "snaps") {
			spaceSnaps = spaceObj.snaps as readonly SnapId[];
		} else {
			throw new Error(`Unknown space key "${String(key)}". Expected 'from', 'gitRef', or 'snaps'.`);
		}
	}

	if (request.from !== undefined && spaceFrom !== undefined && request.from.trim() !== String(spaceFrom).trim()) {
		throw new Error("Conflicting 'from' and 'space.from' values.");
	}
	if (
		request.gitRef !== undefined &&
		spaceGitRef !== undefined &&
		request.gitRef.trim() !== String(spaceGitRef).trim()
	) {
		throw new Error("Conflicting 'gitRef' and 'space.gitRef' values.");
	}
	if (request.snaps !== undefined && spaceSnaps !== undefined) {
		throw new Error("Specify either 'snaps' or 'space.snaps', not both.");
	}
	const rawFrom = request.from ?? spaceFrom;
	const rawGitRef = request.gitRef ?? spaceGitRef;
	const rawSnaps = request.snaps ?? spaceSnaps;

	if (history.kind === "resume" && (rawFrom !== undefined || rawGitRef !== undefined || rawSnaps !== undefined)) {
		throw new Error("Cannot specify 'from', 'gitRef', or 'snaps' on resume.");
	}

	const sourceCount =
		(rawFrom !== undefined ? 1 : 0) + (rawGitRef !== undefined ? 1 : 0) + (rawSnaps !== undefined ? 1 : 0);
	if (sourceCount > 1) {
		throw new Error("Specify at most one of 'from', 'gitRef', or 'snaps'.");
	}
	const validatedFrom =
		rawFrom !== undefined
			? (() => {
					if (!isNonBlankString(rawFrom)) throw new Error("from must be a non-empty target reference.");
					return rawFrom.trim();
				})()
			: undefined;
	const validatedGitRef = rawGitRef !== undefined ? validateGitRef(rawGitRef) : undefined;
	const validatedSnaps =
		rawSnaps !== undefined
			? (() => {
					if (!Array.isArray(rawSnaps) || rawSnaps.length === 0) {
						throw new Error("snaps must be a non-empty array of SnapIds.");
					}
					const unique: SnapId[] = [];
					const seen = new Set<string>();
					for (const item of rawSnaps) {
						if (!isSnapId(item)) {
							throw new Error(`Invalid SnapId in snaps: "${String(item)}". Expected format s:<24-hex>.`);
						}
						if (!seen.has(item)) {
							seen.add(item);
							unique.push(item);
						}
					}
					return unique;
				})()
			: undefined;

	// Strict ExecutionEnv validation per authority
	let env: ExecutionEnv;
	if (authority === "read") {
		if (normalizedOutputs !== undefined) {
			throw new Error(
				'Authority "read" forbids outputs. Use authority: "artifact" (or omit authority) to write outputs.',
			);
		}
		if (normalizedChecks !== undefined) {
			throw new Error('Authority "read" forbids checks.');
		}
		if (request.handoff) {
			throw new Error('Authority "read" forbids handoff.');
		}
		if (validatedGitRef !== undefined) {
			throw new Error('Authority "read" forbids gitRef. Use { from } or { snaps }, or authority: "verify".');
		}
		if (spaceString === "worktree" || spaceString === "ephemeral") {
			throw new Error(`Authority "read" forbids space: "${spaceString}". Use "shared", { from }, or { snaps }.`);
		}
		if (
			spaceString === "shared" &&
			(validatedFrom !== undefined || validatedSnaps !== undefined || reviewSpec?.target !== undefined)
		) {
			throw new Error('Cannot combine space: "shared" with "from", "snaps", or "review.target".');
		}

		if (reviewSpec?.target !== undefined && validatedFrom !== undefined && reviewSpec.target !== validatedFrom) {
			throw new Error(`review.target ("${reviewSpec.target}") must match space source 'from' ("${validatedFrom}").`);
		}
		if (
			reviewSpec?.target !== undefined &&
			validatedSnaps !== undefined &&
			(validatedSnaps.length !== 1 || validatedSnaps[0] !== reviewSpec.target)
		) {
			throw new Error(`review.target ("${reviewSpec.target}") conflicts with multi-snap space source 'snaps'.`);
		}
		const effectiveReviewFrom = validatedFrom ?? reviewSpec?.target;
		const space: "shared" | { from: TargetRef } | { snaps: readonly SnapId[] } = validatedSnaps
			? { snaps: validatedSnaps }
			: effectiveReviewFrom
				? { from: effectiveReviewFrom }
				: "shared";
		const effectiveReview = reviewSpec
			? {
					...(effectiveReviewFrom !== undefined ? { target: effectiveReviewFrom } : {}),
				}
			: undefined;

		env = {
			authority: "read",
			space,
			...(effectiveReview ? { review: effectiveReview } : {}),
		};
	} else if (authority === "artifact") {
		if (!normalizedOutputs || normalizedOutputs.length === 0) {
			throw new Error('Authority "artifact" requires non-empty outputs.');
		}
		if (isReview) {
			throw new Error('Authority "artifact" cannot be combined with review. Use authority: "read" for reviews.');
		}
		if (normalizedChecks !== undefined) {
			throw new Error('Authority "artifact" forbids checks.');
		}
		if (request.handoff) {
			throw new Error('Authority "artifact" forbids handoff.');
		}
		if (validatedGitRef !== undefined) {
			throw new Error('Authority "artifact" forbids gitRef. Use "shared", { from }, or { snaps }.');
		}
		if (spaceString === "worktree" || spaceString === "ephemeral") {
			throw new Error(`Authority "artifact" forbids space: "${spaceString}". Use "shared", { from }, or { snaps }.`);
		}
		if (spaceString === "shared" && (validatedFrom !== undefined || validatedSnaps !== undefined)) {
			throw new Error('Cannot combine space: "shared" with "from" or "snaps".');
		}
		const space: "shared" | { from: TargetRef } | { snaps: readonly SnapId[] } = validatedSnaps
			? { snaps: validatedSnaps }
			: validatedFrom
				? { from: validatedFrom }
				: "shared";

		env = {
			authority: "artifact",
			space,
			outputs: normalizedOutputs,
		};
	} else if (authority === "verify") {
		if (isReview) {
			throw new Error('Authority "verify" cannot be combined with review. Use authority: "read" for reviews.');
		}
		if (spaceString === "shared" || spaceString === "worktree") {
			throw new Error(
				`Authority "verify" requires a disposable checkout and forbids space: "${spaceString}". Use "ephemeral", { from }, or { gitRef }.`,
			);
		}
		if (validatedSnaps !== undefined) {
			throw new Error('Authority "verify" forbids snaps. Use "ephemeral", { from }, or { gitRef }.');
		}
		if (request.handoff) {
			throw new Error('Authority "verify" forbids handoff.');
		}
		if (history.kind === "resume") {
			throw new Error('Authority "verify" forbids resume. Start a fresh verification run.');
		}
		if (request.peers && request.peers.length > 0) {
			throw new Error('Authority "verify" forbids peers.');
		}
		if (normalizedChecks !== undefined) {
			throw new Error(
				'Authority "verify" forbids checks; run verification commands directly inside the ephemeral checkout.',
			);
		}

		const space: "ephemeral" | { from: TargetRef } | { gitRef: string } = validatedFrom
			? { from: validatedFrom }
			: validatedGitRef
				? { gitRef: validatedGitRef }
				: "ephemeral";

		env = {
			authority: "verify",
			space,
			...(normalizedOutputs ? { outputs: normalizedOutputs } : {}),
		};
	} else {
		// authority === "write"
		if (isReview) {
			throw new Error('Authority "write" cannot be combined with review. Use authority: "read" for reviews.');
		}
		if (validatedSnaps !== undefined) {
			throw new Error('Authority "write" forbids snaps. Use "shared", "worktree", { from }, or { gitRef }.');
		}
		if (spaceString === "ephemeral") {
			throw new Error('Authority "write" forbids space: "ephemeral". Use "worktree" or authority: "verify".');
		}
		const isRace = request.topology?.kind === "race" || options.groupTopology === "race";
		if (spaceString === "shared" && (validatedFrom !== undefined || validatedGitRef !== undefined || isRace)) {
			throw new Error(
				'Cannot use space: "shared" with "from", "gitRef", or topology "race". Use an isolated worktree.',
			);
		}
		const priorWriteSpace =
			history.kind === "resume" && options.prior?.workspaceMode !== undefined
				? options.prior.workspaceMode === "worktree"
					? ("worktree" as const)
					: ("shared" as const)
				: undefined;
		if (priorWriteSpace !== undefined && spaceString !== undefined && spaceString !== priorWriteSpace) {
			throw new Error(
				`Cannot change workspace space on resume (prior: "${priorWriteSpace}", requested: "${spaceString}"). Start a fresh agent.`,
			);
		}
		const space: "shared" | "worktree" | { from: TargetRef } | { gitRef: string } = validatedFrom
			? { from: validatedFrom }
			: validatedGitRef
				? { gitRef: validatedGitRef }
				: isRace
					? "worktree"
					: (spaceString ?? priorWriteSpace ?? "shared");

		if (options.detachedGroup !== undefined && space === "shared") {
			throw new Error(
				'Detached mode forbids authority: "write" with space: "shared". Use an isolated worktree, from, or gitRef.',
			);
		}

		env = {
			authority: "write",
			space,
			...(normalizedChecks ? { checks: normalizedChecks } : {}),
			...(normalizedOutputs ? { outputs: normalizedOutputs } : {}),
		};
	}

	// Detached mode requires every task to belong to detachedGroup
	if (options.detachedGroup !== undefined) {
		if (effectiveGroup !== undefined && effectiveGroup !== options.detachedGroup) {
			throw new Error(`Detached mode requires group "${options.detachedGroup}" (received "${effectiveGroup}").`);
		}
		effectiveGroup = options.detachedGroup;
	}

	// Validate group & goal
	if (effectiveGroup !== undefined && !validWork({ workId: effectiveGroup })) {
		throw new Error(`Invalid group "${effectiveGroup}". Use a short alias (1-64 chars), not a UUID.`);
	}
	let normalizedGoal: string | undefined;
	if (rawGoal !== undefined) {
		if (!effectiveGroup) {
			throw new Error("goal requires a group.");
		}
		normalizedGoal = normalizeGoalString(rawGoal);
		if (!normalizedGoal) {
			throw new Error("goal must be a single line of 1-160 characters without control or bidi characters.");
		}
	}

	// Validate name
	const effectiveName = requestedName ?? (history.kind === "resume" ? options.prior?.name : undefined);
	if (effectiveName !== undefined && !AGENT_NAME_PATTERN.test(effectiveName)) {
		throw new Error(`Invalid agent name "${effectiveName}".`);
	}

	// Validate peers
	let normalizedPeers: string[] | undefined;
	if (request.peers !== undefined && request.peers.length > 0) {
		if (!effectiveGroup) {
			throw new Error("peers requires a shared group (workId).");
		}
		if (isReview) {
			throw new Error("Review tasks cannot use 'peers'.");
		}
		if (request.handoff) {
			throw new Error("Handoff tasks cannot use 'peers'.");
		}
		if (!effectiveName) {
			throw new Error("peers requires an explicit agent name.");
		}
		normalizedPeers = normalizePeerTargets(request.peers);
		if (effectiveName !== undefined) {
			if (!isValidPeerAgentName(effectiveName)) {
				throw new Error(`Invalid peer agent name "${effectiveName}".`);
			}
			if (normalizedPeers.includes(effectiveName)) {
				throw new Error("A task cannot list its own name in peers.");
			}
		}
	}

	// Validate scope / scopePaths
	if (request.scope !== undefined && request.scopePaths !== undefined) {
		throw new Error("Specify either 'scope' or 'scopePaths', not both.");
	}
	let scope: TaskScope | undefined;
	if (request.scope !== undefined) {
		if (!isValidScope(request.scope)) {
			throw new Error("Invalid scope. Specify read or write and cwd-relative paths without '..'.");
		}
		if ((authority === "read" || authority === "artifact") && request.scope.access === "write") {
			throw new Error(`Authority "${authority}" cannot use scope.access: "write".`);
		}
		scope = {
			access: request.scope.access,
			...(request.scope.paths ? { paths: [...request.scope.paths] } : {}),
		};
	} else if (request.scopePaths !== undefined) {
		const access: "read" | "write" = authority === "read" || authority === "artifact" ? "read" : "write";
		const candidate: TaskScope = { access, paths: [...request.scopePaths] };
		if (!isValidScope(candidate)) {
			throw new Error("Invalid scopePaths. Provide non-empty cwd-relative paths without '..'.");
		}
		scope = candidate;
	} else if (history.kind === "resume" && options.prior?.scope !== undefined) {
		scope = {
			access: options.prior.scope.access,
			...(options.prior.scope.paths ? { paths: [...options.prior.scope.paths] } : {}),
		};
	}

	// Validate preamble
	if (request.preamble !== undefined && request.preamble !== false && !isNonBlankString(request.preamble)) {
		throw new Error("preamble must be a non-empty string or false.");
	}

	const isIndependentCheck = isReview || authority === "verify";
	const hasExplicitModelChoice =
		request.preset !== undefined ||
		request.model !== undefined ||
		request.provider !== undefined ||
		agentDef?.preset !== undefined ||
		agentDef?.model !== undefined;
	const defaultTier =
		history.kind !== "resume" &&
		isIndependentCheck &&
		!hasExplicitModelChoice &&
		request.tier === undefined &&
		agentDef?.tier === undefined
			? ("deep" as const)
			: request.tier;
	const defaultDiversity =
		history.kind !== "resume" &&
		isIndependentCheck &&
		!hasExplicitModelChoice &&
		request.diversity === undefined &&
		agentDef?.diversity === undefined
			? ("cross-family" as const)
			: request.diversity;

	const modelRequest = validateModelRequestFields({
		preset: request.preset,
		provider: request.provider,
		model: request.model,
		thinking: request.thinking,
		tier: defaultTier,
		diversity: defaultDiversity,
	});

	return {
		task: request.task,
		...(effectiveName !== undefined ? { name: effectiveName } : {}),
		...(effectiveAgentName !== undefined ? { agent: effectiveAgentName } : {}),
		...(agentDef ? { agentDef } : {}),
		env,
		history,
		...(normalizedOutputs ? { outputs: normalizedOutputs } : {}),
		...(normalizedChecks ? { checks: normalizedChecks } : {}),
		after: normalizedAfter,
		...(normalizedPeers ? { peers: normalizedPeers } : {}),
		...(effectiveGroup !== undefined ? { group: effectiveGroup } : {}),
		...(normalizedGoal !== undefined ? { goal: normalizedGoal } : {}),
		...(options.groupTopology ? { groupTopology: options.groupTopology } : {}),
		...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
		...(scope ? { scope } : {}),
		...(request.context !== undefined ? { context: request.context } : {}),
		modelRequest,
		handoff: Boolean(request.handoff),
		...(request.split !== undefined ? { split: request.split } : {}),
		...(request.preamble !== undefined ? { preamble: request.preamble } : {}),
		purpose: isReview ? "review" : "execute",
	};
}

// ---------------------------------------------------------------------------
// 2. Topology Expander: expandTaskTopologiesV2 (race & panel)
// ---------------------------------------------------------------------------

interface ParsedSeatEntry {
	explicitName?: string;
	seatLabel?: string;
	agent?: string;
	modelRequest: ModelRequest;
	slugSource: string;
}

function parseSeatSpec(
	seat: TopologySeatSpec,
	index: number,
	kind: "race" | "panel",
	catalog: AgentCatalog | Readonly<Record<string, AgentDefinition>> | undefined,
	config: Pick<HeraldConfig, "modelPresets"> | undefined,
): ParsedSeatEntry {
	const catalogMap = resolveCatalogMap(catalog);
	if (typeof seat === "string") {
		const trimmed = seat.trim();
		if (!trimmed) {
			throw new Error(`Topology "${kind}" seat #${index + 1} cannot be empty.`);
		}
		if (config?.modelPresets && Object.hasOwn(config.modelPresets, trimmed)) {
			return { modelRequest: { preset: trimmed }, slugSource: trimmed };
		}
		if (catalogMap && Object.hasOwn(catalogMap, trimmed)) {
			return { agent: trimmed, modelRequest: {}, slugSource: trimmed };
		}
		if (CAPABILITY_TIER_SET.has(trimmed)) {
			return { modelRequest: { tier: trimmed as CapabilityTier }, slugSource: trimmed };
		}
		if (trimmed.includes("/")) {
			let model = trimmed;
			let thinking: ModelThinkingLevel | undefined;
			const lastColon = trimmed.lastIndexOf(":");
			if (lastColon > 0) {
				const suffix = trimmed.slice(lastColon + 1);
				if (THINKING_LEVEL_SET.has(suffix)) {
					model = trimmed.slice(0, lastColon);
					thinking = suffix as ModelThinkingLevel;
				}
			}
			const slugSource = model.split("/").pop() ?? model;
			return {
				modelRequest: { model, ...(thinking ? { thinking } : {}) },
				slugSource,
			};
		}
		if (kind === "panel") {
			// Bare label for a panel seat (e.g., "security", "correctness") — model is auto-routed across families.
			return { seatLabel: trimmed, modelRequest: {}, slugSource: trimmed };
		}
		// For race, treat unrecognized bare string as a preset alias (validated by router)
		return { modelRequest: { preset: trimmed }, slugSource: trimmed };
	}

	if (!isPlainRecord(seat)) {
		throw new Error(`Topology "${kind}" seat #${index + 1} must be a string or seat config object.`);
	}
	const seatObj = seat as ModelRequest & { name?: string; agent?: string; profile?: string };
	if (seatObj.agent !== undefined && seatObj.profile !== undefined && seatObj.agent !== seatObj.profile) {
		throw new Error(`Topology "${kind}" seat #${index + 1} has conflicting 'agent' and 'profile'.`);
	}
	const seatAgent = seatObj.agent ?? seatObj.profile;
	if (seatAgent !== undefined && !isNonBlankString(seatAgent)) {
		throw new Error(`Topology "${kind}" seat #${index + 1} agent must be a non-empty string.`);
	}
	const modelRequest = validateModelRequestFields({
		preset: seatObj.preset,
		provider: seatObj.provider,
		model: seatObj.model,
		thinking: seatObj.thinking,
		tier: seatObj.tier,
		diversity: seatObj.diversity,
	});
	const explicitName = isNonBlankString(seatObj.name) ? seatObj.name.trim() : undefined;
	const slugSource =
		explicitName ??
		modelRequest.preset ??
		seatAgent ??
		modelRequest.model?.split("/").pop() ??
		modelRequest.tier ??
		modelRequest.provider ??
		"seat";

	return {
		...(explicitName ? { explicitName } : {}),
		...(seatAgent ? { agent: seatAgent.trim() } : {}),
		modelRequest,
		slugSource,
	};
}

function resolveTopologyEffectiveAuthority(
	request: TaskRequestV2,
	catalog: AgentCatalog | Readonly<Record<string, AgentDefinition>> | undefined,
): TaskAuthority {
	if (request.authority !== undefined) return request.authority;
	const outputs = normalizeOutputsInput(request.outputs);
	if (outputs && outputs.length > 0) return "artifact";
	if (request.review || request.purpose === "review") return "read";
	const agentDef = lookupAgentDef(catalog, request.agent ?? request.profile);
	if (agentDef?.authority !== undefined) return agentDef.authority;
	if (request.topology?.kind === "panel") {
		return request.space === "ephemeral" ? "verify" : "read";
	}
	return "write";
}

/**
 * Expands `topology: { kind: "race" | "panel", seats }` tasks into concrete flat tasks.
 * Non-topology tasks pass through untouched (with topology omitted).
 */
export function expandTaskTopologiesV2(
	requests: readonly TaskRequestV2[],
	options: ExpandTopologiesOptions,
): ExpandedTaskRequestV2[] {
	const batchPrefix = options.batchId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "batch";
	const expanded: ExpandedTaskRequestV2[] = [];

	for (const request of requests) {
		if (request.topology === undefined) {
			const { topology: _ignored, ...rest } = request;
			expanded.push(rest);
			continue;
		}

		const { kind, seats } = request.topology;
		if (kind !== "race" && kind !== "panel") {
			throw new Error(`Unknown topology kind "${String(kind)}". Expected "race" or "panel".`);
		}
		if (!Array.isArray(seats) || seats.length < MIN_TOPOLOGY_SEATS || seats.length > MAX_TOPOLOGY_SEATS) {
			throw new Error(
				`Topology "${kind}" requires between ${MIN_TOPOLOGY_SEATS} and ${MAX_TOPOLOGY_SEATS} seats (received ${Array.isArray(seats) ? seats.length : 0}).`,
			);
		}
		if (request.peers && request.peers.length > 0) {
			throw new Error(`Topology "${kind}" forbids 'peers'.`);
		}
		if (request.resume !== undefined) {
			throw new Error(`Topology "${kind}" forbids 'resume'.`);
		}
		if (request.handoff) {
			throw new Error(`Topology "${kind}" forbids 'handoff'.`);
		}

		const effectiveAuthority = resolveTopologyEffectiveAuthority(request, options.catalog);

		if (options.isPlanning === true) {
			if (kind === "race" || effectiveAuthority !== "read") {
				throw new Error(PLANNING_MODE_ERROR);
			}
		}

		const { topology: _topology, ...baseWithoutTopology } = request;
		const baseGroup = request.group ?? request.workId;
		if (options.detachedGroup !== undefined && baseGroup !== undefined && baseGroup !== options.detachedGroup) {
			throw new Error(`Detached mode requires group "${options.detachedGroup}" (received "${baseGroup}").`);
		}
		const sharedGroup = options.detachedGroup ?? baseGroup ?? `${kind}-${batchPrefix}`;
		const basePrefix = sanitizeSeatSlug(request.name ?? kind);
		const candidateGroupId = randomUUID();
		const usedNames = new Set<string>();

		const allocateSeatName = (parsedSeat: ParsedSeatEntry, seatIdx: number, fallbackSlug?: string): string => {
			if (parsedSeat.explicitName) {
				if (!AGENT_NAME_PATTERN.test(parsedSeat.explicitName)) {
					throw new Error(`Invalid topology seat name "${parsedSeat.explicitName}".`);
				}
				if (usedNames.has(parsedSeat.explicitName)) {
					throw new Error(`Duplicate topology seat name "${parsedSeat.explicitName}".`);
				}
				usedNames.add(parsedSeat.explicitName);
				return parsedSeat.explicitName;
			}
			const slug = sanitizeSeatSlug(fallbackSlug ?? parsedSeat.slugSource);
			let candidate = `${basePrefix}-${seatIdx + 1}-${slug}`.slice(0, 64);
			let suffix = 2;
			while (usedNames.has(candidate)) {
				candidate = `${basePrefix}-${seatIdx + 1}-${slug}-${suffix++}`.slice(0, 64);
			}
			usedNames.add(candidate);
			return candidate;
		};

		if (kind === "race") {
			if (effectiveAuthority !== "write") {
				throw new Error(
					`Topology "race" requires authority: "write" (resolved "${effectiveAuthority}"). Use topology: "panel" for read or verify.`,
				);
			}
			const spaceHasSnaps = isPlainRecord(request.space) && "snaps" in request.space;
			const spaceHasFromOrGitRef =
				isPlainRecord(request.space) && ("from" in request.space || "gitRef" in request.space);
			if (request.space === "shared" || request.space === "ephemeral" || request.snaps !== undefined || spaceHasSnaps) {
				throw new Error(
					'Topology "race" requires an isolated writable workspace ("worktree", { from }, or { gitRef }).',
				);
			}

			const parsedSeats = seats.map((seat, idx) => parseSeatSpec(seat, idx, "race", options.catalog, options.config));
			const raceSpace =
				request.from !== undefined || request.gitRef !== undefined || spaceHasFromOrGitRef
					? request.space
					: ("worktree" as const);

			for (let idx = 0; idx < parsedSeats.length; idx++) {
				const seat = parsedSeats[idx];
				if (!seat) continue;
				const seatName = allocateSeatName(seat, idx);
				const seatAgent = seat.agent ?? baseWithoutTopology.agent ?? baseWithoutTopology.profile;
				expanded.push({
					...baseWithoutTopology,
					name: seatName,
					...(seatAgent !== undefined ? { agent: seatAgent, profile: undefined } : {}),
					authority: "write",
					...(raceSpace !== undefined ? { space: raceSpace } : {}),
					group: sharedGroup,
					workId: undefined,
					groupTopology: "race",
					seatIndex: idx,
					candidateGroupId,
					preset: seat.modelRequest.preset ?? baseWithoutTopology.preset,
					provider: seat.modelRequest.provider ?? baseWithoutTopology.provider,
					model: seat.modelRequest.model ?? baseWithoutTopology.model,
					thinking: seat.modelRequest.thinking ?? baseWithoutTopology.thinking,
					tier: seat.modelRequest.tier ?? baseWithoutTopology.tier,
					diversity: seat.modelRequest.diversity ?? baseWithoutTopology.diversity,
				});
			}
			continue;
		}

		// kind === "panel"
		if (effectiveAuthority !== "read" && effectiveAuthority !== "verify") {
			throw new Error(
				`Topology "panel" requires authority: "read" or "verify" (resolved "${effectiveAuthority}"). Use topology: "race" for competing writes.`,
			);
		}

		const parsedSeats = seats.map((seat, idx) => parseSeatSpec(seat, idx, "panel", options.catalog, options.config));
		const baseAgentName = baseWithoutTopology.agent ?? baseWithoutTopology.profile;
		const baseAgentDef = lookupAgentDef(options.catalog, baseAgentName);

		const routedSeats = routePanelModels({
			seats: parsedSeats.map((seat, idx) => {
				const seatAgentName = seat.agent ?? baseAgentName;
				const seatAgentDef = lookupAgentDef(options.catalog, seatAgentName);
				const mergedRequest: ModelRequest = {
					...(baseWithoutTopology.preset !== undefined ? { preset: baseWithoutTopology.preset } : {}),
					...(baseWithoutTopology.provider !== undefined ? { provider: baseWithoutTopology.provider } : {}),
					...(baseWithoutTopology.model !== undefined ? { model: baseWithoutTopology.model } : {}),
					...(baseWithoutTopology.thinking !== undefined ? { thinking: baseWithoutTopology.thinking } : {}),
					...(baseWithoutTopology.tier !== undefined ? { tier: baseWithoutTopology.tier } : {}),
					...(baseWithoutTopology.diversity !== undefined ? { diversity: baseWithoutTopology.diversity } : {}),
					...seat.modelRequest,
				};
				const hasRequest = Object.keys(mergedRequest).length > 0;
				return {
					id: seat.explicitName ?? seat.seatLabel ?? `seat-${idx + 1}`,
					...(hasRequest ? { request: mergedRequest } : {}),
					...(seatAgentDef ? { agentDef: seatAgentDef } : {}),
				};
			}),
			config: options.config,
			parentModel: options.parentModel,
			catalogModels: options.catalogModels,
			breaker: options.breaker,
			tier: baseWithoutTopology.tier ?? baseAgentDef?.tier ?? "deep",
			nowMs: options.nowMs,
		});

		for (let idx = 0; idx < parsedSeats.length; idx++) {
			const seat = parsedSeats[idx];
			const routed = routedSeats[idx];
			if (!seat || !routed) continue;
			const fallbackSlug =
				seat.seatLabel ?? seat.modelRequest.preset ?? seat.agent ?? routed.family ?? routed.model.split("/").pop();
			const seatName = allocateSeatName(seat, idx, fallbackSlug);
			const seatAgent = seat.agent ?? baseAgentName;

			expanded.push({
				...baseWithoutTopology,
				name: seatName,
				...(seatAgent !== undefined ? { agent: seatAgent, profile: undefined } : {}),
				authority: effectiveAuthority,
				group: sharedGroup,
				workId: undefined,
				groupTopology: "partition",
				seatIndex: idx,
				candidateGroupId,
				preRoutedModel: routed,
				preset: undefined,
				provider: routed.provider,
				model: routed.model,
				thinking: routed.thinking,
				tier: seat.modelRequest.tier ?? baseWithoutTopology.tier,
				diversity: seat.modelRequest.diversity ?? baseWithoutTopology.diversity,
			});
		}
	}

	return expanded;
}

// ---------------------------------------------------------------------------
// 3. Branch-Restorable Stores: GroupGoalStore & BranchContractStore
// ---------------------------------------------------------------------------

/**
 * Branch-restorable map `group -> goal` persisted via `herald:group-goal-v1`.
 * Supports idempotent and updated goals on existing groups without throwing
 * or mutating historical `state.json` records.
 */
export class GroupGoalStore {
	private readonly goals = new Map<string, string>();

	get(group: string): string | undefined {
		return this.goals.get(group);
	}

	set(group: string, goal: string, appender?: BranchEntryAppender, parentId?: string): string {
		if (!validWork({ workId: group })) {
			throw new Error(`Invalid group "${group}". Use a short alias, not a UUID.`);
		}
		const normalized = normalizeGoalString(goal);
		if (!normalized) {
			throw new Error("goal must be a single line of 1-160 characters without control or bidi characters.");
		}
		const existing = this.goals.get(group);
		if (existing === normalized) {
			return normalized;
		}
		this.goals.set(group, normalized);
		appender?.appendEntry(HERALD_GROUP_GOAL_ENTRY, {
			version: 1,
			group,
			goal: normalized,
			...(parentId ? { parentId } : {}),
		});
		return normalized;
	}

	delete(group: string, appender?: BranchEntryAppender, parentId?: string): boolean {
		const had = this.goals.delete(group);
		if (had) {
			appender?.appendEntry(HERALD_GROUP_GOAL_ENTRY, {
				version: 1,
				group,
				goal: null,
				...(parentId ? { parentId } : {}),
			});
		}
		return had;
	}

	list(): ReadonlyMap<string, string> {
		return new Map(this.goals);
	}

	clear(): void {
		this.goals.clear();
	}

	restoreFromBranch(branch: readonly BranchEntryLike[], parentId?: string): void {
		this.goals.clear();
		for (const entry of branch) {
			if (entry.type !== "custom" || entry.customType !== HERALD_GROUP_GOAL_ENTRY) continue;
			if (!isPlainRecord(entry.data)) continue;
			if (parentId !== undefined && typeof entry.data.parentId === "string" && entry.data.parentId !== parentId) {
				continue;
			}
			const group = entry.data.group;
			if (typeof group !== "string" || !validWork({ workId: group })) continue;
			if (entry.data.goal === null) {
				this.goals.delete(group);
				continue;
			}
			const normalized = normalizeGoalString(entry.data.goal);
			if (normalized) {
				this.goals.set(group, normalized);
			}
		}
	}

	restoreFromContext(ctx: Pick<ExtensionContext, "sessionManager">, parentId?: string): void {
		this.restoreFromBranch(ctx.sessionManager.getBranch(), parentId);
	}
}

/**
 * Branch-restorable contract store (`herald:contract-v1`).
 * Freezes active branch contract text into `<runDir>/contract.md` on fresh admission
 * and validates `contractHash` stability on `resume`.
 */
export class BranchContractStore {
	private state: BranchContractState | null = null;

	current(): BranchContractState | null {
		return this.state ? { ...this.state } : null;
	}

	contractHash(): string | undefined {
		return this.state?.sha256;
	}

	async setContract(filePath: string, appender?: BranchEntryAppender, parentId?: string): Promise<BranchContractState> {
		if (!isNonBlankString(filePath)) {
			throw new Error("Contract file path must be a non-empty string.");
		}
		const resolved = path.resolve(filePath.trim());
		const content = await readFile(resolved, "utf8");
		if (!isNonBlankString(content)) {
			throw new Error(`Contract file ${resolved} is empty.`);
		}
		const next: BranchContractState = {
			filePath: resolved,
			content,
			sha256: sha256Text(content),
		};
		this.state = next;
		appender?.appendEntry(HERALD_CONTRACT_ENTRY, {
			version: 1,
			contract: next,
			...(parentId ? { parentId } : {}),
		});
		return { ...next };
	}

	clearContract(appender?: BranchEntryAppender, parentId?: string): void {
		this.state = null;
		appender?.appendEntry(HERALD_CONTRACT_ENTRY, {
			version: 1,
			contract: null,
			...(parentId ? { parentId } : {}),
		});
	}

	restoreFromBranch(branch: readonly BranchEntryLike[], parentId?: string): BranchContractState | null {
		this.state = null;
		for (const entry of branch) {
			if (entry.type !== "custom" || entry.customType !== HERALD_CONTRACT_ENTRY) continue;
			if (!isPlainRecord(entry.data)) continue;
			if (parentId !== undefined && typeof entry.data.parentId === "string" && entry.data.parentId !== parentId) {
				continue;
			}
			const rawContract = entry.data.contract;
			if (rawContract === null) {
				this.state = null;
				continue;
			}
			if (
				isPlainRecord(rawContract) &&
				isNonBlankString(rawContract.filePath) &&
				typeof rawContract.content === "string" &&
				isNonBlankString(rawContract.sha256)
			) {
				this.state = {
					filePath: rawContract.filePath,
					content: rawContract.content,
					sha256: rawContract.sha256,
				};
			}
		}
		return this.current();
	}

	restoreFromContext(ctx: Pick<ExtensionContext, "sessionManager">, parentId?: string): BranchContractState | null {
		return this.restoreFromBranch(ctx.sessionManager.getBranch(), parentId);
	}

	/**
	 * Freezes either an explicit `preamble` string or the active branch contract
	 * to `<runDir>/contract.md`. Pass `preamble: false` to opt out cleanly.
	 */
	async freezeForRun(
		runDir: string,
		preamble?: string | false,
	): Promise<{ contractFile?: string; contractHash?: string }> {
		if (preamble === false) return {};
		let content: string | undefined;
		let hash: string | undefined;
		if (typeof preamble === "string") {
			if (!isNonBlankString(preamble)) {
				throw new Error("preamble must be a non-empty string or false.");
			}
			content = preamble;
			hash = sha256Text(preamble);
		} else if (this.state) {
			content = this.state.content;
			hash = this.state.sha256;
		}
		if (content === undefined || hash === undefined) return {};
		const contractFile = path.join(runDir, "contract.md");
		await writeTextAtomic(contractFile, content, 0o600);
		return { contractFile, contractHash: hash };
	}
}

// ---------------------------------------------------------------------------
// 4. Auto-Dependency Queueing on Shared Main
// ---------------------------------------------------------------------------

function isWriteJob(job: AdmissionJob): boolean {
	if (job.entry.authority !== undefined) return job.entry.authority === "write";
	if (job.entry.ephemeral) return false;
	return job.entry.purpose !== "review" && job.entry.scope?.access !== "read";
}

function isWorktreeWriteJob(job: AdmissionJob): boolean {
	if (!isWriteJob(job)) return false;
	return job.spaceKind === "worktree" || job.entry.workspaceMode === "worktree";
}

function isSharedWriteJob(job: AdmissionJob): boolean {
	return isWriteJob(job) && !isWorktreeWriteJob(job);
}

function jobLogicalRoots(job: AdmissionJob, fallbackRoot?: string): string[] {
	if (job.logicalRoots && job.logicalRoots.length > 0) return job.logicalRoots;
	if (job.entry.workspaceRoots && job.entry.workspaceRoots.length > 0) return job.entry.workspaceRoots;
	const base = job.entry.originCwd ?? job.entry.details?.cwd ?? fallbackRoot;
	return base ? [base] : [];
}

function rootsOverlap(rootsA: readonly string[], rootsB: readonly string[]): boolean {
	if (rootsA.length === 0 || rootsB.length === 0) return true;
	return rootsA.some((a) => rootsB.some((b) => overlaps(a, b)));
}

function isUnappliedWorktreeWriter(job: AdmissionJob): boolean {
	if (!isWorktreeWriteJob(job)) return false;
	if (!job.ready) return true;
	const wtState = job.entry.details?.worktree?.state;
	if (wtState === "applied" || wtState === "discarded" || wtState === "empty") return false;
	return job.entry.status === "completed" && (Boolean(job.entry.snapId) || wtState === "ready" || wtState === "active");
}

/**
 * Resolves automatic dependencies for incoming tasks in a shared group:
 * - Concurrent `read`, `artifact`, and `verify` tasks on the same group never block each other.
 * - Incoming `read`, `artifact`, or `verify` tasks targeting shared Main (or dirty-Main `ephemeral`)
 *   automatically queue behind active overlapping shared-Main `write` jobs in the same group.
 * - Incoming `review` tasks targeting shared Main while the same group has an active/unapplied
 *   `worktree` writer fail with actionable guidance to pass `after` + `from` or wait/deliver first.
 */
export function resolveAutoDependenciesV2(options: AutoDependencyResolutionOptions): AutoDependencyResolutionResult {
	const { parsed, logicalRoots, explicitDependencies, existingJobs, resumedAgentId, fallbackRoot } = options;
	const dependencies = [...explicitDependencies];
	const depIds = new Set(dependencies.map((job) => job.id));
	const autoQueuedBehind: AdmissionJob[] = [];

	if (!parsed.group) {
		return { dependencies, autoQueuedBehind };
	}

	const authority = parsed.env.authority;
	const targetsMain =
		(authority === "read" && parsed.env.space === "shared") ||
		(authority === "artifact" && parsed.env.space === "shared") ||
		(authority === "verify" && parsed.env.space === "ephemeral");

	if (!targetsMain) {
		return { dependencies, autoQueuedBehind };
	}

	const sameGroupAdmitted = existingJobs.filter(
		(job) =>
			admitted(job.entry) &&
			job.entry.workId === parsed.group &&
			(resumedAgentId === undefined || job.entry.agentId !== resumedAgentId),
	);

	// Guard against reviewing stale Main when an unapplied worktree writer exists in the same group
	if (authority === "read" && parsed.env.review !== undefined) {
		const unappliedWorktreeWriters = sameGroupAdmitted.filter(
			(job) => isUnappliedWorktreeWriter(job) && rootsOverlap(logicalRoots, jobLogicalRoots(job, fallbackRoot)),
		);
		if (unappliedWorktreeWriters.length > 0) {
			const labels = unappliedWorktreeWriters.map((j) => j.entry.name ?? j.id).join(", ");
			throw new Error(
				`Group "${parsed.group}" has an active unapplied worktree writer (${labels}). Reviewing shared Main now would review stale files; pass after + from (or snaps) to review the isolated result, or wait and deliver first.`,
			);
		}
	}

	// Auto-queue read / artifact / verify behind active overlapping shared-Main writers in the same group
	for (const job of sameGroupAdmitted) {
		if (job.ready) continue;
		if (!isSharedWriteJob(job)) continue;
		if (!rootsOverlap(logicalRoots, jobLogicalRoots(job, fallbackRoot))) continue;
		if (!depIds.has(job.id)) {
			depIds.add(job.id);
			dependencies.push(job);
			autoQueuedBehind.push(job);
		}
	}

	return { dependencies, autoQueuedBehind };
}

// ---------------------------------------------------------------------------
// 5. Mounted Snaps Header & Receipt / Output Converters
// ---------------------------------------------------------------------------

export function formatMountedSnapsHeader(mounts: readonly MountedSnapInfo[]): string {
	if (mounts.length === 0) return "";
	const hasLabels = mounts.some((m) => Boolean(m.label));
	const header = hasLabels
		? "| SnapId | Mounted Path | Label |\n| --- | --- | --- |"
		: "| SnapId | Mounted Path |\n| --- | --- |";
	const rows = mounts.map((m) =>
		hasLabels
			? `| \`${m.snapId}\` | \`${m.mountDir}\` | ${m.label ?? ""} |`
			: `| \`${m.snapId}\` | \`${m.mountDir}\` |`,
	);
	return [
		"## Mounted Snapshots (Read-Only)",
		"",
		"Inspect each snapshot at its mounted directory below. Treat mounted files as read-only.",
		"",
		header,
		...rows,
		"",
	].join("\n");
}

function buildWorktreeReportFromManifest(manifest: SnapManifestV1, wsRoot: string): WorkspaceReport {
	const changedFiles: WorkspaceFileChange[] = [];
	let additions = 0;
	let deletions = 0;
	const backends = new Set<"jj" | "git">();
	for (const member of manifest.members) {
		if (member.vcs === "jj" || member.vcs === "colocated-jj") backends.add("jj");
		else if (member.vcs === "git") backends.add("git");
		for (const file of member.changedFiles) {
			changedFiles.push(file);
		}
		additions += member.additions;
		deletions += member.deletions;
	}
	const backend: "jj" | "git" | "mixed" =
		backends.size === 0 ? "git" : backends.size === 1 ? ([...backends][0] ?? "git") : "mixed";
	return {
		kind: manifest.members.length > 1 ? "multi-repo" : "single-repo",
		backend,
		state: manifest.empty ? "empty" : "ready",
		path: wsRoot,
		changedFiles,
		additions,
		deletions,
	};
}

export function toRunReceiptV2(entry: BatchEntry): RunReceiptV2 {
	const authority: TaskAuthority =
		entry.authority ?? (entry.scope?.access === "read" || entry.purpose === "review" ? "read" : "write");
	const details = entry.details;
	const provider = details?.observed?.provider ?? details?.provider ?? entry.plan?.provider ?? "";
	const model = details?.observed?.model ?? details?.model ?? entry.plan?.model ?? "";
	const thinking = details?.observed?.thinking ?? details?.thinking ?? entry.plan?.thinking ?? "";
	const outcome = entryOutcome(entry);
	const snapId = entry.snapId ?? details?.snapId;
	const review = entryReview(entry);
	const proofVerified = Boolean(
		review &&
			entry.reviewProof &&
			entry.reviewProof.runId === entry.runId &&
			(!entry.base || entry.reviewProof.ref === entry.base),
	);
	const reportPath = isTerminal(entry.status) && entry.failureKind !== "rejected" ? details?.reportPath : undefined;

	const handback = details?.handback;
	const report = handback
		? {
				summary: handback.summary,
				...(handback.artifacts?.length ? { artifacts: [...handback.artifacts] } : {}),
				...(handback.verification?.length ? { verification: [...handback.verification] } : {}),
				...(handback.remaining?.length ? { remaining: [...handback.remaining] } : {}),
				...(handback.blockers?.length ? { blockers: [...handback.blockers] } : {}),
				...(handback.attention ? { attention: handback.attention } : {}),
			}
		: details?.output
			? { summary: details.output }
			: undefined;

	return {
		runId: entry.runId ?? "",
		agentId: entry.agentId ?? "",
		name: entry.name ?? entry.requestedName ?? entry.runId ?? "unnamed",
		...(entry.profile ? { agent: entry.profile } : {}),
		authority,
		status: entry.status,
		...(outcome ? { outcome } : {}),
		...(entry.failureKind ? { failureKind: entry.failureKind } : {}),
		...(entry.error ? { error: entry.error } : {}),
		model: {
			provider,
			model,
			thinking,
			...(details?.fallbackUsed ? { fallbackUsed: true } : {}),
			...(details?.diversityDegraded ? { diversityDegraded: true } : {}),
		},
		...(snapId ? { snapId } : {}),
		...(reportPath ? { reportPath } : {}),
		...(details?.artifactRecords?.length ? { artifacts: details.artifactRecords } : {}),
		...(details?.worktree?.changedFiles ? { changedFiles: details.worktree.changedFiles } : {}),
		...(details?.reconstructedCheckout ? { reconstructedCheckout: true } : {}),
		...(details?.postEditCheck ? { checks: details.postEditCheck } : {}),
		...(review ? { review: { ...review, proofVerified } } : {}),
		...(report ? { report } : {}),
		...(details?.metrics ? { metrics: details.metrics } : {}),
		...(details?.usage ? { usage: details.usage } : {}),
	};
}

export function toHeraldOutputV2(input: {
	id?: string;
	background: boolean;
	group?: string;
	groupTopology?: GroupTopologyKind;
	entries: readonly BatchEntry[];
	error?: string;
}): HeraldOutputV2 {
	const runs = input.entries.map(toRunReceiptV2);
	const distinctGroups = new Set(input.entries.map((e) => e.workId).filter((v): v is string => Boolean(v)));
	const group = input.group ?? (distinctGroups.size === 1 ? [...distinctGroups][0] : undefined);
	const distinctTopologies = new Set(
		input.entries.map((e) => e.groupTopology).filter((v): v is GroupTopologyKind => Boolean(v)),
	);
	const groupTopology = input.groupTopology ?? (distinctTopologies.size === 1 ? [...distinctTopologies][0] : undefined);

	const ok =
		!input.error &&
		runs.length > 0 &&
		(input.background
			? runs.every((r) => r.failureKind !== "rejected" && r.status !== "failed" && r.status !== "stopped" && !r.error)
			: runs.every((r) => r.status === "completed" && !r.error));

	return {
		ok,
		...(input.id ? { batchId: input.id } : {}),
		background: input.background,
		...(group ? { group } : {}),
		...(groupTopology ? { groupTopology } : {}),
		...(input.error ? { error: input.error } : {}),
		runs,
	};
}

// ---------------------------------------------------------------------------
// 6. AdmissionCoordinatorV2: Full lifecycle, failover & settlement
// ---------------------------------------------------------------------------

function resolveTargetJobFromList(ref: string, jobs: readonly AdmissionJob[]): AdmissionJob | undefined {
	if (ref.startsWith("run:")) {
		const id = ref.slice(4);
		return jobs.find((j) => j.id === id);
	}
	if (ref.startsWith("agent:")) {
		const agentId = ref.slice(6);
		return [...jobs].reverse().find((j) => j.entry.agentId === agentId);
	}
	const byRun = jobs.find((j) => j.id === ref);
	if (byRun) return byRun;
	const byAgent = [...jobs].reverse().find((j) => j.entry.agentId === ref);
	if (byAgent) return byAgent;

	const matchingByName = jobs.filter((j) => j.entry.name === ref);
	if (matchingByName.length === 0) return undefined;
	const distinctAgents = new Set(matchingByName.map((j) => j.entry.agentId ?? j.id));
	if (distinctAgents.size > 1) {
		throw new Error(`Ambiguous target reference "${ref}" matches multiple agents. Use run:<id> or agent:<id>.`);
	}
	return matchingByName[matchingByName.length - 1];
}

function buildPriorIdentityFromJob(job: AdmissionJob): PriorAgentIdentity {
	const entry = job.entry;
	return {
		agentId: entry.agentId ?? job.id,
		runId: entry.runId ?? job.id,
		name: entry.name ?? entry.requestedName ?? job.id,
		...(entry.profile ? { agent: entry.profile, profile: entry.profile } : {}),
		...(entry.authority ? { authority: entry.authority } : {}),
		...(entry.purpose ? { purpose: entry.purpose } : {}),
		...(entry.workId ? { group: entry.workId, workId: entry.workId } : {}),
		...(entry.contractHash ? { contractHash: entry.contractHash } : {}),
		...(entry.forkedFrom ? { forkedFrom: entry.forkedFrom } : {}),
		...(entry.candidateGroupId ? { candidateGroupId: entry.candidateGroupId } : {}),
		...(entry.plan ? { provider: entry.plan.provider, model: entry.plan.model, thinking: entry.plan.thinking } : {}),
		...(entry.baseline ? { baseline: entry.baseline } : {}),
		...(entry.details?.cwd ? { cwd: entry.details.cwd } : {}),
		...(entry.originCwd ? { originCwd: entry.originCwd } : {}),
		...(entry.workspaceMode ? { workspaceMode: entry.workspaceMode } : {}),
		...((entry.snapId ?? entry.details?.snapId) ? { snapId: entry.snapId ?? entry.details?.snapId } : {}),
		...(entry.outputs?.length ? { outputs: [...entry.outputs] } : {}),
		...(entry.scope ? { scope: entry.scope } : {}),
	};
}

function dependencyFailureReason(entry: BatchEntry, downstreamUsesFrom = false): string | undefined {
	if (entry.status === "stopped") return "was stopped";
	if (entry.status !== "completed") return `failed (${entry.error ?? entry.failureKind ?? "error"})`;
	const outcome = entryOutcome(entry);
	if (outcome !== "done") return `finished with outcome ${outcome ?? "unknown"}`;
	if (entry.details?.handback?.attention) return "requested attention";
	const review = entryReview(entry);
	if (review && (review.verdict === "changes-requested" || review.verdict === "inconclusive")) {
		return `review verdict was ${review.verdict}`;
	}
	if (entry.details?.worktree?.state === "ready" && !downstreamUsesFrom) {
		return "has unapplied isolated changes";
	}
	if (entry.checks?.length) {
		const postEdit = entry.details?.postEditCheck;
		if (
			!postEdit?.verified ||
			!entry.checks.every((cmd) => (postEdit.results ?? []).some((r) => r.command === cmd && r.exitCode === 0))
		) {
			return "did not pass declared checks";
		}
	}
	return undefined;
}

function summarizeQuarantined(quarantined: readonly QuarantinedArtifact[]): string {
	return quarantined.map((q) => `${q.name}: ${q.reason}`).join("; ");
}

function classifyFailure(
	status: "failed" | "stopped",
	unconfirmed: boolean,
	launched: boolean,
	childFailure?: "runtime" | "quota",
): FailureKind | undefined {
	if (status === "stopped") return undefined;
	if (unconfirmed) return "exit-unconfirmed";
	if (!launched) return "launch";
	return childFailure ?? "runtime";
}

function spaceKindForEnv(env: ExecutionEnv): "shared" | "ephemeral" | "worktree" {
	if (env.authority === "verify") return "ephemeral";
	if (env.authority === "write") {
		return env.space === "shared" ? "shared" : "worktree";
	}
	return "shared";
}

export class AdmissionCoordinatorV2 {
	readonly sessionDir: string;
	readonly parentSessionId: string;
	readonly originCwd: string;
	readonly claims: OutputFileClaims;
	readonly groupGoals: GroupGoalStore;
	readonly contracts: BranchContractStore;
	readonly breaker: QuotaCircuitBreaker;

	private readonly jobs: AdmissionJob[] = [];
	private readonly batches = new Map<string, AdmissionBatch>();
	private readonly runningPromises = new Map<string, Promise<void>>();
	private readonly pendingDependencies = new Map<string, readonly AdmissionJob[]>();
	private readonly waiters = new Set<() => void>();
	private readonly options: AdmissionCoordinatorOptions;

	constructor(options: AdmissionCoordinatorOptions) {
		this.options = options;
		this.sessionDir = options.sessionDir;
		this.parentSessionId = options.parentSessionId;
		this.originCwd = options.originCwd;
		this.claims = options.claims ?? new OutputFileClaims();
		this.groupGoals = options.groupGoals ?? new GroupGoalStore();
		this.contracts = options.contracts ?? new BranchContractStore();
		this.breaker = options.breaker ?? new QuotaCircuitBreaker(path.join(options.sessionDir, "quota-cooldowns.json"));
	}

	visibleJobs(): readonly AdmissionJob[] {
		return this.jobs;
	}

	getBatch(batchId: string): AdmissionBatch | undefined {
		return this.batches.get(batchId);
	}

	registerExistingJob(job: AdmissionJob): void {
		this.jobs.push(job);
	}

	setVisibleJobs(jobs: readonly AdmissionJob[]): void {
		this.jobs.splice(0, this.jobs.length, ...jobs);
	}

	dependencyWaitReason(runId: string): string | undefined {
		const deps = this.pendingDependencies.get(runId);
		if (!deps || deps.length === 0) return undefined;
		const waiting = deps.find((dep) => !dep.ready);
		if (!waiting) return undefined;
		return `Waiting for dependency '${waiting.entry.name ?? waiting.id}'`;
	}

	updateOptions(patch: Partial<AdmissionCoordinatorOptions>): void {
		Object.assign(this.options, patch);
		if (patch.sessionDir) {
			(this as { sessionDir: string }).sessionDir = patch.sessionDir;
		}
		if (patch.originCwd) {
			(this as { originCwd: string }).originCwd = patch.originCwd;
		}
	}

	private isPlanningMode(override?: boolean): boolean {
		if (override !== undefined) return override;
		const configured = this.options.isPlanning;
		return typeof configured === "function" ? configured() : Boolean(configured);
	}

	private notifyWaiters(): void {
		for (const notify of [...this.waiters]) {
			notify();
		}
	}

	private nowMs(override?: number): number {
		return override ?? this.options.now?.() ?? Date.now();
	}

	private resolveFromSnapId(ref: TargetRef): SnapId {
		if (isSnapId(ref)) return ref;
		const targetJob = resolveTargetJobFromList(ref, this.jobs);
		if (!targetJob) {
			throw new Error(`Target reference "${ref}" was not found.`);
		}
		const snapId = targetJob.entry.snapId ?? targetJob.entry.details?.snapId;
		if (!snapId || !isSnapId(snapId)) {
			throw new Error(`Target "${ref}" has no captured SnapId. Wait for it to settle from an isolated workspace.`);
		}
		return snapId;
	}

	private async resolveTaskLogicalRoots(
		targetOrigin: string,
		scope?: TaskScope,
	): Promise<{ roots: string[]; workspace?: Workspace }> {
		const realOrigin = await realpath(targetOrigin).catch(() => path.resolve(targetOrigin));
		if (scope) {
			const workspace = await resolveScope(realOrigin, scope);
			return { roots: workspace.roots, workspace };
		}
		return { roots: [realOrigin] };
	}

	private async resolveOriginCwd(requestedCwd: string | undefined, parentTrusted: boolean): Promise<string> {
		const realParent = await realpath(this.originCwd);
		if (!requestedCwd) return realParent;
		const candidate = path.isAbsolute(requestedCwd) ? requestedCwd : path.resolve(realParent, requestedCwd);
		const realCandidate = await realpath(candidate);
		if (!(await stat(realCandidate)).isDirectory()) {
			throw new Error(`Not a directory: ${requestedCwd}`);
		}
		if (realCandidate !== realParent && (!parentTrusted || !isWithinDirectory(realParent, realCandidate))) {
			throw new Error("Working directory outside the project requires a trusted project and must stay within cwd.");
		}
		return realCandidate;
	}

	/**
	 * Expands topologies, validates and admits a batch of v2 task requests,
	 * freezes contracts/goals, resolves auto-dependencies, and builds execution plans.
	 */
	async admitBatch(requests: readonly TaskRequestV2[], options: AdmitBatchOptions = {}): Promise<AdmitBatchResult> {
		if (requests.length === 0) {
			throw new Error("Provide one or more non-empty tasks.");
		}
		options.signal?.throwIfAborted();

		const batchId = randomUUID();
		const background = Boolean(options.background);
		const isProjectTrusted = options.isProjectTrusted ?? this.options.isProjectTrusted;
		const isPlanning = this.isPlanningMode(options.isPlanning);
		const nowMs = this.nowMs(options.nowMs);

		await mkdir(path.join(this.sessionDir, "runs"), { recursive: true, mode: 0o700 });
		await mkdir(path.join(this.sessionDir, "agents"), { recursive: true, mode: 0o700 });

		const batch: AdmissionBatch = { id: batchId, background, jobs: [] };
		const batchClaims = new OutputFileClaims();
		const plans = new Map<AdmissionJob, AdmissionPlanV2>();
		const batchJobsByName = new Map<string, AdmissionJob>();
		const batchRejectedNames = new Set<string>();
		const batchDeclaredNameCounts = new Map<string, number>();
		for (const rawReq of requests) {
			if (rawReq.name?.trim()) {
				const key = rawReq.name.trim();
				batchDeclaredNameCounts.set(key, (batchDeclaredNameCounts.get(key) ?? 0) + 1);
			}
		}

		const expandedEntries: Array<{ req: ExpandedTaskRequestV2; expandError?: unknown }> = [];
		for (const rawReq of requests) {
			try {
				const items = expandTaskTopologiesV2([rawReq], {
					batchId,
					catalog: this.options.catalog,
					config: this.options.config,
					parentModel: this.options.parentModel,
					catalogModels: this.options.catalogModels,
					breaker: this.breaker,
					isProjectTrusted,
					isPlanning,
					detachedGroup: options.detachedGroup,
					nowMs,
				});
				for (const item of items) expandedEntries.push({ req: item });
			} catch (expandError) {
				const { topology: _ignored, ...rest } = rawReq;
				expandedEntries.push({ req: rest, expandError });
			}
		}

		for (const { req, expandError } of expandedEntries) {
			const runId = randomUUID();
			const runDir = path.join(this.sessionDir, "runs", runId);
			const job: AdmissionJob = {
				id: runId,
				dir: runDir,
				background,
				ready: false,
				consumed: false,
				entry: {
					runId,
					batchId,
					admittedAt: nowMs,
					task: req.task,
					status: "queued",
					...(req.name ? { requestedName: req.name } : {}),
					...((req.agent ?? req.profile) ? { profile: req.agent ?? req.profile } : {}),
					...((req.group ?? req.workId) ? { workId: req.group ?? req.workId } : {}),
					...(req.groupTopology ? { groupTopology: req.groupTopology } : {}),
					...(req.candidateGroupId && req.groupTopology === "race" ? { candidateGroupId: req.candidateGroupId } : {}),
				},
			};

			try {
				if (expandError !== undefined) throw expandError;
				const plan = await this.admitSingleTask(job, req, {
					isProjectTrusted,
					isPlanning,
					detachedGroup: options.detachedGroup,
					nowMs,
					batchJobs: batch.jobs,
					batchJobsByName,
					batchRejectedNames,
					batchDeclaredNameCounts,
					batchClaims,
				});
				await mkdir(runDir, { recursive: true, mode: 0o700 });
				await writeJsonAtomic(path.join(runDir, "state.json"), job.entry);

				plans.set(job, plan);
				batch.jobs.push(job);
				this.jobs.push(job);
				if (job.entry.name) batchJobsByName.set(job.entry.name, job);
			} catch (error) {
				job.entry = {
					...job.entry,
					status: "failed",
					failureKind: "rejected",
					error: errorMessage(error),
					settledAt: this.nowMs(),
					...(error instanceof RequestRejected ? { rejection: error.rejection } : {}),
				};
				job.ready = true;
				if (req.name?.trim()) batchRejectedNames.add(req.name.trim());
				await mkdir(runDir, { recursive: true, mode: 0o700 }).catch(() => {});
				await writeJsonAtomic(path.join(runDir, "state.json"), job.entry).catch(() => {});
				batch.jobs.push(job);
				this.jobs.push(job);
			}
		}

		// Populate batch-level group & topology metadata if uniform across admitted jobs
		const groups = new Set(batch.jobs.map((j) => j.entry.workId).filter((v): v is string => Boolean(v)));
		if (groups.size === 1) batch.group = [...groups][0];
		const topologies = new Set(
			batch.jobs.map((j) => j.entry.groupTopology).filter((v): v is GroupTopologyKind => Boolean(v)),
		);
		if (topologies.size === 1) batch.groupTopology = [...topologies][0];

		this.batches.set(batchId, batch);
		const output = toHeraldOutputV2({
			id: batchId,
			background,
			group: batch.group,
			groupTopology: batch.groupTopology,
			entries: batch.jobs.map((j) => j.entry),
		});
		return { batch, plans, output };
	}

	private async admitSingleTask(
		job: AdmissionJob,
		req: ExpandedTaskRequestV2,
		ctx: {
			isProjectTrusted: boolean;
			isPlanning: boolean;
			detachedGroup?: string;
			nowMs: number;
			batchJobs: readonly AdmissionJob[];
			batchJobsByName: ReadonlyMap<string, AdmissionJob>;
			batchRejectedNames: ReadonlySet<string>;
			batchDeclaredNameCounts: ReadonlyMap<string, number>;
			batchClaims: OutputFileClaims;
		},
	): Promise<AdmissionPlanV2> {
		// Look up prior job for resume
		let priorJob: AdmissionJob | undefined;
		let priorIdentity: PriorAgentIdentity | undefined;
		let predecessors: Set<string> | undefined;
		if (req.resume !== undefined) {
			priorJob = resolveTargetJobFromList(req.resume.trim(), this.jobs);
			if (!priorJob) {
				throw new Error(`Cannot resume "${req.resume}": agent or run not found.`);
			}
			if (priorJob.entry.profile && !job.entry.profile) {
				job.entry.profile = priorJob.entry.profile;
			}
			priorIdentity = buildPriorIdentityFromJob(priorJob);
			if (!priorJob.ready) {
				throw new Error(`Cannot resume "${req.resume}": agent is still running.`);
			}
			if (priorJob.entry.failureKind === "exit-unconfirmed") {
				throw new Error(`Cannot resume "${req.resume}": Worker exit unconfirmed. Confirm exit before resuming.`);
			}
			if (priorJob.entry.handoff) {
				throw new Error(`Cannot resume "${req.resume}": handoff sessions cannot be resumed through dispatch.`);
			}
			const priorWsState = priorJob.entry.details?.worktree?.state;
			if (priorWsState === "applied" || priorWsState === "discarded") {
				throw new Error(`Cannot resume "${req.resume}": workspace is ${priorWsState}. Start a fresh agent.`);
			}
			const priorAgentId = priorIdentity.agentId;
			predecessors = new Set(this.jobs.filter((j) => j.entry.agentId === priorAgentId).map((j) => j.id));
			const priorSessionDir = path.join(this.sessionDir, "agents", priorIdentity.agentId, "session");
			const head = await readJson<{ runId?: string }>(path.join(priorSessionDir, "head.json"));
			if (!head?.runId) {
				throw new Error("Missing session head. The worker may have never started. Start a fresh agent.");
			}
		}

		const parsed = parseTaskSpecV2(req, {
			catalog: this.options.catalog,
			isProjectTrusted: ctx.isProjectTrusted,
			isPlanning: ctx.isPlanning,
			prior: priorIdentity,
			activeContractHash: this.contracts.contractHash(),
			groupTopology: req.groupTopology,
			detachedGroup: ctx.detachedGroup,
		});

		if (parsed.history.kind !== "resume" && parsed.name) {
			const activeCollision = this.jobs.some((j) => !j.ready && j.entry.name === parsed.name);
			if (activeCollision) {
				throw new Error(`Agent name "${parsed.name}" is already in use by an active run.`);
			}
		}
		if (parsed.group) {
			if (parsed.peers?.length) {
				for (const target of parsed.peers) {
					const reviewTarget = this.jobs.some(
						(j) =>
							admitted(j.entry) &&
							j.entry.workId === parsed.group &&
							j.entry.name === target &&
							j.entry.purpose === "review",
					);
					if (reviewTarget) {
						throw new Error(`Cannot message "${target}" as a peer: it is an independent review agent.`);
					}
				}
			}
			if (parsed.purpose === "review" && parsed.name) {
				const reviewName = parsed.name;
				const targetedByPeer = this.jobs.some(
					(j) => admitted(j.entry) && j.entry.workId === parsed.group && Boolean(j.entry.peers?.includes(reviewName)),
				);
				if (targetedByPeer) {
					throw new Error(
						`Cannot name review agent "${parsed.name}": it is already a peer target in group "${parsed.group}".`,
					);
				}
			}
		}

		// Update branch-restorable GroupGoalStore (idempotent & updatable!)
		let effectiveGoal: string | undefined;
		if (parsed.group) {
			if (parsed.goal !== undefined) {
				effectiveGoal = this.groupGoals.set(parsed.group, parsed.goal, this.options.appender, this.parentSessionId);
			} else {
				effectiveGoal = this.groupGoals.get(parsed.group);
			}
		}

		// Resolve origin cwd & logical roots
		const originCwd =
			parsed.history.kind === "resume" && priorIdentity?.originCwd
				? priorIdentity.originCwd
				: await this.resolveOriginCwd(parsed.cwd, ctx.isProjectTrusted);
		const { roots: logicalRoots, workspace } = await this.resolveTaskLogicalRoots(originCwd, parsed.scope);

		// Resolve explicit `after` dependencies
		const explicitDependencies: AdmissionJob[] = [];
		const explicitDepIds = new Set<string>();
		const allCandidateJobs = [...this.jobs];
		if (parsed.handoff && parsed.after.length > 0) {
			throw new Error("Handoff tasks cannot declare 'after' dependencies.");
		}
		for (const ref of parsed.after) {
			if (parsed.name && ref === parsed.name) {
				throw new Error("A task cannot depend on itself.");
			}
			if ((ctx.batchDeclaredNameCounts.get(ref) ?? 0) > 1) {
				throw new Error(`Ambiguous dependency in after: "${ref}" is declared multiple times in this batch.`);
			}
			if (ctx.batchRejectedNames.has(ref)) {
				throw new Error(`Dependency "${ref}" in this batch was rejected.`);
			}
			if ((ctx.batchDeclaredNameCounts.get(ref) ?? 0) === 1 && !ctx.batchJobsByName.has(ref)) {
				throw new Error(`Dependency "${ref}" must be declared before tasks that depend on it.`);
			}
			const dep = ctx.batchJobsByName.get(ref) ?? resolveTargetJobFromList(ref, allCandidateJobs);
			if (!dep) {
				throw new Error(`Unknown dependency in after: "${ref}".`);
			}
			if (!ctx.batchJobsByName.has(ref)) {
				const depIdx = allCandidateJobs.indexOf(dep);
				const laterRejectedSameName = allCandidateJobs
					.slice(depIdx + 1)
					.some((j) => j.entry.failureKind === "rejected" && j.entry.requestedName === ref);
				if (laterRejectedSameName) {
					throw new Error(`Ambiguous dependency in after: "${ref}" had a later rejected request.`);
				}
			}
			if (dep.id === job.id) {
				throw new Error("A task cannot depend on itself.");
			}
			if (dep.entry.handoff) {
				throw new Error(`Cannot depend on handoff task "${ref}".`);
			}
			if (dep.entry.failureKind === "rejected") {
				throw new Error(`Dependency "${ref}" was rejected.`);
			}
			if (!explicitDepIds.has(dep.id)) {
				explicitDepIds.add(dep.id);
				explicitDependencies.push(dep);
			}
		}

		// If `{ from: targetRef }` points to an active unfinished job, ensure we wait for it
		const fromRef =
			typeof parsed.env.space === "object" && "from" in parsed.env.space ? parsed.env.space.from : undefined;
		if (fromRef && !isSnapId(fromRef)) {
			const fromJob = ctx.batchJobsByName.get(fromRef) ?? resolveTargetJobFromList(fromRef, allCandidateJobs);
			if (fromJob && !fromJob.ready && !explicitDepIds.has(fromJob.id)) {
				explicitDepIds.add(fromJob.id);
				explicitDependencies.push(fromJob);
			}
		}

		// Resolve automatic shared-Main write dependencies
		const { dependencies, autoQueuedBehind } = resolveAutoDependenciesV2({
			parsed,
			logicalRoots,
			explicitDependencies,
			existingJobs: allCandidateJobs,
			resumedAgentId: priorIdentity?.agentId,
			fallbackRoot: originCwd,
		});

		// Handle fork history extraction if requested
		let forkEntries: SessionEntry[] | undefined;
		let forkParentSession: string | undefined;
		let forkHistoryProvider: string | undefined;
		if (parsed.history.kind === "fork") {
			if (parsed.history.from === "parent") {
				const branch = this.options.parentBranchEntries?.() ?? [];
				forkEntries = extractForkEntries(branch);
				forkParentSession = this.options.parentSessionFile?.();
				forkHistoryProvider = inferForkHistoryProvider(forkEntries, this.options.parentModel.provider);
			} else {
				const srcJob = resolveTargetJobFromList(parsed.history.from, allCandidateJobs);
				if (!srcJob) {
					throw new Error(`Cannot fork from "${parsed.history.from}": source session not found.`);
				}
				if (!srcJob.ready) {
					throw new Error(
						`Cannot fork from "${parsed.history.from}": Wait for agent '${srcJob.entry.name ?? parsed.history.from}' to settle.`,
					);
				}
				if (
					parsed.purpose === "review" &&
					parsed.group &&
					srcJob.entry.workId === parsed.group &&
					srcJob.entry.purpose !== "review" &&
					srcJob.entry.authority !== "read"
				) {
					throw new Error(
						`An agent forked from writer "${srcJob.entry.name ?? parsed.history.from}" cannot review its own work.`,
					);
				}
				if (srcJob.entry.agentId) {
					const srcVisibleRuns = new Set(
						allCandidateJobs.filter((j) => j.entry.agentId === srcJob.entry.agentId).map((j) => j.id),
					);
					const srcHead = await readJson<{ runId?: string }>(
						path.join(this.sessionDir, "agents", srcJob.entry.agentId, "session", "head.json"),
					);
					if (srcHead?.runId && !srcVisibleRuns.has(srcHead.runId)) {
						throw new Error(
							`Cannot fork from "${parsed.history.from}": child session advanced on another branch (not latest on this branch).`,
						);
					}
				}
				let srcSessionFile = srcJob.entry.details?.sessionFile;
				const srcCwd = srcJob.entry.details?.cwd ?? srcJob.entry.originCwd ?? originCwd;
				if (!srcSessionFile && srcJob.entry.agentId) {
					const srcAgentDir = path.join(this.sessionDir, "agents", srcJob.entry.agentId);
					const srcSessionDir = path.join(srcAgentDir, "session");
					const srcAgent = await readJson<Agent>(path.join(srcAgentDir, "agent.json"));
					if (srcAgent) {
						srcSessionFile = await findSession(srcSessionDir, srcAgent).catch(() => undefined);
					}
				}
				if (!srcSessionFile) {
					throw new Error(`Cannot fork from "${parsed.history.from}": source session not found.`);
				}
				forkEntries = await readAgentForkEntries(srcSessionFile, srcCwd);
				forkParentSession = srcSessionFile;
				forkHistoryProvider = inferForkHistoryProvider(forkEntries, srcJob.entry.plan?.provider);
			}
		}

		// Route model (using preRoutedModel for panel seats, else routeTaskModel)
		const isResumeOrFork = parsed.history.kind !== "fresh";
		const priorProvider = parsed.history.kind === "resume" ? priorIdentity?.provider : forkHistoryProvider;
		const routedModel: RoutedModelPlan =
			req.preRoutedModel ??
			routeTaskModel({
				request: parsed.modelRequest,
				agentDef: parsed.agentDef,
				config: this.options.config,
				parentModel: this.options.parentModel,
				catalogModels: this.options.catalogModels,
				breaker: this.breaker,
				isResumeOrFork,
				priorProvider,
				nowMs: ctx.nowMs,
			});
		if (req.branchModelOverride && !req.preRoutedModel) {
			routedModel.sources = {
				provider: "branch",
				model: "branch",
				thinking: req.branchModelOverride.thinking ? "branch" : routedModel.sources.thinking,
			};
		}
		const inheritedModel =
			!isResumeOrFork &&
			routedModel.sources.provider === "parent" &&
			routedModel.sources.model === "parent" &&
			routedModel.sources.thinking === "parent";
		this.options.validateModel?.(
			{ provider: routedModel.provider, model: routedModel.model, thinking: routedModel.thinking },
			{ inherited: inheritedModel, isResumeOrFork, priorProvider },
		);

		// Enforce authority tool ceiling
		const ceiling = enforceAuthorityToolCeiling(
			parsed.env.authority,
			parsed.agentDef?.tools?.allow,
			this.options.availableHostTools,
		);
		const baseExcludes = CHILD_EXCLUDED_TOOLS.split(",");
		const excludedTools =
			parsed.env.authority === "read" || parsed.env.authority === "artifact"
				? [...new Set([...baseExcludes, "write", "edit", "bash"])]
				: baseExcludes;

		// Agent identity & session dir
		const agentId = parsed.history.kind === "resume" && priorIdentity ? priorIdentity.agentId : randomUUID();
		const agentName =
			parsed.name ?? priorIdentity?.name ?? `${parsed.agent ?? parsed.env.authority}-${agentId.slice(0, 8)}`;
		const agentDir = path.join(this.sessionDir, "agents", agentId);
		const agentSessionDir = path.join(agentDir, "session");
		const spaceKind = spaceKindForEnv(parsed.env);
		const workspaceMode = spaceKind === "worktree" ? ("worktree" as const) : ("inherit" as const);

		const agent: Agent = {
			version: 1,
			id: agentId,
			parentId: this.parentSessionId,
			name: agentName,
			cwd: originCwd,
			...(workspaceMode === "worktree" ? { originCwd } : {}),
			workspaceMode,
			...(parsed.history.kind === "fork" ? { forkedFrom: parsed.history.from } : {}),
			trusted: ctx.isProjectTrusted,
			...(parsed.agent ? { profile: parsed.agent } : {}),
			provider: routedModel.provider,
			model: routedModel.model,
			thinking: routedModel.thinking,
		};

		let sessionFile: string | undefined;
		let saveAgent: (() => Promise<void>) | undefined;
		if (parsed.history.kind === "resume") {
			const recordedFile = priorJob?.entry.details?.sessionFile;
			if (recordedFile && existsSync(recordedFile)) {
				sessionFile = recordedFile;
			} else {
				const savedAgent = await readJson<Agent>(path.join(agentDir, "agent.json"));
				const found = await findSession(agentSessionDir, savedAgent ?? agent).catch(() => undefined);
				if (!found && (this.options.requireSessionFileOnResume || recordedFile)) {
					throw new Error("Missing or ambiguous Herald session. Start a fresh agent.");
				}
				sessionFile = found;
			}
		} else {
			if (workspaceMode !== "worktree") {
				const forkPlan =
					forkEntries !== undefined
						? createForkSessionPlan(agentSessionDir, agent, forkEntries, forkParentSession)
						: undefined;
				sessionFile = forkPlan?.sessionFile;
				saveAgent = async () => {
					await mkdir(agentSessionDir, { recursive: true, mode: 0o700 });
					await writeJsonNew(path.join(agentDir, "agent.json"), agent);
					if (forkPlan) await forkPlan.write();
				};
			} else {
				saveAgent = async () => {
					await mkdir(agentSessionDir, { recursive: true, mode: 0o700 });
					if (!existsSync(path.join(agentDir, "agent.json"))) {
						await writeJsonNew(path.join(agentDir, "agent.json"), agent);
					}
				};
			}
		}

		// Freeze branch contract / preamble on fresh admission
		let contractFile: string | undefined;
		let contractHash: string | undefined;
		if (parsed.history.kind === "fresh") {
			await mkdir(job.dir, { recursive: true, mode: 0o700 });
			const frozen = await this.contracts.freezeForRun(job.dir, parsed.preamble);
			contractFile = frozen.contractFile;
			contractHash = frozen.contractHash;
		} else {
			contractHash = priorIdentity?.contractHash;
		}

		// Prepare task body with context pack
		const baseTaskText = assignment(parsed.task, parsed.context);
		const systemPrompt =
			[this.options.config?.sharedPrompt, parsed.agentDef?.systemPrompt]
				.filter((part): part is string => Boolean(part?.trim()))
				.join("\n\n") || undefined;

		const stagedOutputsDir = path.join(job.dir, "staged-outputs");
		const planModel: ModelPlan = {
			provider: routedModel.provider,
			model: routedModel.model,
			thinking: routedModel.thinking,
			sources: routedModel.sources,
		};
		const baselineModel: ModelChoice =
			parsed.history.kind === "resume" && priorIdentity?.baseline
				? priorIdentity.baseline
				: { provider: routedModel.provider, model: routedModel.model, thinking: routedModel.thinking };
		const mergedChecks =
			parsed.env.authority === "write"
				? [...new Set([...(parsed.agentDef?.preflightChecks ?? []), ...(parsed.checks ?? [])])]
				: [];
		const effectiveChecks = mergedChecks.length > 0 ? mergedChecks : undefined;

		// Populate job metadata
		job.logicalRoots = logicalRoots;
		job.spaceKind = spaceKind;
		job.autoQueuedBehind = autoQueuedBehind.map((dep) => dep.id);
		job.entry = {
			...job.entry,
			agentId,
			name: agentName,
			...(parsed.agent ? { profile: parsed.agent } : {}),
			authority: parsed.env.authority,
			purpose: parsed.purpose,
			...(parsed.scope ? { scope: parsed.scope } : {}),
			workspaceRoots: logicalRoots,
			originCwd,
			workspaceMode,
			...(parsed.group ? { workId: parsed.group } : {}),
			...(effectiveGoal ? { workGoal: effectiveGoal } : {}),
			...(parsed.groupTopology ? { groupTopology: parsed.groupTopology } : {}),
			...(parsed.history.kind === "resume" && priorIdentity?.candidateGroupId
				? { candidateGroupId: priorIdentity.candidateGroupId }
				: {}),
			...(parsed.outputs ? { outputs: [...parsed.outputs] } : {}),
			...(effectiveChecks ? { checks: [...effectiveChecks] } : {}),
			...(parsed.peers ? { peers: [...parsed.peers] } : {}),
			...(parsed.env.authority === "verify" ? { ephemeral: true } : {}),
			...(typeof parsed.env.space === "object" && "gitRef" in parsed.env.space
				? { baseGitRef: parsed.env.space.gitRef }
				: {}),
			...(typeof parsed.env.space === "object" && "snaps" in parsed.env.space
				? { mountedSnaps: [...parsed.env.space.snaps] }
				: {}),
			...(parsed.history.kind === "fork"
				? { forkedFrom: parsed.history.from }
				: parsed.history.kind === "resume" && priorIdentity?.forkedFrom
					? { forkedFrom: priorIdentity.forkedFrom }
					: {}),
			...(parsed.handoff ? { handoff: true } : {}),
			...(contractHash ? { contractHash } : {}),
			...(parsed.agentDef?.exclusiveGroup ? { exclusiveGroup: parsed.agentDef.exclusiveGroup } : {}),
			baseline: baselineModel,
			plan: planModel,
		};

		return {
			job,
			parsed,
			agent,
			agentDir,
			sessionDir: agentSessionDir,
			originCwd,
			isProjectTrusted: ctx.isProjectTrusted,
			routedModel,
			dependencies,
			explicitDependencyIds: explicitDepIds,
			autoQueuedBehind,
			logicalRoots,
			workspace,
			exclusiveGroup: parsed.agentDef?.exclusiveGroup,
			sessionFile,
			forked: parsed.history.kind === "fork",
			...(forkEntries !== undefined ? { forkEntries } : {}),
			...(forkParentSession !== undefined ? { forkParentSession } : {}),
			contractFile,
			contractHash,
			stagedOutputsDir,
			baseTaskText,
			allowedTools: ceiling.allowedTools,
			excludedTools,
			systemPrompt,
			preflightChecks: parsed.agentDef?.preflightChecks,
			effectiveChecks,
			predecessors,
			saveAgent,
			priorSnapId: priorIdentity?.snapId,
			claims: ctx.batchClaims,
		};
	}

	/**
	 * Convenience entry point: admits the batch, launches all admitted jobs, awaits
	 * completion when `background` is false, and returns `{ batch, output: HeraldOutputV2 }`.
	 */
	async dispatch(
		requests: readonly TaskRequestV2[],
		options: AdmitBatchOptions = {},
	): Promise<{ batch: AdmissionBatch; output: HeraldOutputV2 }> {
		const { batch, plans } = await this.admitBatch(requests, options);
		const promises: Array<Promise<void>> = [];

		for (const job of batch.jobs) {
			const plan = plans.get(job);
			if (!plan) continue;
			const controller = new AbortController();
			if (options.signal) {
				if (options.signal.aborted) controller.abort(options.signal.reason);
				else options.signal.addEventListener("abort", () => controller.abort(options.signal?.reason), { once: true });
			}
			job.controller = controller;
			const promise = this.runJob(job, plan);
			this.runningPromises.set(job.id, promise);
			promises.push(promise);
		}

		if (!batch.background) {
			await Promise.all(promises);
		}

		const output = toHeraldOutputV2({
			id: batch.id,
			background: batch.background,
			group: batch.group,
			groupTopology: batch.groupTopology,
			entries: batch.jobs.map((j) => j.entry),
		});
		return { batch, output };
	}

	async waitForBatch(batchId: string): Promise<HeraldOutputV2> {
		const batch = this.batches.get(batchId);
		if (!batch) throw new Error(`Unknown batch "${batchId}".`);
		const pending = batch.jobs
			.map((j) => this.runningPromises.get(j.id))
			.filter((p): p is Promise<void> => p !== undefined);
		await Promise.all(pending);
		return toHeraldOutputV2({
			id: batch.id,
			background: batch.background,
			group: batch.group,
			groupTopology: batch.groupTopology,
			entries: batch.jobs.map((j) => j.entry),
		});
	}

	private waitForDependencies(
		dependencies: readonly AdmissionJob[],
		signal: AbortSignal,
		downstreamUsesFrom = false,
	): Promise<void> {
		if (dependencies.length === 0) return Promise.resolve();
		return new Promise<void>((resolve, reject) => {
			const check = () => {
				let pending = false;
				let failure: string | undefined;
				for (const dep of dependencies) {
					if (!dep.ready) {
						pending = true;
						continue;
					}
					const reason = dependencyFailureReason(dep.entry, downstreamUsesFrom);
					if (reason) {
						failure = `Not started: dependency '${dep.entry.name ?? dep.id}' ${reason}.`;
						break;
					}
				}
				if (!signal.aborted && !failure && pending) return;
				this.waiters.delete(check);
				signal.removeEventListener("abort", check);
				if (signal.aborted) reject(signal.reason);
				else if (failure) reject(new Error(failure));
				else resolve();
			};
			this.waiters.add(check);
			signal.addEventListener("abort", check, { once: true });
			check();
		});
	}

	private async runInQueue<T>(
		claim: ResourceClaim,
		signal: AbortSignal,
		work: (wasQueued: boolean) => Promise<T>,
	): Promise<T> {
		if (this.options.queue) {
			return this.options.queue.run(claim, signal, work);
		}
		return work(false);
	}

	private buildLaunch(
		plan: AdmissionPlanV2,
		overrides: {
			runDir: string;
			workerCwd: string;
			taskText: string;
			stagedOutputsDir: string;
			contractFile?: string;
			selectionModel: RoutedModelPlan;
			isolated: boolean;
		},
	): CoreLaunch {
		const { parsed, agent } = plan;
		return {
			agent: {
				id: agent.id,
				parentId: agent.parentId,
				name: agent.name,
				cwd: overrides.workerCwd,
				trusted: agent.trusted,
				...(agent.profile ? { profile: agent.profile } : {}),
			},
			runDir: overrides.runDir,
			sessionDir: plan.sessionDir,
			...(plan.sessionFile ? { sessionFile: plan.sessionFile } : {}),
			...(plan.forked ? { forked: true } : {}),
			...(parsed.handoff ? { handoff: true } : {}),
			...(parsed.split !== undefined ? { split: parsed.split } : {}),
			...(this.options.outliveParent ? { outliveParent: true } : {}),
			task: overrides.taskText,
			...(plan.effectiveChecks ? { checks: [...plan.effectiveChecks] } : {}),
			purpose: parsed.purpose,
			...(parsed.scope ? { scope: parsed.scope } : {}),
			authority: parsed.env.authority,
			stagedOutputsDir: overrides.stagedOutputsDir,
			...(overrides.contractFile ? { contractFile: overrides.contractFile } : {}),
			...(plan.workspace ? { workspace: plan.workspace } : {}),
			...(overrides.isolated ? { isolated: true } : {}),
			...(parsed.context?.files?.length ? { contextFiles: [...parsed.context.files] } : {}),
			...(plan.exclusiveGroup ? { exclusiveGroup: plan.exclusiveGroup } : {}),
			...(parsed.peers && parsed.group
				? {
						peerConfig: {
							sessionDir: this.sessionDir,
							workId: parsed.group,
							agentId: agent.id,
							agentName: agent.name,
							runId: plan.job.id,
							allowedTargets: [...parsed.peers],
							writable: parsed.env.authority === "write",
						},
					}
				: {}),
			selection: {
				provider: overrides.selectionModel.provider,
				model: overrides.selectionModel.model,
				thinking: overrides.selectionModel.thinking,
				sources: overrides.selectionModel.sources,
				...(plan.allowedTools !== undefined ? { allowedTools: plan.allowedTools } : {}),
				excludedTools: plan.excludedTools,
				...(plan.systemPrompt ? { systemPrompt: plan.systemPrompt } : {}),
				...(plan.preflightChecks ? { preflightChecks: plan.preflightChecks } : {}),
				...(parsed.agentDef?.skills === false ? { disableSkills: true } : {}),
				...(parsed.agentDef?.codemodeOnly === true || parsed.agentDef?.codemodeOnly === "lookup"
					? { codemodeOnly: parsed.agentDef.codemodeOnly }
					: {}),
			},
			allowCrossProviderResume: this.options.config?.allowCrossProviderResume === true,
		};
	}

	/**
	 * Executes an admitted job through workspace preparation, optional multi-snap mount,
	 * 1-shot transparent quota failover, and commit-ordered settlement.
	 */
	async runJob(job: AdmissionJob, plan: AdmissionPlanV2): Promise<void> {
		const controller = job.controller ?? new AbortController();
		job.controller = controller;
		const signal = controller.signal;

		const { parsed, agent } = plan;
		const authority = parsed.env.authority;
		const spacePort = this.options.spacePort;

		let ephemeralCreated = false;
		let worktreePrepared = false;
		let worktreePinned = false;
		let worktreeWsRoot: string | undefined;
		let worktreeOriginRoot = plan.originCwd;
		let worktreeParentSnapId: SnapId | undefined;
		let worktreeBaseGitRef: string | undefined;
		let reconstructedCheckout = false;
		let mountedReviewSnapId: SnapId | undefined;
		let mountedReviewRevision: string | undefined;
		let unconfirmed = false;
		let currentModel = plan.routedModel;
		let fallbackUsed = plan.routedModel.fallbackUsed;
		let diversityDegraded = plan.routedModel.diversityDegraded;
		let activeStagedOutputsDir = plan.stagedOutputsDir;
		let settledDetails: RunDetails | undefined;
		let launched = false;
		let lastPublishedDetails: RunDetails | undefined;

		try {
			// 1. Wait for explicit + auto-queued dependencies OUTSIDE the execution queue slot
			if (plan.dependencies.length > 0) {
				const usesFrom = typeof parsed.env.space === "object" && "from" in parsed.env.space;
				this.pendingDependencies.set(job.id, plan.dependencies);
				try {
					await this.waitForDependencies(plan.dependencies, signal, usesFrom);
				} finally {
					this.pendingDependencies.delete(job.id);
				}
			}
			signal.throwIfAborted();

			// 2. Acquire queue slot if RunQueue is provided
			const claim: ResourceClaim = {
				runDir: job.dir,
				...(plan.exclusiveGroup ? { exclusiveGroup: plan.exclusiveGroup } : {}),
				...(plan.workspace && parsed.env.space === "shared" ? { workspace: plan.workspace } : {}),
			};

			await this.runInQueue(claim, signal, async (wasQueued) => {
				signal.throwIfAborted();
				if (parsed.scope && plan.workspace && (wasQueued || plan.dependencies.length > 0)) {
					let rechecked: Workspace;
					try {
						rechecked = await resolveScope(plan.originCwd, parsed.scope);
					} catch (scopeErr) {
						throw new Error(`Workspace scope changed while waiting to start: ${errorMessage(scopeErr)}`);
					}
					if (
						rechecked.roots.length !== plan.workspace.roots.length ||
						rechecked.roots.some((root, idx) => root !== plan.workspace?.roots[idx])
					) {
						throw new Error("Workspace scope changed while waiting to start.");
					}
				}

				if (plan.saveAgent) await plan.saveAgent();
				await mkdir(plan.sessionDir, { recursive: true, mode: 0o700 });
				const releaseLease = await acquireLease(plan.sessionDir, job.dir);
				let leaseUnconfirmed = false;
				try {
					await claimHead(plan.sessionDir, job.id, plan.predecessors);

					let workerCwd = plan.originCwd;
					let taskText = plan.baseTaskText;
					let isolated = false;

					// 3. Prepare space & mount snapshots
					if (authority === "verify") {
						if (!spacePort) {
							throw new Error('Authority "verify" requires an AdmissionSpacePort to prepare an ephemeral checkout.');
						}
						const space = parsed.env.space;
						const snapId =
							typeof space === "object" && "from" in space ? this.resolveFromSnapId(space.from) : undefined;
						const baseGitRef = typeof space === "object" && "gitRef" in space ? space.gitRef : undefined;
						const prepared = await spacePort.prepareEphemeral({
							sessionDir: this.sessionDir,
							runId: job.id,
							runDir: job.dir,
							originCwd: plan.originCwd,
							...(snapId ? { snapId } : {}),
							...(baseGitRef ? { baseGitRef } : {}),
							signal,
						});
						ephemeralCreated = true;
						workerCwd = prepared.workerCwd;
						isolated = true;
					} else if (authority === "write" && parsed.env.space !== "shared") {
						if (!spacePort) {
							throw new Error("Isolated writable workspace requires an AdmissionSpacePort.");
						}
						const space = parsed.env.space;
						let prepared: PreparedWorktreeResult;
						const resumedHot =
							parsed.history.kind === "resume"
								? await spacePort.resumeWritableWorktree?.({
										sessionDir: this.sessionDir,
										agentId: agent.id,
										agentDir: plan.agentDir,
										runDir: job.dir,
										originCwd: plan.originCwd,
										signal,
									})
								: undefined;
						if (resumedHot) {
							prepared = resumedHot;
						} else if (
							parsed.history.kind === "resume" &&
							plan.priorSnapId &&
							(spacePort.resumeWritableWorktree !== undefined || !existsSync(path.join(plan.agentDir, "workspace")))
						) {
							prepared = await spacePort.reconstructFromSnap({
								sessionDir: this.sessionDir,
								snapId: plan.priorSnapId,
								agentId: agent.id,
								agentDir: plan.agentDir,
								runDir: job.dir,
								originCwd: plan.originCwd,
								signal,
							});
							reconstructedCheckout = prepared.reconstructedCheckout ?? true;
						} else if (typeof space === "object" && "from" in space) {
							const snapId = this.resolveFromSnapId(space.from);
							prepared = await spacePort.reconstructFromSnap({
								sessionDir: this.sessionDir,
								snapId,
								agentId: agent.id,
								agentDir: plan.agentDir,
								runDir: job.dir,
								originCwd: plan.originCwd,
								signal,
							});
							worktreeParentSnapId = snapId;
							job.entry = { ...job.entry, base: snapId };
							reconstructedCheckout = prepared.reconstructedCheckout ?? false;
						} else if (typeof space === "object" && "gitRef" in space) {
							prepared = await spacePort.prepareFromGitRef({
								sessionDir: this.sessionDir,
								gitRef: space.gitRef,
								agentId: agent.id,
								agentDir: plan.agentDir,
								runDir: job.dir,
								originCwd: plan.originCwd,
								signal,
							});
							worktreeBaseGitRef = space.gitRef;
						} else {
							prepared = await spacePort.prepareWritableWorktree({
								sessionDir: this.sessionDir,
								agentId: agent.id,
								agentDir: plan.agentDir,
								runDir: job.dir,
								originCwd: plan.originCwd,
								scopePaths: parsed.scope?.paths,
								signal,
							});
						}
						worktreePrepared = true;
						worktreeWsRoot = prepared.wsRoot;
						worktreeOriginRoot = prepared.originRoot;
						if (prepared.parentSnapId) worktreeParentSnapId = prepared.parentSnapId;
						if (prepared.baseGitRef) worktreeBaseGitRef = prepared.baseGitRef;
						workerCwd = prepared.workerCwd;
						isolated = true;
						if (parsed.history.kind !== "resume") {
							const updatedAgent: Agent = { ...agent, cwd: workerCwd };
							await writeJsonAtomic(path.join(plan.agentDir, "agent.json"), updatedAgent);
							if (plan.forkEntries !== undefined) {
								const forkPlan = createForkSessionPlan(
									plan.sessionDir,
									updatedAgent,
									plan.forkEntries,
									plan.forkParentSession,
								);
								plan.sessionFile = forkPlan.sessionFile;
								await forkPlan.write();
							}
						}
						// Pin in HotWorktreeCache BEFORE execution starts
						spacePort.hotCache?.pin(agent.id);
						worktreePinned = true;
					} else if ((authority === "read" || authority === "artifact") && typeof parsed.env.space === "object") {
						if (!spacePort) {
							throw new Error("Mounting snapshots requires an AdmissionSpacePort.");
						}
						const destRoot = path.join(job.dir, "mounted-snaps");
						let snapsToMount: readonly SnapId[];
						if ("snaps" in parsed.env.space) {
							snapsToMount = parsed.env.space.snaps;
						} else {
							const resolvedSnap = this.resolveFromSnapId(parsed.env.space.from);
							snapsToMount = [resolvedSnap];
							job.entry = { ...job.entry, base: resolvedSnap };
						}
						const mounts = await spacePort.exportMountedSnaps(snapsToMount, destRoot, {
							sessionDir: this.sessionDir,
							signal,
						});
						job.entry = { ...job.entry, mountedSnaps: [...snapsToMount] };
						if (
							authority === "read" &&
							parsed.purpose === "review" &&
							snapsToMount.length === 1 &&
							mounts.length === 1
						) {
							mountedReviewSnapId = snapsToMount[0];
							mountedReviewRevision = mounts[0]?.revision;
							if (mountedReviewSnapId && !job.entry.base) {
								job.entry = { ...job.entry, base: mountedReviewSnapId };
							}
						}
						const header = formatMountedSnapsHeader(mounts);
						if (header) {
							taskText = `${header}\n${taskText}`;
						}
						if (mounts.length === 1 && mounts[0] && !("snaps" in parsed.env.space)) {
							workerCwd = mounts[0].mountDir;
						}
					}

					// Persist frozen task.md in runDir
					await writeTextAtomic(path.join(job.dir, "task.md"), `${taskText}\n`, 0o600);

					// 4. Execute with 1-shot transparent quota failover
					let retryCount = 0;
					let attemptRunDir = job.dir;
					let attemptContractFile = plan.contractFile;

					while (true) {
						const launch = this.buildLaunch(plan, {
							runDir: attemptRunDir,
							workerCwd,
							taskText,
							stagedOutputsDir: activeStagedOutputsDir,
							contractFile: attemptContractFile,
							selectionModel: currentModel,
							isolated,
						});

						job.entry = {
							...job.entry,
							status: "running",
							plan: {
								provider: currentModel.provider,
								model: currentModel.model,
								thinking: currentModel.thinking,
								sources: currentModel.sources,
							},
						};
						this.options.onProgress?.(job);

						const details = await this.options.execute(launch, signal, (nextDetails) => {
							launched = true;
							lastPublishedDetails = nextDetails;
							job.entry = { ...job.entry, status: nextDetails.status, details: nextDetails };
							if (nextDetails.status === "blocked") this.notifyWaiters();
							this.options.onProgress?.(job);
						});

						launched = true;
						settledDetails = details;

						// Handle quota failure & optional 1-shot failover
						const isQuotaFailure = details.status === "failed" && details.failureKind === "quota";
						if (!isQuotaFailure) break;

						const failureReason = details.output ?? details.handback?.summary ?? "quota exceeded";
						this.breaker.recordQuotaFailure(currentModel.provider, currentModel.model, failureReason, this.nowMs());

						const hasConfirmedZeroToolCalls =
							typeof details.startedToolCalls === "number" && details.startedToolCalls === 0;
						const eligible =
							hasConfirmedZeroToolCalls &&
							canAutoRetryOnQuota({
								isFresh: parsed.history.kind === "fresh",
								exitConfirmed: true,
								startedToolCalls: 0,
								retryCount,
							});
						if (!eligible) break;

						let fallbackPlan: RoutedModelPlan | undefined;
						try {
							fallbackPlan = routeTaskModel({
								request: parsed.modelRequest,
								agentDef: parsed.agentDef,
								config: this.options.config,
								parentModel: this.options.parentModel,
								catalogModels: this.options.catalogModels,
								breaker: this.breaker,
								isResumeOrFork: false,
								nowMs: this.nowMs(),
							});
						} catch {
							// No healthy fallback available: settle with original quota error
							break;
						}

						if (fallbackPlan.provider === currentModel.provider && fallbackPlan.model === currentModel.model) {
							break;
						}

						// Allocate clean retry runDir and execute once on the healthy fallback model
						retryCount++;
						currentModel = fallbackPlan;
						fallbackUsed = true;
						diversityDegraded = Boolean(fallbackPlan.diversityDegraded || diversityDegraded);
						attemptRunDir = path.join(this.sessionDir, "runs", `${job.id}-retry-${retryCount}`);
						await mkdir(attemptRunDir, { recursive: true, mode: 0o700 });
						await writeTextAtomic(path.join(attemptRunDir, "task.md"), `${taskText}\n`, 0o600);
						if (plan.contractFile) {
							const frozenRetry = await this.contracts.freezeForRun(attemptRunDir, parsed.preamble);
							attemptContractFile = frozenRetry.contractFile;
						}
						activeStagedOutputsDir = path.join(attemptRunDir, "staged-outputs");
					}
				} catch (innerErr) {
					if (innerErr instanceof UnconfirmedExit) leaseUnconfirmed = true;
					throw innerErr;
				} finally {
					await releaseLease(leaseUnconfirmed).catch((err) => this.options.onWarn?.(err));
				}
			});

			// 5. Settlement (artifacts, ephemeral cleanup, snap capture -> state.json -> hotCache)
			const details = settledDetails;
			if (!details) {
				throw new Error("Worker finished without returning RunDetails.");
			}

			let publishedArtifacts: ArtifactRecord[] | undefined;
			let quarantineError: string | undefined;

			// Publish staged outputs BEFORE ephemeral cleanup (for verify) and for artifact/read/write
			if (authority === "verify") {
				if (details.status === "completed") {
					const pub = await publishStagedOutputs({
						stagedDir: activeStagedOutputsDir,
						declaredOutputs: parsed.outputs,
						workspaceRoot: plan.originCwd,
						isProjectTrusted: plan.isProjectTrusted,
						runName: agent.name,
						claims: plan.claims,
					});
					if (pub.published.length > 0) publishedArtifacts = pub.published;
					if (pub.quarantined.length > 0)
						quarantineError = `Quarantined outputs: ${summarizeQuarantined(pub.quarantined)}`;
				}
			} else if (authority === "artifact") {
				if (details.status === "completed") {
					const pub = await publishStagedOutputs({
						stagedDir: activeStagedOutputsDir,
						declaredOutputs: parsed.outputs,
						workspaceRoot: plan.originCwd,
						isProjectTrusted: plan.isProjectTrusted,
						runName: agent.name,
						claims: plan.claims,
					});
					if (pub.published.length > 0) publishedArtifacts = pub.published;
					if (pub.quarantined.length > 0)
						quarantineError = `Quarantined outputs: ${summarizeQuarantined(pub.quarantined)}`;
				}
			} else if (authority === "read") {
				// declaredOutputs is ALWAYS undefined for "read": private scratchpads stay in <runDir>/artifacts/
				const pub = await publishStagedOutputs({
					stagedDir: activeStagedOutputsDir,
					declaredOutputs: undefined,
					workspaceRoot: plan.originCwd,
					isProjectTrusted: plan.isProjectTrusted,
					runName: agent.name,
				});
				if (pub.published.length > 0) publishedArtifacts = pub.published;
			} else if (authority === "write" && parsed.outputs && details.status === "completed") {
				const pub = await publishStagedOutputs({
					stagedDir: activeStagedOutputsDir,
					declaredOutputs: parsed.outputs,
					workspaceRoot: plan.originCwd,
					isProjectTrusted: plan.isProjectTrusted,
					runName: agent.name,
					claims: plan.claims,
				});
				if (pub.published.length > 0) publishedArtifacts = pub.published;
				if (pub.quarantined.length > 0)
					quarantineError = `Quarantined outputs: ${summarizeQuarantined(pub.quarantined)}`;
			}

			// Capture SnapManifestV1 for isolated writes
			let capturedSnap: SnapManifestV1 | undefined;
			let wtReport: WorkspaceReport | undefined = details.worktree;
			let snapCaptureFailed = false;

			if (worktreePrepared && !parsed.handoff && spacePort) {
				try {
					capturedSnap = await spacePort.captureSettledSnap({
						sessionDir: this.sessionDir,
						agentId: agent.id,
						agentDir: plan.agentDir,
						runId: job.id,
						parentSessionId: this.parentSessionId,
						originRoot: worktreeOriginRoot,
						...(parsed.group ? { group: parsed.group } : {}),
						...(worktreeParentSnapId ? { parentSnapId: worktreeParentSnapId } : {}),
						...(worktreeBaseGitRef ? { baseGitRef: worktreeBaseGitRef } : {}),
						signal,
					});
					wtReport = buildWorktreeReportFromManifest(capturedSnap, worktreeWsRoot ?? plan.agentDir);
				} catch (captureErr) {
					snapCaptureFailed = true;
					// Protect worktree from eviction if capture failed
					if (worktreePinned) {
						spacePort.hotCache?.register?.({
							agentId: agent.id,
							agentDir: plan.agentDir,
							sessionDir: this.sessionDir,
							captureFailed: true,
						});
						spacePort.hotCache?.unpin(agent.id);
						worktreePinned = false;
					}
					throw captureErr;
				}
			} else if (worktreePrepared && parsed.handoff && !wtReport) {
				wtReport = {
					kind: "single-repo",
					backend: "git",
					state: "active",
					path: worktreeWsRoot ?? plan.agentDir,
					changedFiles: [],
					additions: 0,
					deletions: 0,
				};
			}

			// Generate idempotent report.md
			const settledAt = details.finishedAt ?? this.nowMs();
			const reportPath = await writeRunReportMarkdown(job.dir, {
				runId: job.id,
				name: agent.name,
				agent: parsed.agent,
				status: details.status,
				outcome: details.outcome ?? details.handback?.outcome,
				handback: details.handback,
				output: details.output,
				review: details.handback?.review,
				artifacts: publishedArtifacts,
			});

			let reviewProof: BatchEntry["reviewProof"];
			let effectiveReviewRevision = details.reviewRevision;
			if (
				mountedReviewSnapId &&
				details.status === "completed" &&
				!details.postEditCheck?.edited &&
				details.handback?.review
			) {
				const childRev = details.reviewRevision;
				const revMatches = !mountedReviewRevision || !childRev || childRev === mountedReviewRevision;
				const candidateRev = childRev ?? mountedReviewRevision;
				if (revMatches && candidateRev && /^[a-f0-9]{64}$/.test(candidateRev)) {
					effectiveReviewRevision = candidateRev;
					reviewProof = {
						ref: mountedReviewSnapId,
						runId: job.id,
						revision: candidateRev,
						indexRevision: candidateRev,
					};
				}
			}

			const enrichedDetails: RunDetails = {
				...details,
				provider: currentModel.provider,
				model: currentModel.model,
				thinking: currentModel.thinking,
				finishedAt: settledAt,
				reportPath,
				...(effectiveReviewRevision ? { reviewRevision: effectiveReviewRevision } : {}),
				...(publishedArtifacts ? { artifactRecords: publishedArtifacts } : {}),
				...(wtReport ? { worktree: wtReport } : {}),
				...(capturedSnap ? { snapId: capturedSnap.snapId } : {}),
				...(fallbackUsed ? { fallbackUsed: true } : {}),
				...(diversityDegraded ? { diversityDegraded: true } : {}),
				...(reconstructedCheckout ? { reconstructedCheckout: true } : {}),
			};

			job.entry = {
				...job.entry,
				status: details.status,
				settledAt,
				...(reviewProof ? { reviewProof } : {}),
				plan: {
					provider: currentModel.provider,
					model: currentModel.model,
					thinking: currentModel.thinking,
					sources: currentModel.sources,
				},
				...(capturedSnap ? { snapId: capturedSnap.snapId } : {}),
				...(capturedSnap && job.entry.base ? { revision: capturedSnap.snapId } : {}),
				...(details.status === "failed"
					? {
							failureKind: details.failureKind ?? ("runtime" as const),
							error: details.output ?? "Worker failed.",
						}
					: {}),
				...(quarantineError ? { error: quarantineError } : {}),
				details: enrichedDetails,
			};

			if (parsed.handoff) {
				job.consumed = true;
			}

			// CRITICAL COMMIT-ORDER INVARIANT:
			// Persist state.json with entry.snapId BEFORE unpinning or touching HotWorktreeCache!
			await writeJsonAtomic(path.join(job.dir, "state.json"), job.entry);

			if (worktreePinned && spacePort?.hotCache && !snapCaptureFailed) {
				spacePort.hotCache.unpin(agent.id);
				worktreePinned = false;
				await spacePort.hotCache.settleAndRegister(
					{
						agentId: agent.id,
						agentDir: plan.agentDir,
						sessionDir: this.sessionDir,
						...(capturedSnap ? { snapId: capturedSnap.snapId } : {}),
						...(parsed.handoff ? { outliveParent: true } : {}),
						unconfirmed: false,
						captureFailed: false,
					},
					{ signal },
				);
			}
		} catch (error) {
			unconfirmed = error instanceof UnconfirmedExit;
			const status: "failed" | "stopped" = signal.aborted && !unconfirmed ? "stopped" : "failed";
			const settledAt = settledDetails?.finishedAt ?? this.nowMs();
			const errMsg = status === "stopped" ? String(signal.reason) : errorMessage(error);
			const reportPath = await writeRunReportMarkdown(job.dir, {
				runId: job.id,
				name: agent.name,
				agent: parsed.agent,
				status,
				output: errMsg,
			}).catch(() => undefined);

			job.entry = {
				...job.entry,
				status,
				settledAt,
				error: errMsg,
				failureKind: classifyFailure(
					status,
					unconfirmed,
					launched,
					settledDetails?.failureKind ?? lastPublishedDetails?.failureKind,
				),
				details: settledDetails
					? {
							...settledDetails,
							status,
							outcome: undefined,
							handback: undefined,
							finishedAt: settledAt,
							...(reportPath ? { reportPath } : {}),
							...(fallbackUsed ? { fallbackUsed: true } : {}),
							...(diversityDegraded ? { diversityDegraded: true } : {}),
							...(reconstructedCheckout ? { reconstructedCheckout: true } : {}),
						}
					: undefined,
			};

			await writeJsonAtomic(path.join(job.dir, "state.json"), job.entry).catch((err) => this.options.onWarn?.(err));

			if (worktreePinned && spacePort?.hotCache) {
				spacePort.hotCache.register?.({
					agentId: agent.id,
					agentDir: plan.agentDir,
					sessionDir: this.sessionDir,
					unconfirmed,
					captureFailed: !unconfirmed,
				});
				spacePort.hotCache.unpin(agent.id);
				worktreePinned = false;
			}
		} finally {
			// ALWAYS destroy ephemeral checkout for "verify" after outputs have been published (or on error)
			// UNLESS exit is unconfirmed, in which case leave <runDir>/ephemeral.json intact for post-exit recovery!
			if (ephemeralCreated && spacePort && !unconfirmed) {
				await spacePort.cleanupEphemeral(job.dir, { signal: undefined }).catch((err) => this.options.onWarn?.(err));
			}
			job.controller = undefined;
			job.ready = true;
			this.notifyWaiters();
			this.options.onProgress?.(job);
		}
	}
}
