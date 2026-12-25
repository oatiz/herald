import { describe, test } from "bun:test";
import assert from "node:assert/strict";
import type { DeliveryOperationRecord } from "../../src/deliver.ts";
import {
	detectGroupTopology,
	evaluateReviewEvidence,
	projectGroupView,
	projectInboxView,
	resolveTargetRef,
	type SnapCheckReceipt,
} from "../../src/projection.ts";
import type { BatchEntry, DeliverOpId, DetachId, SnapId, SnapManifestV1 } from "../../src/types.ts";
import type { VerificationResult } from "../../src/verification.ts";

const SNAP_1: SnapId = "s:111111111111111111111111";
const SNAP_2: SnapId = "s:222222222222222222222222";
const SNAP_3: SnapId = "s:333333333333333333333333";
const SNAP_COMBINED: SnapId = "s:cccccccccccccccccccccccc";
const OP_1: DeliverOpId = "op:aaaaaaaaaaaaaaaaaaaaaaaa";
const OP_2: DeliverOpId = "op:bbbbbbbbbbbbbbbbbbbbbbbb";
const DETACH_1: DetachId = "d:dddddddddddddddddddddddd";
const RUN_UUID = "11111111-2222-4333-8444-555555555555";
const AGENT_UUID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function makeEntry(overrides: Partial<BatchEntry> = {}): BatchEntry {
	return {
		task: "do work",
		status: "completed",
		authority: "write",
		runId: "run-default",
		agentId: "agent-default",
		name: "worker-default",
		details: {
			status: "completed",
			task: "do work",
			cwd: "/tmp/repo",
			runId: overrides.runId ?? "run-default",
			socket: "/tmp/sock",
			attachCommand: "hc attach",
			provider: "anthropic",
			model: "claude-opus-5-5",
			thinking: "medium",
			outcome: "done",
		},
		...overrides,
	};
}

function makeSnap(snapId: SnapId, overrides: Partial<SnapManifestV1> = {}): SnapManifestV1 {
	return {
		version: 1,
		snapId,
		parentSessionId: "sess-1",
		originRoot: "/tmp/repo",
		createdAt: 1000,
		empty: false,
		provenance: { kind: "run", runId: "run-1", agentId: "agent-1" },
		members: [],
		...overrides,
	};
}

function makeDelivery(
	opId: DeliverOpId,
	snapId: SnapId,
	phase: DeliveryOperationRecord["phase"],
): DeliveryOperationRecord {
	return {
		opId,
		sessionId: "sess-1",
		snapId,
		originRoot: "/tmp/repo",
		mode: "merge",
		partialSelection: false,
		phase,
		updated: 2000,
		pid: 1234,
		note: `${phase} note`,
		changedPaths: ["src/a.ts"],
		beforeDigests: {},
		expectedDigests: {},
		memberStamps: {},
		planDigest: "digest-1",
	};
}

