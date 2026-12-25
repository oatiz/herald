import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
	AdmissionCoordinatorV2,
	type AdmissionJob,
	type AdmissionSpacePort,
	BranchContractStore,
	type BranchEntryLike,
	expandTaskTopologiesV2,
	GroupGoalStore,
	HERALD_CONTRACT_ENTRY,
	HERALD_GROUP_GOAL_ENTRY,
	type HotWorktreeCachePort,
	PLANNING_MODE_ERROR,
	parseTaskSpecV2,
	resolveAutoDependenciesV2,
	toHeraldOutputV2,
	toRunReceiptV2,
} from "../../src/admission.ts";
import { type AgentCatalog, loadAgentCatalog } from "../../src/agent-catalog.ts";
import { stageChildArtifact } from "../../src/artifacts.ts";
import type { ModelPresets } from "../../src/config.ts";
import type { CoreLaunch } from "../../src/core.ts";
import { readJson } from "../../src/io.ts";
import { type CatalogModel, QuotaCircuitBreaker } from "../../src/model-router.ts";
import { RunQueue } from "../../src/queue.ts";
import type { HotWorktreeEntry } from "../../src/snap-store.ts";
import {
	type BatchEntry,
	type ModelChoice,
	RequestRejected,
	type RunDetails,
	type SnapId,
	type SnapManifestV1,
	UnconfirmedExit,
} from "../../src/types.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	for (const dir of tempDirs.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
});

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(path.join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

const PARENT_MODEL: ModelChoice = {
	provider: "provider-a",
	model: "claude-opus-4",
	thinking: "high",
};

const MULTI_FAMILY_CATALOG: CatalogModel[] = [
	{
		provider: "provider-a",
		id: "claude-opus-4",
		reasoning: true,
		authenticated: true,
		cost: { input: 15, output: 75 },
	},
	{
		provider: "openai-codex",
		id: "gpt-5-codex",
		reasoning: true,
		authenticated: true,
		cost: { input: 10, output: 30 },
	},
	{
		provider: "provider-a",
		id: "gemini-2.5-pro",
		reasoning: true,
		authenticated: true,
		cost: { input: 7, output: 21 },
	},
];

const MODEL_PRESETS: ModelPresets = {
	opus: {
		model: "provider-a/claude-opus-4",
		thinking: "high",
		fallback: ["codex", "gemini"],
	},
	codex: {
		model: "openai-codex/gpt-5-codex",
		thinking: "high",
		fallback: "gemini",
	},
	gemini: {
		model: "provider-a/gemini-2.5-pro",
		thinking: "high",
	},
};

function makeRunDetails(launch: CoreLaunch, overrides: Partial<RunDetails> = {}): RunDetails {
	return {
		status: "completed",
		task: launch.task,
		cwd: launch.agent.cwd,
		runId: path.basename(launch.runDir),
		socket: "",
		attachCommand: "",
		provider: launch.selection.provider,
		model: launch.selection.model,
		thinking: launch.selection.thinking,
		outcome: "done",
		handback: {
			outcome: "done",
			summary: `Completed ${launch.agent.name}`,
		},
		startedAt: 1_700_000_000_000,
		finishedAt: 1_700_000_001_000,
		startedToolCalls: 0,
		...overrides,
	};
}

function makeFakeSnapManifest(
	snapId: SnapId,
	options: {
		parentSessionId: string;
		originRoot: string;
		runId: string;
		agentId: string;
		group?: string;
	},
): SnapManifestV1 {
	return {
		version: 1,
		snapId,
		parentSessionId: options.parentSessionId,
		originRoot: options.originRoot,
		...(options.group ? { group: options.group } : {}),
		createdAt: Date.now(),
		empty: false,
		provenance: {
			kind: "run",
			runId: options.runId,
			agentId: options.agentId,
		},
		members: [
			{
				relRoot: ".",
				vcs: "git",
				hashAlgo: "sha1",
				baseTreeOid: "a".repeat(40),
				resultTreeOid: "b".repeat(40),
				changedFiles: [{ path: "src/feature.ts", status: "modified", additions: 12, deletions: 3 }],
				additions: 12,
				deletions: 3,
				originStamp: {
					vcs: "git",
					sourceDigest: "c".repeat(64),
				},
			},
		],
	};
}

async function loadDefaultCatalog(): Promise<AgentCatalog> {
	const base = await loadAgentCatalog();
	return {
		...base,
		agents: {
			coder: {
				name: "coder",
				description: "Test coder",
				authority: "write",
				tier: "deep",
				diversity: "inherit",
				allowResume: true,
				source: "user",
				overrideKind: "full",
				layers: ["user"],
			},
			reviewer: {
				name: "reviewer",
				description: "Test reviewer",
				authority: "read",
				tier: "deep",
				diversity: "cross-family",
				allowResume: false,
				source: "user",
				overrideKind: "full",
				layers: ["user"],
			},
			verifier: {
				name: "verifier",
				description: "Test verifier",
				authority: "verify",
				tier: "deep",
				diversity: "cross-family",
				allowResume: false,
				source: "user",
				overrideKind: "full",
				layers: ["user"],
			},
			scout: {
				name: "scout",
				description: "Test scout",
				authority: "read",
				tier: "fast",
				diversity: "inherit",
				allowResume: true,
				source: "user",
				overrideKind: "full",
				layers: ["user"],
			},
		},
	};
}

// ---------------------------------------------------------------------------
// 1. 4-Mode Authority × Space Matrix, Artifact Inference & Trust Gate
// ---------------------------------------------------------------------------

test("parseTaskSpecV2 enforces all 4 authority × space rules, default artifact inference, and trust gate", async () => {
	const catalog = await loadDefaultCatalog();

	// Default "artifact" inference when outputs is passed and authority is omitted
	const inferredArtifact = parseTaskSpecV2(
		{ task: "Write architecture notes", outputs: "docs/notes.md" },
		{ catalog, isProjectTrusted: true },
	);
	assert.equal(inferredArtifact.env.authority, "artifact");
	assert.equal(inferredArtifact.env.space, "shared");
	assert.deepEqual(inferredArtifact.env.outputs, ["docs/notes.md"]);

	// Untrusted project rejects artifact, verify, and write, while allowing read
	assert.throws(
		() => parseTaskSpecV2({ task: "Write notes", outputs: ["docs/notes.md"] }, { catalog, isProjectTrusted: false }),
		/trusted project/i,
	);
	assert.throws(
		() => parseTaskSpecV2({ task: "Run repro", authority: "verify" }, { catalog, isProjectTrusted: false }),
		/trusted project/i,
	);
	assert.throws(
		() => parseTaskSpecV2({ task: "Edit code", authority: "write" }, { catalog, isProjectTrusted: false }),
		/trusted project/i,
	);
	const untrustedRead = parseTaskSpecV2({ task: "Inspect repo", review: true }, { catalog, isProjectTrusted: false });
	assert.equal(untrustedRead.env.authority, "read");
	assert.equal(untrustedRead.env.space, "shared");
	assert.equal(untrustedRead.purpose, "review");

	// "read" rules: forbids outputs, checks, handoff, gitRef, worktree, ephemeral; allows shared, from, snaps
	const snap1 = `s:${"1".repeat(24)}` as SnapId;
	const snap2 = `s:${"2".repeat(24)}` as SnapId;
	assert.deepEqual(
		parseTaskSpecV2({ task: "Cross-judge", authority: "read", snaps: [snap1, snap2] }, { isProjectTrusted: true }).env,
		{ authority: "read", space: { snaps: [snap1, snap2] } },
	);
	assert.deepEqual(
		parseTaskSpecV2({ task: "Review snap", purpose: "review", from: snap1 }, { isProjectTrusted: true }).env,
		{ authority: "read", space: { from: snap1 }, review: { target: snap1 } },
	);
	assert.throws(
		() => parseTaskSpecV2({ task: "Bad", authority: "read", outputs: ["a.md"] }, { isProjectTrusted: true }),
		/forbids outputs/i,
	);
	assert.throws(
		() => parseTaskSpecV2({ task: "Bad", authority: "read", checks: ["bun test"] }, { isProjectTrusted: true }),
		/forbids checks/i,
	);
	assert.throws(
		() => parseTaskSpecV2({ task: "Bad", authority: "read", handoff: true }, { isProjectTrusted: true }),
		/forbids handoff/i,
	);
	assert.throws(
		() => parseTaskSpecV2({ task: "Bad", authority: "read", gitRef: "main" }, { isProjectTrusted: true }),
		/forbids gitRef/i,
	);
	assert.throws(
		() => parseTaskSpecV2({ task: "Bad", authority: "read", space: "worktree" }, { isProjectTrusted: true }),
		/forbids space/i,
	);
	assert.throws(
		() => parseTaskSpecV2({ task: "Bad", authority: "read", space: "ephemeral" }, { isProjectTrusted: true }),
		/forbids space/i,
	);

	// "artifact" rules: requires outputs, forbids checks/handoff/gitRef/worktree/ephemeral
	assert.throws(
		() => parseTaskSpecV2({ task: "Missing outputs", authority: "artifact" }, { isProjectTrusted: true }),
		/requires non-empty outputs/i,
	);
	assert.throws(
		() =>
			parseTaskSpecV2(
				{ task: "Bad", authority: "artifact", outputs: ["out.md"], space: "worktree" },
				{ isProjectTrusted: true },
			),
		/forbids space/i,
	);
	assert.throws(
		() =>
			parseTaskSpecV2(
				{ task: "Bad", authority: "artifact", outputs: ["out.md"], checks: ["bun test"] },
				{ isProjectTrusted: true },
			),
		/forbids checks/i,
	);

	// "verify" rules: ephemeral default, allows from/gitRef/optional outputs; forbids shared/worktree/handoff/resume/peers/snaps
	const verifyDefault = parseTaskSpecV2({ task: "Repro bug", authority: "verify" }, { isProjectTrusted: true });
	assert.deepEqual(verifyDefault.env, { authority: "verify", space: "ephemeral" });
	const verifyWithOutputs = parseTaskSpecV2(
		{ task: "Run bench", authority: "verify", gitRef: "main", outputs: ["bench/profile.json"] },
		{ isProjectTrusted: true },
	);
	assert.deepEqual(verifyWithOutputs.env, {
		authority: "verify",
		space: { gitRef: "main" },
		outputs: ["bench/profile.json"],
	});
	assert.throws(
		() => parseTaskSpecV2({ task: "Bad", authority: "verify", space: "shared" }, { isProjectTrusted: true }),
		/forbids space/i,
	);
	assert.throws(
		() => parseTaskSpecV2({ task: "Bad", authority: "verify", space: "worktree" }, { isProjectTrusted: true }),
		/forbids space/i,
	);
	assert.throws(
		() => parseTaskSpecV2({ task: "Bad", authority: "verify", handoff: true }, { isProjectTrusted: true }),
		/forbids handoff/i,
	);
	assert.throws(
		() => parseTaskSpecV2({ task: "Bad", authority: "verify", resume: "prev-1" }, { isProjectTrusted: true }),
		/forbids resume/i,
	);
	assert.throws(
		() =>
			parseTaskSpecV2({ task: "Bad", authority: "verify", group: "g1", peers: ["other"] }, { isProjectTrusted: true }),
		/forbids peers/i,
	);

	// "write" rules: shared default, worktree when explicit/race/from/gitRef, forbids snaps & ephemeral
	const writeShared = parseTaskSpecV2({ task: "Fix typo" }, { isProjectTrusted: true });
	assert.deepEqual(writeShared.env, { authority: "write", space: "shared" });
	const writeFrom = parseTaskSpecV2(
		{ task: "Continue snap", from: snap1, checks: ["bun test"] },
		{ isProjectTrusted: true },
	);
	assert.deepEqual(writeFrom.env, { authority: "write", space: { from: snap1 }, checks: ["bun test"] });
	const writeGitRef = parseTaskSpecV2({ task: "Branch fix", gitRef: "origin/main" }, { isProjectTrusted: true });
	assert.deepEqual(writeGitRef.env, { authority: "write", space: { gitRef: "origin/main" } });
	assert.throws(
		() => parseTaskSpecV2({ task: "Bad", authority: "write", snaps: [snap1] }, { isProjectTrusted: true }),
		/forbids snaps/i,
	);
	assert.throws(
		() => parseTaskSpecV2({ task: "Bad", authority: "write", space: "ephemeral" }, { isProjectTrusted: true }),
		/forbids space/i,
	);

	// Zero-config primitive defaults (no catalog agent needed): review & verify default to deep + cross-family and forbid resume
	const emptyCatalog = await loadAgentCatalog();
	const primitiveReview = parseTaskSpecV2(
		{ task: "Audit PR", review: true },
		{ catalog: emptyCatalog, isProjectTrusted: false },
	);
	assert.equal(primitiveReview.env.authority, "read");
	assert.equal(primitiveReview.modelRequest.tier, "deep");
	assert.equal(primitiveReview.modelRequest.diversity, "cross-family");
	assert.throws(
		() =>
			parseTaskSpecV2(
				{ task: "Follow up review", resume: "rev-1", review: true },
				{
					catalog: emptyCatalog,
					isProjectTrusted: true,
					prior: { agentId: "a-rev", name: "rev-1", authority: "read", purpose: "review" },
				},
			),
		/cannot be resumed|resume/i,
	);

	const primitiveVerify = parseTaskSpecV2(
		{ task: "Repro bug", authority: "verify" },
		{ catalog: emptyCatalog, isProjectTrusted: true },
	);
	assert.equal(primitiveVerify.env.authority, "verify");
	assert.equal(primitiveVerify.env.space, "ephemeral");
	assert.equal(primitiveVerify.modelRequest.tier, "deep");
	assert.equal(primitiveVerify.modelRequest.diversity, "cross-family");

	// Optional user catalog agent default authority resolution
	const reviewerSpec = parseTaskSpecV2({ task: "Audit PR", agent: "reviewer" }, { catalog, isProjectTrusted: false });
	assert.equal(reviewerSpec.env.authority, "read");
	const verifierSpec = parseTaskSpecV2(
		{ task: "Verify fix", profile: "verifier" },
		{ catalog, isProjectTrusted: true },
	);
	assert.equal(verifierSpec.env.authority, "verify");
	assert.equal(verifierSpec.env.space, "ephemeral");
});

// ---------------------------------------------------------------------------
// 2. pi-orchestrator Planning Gate (isPlanning: true)
// ---------------------------------------------------------------------------

test("pi-orchestrator planning gate allows fresh read and read panels, blocks artifact/verify/write/resume/handoff/race", async () => {
	const catalog = await loadDefaultCatalog();

	// Fresh read task is allowed
	const allowedRead = parseTaskSpecV2(
		{ task: "Explore codebase", authority: "read" },
		{ catalog, isProjectTrusted: true, isPlanning: true },
	);
	assert.equal(allowedRead.env.authority, "read");

	// Fresh read panel (3 seats) is allowed
	const panelExpanded = expandTaskTopologiesV2(
		[
			{
				task: "Review architecture",
				authority: "read",
				review: true,
				group: "plan-review",
				topology: { kind: "panel", seats: ["security", "perf", "maintainability"] },
			},
		],
		{
			batchId: "batch-plan-1",
			catalog,
			config: { modelPresets: MODEL_PRESETS },
			parentModel: PARENT_MODEL,
			catalogModels: MULTI_FAMILY_CATALOG,
			isProjectTrusted: true,
			isPlanning: true,
		},
	);
	assert.equal(panelExpanded.length, 3);
	for (const seat of panelExpanded) {
		const parsed = parseTaskSpecV2(seat, { catalog, isProjectTrusted: true, isPlanning: true });
		assert.equal(parsed.env.authority, "read");
	}

	// Blocked modes emit the exact actionable 1-line error
	const blockedCases = [
		{ task: "Write doc", outputs: ["docs/plan.md"] },
		{ task: "Run repro", authority: "verify" as const },
		{ task: "Edit code", authority: "write" as const },
		{ task: "Resume read", authority: "read" as const, resume: "scout-1" },
		{ task: "Handoff", authority: "write" as const, handoff: true },
	];
	for (const req of blockedCases) {
		assert.throws(
			() => parseTaskSpecV2(req, { catalog, isProjectTrusted: true, isPlanning: true }),
			(err: unknown) => err instanceof Error && err.message === PLANNING_MODE_ERROR,
		);
	}

	// Blocked race topology and verify panel in planning mode
	assert.throws(
		() =>
			expandTaskTopologiesV2([{ task: "Race impl", topology: { kind: "race", seats: ["opus", "codex"] } }], {
				batchId: "batch-plan-2",
				catalog,
				config: { modelPresets: MODEL_PRESETS },
				parentModel: PARENT_MODEL,
				catalogModels: MULTI_FAMILY_CATALOG,
				isProjectTrusted: true,
				isPlanning: true,
			}),
		(err: unknown) => err instanceof Error && err.message === PLANNING_MODE_ERROR,
	);
	assert.throws(
		() =>
			expandTaskTopologiesV2(
				[{ task: "Verify panel", authority: "verify", topology: { kind: "panel", seats: ["a", "b"] } }],
				{
					batchId: "batch-plan-3",
					catalog,
					config: { modelPresets: MODEL_PRESETS },
					parentModel: PARENT_MODEL,
					catalogModels: MULTI_FAMILY_CATALOG,
					isProjectTrusted: true,
					isPlanning: true,
				},
			),
		(err: unknown) => err instanceof Error && err.message === PLANNING_MODE_ERROR,
	);
});

// ---------------------------------------------------------------------------
// 3. Topology Expansion (race & panel) & Historical Friction Replay
// ---------------------------------------------------------------------------

test("expandTaskTopologiesV2 expands race & panel with family diversity, degradation flag, and strict guards", async () => {
	const catalog = await loadDefaultCatalog();

	// Race: forces write + worktree + race topology + distinct seat names
	const raceTasks = expandTaskTopologiesV2(
		[
			{
				name: "fix",
				task: "Implement retry backoff",
				topology: { kind: "race", seats: ["opus", "codex", { name: "custom-gemini", preset: "gemini" }] },
			},
		],
		{
			batchId: "12345678-aaaa-bbbb-cccc-1234567890ab",
			catalog,
			config: { modelPresets: MODEL_PRESETS },
			parentModel: PARENT_MODEL,
			catalogModels: MULTI_FAMILY_CATALOG,
			isProjectTrusted: true,
		},
	);
	assert.equal(raceTasks.length, 3);
	assert.equal(raceTasks[0]?.group, "race-12345678");
	assert.equal(raceTasks[0]?.groupTopology, "race");
	assert.equal(raceTasks[0]?.space, "worktree");
	assert.equal(raceTasks[0]?.authority, "write");
	assert.equal(raceTasks[0]?.name, "fix-1-opus");
	assert.equal(raceTasks[1]?.name, "fix-2-codex");
	assert.equal(raceTasks[2]?.name, "custom-gemini");

	// Race rejects non-write, <2 seats, peers, resume, handoff
	assert.throws(
		() =>
			expandTaskTopologiesV2(
				[{ task: "Bad race", authority: "read", topology: { kind: "race", seats: ["opus", "codex"] } }],
				{ batchId: "b1", config: { modelPresets: MODEL_PRESETS }, parentModel: PARENT_MODEL, isProjectTrusted: true },
			),
		/requires authority: "write"/i,
	);
	assert.throws(
		() =>
			expandTaskTopologiesV2([{ task: "Too small", topology: { kind: "race", seats: ["opus"] } }], {
				batchId: "b2",
				config: { modelPresets: MODEL_PRESETS },
				parentModel: PARENT_MODEL,
				isProjectTrusted: true,
			}),
		/between 2 and 6 seats/i,
	);
	assert.throws(
		() =>
			expandTaskTopologiesV2(
				[{ task: "No peers", group: "g1", peers: ["x"], topology: { kind: "race", seats: ["opus", "codex"] } }],
				{ batchId: "b3", config: { modelPresets: MODEL_PRESETS }, parentModel: PARENT_MODEL, isProjectTrusted: true },
			),
		/forbids 'peers'/i,
	);

	// 3-seat review panel routes 3 distinct canonical families (claude, gpt, gemini) with diversityDegraded: false
	const panelTasks = expandTaskTopologiesV2(
		[
			{
				task: "Adversarial review",
				review: true,
				group: "pr-42",
				topology: { kind: "panel", seats: ["critic-1", "critic-2", "critic-3"] },
			},
		],
		{
			batchId: "abcdef01-0000-0000-0000-000000000000",
			catalog,
			config: { modelPresets: MODEL_PRESETS },
			parentModel: PARENT_MODEL,
			catalogModels: MULTI_FAMILY_CATALOG,
			isProjectTrusted: true,
		},
	);
	assert.equal(panelTasks.length, 3);
	const families = new Set(panelTasks.map((t) => t.preRoutedModel?.family));
	assert.equal(families.size, 3);
	assert.ok(panelTasks.every((t) => t.group === "pr-42" && t.groupTopology === "partition"));
	assert.ok(panelTasks.every((t) => t.preRoutedModel?.diversityDegraded === false));

	// When only 1 family is healthy, panel degrades gracefully and flags diversityDegraded: true on duplicate seats
	const singleFamilyCatalog: CatalogModel[] = [
		{ provider: "provider-a", id: "claude-opus-4", reasoning: true, authenticated: true },
	];
	const degradedPanel = expandTaskTopologiesV2(
		[{ task: "Review", authority: "read", topology: { kind: "panel", seats: ["a", "b"] } }],
		{
			batchId: "b4",
			parentModel: PARENT_MODEL,
			catalogModels: singleFamilyCatalog,
			isProjectTrusted: true,
		},
	);
	assert.equal(degradedPanel.length, 2);
	assert.equal(degradedPanel[0]?.preRoutedModel?.diversityDegraded, false);
	assert.equal(degradedPanel[1]?.preRoutedModel?.diversityDegraded, true);
});

test("historical friction replay: concurrent 3-seat panel reviews, resume echoed identity idempotency, authority escalation rejection, and GroupGoalStore updates", async () => {
	const root = await makeTempDir("herald-adm-friction-");
	const sessionDir = path.join(root, "session");
	const originCwd = path.join(root, "repo");
	await mkdir(originCwd, { recursive: true });
	const catalog = await loadDefaultCatalog();

	// 1) GroupGoalStore allows idempotent and updated goals on the same group + branch restoration
	const recordedEntries: BranchEntryLike[] = [];
	const appender = {
		appendEntry(customType: string, data?: unknown) {
			recordedEntries.push({ type: "custom", customType, data });
		},
	};
	const goals = new GroupGoalStore();
	assert.equal(goals.set("auth-v2", "Initial auth cleanup", appender, "parent-1"), "Initial auth cleanup");
	assert.equal(recordedEntries.length, 1);
	// Idempotent set does not throw or emit duplicate entry
	assert.equal(goals.set("auth-v2", "Initial auth cleanup", appender, "parent-1"), "Initial auth cleanup");
	assert.equal(recordedEntries.length, 1);
	// Updated goal succeeds without throwing "already has workGoal set"
	assert.equal(
		goals.set("auth-v2", "Auth cleanup + token rotation", appender, "parent-1"),
		"Auth cleanup + token rotation",
	);
	assert.equal(recordedEntries.length, 2);
	assert.equal(recordedEntries[1]?.customType, HERALD_GROUP_GOAL_ENTRY);

	const restoredGoals = new GroupGoalStore();
	restoredGoals.restoreFromBranch(recordedEntries, "parent-1");
	assert.equal(restoredGoals.get("auth-v2"), "Auth cleanup + token rotation");

	// 2) Resume with echoed matching name/agent/authority succeeds cleanly, while mismatch or escalation fails
	const prior = {
		agentId: "agent-1",
		runId: "run-1",
		name: "coder-1",
		agent: "coder",
		authority: "write" as const,
		group: "auth-v2",
	};
	const echoedResume = parseTaskSpecV2(
		{
			task: "Address review comment",
			resume: "coder-1",
			name: "coder-1",
			agent: "coder",
			authority: "write",
			group: "auth-v2",
		},
		{ catalog, isProjectTrusted: true, prior },
	);
	assert.equal(echoedResume.history.kind, "resume");
	assert.equal(echoedResume.name, "coder-1");
	assert.equal(echoedResume.agent, "coder");
	assert.equal(echoedResume.env.authority, "write");

	// Mismatched name fails
	assert.throws(
		() =>
			parseTaskSpecV2(
				{ task: "Continue", resume: "coder-1", name: "other-name" },
				{ catalog, isProjectTrusted: true, prior },
			),
		/cannot change agent name on resume/i,
	);
	// Authority escalation from read -> write fails
	const readPrior = {
		agentId: "agent-r",
		runId: "run-r",
		name: "scout-1",
		agent: "scout",
		authority: "read" as const,
	};
	assert.throws(
		() =>
			parseTaskSpecV2(
				{ task: "Now edit files", resume: "scout-1", authority: "write" },
				{ catalog, isProjectTrusted: true, prior: readPrior },
			),
		/cannot change authority on resume/i,
	);
	// Non-resumable agent (allowResume: false) rejects with RequestRejected
	const nonResumableCatalog = {
		...catalog.agents,
		ephemeral_role: {
			...catalog.agents.reviewer!,
			name: "ephemeral_role",
			allowResume: false,
		},
	};
	assert.throws(
		() =>
			parseTaskSpecV2(
				{ task: "Retry", resume: "r1" },
				{
					catalog: nonResumableCatalog,
					isProjectTrusted: true,
					prior: { agentId: "a", name: "r1", agent: "ephemeral_role", authority: "read" },
				},
			),
		(err: unknown) => err instanceof RequestRejected && err.rejection.code === "resume-disabled",
	);

	// 3) Concurrent 3-seat panel reviews on same group execute concurrently without blocking each other
	let activeCount = 0;
	let peakConcurrency = 0;
	const coordinator = new AdmissionCoordinatorV2({
		sessionDir,
		parentSessionId: "parent-panel",
		originCwd,
		isProjectTrusted: true,
		config: { modelPresets: MODEL_PRESETS },
		catalog,
		parentModel: PARENT_MODEL,
		catalogModels: MULTI_FAMILY_CATALOG,
		groupGoals: goals,
		appender,
		queue: new RunQueue(4),
		execute: async (launch) => {
			activeCount++;
			peakConcurrency = Math.max(peakConcurrency, activeCount);
			await new Promise((resolve) => setTimeout(resolve, 35));
			activeCount--;
			return makeRunDetails(launch);
		},
	});

	const { output } = await coordinator.dispatch([
		{
			task: "Review auth changes",
			review: true,
			group: "auth-v2",
			goal: "Final security review",
			topology: { kind: "panel", seats: ["sec", "logic", "tests"] },
		},
	]);
	assert.equal(output.ok, true);
	assert.equal(output.group, "auth-v2");
	assert.equal(output.groupTopology, "partition");
	assert.equal(output.runs.length, 3);
	assert.equal(peakConcurrency, 3);
	assert.equal(goals.get("auth-v2"), "Final security review");
});

// ---------------------------------------------------------------------------
// 4. Shared-Main Auto-Queueing & Stale Worktree Review Guard
// ---------------------------------------------------------------------------

test("shared-Main write auto-queues overlapping read/review/artifact/verify instead of throwing, while unapplied worktree writer warns review without from", async () => {
	const root = await makeTempDir("herald-adm-autoq-");
	const sessionDir = path.join(root, "session");
	const originCwd = path.join(root, "repo");
	await mkdir(originCwd, { recursive: true });

	const events: string[] = [];
	let releaseWriter!: () => void;
	const writerGate = new Promise<void>((resolve) => {
		releaseWriter = resolve;
	});

	const coordinator = new AdmissionCoordinatorV2({
		sessionDir,
		parentSessionId: "parent-autoq",
		originCwd,
		isProjectTrusted: true,
		parentModel: PARENT_MODEL,
		catalogModels: MULTI_FAMILY_CATALOG,
		execute: async (launch) => {
			events.push(`start:${launch.agent.name}`);
			if (launch.agent.name === "main-writer") {
				await writerGate;
			}
			events.push(`end:${launch.agent.name}`);
			return makeRunDetails(launch);
		},
	});

	// Dispatch background shared-Main writer
	const writerDispatch = await coordinator.dispatch(
		[{ name: "main-writer", task: "Edit shared files", authority: "write", space: "shared", group: "g-shared" }],
		{ background: true },
	);
	assert.equal(writerDispatch.output.ok, true);

	// Dispatch review on the SAME group targeting shared Main while writer is still active
	// Should NOT throw "Work g-shared has a pending write"; instead auto-queues behind main-writer!
	const reviewPromise = coordinator.dispatch([
		{ name: "main-reviewer", task: "Review shared changes", review: true, group: "g-shared" },
	]);

	// Let microtasks flush so reviewer is admitted and waiting on auto-queued dependency
	await new Promise((resolve) => setTimeout(resolve, 25));
	const reviewerJob = coordinator.visibleJobs().find((j) => j.entry.name === "main-reviewer");
	assert.ok(reviewerJob);
	assert.deepEqual(reviewerJob.autoQueuedBehind, [writerDispatch.batch.jobs[0]!.id]);
	assert.deepEqual(events, ["start:main-writer"]);

	// Release writer -> reviewer automatically starts and completes after writer finishes
	releaseWriter();
	const [_, reviewResult] = await Promise.all([coordinator.waitForBatch(writerDispatch.batch.id), reviewPromise]);
	assert.equal(reviewResult.output.ok, true);
	assert.deepEqual(events, ["start:main-writer", "end:main-writer", "start:main-reviewer", "end:main-reviewer"]);

	// Unapplied worktree writer on same group rejects review without { from }
	const fakeWorktreeWriter: AdmissionJob = {
		id: "wt-run-1",
		dir: path.join(sessionDir, "runs", "wt-run-1"),
		background: true,
		ready: false,
		consumed: false,
		spaceKind: "worktree",
		logicalRoots: [originCwd],
		entry: {
			runId: "wt-run-1",
			agentId: "wt-agent-1",
			name: "wt-writer",
			task: "Edit in worktree",
			authority: "write",
			workspaceMode: "worktree",
			workId: "g-wt",
			status: "running",
			originCwd,
		},
	};
	const parsedReviewOnMain = parseTaskSpecV2(
		{ task: "Review", review: true, group: "g-wt" },
		{ isProjectTrusted: true },
	);
	assert.throws(
		() =>
			resolveAutoDependenciesV2({
				parsed: parsedReviewOnMain,
				logicalRoots: [originCwd],
				explicitDependencies: [],
				existingJobs: [fakeWorktreeWriter],
				fallbackRoot: originCwd,
			}),
		/pass after \+ from.*or wait and deliver first/i,
	);
});

// ---------------------------------------------------------------------------
// 5. BranchContractStore Injection, preamble: false & Resume Hash Guard
// ---------------------------------------------------------------------------

test("BranchContractStore freezes contract on fresh runs, respects preamble: false, and rejects resume on changed contractHash", async () => {
	const root = await makeTempDir("herald-adm-contract-");
	const sessionDir = path.join(root, "session");
	const originCwd = path.join(root, "repo");
	await mkdir(originCwd, { recursive: true });

	const contractV1Path = path.join(root, "worker-v1.md");
	const contractV2Path = path.join(root, "worker-v2.md");
	await writeFile(contractV1Path, "Rule 1: Never force-push.\n", "utf8");
	await writeFile(contractV2Path, "Rule 1: Never force-push.\nRule 2: Always run tests.\n", "utf8");

	const branchLog: BranchEntryLike[] = [];
	const appender = {
		appendEntry(customType: string, data?: unknown) {
			branchLog.push({ type: "custom", customType, data });
		},
	};
	const contracts = new BranchContractStore();
	const v1State = await contracts.setContract(contractV1Path, appender, "p1");
	assert.equal(branchLog[0]?.customType, HERALD_CONTRACT_ENTRY);

	// Branch restoration preserves exact contract state and hash
	const restored = new BranchContractStore();
	restored.restoreFromBranch(branchLog, "p1");
	assert.equal(restored.contractHash(), v1State.sha256);

	const seenLaunches: CoreLaunch[] = [];
	const coordinator = new AdmissionCoordinatorV2({
		sessionDir,
		parentSessionId: "p1",
		originCwd,
		isProjectTrusted: true,
		parentModel: PARENT_MODEL,
		contracts,
		appender,
		execute: async (launch) => {
			seenLaunches.push(launch);
			return makeRunDetails(launch);
		},
	});

	// Fresh run receives frozen <runDir>/contract.md and matching contractHash
	const first = await coordinator.dispatch([{ name: "worker-a", task: "Do work" }]);
	assert.equal(first.output.ok, true);
	const launch1 = seenLaunches[0]!;
	assert.ok(launch1.contractFile?.endsWith("contract.md"));
	assert.equal(await readFile(launch1.contractFile!, "utf8"), "Rule 1: Never force-push.\n");
	assert.equal(first.batch.jobs[0]?.entry.contractHash, v1State.sha256);

	// Fresh run with preamble: false opts out cleanly
	const optOut = await coordinator.dispatch([{ name: "worker-b", task: "No contract", preamble: false }]);
	assert.equal(optOut.output.ok, true);
	assert.equal(seenLaunches[1]?.contractFile, undefined);
	assert.equal(optOut.batch.jobs[0]?.entry.contractHash, undefined);

	// Resume while contract is unchanged succeeds
	const sameHashResume = await coordinator.dispatch([{ resume: "worker-a", task: "Follow-up 1" }]);
	assert.equal(sameHashResume.output.ok, true);

	// Change branch contract -> resume MUST be rejected with guidance to spawn a fresh worker
	await contracts.setContract(contractV2Path, appender, "p1");
	const changedHashResume = await coordinator.dispatch([{ resume: "worker-a", task: "Follow-up 2" }]);
	assert.equal(changedHashResume.output.ok, false);
	assert.equal(changedHashResume.output.runs[0]?.failureKind, "rejected");
	assert.match(changedHashResume.output.runs[0]?.error ?? "", /contract changed.*fresh worker/i);

	// clearContract removes active contract and restores cleanly as null
	contracts.clearContract(appender, "p1");
	const restoredAfterClear = new BranchContractStore();
	restoredAfterClear.restoreFromBranch(branchLog, "p1");
	assert.equal(restoredAfterClear.current(), null);
});

// ---------------------------------------------------------------------------
// 6. 1-Shot QuotaCircuitBreaker Transparent Failover
// ---------------------------------------------------------------------------

test("QuotaCircuitBreaker executes 1-shot transparent failover when startedToolCalls === 0, skips retry when startedToolCalls > 0 or on resume", async () => {
	const root = await makeTempDir("herald-adm-quota-");
	const sessionDir = path.join(root, "session");
	const originCwd = path.join(root, "repo");
	await mkdir(originCwd, { recursive: true });

	const breaker = new QuotaCircuitBreaker(path.join(root, "quota-cooldowns.json"));
	const attempts: Array<{ provider: string; model: string; runDir: string }> = [];

	const coordinator = new AdmissionCoordinatorV2({
		sessionDir,
		parentSessionId: "parent-quota",
		originCwd,
		isProjectTrusted: true,
		config: { modelPresets: MODEL_PRESETS },
		parentModel: PARENT_MODEL,
		catalogModels: MULTI_FAMILY_CATALOG,
		breaker,
		now: () => 1_700_000_000_000,
		execute: async (launch) => {
			attempts.push({
				provider: launch.selection.provider,
				model: launch.selection.model,
				runDir: launch.runDir,
			});
			// Case 1: opus fails with quota at 0 tool calls -> fallback to codex succeeds
			if (launch.agent.name === "failover-ok" && launch.selection.model === "claude-opus-4") {
				return makeRunDetails(launch, {
					status: "failed",
					failureKind: "quota",
					startedToolCalls: 0,
					output: "Third-party quota reached. Resets in 45m.",
				});
			}
			// Case 2: codex fails with quota AFTER 2 tool calls -> must NOT retry
			if (launch.agent.name === "no-retry-tools") {
				return makeRunDetails(launch, {
					status: "failed",
					failureKind: "quota",
					startedToolCalls: 2,
					output: "Quota reached after tool execution.",
				});
			}
			// Case 3: resume task fails with quota at 0 tool calls -> must NOT retry
			if (launch.agent.name === "resume-target" && launch.task.includes("Second turn")) {
				return makeRunDetails(launch, {
					status: "failed",
					failureKind: "quota",
					startedToolCalls: 0,
					output: "Quota reached on resume.",
				});
			}
			return makeRunDetails(launch);
		},
	});

	// 1) Transparent 1-shot failover when startedToolCalls === 0
	const res1 = await coordinator.dispatch([
		{ name: "failover-ok", task: "Analyze module", authority: "read", preset: "opus" },
	]);
	assert.equal(res1.output.ok, true);
	assert.equal(attempts.length, 2);
	assert.equal(attempts[0]?.model, "claude-opus-4");
	assert.equal(attempts[1]?.model, "gpt-5-codex");
	assert.notEqual(attempts[0]?.runDir, attempts[1]?.runDir);
	assert.equal(res1.output.runs[0]?.model.model, "gpt-5-codex");
	assert.equal(res1.output.runs[0]?.model.fallbackUsed, true);
	assert.equal(breaker.isCoolingDown("provider-a", "claude-opus-4", 1_700_000_000_000), true);

	// 2) No retry when startedToolCalls > 0
	const beforeCount2 = attempts.length;
	const res2 = await coordinator.dispatch([
		{ name: "no-retry-tools", task: "Edit module", authority: "write", preset: "codex" },
	]);
	assert.equal(res2.output.ok, false);
	assert.equal(attempts.length, beforeCount2 + 1);
	assert.equal(res2.output.runs[0]?.failureKind, "quota");
	assert.equal(res2.output.runs[0]?.model.fallbackUsed, undefined);
	assert.equal(breaker.isCoolingDown("openai-codex", "gpt-5-codex", 1_700_000_000_000), true);

	// 3) No retry on resume (even when startedToolCalls === 0)
	const seedRes = await coordinator.dispatch([
		{ name: "resume-target", task: "First turn", authority: "write", preset: "gemini" },
	]);
	assert.equal(seedRes.output.ok, true);
	const beforeCount3 = attempts.length;
	const resumeRes = await coordinator.dispatch([{ resume: "resume-target", task: "Second turn" }]);
	assert.equal(resumeRes.output.ok, false);
	assert.equal(attempts.length, beforeCount3 + 1);
	assert.equal(resumeRes.output.runs[0]?.failureKind, "quota");
});

// ---------------------------------------------------------------------------
// 7. Verify Output Publication Before Ephemeral Cleanup, Multi-Snap Mount &
//    Write Auto-Seal SnapId Before HotWorktreeCache Unpin
// ---------------------------------------------------------------------------

test("verify publishes outputs before destroying ephemeral checkout, cross-judge mounts snaps, and write seals SnapId to state.json before HotWorktreeCache unpin", async () => {
	const root = await makeTempDir("herald-adm-settle-");
	const sessionDir = path.join(root, "session");
	const originCwd = path.join(root, "repo");
	await mkdir(originCwd, { recursive: true });

	const timeline: string[] = [];
	const ephemeralDirs = new Map<string, string>();
	const snapId1 = `s:${"a".repeat(24)}` as SnapId;
	const snapId2 = `s:${"b".repeat(24)}` as SnapId;
	const capturedSnapId = `s:${"f".repeat(24)}` as SnapId;

	let stateJsonSnapIdAtUnpin: SnapId | undefined;
	let currentWriteRunDir = "";

	const hotCache: HotWorktreeCachePort = {
		pin(agentId) {
			timeline.push(`hotCache.pin:${agentId}`);
		},
		unpin(agentId) {
			timeline.push(`hotCache.unpin:${agentId}`);
			// Synchronously verify commit-order invariant by queueing check via flag/read
			// We also verify asynchronously in settleAndRegister right after!
		},
		async settleAndRegister(entry: HotWorktreeEntry) {
			timeline.push(`hotCache.settleAndRegister:${entry.agentId}:${entry.snapId ?? "none"}`);
			const persisted = await readJson<BatchEntry>(path.join(currentWriteRunDir, "state.json"));
			stateJsonSnapIdAtUnpin = persisted?.snapId;
			return [];
		},
	};

	const spacePort: AdmissionSpacePort = {
		hotCache,
		async prepareWritableWorktree(opts) {
			timeline.push("space.prepareWritableWorktree");
			const wsRoot = path.join(opts.agentDir, "workspace");
			await mkdir(wsRoot, { recursive: true });
			return {
				agentDir: opts.agentDir,
				wsRoot,
				workerCwd: wsRoot,
				originRoot: opts.originCwd,
			};
		},
		async reconstructFromSnap(opts) {
			const wsRoot = path.join(opts.agentDir, "workspace");
			await mkdir(wsRoot, { recursive: true });
			return {
				agentDir: opts.agentDir,
				wsRoot,
				workerCwd: wsRoot,
				originRoot: opts.originCwd,
				reconstructedCheckout: true,
				parentSnapId: opts.snapId,
			};
		},
		async prepareFromGitRef(opts) {
			const wsRoot = path.join(opts.agentDir, "workspace");
			await mkdir(wsRoot, { recursive: true });
			return {
				agentDir: opts.agentDir,
				wsRoot,
				workerCwd: wsRoot,
				originRoot: opts.originCwd,
				baseGitRef: opts.gitRef,
			};
		},
		async prepareEphemeral(opts) {
			timeline.push("space.prepareEphemeral");
			const checkoutDir = path.join(opts.runDir, "ephemeral-checkout");
			await mkdir(checkoutDir, { recursive: true });
			ephemeralDirs.set(opts.runDir, checkoutDir);
			return {
				runDir: opts.runDir,
				checkoutDir,
				workerCwd: checkoutDir,
				originRoot: opts.originCwd,
			};
		},
		async cleanupEphemeral(runDir) {
			const publishedBeforeCleanup = await stat(path.join(originCwd, "reports/repro.json"))
				.then(() => true)
				.catch(() => false);
			timeline.push(`space.cleanupEphemeral:publishedExists=${publishedBeforeCleanup}`);
			const checkoutDir = ephemeralDirs.get(runDir);
			if (checkoutDir) {
				await rm(checkoutDir, { recursive: true, force: true });
			}
			return true;
		},
		async exportMountedSnaps(snaps, destRoot) {
			timeline.push(`space.exportMountedSnaps:${snaps.join(",")}`);
			const mounts = [];
			for (const snap of snaps) {
				const mountDir = path.join(destRoot, snap);
				await mkdir(mountDir, { recursive: true });
				await writeFile(path.join(mountDir, "README.txt"), `Snapshot ${snap}\n`, "utf8");
				mounts.push({ snapId: snap, mountDir });
			}
			return mounts;
		},
		async captureSettledSnap(opts) {
			timeline.push(`space.captureSettledSnap:${opts.agentId}`);
			return makeFakeSnapManifest(capturedSnapId, {
				parentSessionId: opts.parentSessionId,
				originRoot: opts.originRoot,
				runId: opts.runId,
				agentId: opts.agentId,
				group: opts.group,
			});
		},
	};

	const capturedLaunches = new Map<string, CoreLaunch>();
	const coordinator = new AdmissionCoordinatorV2({
		sessionDir,
		parentSessionId: "parent-settle",
		originCwd,
		isProjectTrusted: true,
		parentModel: PARENT_MODEL,
		spacePort,
		execute: async (launch) => {
			capturedLaunches.set(launch.agent.name, launch);
			if (launch.agent.name === "verify-bench") {
				await stageChildArtifact({
					stagedDir: launch.stagedOutputsDir!,
					relPath: "reports/repro.json",
					mode: "overwrite",
					content: JSON.stringify({ reproduced: true, latencyMs: 42 }),
				});
			}
			if (launch.agent.name === "read-scratch") {
				await stageChildArtifact({
					stagedDir: launch.stagedOutputsDir!,
					relPath: "notes.md",
					mode: "overwrite",
					content: "Private scratchpad notes\n",
				});
			}
			if (launch.agent.name === "write-isolated") {
				currentWriteRunDir = launch.runDir;
			}
			return makeRunDetails(launch);
		},
	});

	// 1) Verify publishes declared outputs BEFORE destroying ephemeral checkout
	const verifyRes = await coordinator.dispatch([
		{ name: "verify-bench", task: "Run adversarial repro", authority: "verify", outputs: ["reports/repro.json"] },
	]);
	assert.equal(verifyRes.output.ok, true);
	assert.equal(verifyRes.output.runs[0]?.artifacts?.length, 1);
	assert.equal(verifyRes.output.runs[0]?.snapId, undefined);
	assert.ok(verifyRes.output.runs[0]?.reportPath);
	// Published output survives in originCwd after ephemeral cleanup
	const publishedJson = JSON.parse(await readFile(path.join(originCwd, "reports/repro.json"), "utf8"));
	assert.equal(publishedJson.reproduced, true);
	// Ephemeral checkout directory was destroyed
	const verifyRunDir = verifyRes.batch.jobs[0]!.dir;
	assert.equal(
		await stat(path.join(verifyRunDir, "ephemeral-checkout"))
			.then(() => true)
			.catch(() => false),
		false,
	);
	// Verify cleanup happened strictly AFTER published output existed
	assert.ok(timeline.includes("space.cleanupEphemeral:publishedExists=true"));

	// 2) Multi-snap cross-judge mounts snapshots under <runDir>/mounted-snaps/<snapId> & prepends table to task.md
	const judgeRes = await coordinator.dispatch([
		{ name: "cross-judge", task: "Compare candidate A and B", authority: "read", snaps: [snapId1, snapId2] },
	]);
	assert.equal(judgeRes.output.ok, true);
	const judgeLaunch = capturedLaunches.get("cross-judge")!;
	assert.ok(judgeLaunch.task.includes("## Mounted Snapshots (Read-Only)"));
	assert.ok(judgeLaunch.task.includes(snapId1));
	assert.ok(judgeLaunch.task.includes(snapId2));
	const judgeTaskMd = await readFile(path.join(judgeRes.batch.jobs[0]!.dir, "task.md"), "utf8");
	assert.ok(judgeTaskMd.includes(`mounted-snaps/${snapId1}`));
	assert.ok(judgeTaskMd.includes(`mounted-snaps/${snapId2}`));
	assert.deepEqual(judgeRes.batch.jobs[0]?.entry.mountedSnaps, [snapId1, snapId2]);

	// 3) Read keeps staged scratchpads private inside <runDir>/artifacts/
	const readScratchRes = await coordinator.dispatch([{ name: "read-scratch", task: "Explore", authority: "read" }]);
	assert.equal(readScratchRes.output.ok, true);
	const scratchArt = readScratchRes.output.runs[0]?.artifacts?.[0];
	assert.ok(scratchArt?.path.startsWith(path.join(readScratchRes.batch.jobs[0]!.dir, "artifacts")));
	assert.equal(
		await stat(path.join(originCwd, "notes.md"))
			.then(() => true)
			.catch(() => false),
		false,
	);

	// 4) Write in isolated worktree seals SnapId to state.json BEFORE hotCache.unpin & settleAndRegister
	timeline.length = 0;
	const writeRes = await coordinator.dispatch([
		{ name: "write-isolated", task: "Implement feature", authority: "write", space: "worktree", group: "feat-1" },
	]);
	assert.equal(writeRes.output.ok, true);
	const writeReceipt = writeRes.output.runs[0]!;
	assert.equal(writeReceipt.snapId, capturedSnapId);
	assert.equal(writeReceipt.changedFiles?.[0]?.path, "src/feature.ts");
	assert.equal(stateJsonSnapIdAtUnpin, capturedSnapId);

	const agentId = writeReceipt.agentId;
	const pinIdx = timeline.indexOf(`hotCache.pin:${agentId}`);
	const captureIdx = timeline.indexOf(`space.captureSettledSnap:${agentId}`);
	const unpinIdx = timeline.indexOf(`hotCache.unpin:${agentId}`);
	const settleIdx = timeline.indexOf(`hotCache.settleAndRegister:${agentId}:${capturedSnapId}`);
	assert.ok(pinIdx >= 0 && captureIdx > pinIdx && unpinIdx > captureIdx && settleIdx > unpinIdx);

	// 5) Receipt & HeraldOutputV2 conversion check for queued vs settled runs
	const queuedEntry: BatchEntry = {
		runId: "r-q",
		agentId: "a-q",
		name: "queued-task",
		task: "Pending",
		authority: "read",
		status: "queued",
		details: makeRunDetails(judgeLaunch, { status: "queued", reportPath: "/should/be/omitted.md" }),
	};
	const queuedReceipt = toRunReceiptV2(queuedEntry);
	assert.equal(queuedReceipt.reportPath, undefined);
	const batchOut = toHeraldOutputV2({ id: "b-bg", background: true, entries: [queuedEntry] });
	assert.equal(batchOut.ok, true);
	assert.equal(batchOut.background, true);
	assert.equal(batchOut.runs[0]?.reportPath, undefined);
});

// ---------------------------------------------------------------------------
// 8. Edge Cases: Artifact Collision Quarantine, Verify Cleanup on Error,
//    Strictly 1-Shot Failover & Cold Checkout Reconstruction on Resume
// ---------------------------------------------------------------------------

test("artifact concurrent sibling writes succeed while collisions quarantine; verify always cleans up on error; quota failover is strictly 1-shot; evicted worktree resume reconstructs", async () => {
	const root = await makeTempDir("herald-adm-edges-");
	const sessionDir = path.join(root, "session");
	const originCwd = path.join(root, "repo");
	await mkdir(originCwd, { recursive: true });

	// 1) Artifact concurrent same-dir distinct files succeed, same-file collision quarantines
	const artCoordinator = new AdmissionCoordinatorV2({
		sessionDir: path.join(sessionDir, "art"),
		parentSessionId: "p-art",
		originCwd,
		isProjectTrusted: true,
		parentModel: PARENT_MODEL,
		execute: async (launch) => {
			if (launch.agent.name === "doc-a") {
				await stageChildArtifact({
					stagedDir: launch.stagedOutputsDir!,
					relPath: "a.md",
					mode: "overwrite",
					content: "# A\n",
				});
			} else if (launch.agent.name === "doc-b") {
				await stageChildArtifact({
					stagedDir: launch.stagedOutputsDir!,
					relPath: "b.md",
					mode: "overwrite",
					content: "# B\n",
				});
			} else if (launch.agent.name === "doc-collide") {
				await stageChildArtifact({
					stagedDir: launch.stagedOutputsDir!,
					relPath: "a.md",
					mode: "overwrite",
					content: "# Hijack\n",
				});
			} else if (launch.agent.name === "doc-update") {
				await stageChildArtifact({
					stagedDir: launch.stagedOutputsDir!,
					relPath: "a.md",
					mode: "overwrite",
					content: "# Updated A\n",
				});
			}
			return makeRunDetails(launch);
		},
	});

	const concurrentArt = await artCoordinator.dispatch([
		{ name: "doc-a", task: "Write A", outputs: ["docs/"] },
		{ name: "doc-b", task: "Write B", outputs: ["docs/"] },
		{ name: "doc-collide", task: "Collide A in same batch", outputs: ["docs/"] },
	]);
	assert.equal(concurrentArt.output.ok, false);
	const collidedRun = concurrentArt.output.runs.find((r) => r.error?.match(/collision/i));
	assert.ok(collidedRun, "concurrent same-batch sibling writing same path must quarantine with collision error");
	assert.equal(await readFile(path.join(originCwd, "docs/b.md"), "utf8"), "# B\n");

	// Sequential later batch in the same session CAN legitimately update docs/a.md!
	const sequentialUpdate = await artCoordinator.dispatch([
		{ name: "doc-update", task: "Update A sequentially", outputs: ["docs/"] },
	]);
	assert.equal(sequentialUpdate.output.ok, true);
	assert.equal(await readFile(path.join(originCwd, "docs/a.md"), "utf8"), "# Updated A\n");

	// 2) Verify ALWAYS cleans up ephemeral checkout even when execute throws
	let cleanedOnThrow = false;
	const verifyFailSpace: AdmissionSpacePort = {
		async prepareWritableWorktree(opts) {
			return { agentDir: opts.agentDir, wsRoot: opts.agentDir, workerCwd: opts.originCwd, originRoot: opts.originCwd };
		},
		async reconstructFromSnap(opts) {
			return {
				agentDir: opts.agentDir,
				wsRoot: path.join(opts.agentDir, "workspace"),
				workerCwd: path.join(opts.agentDir, "workspace"),
				originRoot: opts.originCwd,
				reconstructedCheckout: true,
			};
		},
		async prepareFromGitRef(opts) {
			return { agentDir: opts.agentDir, wsRoot: opts.agentDir, workerCwd: opts.originCwd, originRoot: opts.originCwd };
		},
		async prepareEphemeral(opts) {
			const checkoutDir = path.join(opts.runDir, "ephemeral-checkout");
			await mkdir(checkoutDir, { recursive: true });
			return { runDir: opts.runDir, checkoutDir, workerCwd: checkoutDir, originRoot: opts.originCwd };
		},
		async cleanupEphemeral(runDir) {
			cleanedOnThrow = true;
			await rm(path.join(runDir, "ephemeral-checkout"), { recursive: true, force: true });
			return true;
		},
		async exportMountedSnaps() {
			return [];
		},
		async captureSettledSnap(opts) {
			return makeFakeSnapManifest(`s:${"9".repeat(24)}` as SnapId, {
				parentSessionId: opts.parentSessionId,
				originRoot: opts.originRoot,
				runId: opts.runId,
				agentId: opts.agentId,
			});
		},
	};

	const failVerifyCoord = new AdmissionCoordinatorV2({
		sessionDir: path.join(sessionDir, "vfail"),
		parentSessionId: "p-vf",
		originCwd,
		isProjectTrusted: true,
		parentModel: PARENT_MODEL,
		spacePort: verifyFailSpace,
		execute: async () => {
			throw new Error("Simulated runner crash");
		},
	});
	const vfRes = await failVerifyCoord.dispatch([{ name: "crash-verify", task: "Crash", authority: "verify" }]);
	assert.equal(vfRes.output.ok, false);
	assert.equal(cleanedOnThrow, true);

	// 3) Strictly 1-shot quota failover (never retries a second time when fallback also hits quota)
	const doubleBreaker = new QuotaCircuitBreaker(path.join(root, "double-quota.json"));
	let doubleAttempts = 0;
	const doubleCoord = new AdmissionCoordinatorV2({
		sessionDir: path.join(sessionDir, "doubleq"),
		parentSessionId: "p-dq",
		originCwd,
		isProjectTrusted: true,
		config: { modelPresets: MODEL_PRESETS },
		parentModel: PARENT_MODEL,
		catalogModels: MULTI_FAMILY_CATALOG,
		breaker: doubleBreaker,
		now: () => 1_700_000_000_000,
		execute: async (launch) => {
			doubleAttempts++;
			return makeRunDetails(launch, {
				status: "failed",
				failureKind: "quota",
				startedToolCalls: 0,
				output: "Quota exhausted everywhere.",
			});
		},
	});
	const dqRes = await doubleCoord.dispatch([{ name: "dq", task: "Try", authority: "read", preset: "opus" }]);
	assert.equal(dqRes.output.ok, false);
	assert.equal(doubleAttempts, 2); // primary (opus) + 1 fallback (codex), never 3rd attempt (gemini)
	assert.equal(dqRes.output.runs[0]?.model.fallbackUsed, true);
	assert.equal(doubleBreaker.isCoolingDown("provider-a", "claude-opus-4", 1_700_000_000_000), true);
	assert.equal(doubleBreaker.isCoolingDown("openai-codex", "gpt-5-codex", 1_700_000_000_000), true);

	// 4) Cold checkout reconstruction on resume after worktree eviction sets reconstructedCheckout: true
	let reconstructedCalls = 0;
	const reconCoord = new AdmissionCoordinatorV2({
		sessionDir: path.join(sessionDir, "recon"),
		parentSessionId: "p-recon",
		originCwd,
		isProjectTrusted: true,
		parentModel: PARENT_MODEL,
		spacePort: {
			...verifyFailSpace,
			async prepareWritableWorktree(opts) {
				const wsRoot = path.join(opts.agentDir, "workspace");
				await mkdir(wsRoot, { recursive: true });
				return { agentDir: opts.agentDir, wsRoot, workerCwd: wsRoot, originRoot: opts.originCwd };
			},
			async reconstructFromSnap(opts) {
				reconstructedCalls++;
				const wsRoot = path.join(opts.agentDir, "workspace");
				await mkdir(wsRoot, { recursive: true });
				return {
					agentDir: opts.agentDir,
					wsRoot,
					workerCwd: wsRoot,
					originRoot: opts.originCwd,
					reconstructedCheckout: true,
					parentSnapId: opts.snapId,
				};
			},
		},
		execute: async (launch) => makeRunDetails(launch),
	});

	const initialWt = await reconCoord.dispatch([
		{ name: "evictable", task: "Initial edit", authority: "write", space: "worktree" },
	]);
	assert.equal(initialWt.output.ok, true);
	const wtAgentId = initialWt.output.runs[0]!.agentId;
	// Simulate K=2 LRU eviction deleting the hot workspace directory
	await rm(path.join(sessionDir, "recon", "agents", wtAgentId, "workspace"), { recursive: true, force: true });

	const resumedWt = await reconCoord.dispatch([{ resume: "evictable", task: "Continue after eviction" }]);
	assert.equal(resumedWt.output.ok, true);
	assert.equal(reconstructedCalls, 1);
	assert.equal(resumedWt.output.runs[0]?.reconstructedCheckout, true);
});

test("audit regressions: detached group/shared-write block, object space & review.target & scopePaths, UnconfirmedExit preserves verify ephemeral, positive startedToolCalls===0, and cooldown merge", async () => {
	const root = await makeTempDir("herald-adm-audit-");
	const sessionDir = path.join(root, "session");
	const originCwd = path.join(root, "repo");
	await mkdir(originCwd, { recursive: true });

	const snap1: SnapId = "s:111111111111111111111111";
	const snap2: SnapId = "s:222222222222222222222222";

	// 1) Detached mode forces group === detachedGroup and forbids authority: "write" with space: "shared"
	assert.throws(
		() =>
			parseTaskSpecV2(
				{ task: "edit main directly", authority: "write", space: "shared" },
				{ isProjectTrusted: true, detachedGroup: "orders" },
			),
		/Detached mode forbids authority: "write" with space: "shared"/,
	);
	assert.throws(
		() =>
			parseTaskSpecV2(
				{ task: "edit main by default", authority: "write" },
				{ isProjectTrusted: true, detachedGroup: "orders" },
			),
		/Detached mode forbids authority: "write" with space: "shared"/,
	);
	assert.throws(
		() =>
			parseTaskSpecV2(
				{ task: "wrong group", authority: "write", space: "worktree", group: "other" },
				{ isProjectTrusted: true, detachedGroup: "orders" },
			),
		/Detached mode requires group "orders"/,
	);
	const detachedOk = parseTaskSpecV2(
		{ task: "isolated writer", authority: "write", space: "worktree" },
		{ isProjectTrusted: true, detachedGroup: "orders" },
	);
	assert.equal(detachedOk.group, "orders");
	assert.equal(detachedOk.env.space, "worktree");

	// 2) Object-valued space ({ from }, { gitRef }, { snaps }), review: { target }, scalar outputs, and scopePaths
	const fromObjSpec = parseTaskSpecV2(
		{ task: "read from object", authority: "read", space: { from: snap1 }, scopePaths: ["src/a.ts"] },
		{ isProjectTrusted: true },
	);
	assert.deepEqual(fromObjSpec.env.space, { from: snap1 });
	assert.deepEqual(fromObjSpec.scope, { access: "read", paths: ["src/a.ts"] });

	const snapsObjSpec = parseTaskSpecV2(
		{ task: "judge snaps", authority: "read", space: { snaps: [snap1, snap2] } },
		{ isProjectTrusted: true },
	);
	assert.deepEqual(snapsObjSpec.env.space, { snaps: [snap1, snap2] });

	const gitRefObjSpec = parseTaskSpecV2(
		{ task: "verify ref", authority: "verify", space: { gitRef: "HEAD" } },
		{ isProjectTrusted: true },
	);
	assert.deepEqual(gitRefObjSpec.env.space, { gitRef: "HEAD" });

	const reviewTargetSpec = parseTaskSpecV2(
		{ task: "review target snap", review: { target: snap1 } },
		{ isProjectTrusted: true },
	);
	assert.equal(reviewTargetSpec.env.authority, "read");
	assert.deepEqual(reviewTargetSpec.env.space, { from: snap1 });

	const scalarOutSpec = parseTaskSpecV2(
		{ task: "write report", outputs: "docs/report.md" },
		{ isProjectTrusted: true },
	);
	assert.equal(scalarOutSpec.env.authority, "artifact");
	assert.deepEqual(scalarOutSpec.outputs, ["docs/report.md"]);

	// 3) UnconfirmedExit on verify MUST NOT call cleanupEphemeral (preserves <runDir>/ephemeral.json!)
	let ephemeralCleanedOnUnconfirmed = false;
	const unconfirmedCoord = new AdmissionCoordinatorV2({
		sessionDir: path.join(sessionDir, "unconfirmed"),
		parentSessionId: "p-unconf",
		originCwd,
		isProjectTrusted: true,
		parentModel: PARENT_MODEL,
		spacePort: {
			async prepareWritableWorktree(opts) {
				return {
					agentDir: opts.agentDir,
					wsRoot: opts.agentDir,
					workerCwd: opts.originCwd,
					originRoot: opts.originCwd,
				};
			},
			async reconstructFromSnap(opts) {
				return {
					agentDir: opts.agentDir,
					wsRoot: opts.agentDir,
					workerCwd: opts.originCwd,
					originRoot: opts.originCwd,
				};
			},
			async prepareFromGitRef(opts) {
				return {
					agentDir: opts.agentDir,
					wsRoot: opts.agentDir,
					workerCwd: opts.originCwd,
					originRoot: opts.originCwd,
				};
			},
			async prepareEphemeral(opts) {
				const checkoutDir = path.join(opts.runDir, "ephemeral");
				await mkdir(checkoutDir, { recursive: true });
				return { runDir: opts.runDir, checkoutDir, workerCwd: checkoutDir, originRoot: opts.originCwd };
			},
			async cleanupEphemeral() {
				ephemeralCleanedOnUnconfirmed = true;
				return true;
			},
			async exportMountedSnaps() {
				return [];
			},
			async captureSettledSnap(opts) {
				return {
					version: 1,
					snapId: snap1,
					parentSessionId: opts.parentSessionId,
					originRoot: opts.originRoot,
					createdAt: Date.now(),
					provenance: { kind: "run", runId: opts.runId, agentId: opts.agentId },
					empty: true,
					members: [],
				};
			},
		},
		execute: async () => {
			throw new UnconfirmedExit("Cannot confirm verify worker exit.");
		},
	});
	const unconfRes = await unconfirmedCoord.dispatch([{ name: "v-unconf", task: "Verify", authority: "verify" }]);
	assert.equal(unconfRes.output.ok, false);
	assert.equal(unconfRes.output.runs[0]?.failureKind, "exit-unconfirmed");
	assert.equal(ephemeralCleanedOnUnconfirmed, false, "UnconfirmedExit must leave ephemeral checkout intact");

	// 4) QuotaCircuitBreaker auto-retry requires positive startedToolCalls === 0 (NOT undefined!)
	const qBreaker = new QuotaCircuitBreaker(path.join(root, "undef-quota.json"));
	let undefAttempts = 0;
	const undefCoord = new AdmissionCoordinatorV2({
		sessionDir: path.join(sessionDir, "undefq"),
		parentSessionId: "p-uq",
		originCwd,
		isProjectTrusted: true,
		config: { modelPresets: MODEL_PRESETS },
		parentModel: PARENT_MODEL,
		catalogModels: MULTI_FAMILY_CATALOG,
		breaker: qBreaker,
		now: () => 1_700_000_000_000,
		execute: async (launch) => {
			undefAttempts++;
			const base = makeRunDetails(launch, {
				status: "failed",
				failureKind: "quota",
				output: "Quota reached before reporting tool calls.",
			});
			delete base.startedToolCalls;
			return base;
		},
	});
	const uqRes = await undefCoord.dispatch([{ name: "uq", task: "Run", authority: "read", preset: "opus" }]);
	assert.equal(uqRes.output.ok, false);
	assert.equal(undefAttempts, 1, "undefined startedToolCalls must NOT auto-retry on quota");

	// 5) QuotaCircuitBreaker.recordQuotaFailure merges newer on-disk entries keeping max untilMs per key
	const sharedCooldownPath = path.join(root, "shared-cooldowns.json");
	const b1 = new QuotaCircuitBreaker(sharedCooldownPath);
	const b2 = new QuotaCircuitBreaker(sharedCooldownPath);
	const now = 1_700_000_000_000;
	b1.recordQuotaFailure("provider-a", "claude-opus-4", "Resets in 60m", now);
	b2.recordQuotaFailure("openai-codex", "gpt-5-codex", "Resets in 30m", now);
	// Shorter update on claude-opus-4 must preserve the longer 60m untilMs
	b2.recordQuotaFailure("provider-a", "claude-opus-4", "Resets in 10m", now);

	const reader = new QuotaCircuitBreaker(sharedCooldownPath);
	const opusCd = reader.getCooldown("provider-a", "claude-opus-4", now);
	const codexCd = reader.getCooldown("openai-codex", "gpt-5-codex", now);
	assert.ok(opusCd && codexCd, "both concurrent processes' cooldowns must be preserved");
	assert.equal(opusCd.untilMs, now + 60 * 60_000, "max untilMs must be kept per key");
	assert.equal(codexCd.untilMs, now + 30 * 60_000);
});