describe("resolveTargetRef", () => {
	const entries: BatchEntry[] = [
		makeEntry({
			runId: RUN_UUID,
			agentId: AGENT_UUID,
			name: "alpha",
			workId: "feat-auth",
			snapId: SNAP_1,
		}),
		makeEntry({
			runId: "run-alpha-2",
			agentId: AGENT_UUID,
			name: "alpha",
			workId: "feat-auth",
			snapId: SNAP_2,
		}),
		makeEntry({
			runId: "run-beta",
			agentId: "agent-beta",
			name: "beta",
			workId: "feat-billing",
			snapId: SNAP_3,
		}),
	];
	const snaps = [
		makeSnap(SNAP_1, { group: "feat-auth" }),
		makeSnap(SNAP_2, { group: "feat-auth" }),
		makeSnap(SNAP_3, { group: "feat-billing" }),
	];
	const deliveries = [makeDelivery(OP_1, SNAP_2, "uncertain")];

	test("resolves all explicit prefixes unambiguously", () => {
		const snapRes = resolveTargetRef(SNAP_1, "any", { entries, snaps, deliveries });
		assert.equal(snapRes.kind, "snap");
		assert.equal(snapRes.snapId, SNAP_1);

		const opRes = resolveTargetRef(OP_1, "delivery", { entries, snaps, deliveries });
		assert.equal(opRes.kind, "delivery");
		assert.equal(opRes.opId, OP_1);
		assert.equal(opRes.snapId, SNAP_2);

		const opAsSnap = resolveTargetRef(OP_1, "snap", { entries, snaps, deliveries });
		assert.equal(opAsSnap.kind, "snap");
		assert.equal(opAsSnap.snapId, SNAP_2);

		const detachRes = resolveTargetRef(DETACH_1, "any", { entries, snaps, deliveries });
		assert.equal(detachRes.kind, "detached");
		assert.equal(detachRes.detachId, DETACH_1);

		const runRes = resolveTargetRef(`run:${RUN_UUID}`, "any", { entries, snaps, deliveries });
		assert.equal(runRes.kind, "run");
		assert.equal(runRes.runId, RUN_UUID);
		assert.equal(runRes.snapId, SNAP_1);

		// agent:<name> returns the LATEST visible run of that agent
		const agentRes = resolveTargetRef("agent:alpha", "any", { entries, snaps, deliveries });
		assert.equal(agentRes.kind, "run");
		assert.equal(agentRes.runId, "run-alpha-2");
		assert.equal(agentRes.snapId, SNAP_2);

		// agent:<agentId> also works
		const agentById = resolveTargetRef(`agent:${AGENT_UUID}`, "snap", { entries, snaps, deliveries });
		assert.equal(agentById.kind, "snap");
		assert.equal(agentById.snapId, SNAP_2);

		const groupRes = resolveTargetRef("group:feat-billing", "any", { entries, snaps, deliveries });
		assert.equal(groupRes.kind, "group");
		assert.equal(groupRes.groupId, "feat-billing");
		assert.equal(groupRes.entries.length, 1);
	});

	test("resolves bare UUID runId and agentId directly", () => {
		const byRunUuid = resolveTargetRef(RUN_UUID, "snap", { entries, snaps });
		assert.equal(byRunUuid.kind, "snap");
		assert.equal(byRunUuid.snapId, SNAP_1);

		const byAgentUuid = resolveTargetRef(AGENT_UUID, "run", { entries, snaps });
		assert.equal(byAgentUuid.kind, "run");
		assert.equal(byAgentUuid.runId, "run-alpha-2");
	});

	test("group domain matches workId first and dereferences unique bare agent name to its workId", () => {
		// Bare agent name -> dereferences to workId ("feat-billing")
		const deref = resolveTargetRef("beta", "group", { entries, snaps });
		assert.equal(deref.kind, "group");
		assert.equal(deref.groupId, "feat-billing");
		assert.equal(deref.dereferencedFromAgent, "beta");

		// Explicit workId matches directly even if an agent has the same name
		const collidingEntries = [
			...entries,
			makeEntry({
				runId: "run-collide",
				agentId: "ag-collide",
				name: "feat-auth",
				workId: "other-work",
				snapId: SNAP_3,
			}),
		];
		const groupFirst = resolveTargetRef("feat-auth", "group", { entries: collidingEntries, snaps });
		assert.equal(groupFirst.kind, "group");
		assert.equal(groupFirst.groupId, "feat-auth");
		assert.equal(groupFirst.dereferencedFromAgent, undefined);
	});

	test("fails closed when a bare name collides with both a visible agent name and a distinct workId", () => {
		const collidingEntries = [
			makeEntry({ runId: "run-1", agentId: "ag-1", name: "auth", workId: "billing", snapId: SNAP_1 }),
			makeEntry({ runId: "run-2", agentId: "ag-2", name: "worker-2", workId: "auth", snapId: SNAP_2 }),
		];

		assert.throws(() => resolveTargetRef("auth", "any", { entries: collidingEntries }), /agent:auth.*group:auth/);
		assert.throws(() => resolveTargetRef("auth", "snap", { entries: collidingEntries }), /agent:auth.*group:auth/);

		// Explicit prefixes resolve cleanly without collision
		const asAgent = resolveTargetRef("agent:auth", "snap", { entries: collidingEntries });
		assert.equal(asAgent.kind, "snap");
		assert.equal(asAgent.snapId, SNAP_1);

		const asGroup = resolveTargetRef("group:auth", "snap", { entries: collidingEntries });
		assert.equal(asGroup.kind, "snap");
		assert.equal(asGroup.snapId, SNAP_2);
	});

	test("snap domain refuses group with multiple uncombined snaps, but resolves when staged", () => {
		const multiEntries = [
			makeEntry({ runId: "r1", agentId: "a1", name: "w1", workId: "multi", snapId: SNAP_1 }),
			makeEntry({ runId: "r2", agentId: "a2", name: "w2", workId: "multi", snapId: SNAP_2 }),
		];

		assert.throws(() => resolveTargetRef("group:multi", "snap", { entries: multiEntries }), /2 uncombined snapshots/);
		assert.throws(() => resolveTargetRef("multi", "snap", { entries: multiEntries }), /2 uncombined snapshots/);

		// Once nominated via stagedByGroup, group resolves directly to the staged SnapId
		const stagedByGroup = new Map<string, SnapId>([["multi", SNAP_COMBINED]]);
		const resolved = resolveTargetRef("multi", "snap", {
			entries: multiEntries,
			stagedByGroup,
		});
		assert.equal(resolved.kind, "snap");
		assert.equal(resolved.snapId, SNAP_COMBINED);
		assert.equal(resolved.source, "group-staged");
	});

	test("handles undefined target in group domain and rejects invalid prefix formats", () => {
		const singleGroupEntries = [makeEntry({ runId: "r1", agentId: "a1", workId: "solo", snapId: SNAP_1 })];
		const sole = resolveTargetRef(undefined, "group", { entries: singleGroupEntries });
		assert.equal(sole.kind, "group");
		assert.equal(sole.groupId, "solo");

		// Multiple groups with undefined target fails closed
		assert.throws(() => resolveTargetRef(undefined, "group", { entries }), /Multiple visible work groups/);

		// Invalid prefix payloads fail closed
		assert.throws(() => resolveTargetRef("s:not-a-valid-hex", "snap", { entries }), /Invalid SnapId/);
		assert.throws(() => resolveTargetRef("op:bad", "delivery", { entries }), /Invalid DeliverOpId/);
		assert.throws(() => resolveTargetRef("d:bad", "any", { entries }), /Invalid DetachId/);
		assert.throws(() => resolveTargetRef(DETACH_1, "snap", { entries }), /cannot be resolved in domain/);
	});
});

describe("projectGroupView & review non-masking", () => {
	test("adverse changes-requested verdict is NEVER masked by a later pass on the same SnapId", () => {
		const entries: BatchEntry[] = [
			makeEntry({ runId: "w1", agentId: "writer-1", name: "impl", workId: "g1", snapId: SNAP_1 }),
			makeEntry({
				runId: "rev-1",
				agentId: "reviewer-1",
				name: "rev-a",
				workId: "g1",
				authority: "read",
				purpose: "review",
				base: SNAP_1,
				details: {
					status: "completed",
					task: "review",
					cwd: "/tmp/repo",
					runId: "rev-1",
					socket: "/tmp/s",
					attachCommand: "hc",
					provider: "openai-codex",
					model: "gpt-6.3-astra",
					thinking: "high",
					outcome: "done",
					handback: {
						outcome: "done",
						summary: "Found race condition",
						review: {
							verdict: "changes-requested",
							reviewedRevision: SNAP_1,
							findings: [{ blocking: true, description: "Missing lock around write" }],
						},
					},
				},
			}),
			makeEntry({
				runId: "rev-2",
				agentId: "reviewer-2",
				name: "rev-b",
				workId: "g1",
				authority: "read",
				purpose: "review",
				base: SNAP_1,
				reviewProof: {
					ref: SNAP_1,
					runId: "rev-2",
					revision: "b".repeat(64),
					indexRevision: "b".repeat(64),
				},
				details: {
					status: "completed",
					task: "review",
					cwd: "/tmp/repo",
					runId: "rev-2",
					socket: "/tmp/s",
					attachCommand: "hc",
					provider: "anthropic",
					model: "claude-opus-5-5",
					thinking: "high",
					outcome: "done",
					reviewRevision: "b".repeat(64),
					handback: {
						outcome: "done",
						summary: "Looks fine to me",
						review: {
							verdict: "pass",
							reviewedRevision: SNAP_1,
						},
					},
				},
			}),
		];

		const review = evaluateReviewEvidence(entries, { snapId: SNAP_1, groupId: "g1" });
		assert.equal(review.verdict, "changes-requested");
		assert.equal(review.independentPass, false);
		assert.equal(review.changesRequestedCount, 1);
		assert.equal(review.passCount, 1);
		assert.deepEqual(review.blockingFindings, ["Missing lock around write"]);

		const view = projectGroupView({ groupId: "g1", entries });
		assert.equal(view.reviewVerdict, "changes-requested");
		assert.equal(view.status, "changes-requested");
		assert.equal(view.recommendedAction, "inspect");
		assert.ok(!view.availableActions.includes("deliver"));

		// A new SnapId (SNAP_2) with an independent pass is unaffected by SNAP_1's adverse verdict
		const entriesWithFix: BatchEntry[] = [
			...entries,
			makeEntry({ runId: "w2", agentId: "writer-1", name: "impl", workId: "g1", snapId: SNAP_2 }),
			makeEntry({
				runId: "rev-3",
				agentId: "reviewer-1",
				name: "rev-a-2",
				workId: "g1",
				authority: "read",
				purpose: "review",
				base: SNAP_2,
				reviewProof: {
					ref: SNAP_2,
					runId: "rev-3",
					revision: "c".repeat(64),
					indexRevision: "c".repeat(64),
				},
				details: {
					status: "completed",
					task: "review",
					cwd: "/tmp/repo",
					runId: "rev-3",
					socket: "/tmp/s",
					attachCommand: "hc",
					provider: "openai-codex",
					model: "gpt-6.3-astra",
					thinking: "high",
					outcome: "done",
					reviewRevision: "c".repeat(64),
					handback: {
						outcome: "done",
						summary: "Fixed cleanly",
						review: { verdict: "pass", reviewedRevision: SNAP_2 },
					},
				},
			}),
		];
		const fixedView = projectGroupView({ groupId: "g1", entries: entriesWithFix });
		assert.equal(fixedView.reviewVerdict, "pass");
		assert.equal(fixedView.status, "ready-to-deliver");
		assert.equal(fixedView.recommendedAction, "deliver");
	});

	test("detects race vs partition topology and produces matching actions", () => {
		const raceEntries: BatchEntry[] = [
			makeEntry({
				runId: "r1",
				agentId: "a1",
				name: "seat-1",
				workId: "race-g",
				groupTopology: "race",
				snapId: SNAP_1,
			}),
			makeEntry({
				runId: "r2",
				agentId: "a2",
				name: "seat-2",
				workId: "race-g",
				groupTopology: "race",
				snapId: SNAP_2,
			}),
		];
		assert.equal(detectGroupTopology(raceEntries, "race-g"), "race");

		const raceView = projectGroupView({ groupId: "race-g", entries: raceEntries });
		assert.equal(raceView.topology, "race");
		assert.equal(raceView.status, "ready-to-choose");
		assert.equal(raceView.recommendedAction, "compare");
		assert.ok(!raceView.availableActions.includes("combine"));
		assert.ok(raceView.availableActions.includes("deliver-and-discard-siblings"));

		// Also detects race via legacy candidateGroupId
		const candidateEntries: BatchEntry[] = [
			makeEntry({ runId: "c1", agentId: "ca1", workId: "cand-g", candidateGroupId: "cg-1", snapId: SNAP_1 }),
			makeEntry({ runId: "c2", agentId: "ca2", workId: "cand-g", candidateGroupId: "cg-1", snapId: SNAP_2 }),
		];
		assert.equal(detectGroupTopology(candidateEntries, "cand-g"), "race");

		// Race group with a staged winner recommends deliver-and-discard-siblings
		const stagedRace = projectGroupView({ groupId: "race-g", entries: raceEntries, stagedSnapId: SNAP_1 });
		assert.equal(stagedRace.status, "ready-to-deliver");
		assert.equal(stagedRace.recommendedAction, "deliver-and-discard-siblings");

		// Partition group with 2 ready snaps recommends combine
		const partitionEntries: BatchEntry[] = [
			makeEntry({ runId: "p1", agentId: "pa1", workId: "part-g", snapId: SNAP_1 }),
			makeEntry({ runId: "p2", agentId: "pa2", workId: "part-g", snapId: SNAP_2 }),
		];
		const partView = projectGroupView({ groupId: "part-g", entries: partitionEntries });
		assert.equal(partView.topology, "partition");
		assert.equal(partView.status, "ready-to-combine");
		assert.equal(partView.recommendedAction, "combine");
		assert.deepEqual(partView.readySnaps, [SNAP_1, SNAP_2]);

		// Once combined + check passed, status transitions to ready-to-deliver
		const combinedManifest = makeSnap(SNAP_COMBINED, {
			group: "part-g",
			provenance: { kind: "combined", inputs: [SNAP_1, SNAP_2], runIds: ["p1", "p2"] },
		});
		const receipt: SnapCheckReceipt = {
			snapId: SNAP_COMBINED,
			commands: ["bun test"],
			codes: [0],
			passed: true,
			finishedAt: 5000,
		};
		const combinedView = projectGroupView({
			groupId: "part-g",
			entries: partitionEntries,
			snaps: [combinedManifest],
			checkReceipts: [receipt],
		});
		assert.equal(combinedView.status, "ready-to-deliver");
		assert.equal(combinedView.checksState, "passed");
		assert.equal(combinedView.combinedSnap?.snapId, SNAP_COMBINED);
		assert.equal(combinedView.recommendedAction, "deliver");
	});

	test("surfaces uncertain delivery ops and mainIntegration checks state", () => {
		const entries: BatchEntry[] = [makeEntry({ runId: "r1", agentId: "a1", workId: "g-deliv", snapId: SNAP_1 })];
		const uncertainView = projectGroupView({
			groupId: "g-deliv",
			entries,
			deliveries: [makeDelivery(OP_1, SNAP_1, "uncertain")],
		});
		assert.equal(uncertainView.status, "uncertain-delivery");
		assert.equal(uncertainView.uncertainOps.length, 1);
		assert.equal(uncertainView.recommendedAction, "reconcile");

		const mainIntegration = {
			state: "passed",
			passed: true,
			errors: [],
			text: "Integration: passed",
		} as unknown as VerificationResult;
		const deliveredView = projectGroupView({
			groupId: "g-deliv",
			entries,
			deliveries: [makeDelivery(OP_2, SNAP_1, "applied")],
			mainIntegration,
		});
		assert.equal(deliveredView.status, "delivered");
		assert.equal(deliveredView.checksState, "passed");
		assert.equal(deliveredView.recommendedAction, "inspect");
	});
});

describe("projectInboxView", () => {
	test("groups visible runs in strict priority order and surfaces uncertain delivery warnings at top", () => {
		const entries: BatchEntry[] = [
			// Settled (already delivered)
			makeEntry({ runId: "r-settled", agentId: "a-settled", name: "done-worker", workId: "g-old", snapId: SNAP_1 }),
			// Running
			makeEntry({
				runId: "r-running",
				agentId: "a-running",
				name: "active-worker",
				workId: "g-run",
				status: "running",
			}),
			// Ready to deliver (undelivered write snap)
			makeEntry({
				runId: "r-ready",
				agentId: "a-ready",
				name: "ready-worker",
				workId: "g-ready",
				snapId: SNAP_2,
			}),
			// Needs input (settled with attention)
			makeEntry({
				runId: "r-attn",
				agentId: "a-attn",
				name: "attn-worker",
				workId: "g-attn",
				details: {
					status: "completed",
					task: "ask",
					cwd: "/tmp/repo",
					runId: "r-attn",
					socket: "/tmp/s",
					attachCommand: "hc",
					provider: "anthropic",
					model: "claude-opus-5-5",
					thinking: "medium",
					outcome: "blocked",
					handback: {
						outcome: "blocked",
						summary: "Need schema choice",
						attention: { kind: "decision", question: "Use SQLite or JSON?", canContinue: true },
					},
				},
			}),
			// Needs input (live blocked)
			makeEntry({
				runId: "r-blocked",
				agentId: "a-blocked",
				name: "live-blocked",
				workId: "g-blocked",
				status: "blocked",
				details: {
					status: "blocked",
					task: "wait",
					cwd: "/tmp/repo",
					runId: "r-blocked",
					socket: "/tmp/s",
					attachCommand: "hc",
					provider: "anthropic",
					model: "claude-opus-5-5",
					thinking: "medium",
					prompt: { message: "Approve migration?" },
				},
			}),
			// Queued (running bucket)
			makeEntry({
				runId: "r-queued",
				agentId: "a-queued",
				name: "queued-worker",
				status: "queued",
			}),
		];

		const deliveries: DeliveryOperationRecord[] = [
			makeDelivery(OP_1, SNAP_1, "applied"),
			makeDelivery(OP_2, SNAP_3, "uncertain"),
		];
		const stagedByGroup = new Map<string, SnapId>([["g-combined", SNAP_COMBINED]]);

		const inbox = projectInboxView(entries, deliveries, stagedByGroup);

		// Uncertain delivery warnings surfaced at the top
		assert.equal(inbox.uncertainOps.length, 1);
		assert.equal(inbox.uncertainOps[0]?.opId, OP_2);
		assert.equal(inbox.warnings.length, 1);
		assert.match(inbox.warnings[0] ?? "", /reconcile/);

		// Strict priority bucket contents
		assert.deepEqual(
			inbox.buckets.needsInput.map((i) => i.name),
			["attn-worker", "live-blocked"],
		);
		assert.deepEqual(
			inbox.buckets.readyToDeliver.map((i) => i.name),
			["ready-worker", "group:g-combined"],
		);
		assert.deepEqual(
			inbox.buckets.running.map((i) => i.name),
			["active-worker", "queued-worker"],
		);
		assert.deepEqual(
			inbox.buckets.settled.map((i) => i.name),
			["done-worker"],
		);

		// Flat priority order matches needs-input -> ready-to-deliver -> running -> settled
		assert.deepEqual(
			inbox.items.map((i) => i.bucket),
			["needs-input", "needs-input", "ready-to-deliver", "ready-to-deliver", "running", "running", "settled"],
		);
		assert.equal(inbox.counts.total, 7);
	});
});
