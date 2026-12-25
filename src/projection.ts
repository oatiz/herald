import type { DeliveryOperationRecord } from "./deliver.ts";
import {
	type BatchEntry,
	DETACH_REF,
	type DeliverOpId,
	type DetachId,
	entryOutcome,
	type GroupTopologyKind,
	isDeliverOpId,
	isSnapId,
	isTerminal,
	type Review,
	type RunStatus,
	reportTruncated,
	type SnapId,
	type SnapManifestV1,
	type TargetRef,
	type TaskAuthority,
	uuid,
} from "./types.ts";
import type { VerificationResult } from "./verification.ts";

// ---------------------------------------------------------------------------
// Shared Check Receipt & Target Resolution Types
// ---------------------------------------------------------------------------

export interface SnapCheckReceipt {
	version?: 1;
	snapId: SnapId;
	commands: string[];
	codes: (number | null)[];
	passed: boolean;
	diagnostic?: string;
	stoppedAfterFailure?: true;
	finishedAt: number;
	workId?: string;
}

export type TargetDomain = "snap" | "run" | "group" | "delivery" | "any";

export interface TargetResolutionContext {
	entries: readonly BatchEntry[];
	snaps?: readonly SnapManifestV1[];
	deliveries?: readonly DeliveryOperationRecord[];
	stagedByGroup?: ReadonlyMap<string, SnapId> | Readonly<Record<string, SnapId>>;
}

export type ResolvedTarget =
	| {
			kind: "snap";
			snapId: SnapId;
			snap?: SnapManifestV1;
			entry?: BatchEntry;
			groupId?: string;
			source: "snap-id" | "run" | "agent" | "group-staged" | "group-single" | "delivery";
	  }
	| {
			kind: "run";
			runId: string;
			entry: BatchEntry;
			agentId?: string;
			groupId?: string;
			snapId?: SnapId;
	  }
	| {
			kind: "group";
			groupId: string;
			entries: BatchEntry[];
			stagedSnapId?: SnapId;
			dereferencedFromAgent?: string;
	  }
	| {
			kind: "delivery";
			opId: DeliverOpId;
			delivery?: DeliveryOperationRecord;
			snapId?: SnapId;
	  }
	| {
			kind: "detached";
			detachId: DetachId;
	  };

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

function isVisibleEntry(entry: BatchEntry): boolean {
	return entry.failureKind !== "rejected";
}

function entrySnapId(entry: BatchEntry): SnapId | undefined {
	const candidate = entry.snapId ?? entry.details?.snapId;
	return isSnapId(candidate) ? candidate : undefined;
}

function isWriteEntry(entry: BatchEntry): boolean {
	if (entry.authority !== undefined) return entry.authority === "write";
	if (entry.ephemeral) return false;
	return entry.purpose !== "review" && entry.scope?.access !== "read";
}

function isReviewEntry(entry: BatchEntry): boolean {
	return entry.purpose === "review" || entry.details?.handback?.review !== undefined;
}

function getStagedSnap(stagedByGroup: TargetResolutionContext["stagedByGroup"], groupId: string): SnapId | undefined {
	if (!stagedByGroup) return undefined;
	const candidate =
		stagedByGroup instanceof Map
			? stagedByGroup.get(groupId)
			: Object.hasOwn(stagedByGroup, groupId)
				? (stagedByGroup as Readonly<Record<string, SnapId>>)[groupId]
				: undefined;
	return isSnapId(candidate) ? candidate : undefined;
}

function stagedGroupEntries(stagedByGroup: TargetResolutionContext["stagedByGroup"]): Array<[string, SnapId]> {
	if (!stagedByGroup) return [];
	const pairs: Array<[string, SnapId]> = [];
	if (stagedByGroup instanceof Map) {
		for (const [groupId, snapId] of stagedByGroup.entries()) {
			if (groupId && isSnapId(snapId)) pairs.push([groupId, snapId]);
		}
	} else {
		for (const [groupId, snapId] of Object.entries(stagedByGroup)) {
			if (groupId && isSnapId(snapId)) pairs.push([groupId, snapId]);
		}
	}
	return pairs;
}

function deliveredSnapIdSet(deliveries: readonly DeliveryOperationRecord[]): Set<SnapId> {
	const set = new Set<SnapId>();
	for (const op of deliveries) {
		if (op.phase === "applied") set.add(op.snapId);
	}
	return set;
}

function latestEntriesByAgent(entries: readonly BatchEntry[]): BatchEntry[] {
	const latestIndexByAgent = new Map<string, number>();
	for (let i = 0; i < entries.length; i++) {
		const agentId = entries[i]?.agentId;
		if (agentId) latestIndexByAgent.set(agentId, i);
	}
	const result: BatchEntry[] = [];
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		if (!entry) continue;
		if (!entry.agentId || latestIndexByAgent.get(entry.agentId) === i) {
			result.push(entry);
		}
	}
	return result;
}

function collectGroupReadySnaps(
	groupEntries: readonly BatchEntry[],
	snaps: readonly SnapManifestV1[],
	deliveredSnaps: ReadonlySet<SnapId>,
): SnapId[] {
	const snapById = new Map<SnapId, SnapManifestV1>(snaps.map((s) => [s.snapId, s]));
	const ready: SnapId[] = [];
	const seen = new Set<SnapId>();
	for (const entry of latestEntriesByAgent(groupEntries)) {
		if (!isWriteEntry(entry)) continue;
		if (entry.status !== "completed") continue;
		const wtState = entry.details?.worktree?.state;
		if (wtState === "discarded" || wtState === "applied" || wtState === "empty") continue;
		const snapId = entrySnapId(entry);
		if (!snapId || seen.has(snapId) || deliveredSnaps.has(snapId)) continue;
		const manifest = snapById.get(snapId);
		if (manifest?.empty) continue;
		seen.add(snapId);
		ready.push(snapId);
	}
	return ready;
}

function resolveGroupToSingleSnap(
	groupId: string,
	entries: readonly BatchEntry[],
	snaps: readonly SnapManifestV1[],
	deliveries: readonly DeliveryOperationRecord[],
	stagedByGroup: TargetResolutionContext["stagedByGroup"],
): Extract<ResolvedTarget, { kind: "snap" }> {
	const snapById = new Map<SnapId, SnapManifestV1>(snaps.map((s) => [s.snapId, s]));
	const stagedSnapId = getStagedSnap(stagedByGroup, groupId);
	if (stagedSnapId) {
		const matchingEntry = entries.findLast((e) => entrySnapId(e) === stagedSnapId);
		return {
			kind: "snap",
			snapId: stagedSnapId,
			snap: snapById.get(stagedSnapId),
			entry: matchingEntry,
			groupId,
			source: "group-staged",
		};
	}

	const groupEntries = entries.filter((e) => isVisibleEntry(e) && e.workId === groupId);
	const ready = collectGroupReadySnaps(groupEntries, snaps, deliveredSnapIdSet(deliveries));

	if (ready.length > 1) {
		throw new Error(
			`Group "${groupId}" has ${ready.length} uncombined snapshots (${ready.join(", ")}). Combine or stage them first, or specify an explicit SnapId.`,
		);
	}
	if (ready.length === 1) {
		const snapId = ready[0];
		if (!snapId) throw new Error(`Group "${groupId}" has no ready snapshot.`);
		const matchingEntry = groupEntries.findLast((e) => entrySnapId(e) === snapId);
		return {
			kind: "snap",
			snapId,
			snap: snapById.get(snapId),
			entry: matchingEntry,
			groupId,
			source: "group-single",
		};
	}

	throw new Error(`Group "${groupId}" has no ready snapshot.`);
}

function resolveRunToTarget(
	entry: BatchEntry,
	domain: TargetDomain,
	snaps: readonly SnapManifestV1[],
	source: "run" | "agent",
	visibleEntries: readonly BatchEntry[],
	stagedByGroup: TargetResolutionContext["stagedByGroup"],
): ResolvedTarget {
	const snapId = entrySnapId(entry);
	if (domain === "snap") {
		if (!snapId) {
			const label = entry.name ?? entry.runId ?? entry.agentId ?? "run";
			throw new Error(`Run "${label}" has no associated SnapId.`);
		}
		const snap = snaps.find((s) => s.snapId === snapId);
		return {
			kind: "snap",
			snapId,
			snap,
			entry,
			groupId: entry.workId ?? snap?.group,
			source,
		};
	}
	if (domain === "group") {
		if (!entry.workId) {
			const label = entry.name ?? entry.runId ?? entry.agentId ?? "run";
			throw new Error(`Run "${label}" does not belong to any work group.`);
		}
		const groupEntries = visibleEntries.filter((e) => e.workId === entry.workId);
		return {
			kind: "group",
			groupId: entry.workId,
			entries: groupEntries,
			stagedSnapId: getStagedSnap(stagedByGroup, entry.workId),
			...(source === "agent" ? { dereferencedFromAgent: entry.name ?? entry.agentId } : {}),
		};
	}
	if (domain === "delivery") {
		throw new Error(`Target "${entry.runId ?? entry.name ?? "run"}" is a run, not a delivery operation (op:...).`);
	}
	const runId = entry.runId ?? entry.details?.runId;
	if (!runId) {
		throw new Error(`Matched entry "${entry.name ?? entry.agentId ?? "unknown"}" has no runId.`);
	}
	return {
		kind: "run",
		runId,
		entry,
		agentId: entry.agentId,
		groupId: entry.workId,
		snapId,
	};
}

function findVisibleGroups(
	visibleEntries: readonly BatchEntry[],
	snaps: readonly SnapManifestV1[],
	stagedByGroup: TargetResolutionContext["stagedByGroup"],
): Set<string> {
	const groups = new Set<string>();
	for (const entry of visibleEntries) {
		if (entry.workId) groups.add(entry.workId);
	}
	for (const snap of snaps) {
		if (snap.group) groups.add(snap.group);
	}
	for (const [groupId] of stagedGroupEntries(stagedByGroup)) {
		groups.add(groupId);
	}
	return groups;
}

function findAgentMatches(visibleEntries: readonly BatchEntry[], token: string): BatchEntry[] {
	const byAgentId = visibleEntries.filter((e) => e.agentId === token);
	if (byAgentId.length > 0) return byAgentId;
	return visibleEntries.filter((e) => e.name === token || e.requestedName === token);
}

// ---------------------------------------------------------------------------
// Action-Domain Polymorphic TargetRef Resolver
// ---------------------------------------------------------------------------

export function resolveTargetRef(
	target: TargetRef | undefined,
	domain: TargetDomain,
	context: TargetResolutionContext,
): ResolvedTarget {
	const entries = context.entries;
	const snaps = context.snaps ?? [];
	const deliveries = context.deliveries ?? [];
	const stagedByGroup = context.stagedByGroup;
	const visibleEntries = entries.filter(isVisibleEntry);
	const visibleGroups = findVisibleGroups(visibleEntries, snaps, stagedByGroup);

	const raw = target?.trim();
	if (!raw) {
		if (domain === "group") {
			if (visibleGroups.size === 1) {
				const onlyGroup = [...visibleGroups][0];
				if (onlyGroup) {
					return {
						kind: "group",
						groupId: onlyGroup,
						entries: visibleEntries.filter((e) => e.workId === onlyGroup),
						stagedSnapId: getStagedSnap(stagedByGroup, onlyGroup),
					};
				}
			}
			if (visibleGroups.size === 0) {
				throw new Error("No visible work group found. Specify a group:<id> target.");
			}
			throw new Error(
				`Multiple visible work groups exist (${[...visibleGroups].sort().join(", ")}). Specify a group:<id> target.`,
			);
		}
		throw new Error(`Target reference is required for domain "${domain}".`);
	}

	// 1. Explicit prefix: s:... (SnapId)
	if (raw.startsWith("s:")) {
		if (!isSnapId(raw)) {
			throw new Error(`Invalid SnapId format: "${raw}". Expected s:<24-hex>.`);
		}
		const snap = snaps.find((s) => s.snapId === raw);
		const entry = visibleEntries.findLast((e) => entrySnapId(e) === raw);
		const groupId = snap?.group ?? entry?.workId;
		if (domain === "delivery") {
			throw new Error(`Target "${raw}" is a snapshot, not a delivery operation (op:...).`);
		}
		if (domain === "run") {
			if (!entry) throw new Error(`No visible run matches snapshot "${raw}".`);
			return resolveRunToTarget(entry, "run", snaps, "run", visibleEntries, stagedByGroup);
		}
		if (domain === "group") {
			if (!groupId) throw new Error(`Snapshot "${raw}" is not associated with any work group.`);
			return {
				kind: "group",
				groupId,
				entries: visibleEntries.filter((e) => e.workId === groupId),
				stagedSnapId: getStagedSnap(stagedByGroup, groupId),
			};
		}
		return { kind: "snap", snapId: raw, snap, entry, groupId, source: "snap-id" };
	}

	// 2. Explicit prefix: op:... (DeliverOpId)
	if (raw.startsWith("op:")) {
		if (!isDeliverOpId(raw)) {
			throw new Error(`Invalid DeliverOpId format: "${raw}". Expected op:<24-hex>.`);
		}
		const delivery = deliveries.find((d) => d.opId === raw);
		if (domain === "snap") {
			if (!delivery) throw new Error(`Delivery operation "${raw}" not found.`);
			const snap = snaps.find((s) => s.snapId === delivery.snapId);
			const entry = visibleEntries.findLast((e) => entrySnapId(e) === delivery.snapId);
			return {
				kind: "snap",
				snapId: delivery.snapId,
				snap,
				entry,
				groupId: snap?.group ?? entry?.workId,
				source: "delivery",
			};
		}
		if (domain !== "delivery" && domain !== "any") {
			throw new Error(`Delivery operation "${raw}" cannot be resolved in domain "${domain}".`);
		}
		return { kind: "delivery", opId: raw, delivery, snapId: delivery?.snapId };
	}

	// 3. Explicit prefix: d:... (DetachId)
	if (raw.startsWith("d:")) {
		if (!DETACH_REF.test(raw)) {
			throw new Error(`Invalid DetachId format: "${raw}". Expected d:<24-hex>.`);
		}
		if (domain !== "any") {
			throw new Error(`Detached handle "${raw}" cannot be resolved in domain "${domain}".`);
		}
		return { kind: "detached", detachId: raw as DetachId };
	}

	// 4. Explicit prefix: run:<id>
	if (raw.startsWith("run:")) {
		const id = raw.slice("run:".length).trim();
		if (!id) throw new Error(`Invalid empty run target: "${raw}".`);
		const entry = visibleEntries.findLast((e) => e.runId === id || e.details?.runId === id);
		if (!entry) throw new Error(`No visible run matches "${id}".`);
		return resolveRunToTarget(entry, domain, snaps, "run", visibleEntries, stagedByGroup);
	}

	// 5. Explicit prefix: agent:<name-or-id>
	if (raw.startsWith("agent:")) {
		const token = raw.slice("agent:".length).trim();
		if (!token) throw new Error(`Invalid empty agent target: "${raw}".`);
		const matches = findAgentMatches(visibleEntries, token);
		const latest = matches.at(-1);
		if (!latest) throw new Error(`No visible agent matches "${token}".`);
		if (domain === "group") {
			const groupIds = new Set(matches.map((m) => m.workId).filter((w): w is string => Boolean(w)));
			if (groupIds.size === 0) throw new Error(`Agent "${token}" does not belong to any work group.`);
			if (groupIds.size > 1) {
				throw new Error(
					`Agent "${token}" appears in multiple groups (${[...groupIds].sort().join(", ")}). Specify group:<id>.`,
				);
			}
		}
		return resolveRunToTarget(latest, domain, snaps, "agent", visibleEntries, stagedByGroup);
	}

	// 6. Explicit prefix: group:<id>
	if (raw.startsWith("group:")) {
		const groupId = raw.slice("group:".length).trim();
		if (!groupId) throw new Error(`Invalid empty group target: "${raw}".`);
		if (!visibleGroups.has(groupId)) {
			throw new Error(`No visible work group matches "${groupId}".`);
		}
		if (domain === "snap") {
			return resolveGroupToSingleSnap(groupId, visibleEntries, snaps, deliveries, stagedByGroup);
		}
		if (domain === "run" || domain === "delivery") {
			throw new Error(`Group "${groupId}" cannot be resolved in domain "${domain}".`);
		}
		return {
			kind: "group",
			groupId,
			entries: visibleEntries.filter((e) => e.workId === groupId),
			stagedSnapId: getStagedSnap(stagedByGroup, groupId),
		};
	}

	// 7. Bare UUID -> exact runId or agentId
	if (uuid.test(raw)) {
		const byRun = visibleEntries.findLast((e) => e.runId === raw || e.details?.runId === raw);
		if (byRun) return resolveRunToTarget(byRun, domain, snaps, "run", visibleEntries, stagedByGroup);
		const byAgent = visibleEntries.findLast((e) => e.agentId === raw);
		if (byAgent) return resolveRunToTarget(byAgent, domain, snaps, "agent", visibleEntries, stagedByGroup);
		throw new Error(`No visible run or agent matches UUID "${raw}".`);
	}

	// 8. Bare string resolution
	const exactRun = visibleEntries.findLast((e) => e.runId === raw || e.details?.runId === raw);
	const agentMatches = findAgentMatches(visibleEntries, raw);
	const hasGroupMatch = visibleGroups.has(raw);

	// Fail-closed collision rule: bare name matching BOTH a visible agent and a group in "any" or "snap" domain
	if ((domain === "any" || domain === "snap") && agentMatches.length > 0 && hasGroupMatch) {
		throw new Error(
			`Ambiguous target "${raw}": matches both a visible agent and a work group. Disambiguate with "agent:${raw}" or "group:${raw}".`,
		);
	}

	if (domain === "delivery") {
		throw new Error(`Target "${raw}" is not a delivery operation. Expected an op:<24-hex> reference.`);
	}

	if (domain === "group") {
		if (hasGroupMatch) {
			return {
				kind: "group",
				groupId: raw,
				entries: visibleEntries.filter((e) => e.workId === raw),
				stagedSnapId: getStagedSnap(stagedByGroup, raw),
			};
		}
		if (exactRun) {
			return resolveRunToTarget(exactRun, "group", snaps, "run", visibleEntries, stagedByGroup);
		}
		if (agentMatches.length > 0) {
			const groupIds = new Set(agentMatches.map((m) => m.workId).filter((w): w is string => Boolean(w)));
			if (groupIds.size === 0) {
				throw new Error(`Agent "${raw}" does not belong to any work group.`);
			}
			if (groupIds.size > 1) {
				throw new Error(
					`Agent name "${raw}" matches multiple work groups (${[...groupIds].sort().join(", ")}). Specify "group:<id>".`,
				);
			}
			const onlyGroup = [...groupIds][0];
			if (!onlyGroup) throw new Error(`Agent "${raw}" does not belong to any work group.`);
			return {
				kind: "group",
				groupId: onlyGroup,
				entries: visibleEntries.filter((e) => e.workId === onlyGroup),
				stagedSnapId: getStagedSnap(stagedByGroup, onlyGroup),
				dereferencedFromAgent: raw,
			};
		}
		throw new Error(`No visible work group or agent matches "${raw}".`);
	}

	if (domain === "run") {
		if (exactRun) return resolveRunToTarget(exactRun, "run", snaps, "run", visibleEntries, stagedByGroup);
		const latestAgent = agentMatches.at(-1);
		if (latestAgent) return resolveRunToTarget(latestAgent, "run", snaps, "agent", visibleEntries, stagedByGroup);
		if (hasGroupMatch) {
			throw new Error(`Target "${raw}" is a work group, not a run. Specify "run:<id>" or "agent:<name>".`);
		}
		throw new Error(`No visible run or agent matches "${raw}".`);
	}

	if (domain === "snap") {
		if (exactRun) return resolveRunToTarget(exactRun, "snap", snaps, "run", visibleEntries, stagedByGroup);
		const latestAgent = agentMatches.at(-1);
		if (latestAgent) return resolveRunToTarget(latestAgent, "snap", snaps, "agent", visibleEntries, stagedByGroup);
		if (hasGroupMatch) {
			return resolveGroupToSingleSnap(raw, visibleEntries, snaps, deliveries, stagedByGroup);
		}
		throw new Error(`No visible snapshot, run, agent, or group matches "${raw}".`);
	}

	// domain === "any"
	if (exactRun) return resolveRunToTarget(exactRun, "any", snaps, "run", visibleEntries, stagedByGroup);
	const latestAgent = agentMatches.at(-1);
	if (latestAgent) return resolveRunToTarget(latestAgent, "any", snaps, "agent", visibleEntries, stagedByGroup);
	if (hasGroupMatch) {
		return {
			kind: "group",
			groupId: raw,
			entries: visibleEntries.filter((e) => e.workId === raw),
			stagedSnapId: getStagedSnap(stagedByGroup, raw),
		};
	}

	throw new Error(`No visible target matches "${raw}".`);
}

// ---------------------------------------------------------------------------
// Review Evidence Evaluation (Adverse Verdict Non-Masking)
// ---------------------------------------------------------------------------

export type GroupReviewVerdict = "pass" | "changes-requested" | "inconclusive" | "pending" | "none";

export interface ReviewEvidenceSummary {
	verdict: GroupReviewVerdict;
	independentPass: boolean;
	passCount: number;
	changesRequestedCount: number;
	inconclusiveCount: number;
	pendingCount: number;
	blockingFindings: string[];
	reviewerRunIds: string[];
}

function reviewTargetsSnap(entry: BatchEntry, snapId: SnapId): boolean {
	if (entry.base === snapId) return true;
	if (entry.details?.handback?.review?.reviewedRevision === snapId) return true;
	if (entry.details?.reviewRevision === snapId) return true;
	if (entry.mountedSnaps?.includes(snapId)) return true;
	return false;
}

function reviewTargetKey(entry: BatchEntry): string {
	if (entry.base && isSnapId(entry.base)) return entry.base;
	const reviewed = entry.details?.handback?.review?.reviewedRevision;
	if (reviewed && isSnapId(reviewed)) return reviewed;
	if (entry.details?.reviewRevision && isSnapId(entry.details.reviewRevision)) return entry.details.reviewRevision;
	if (entry.mountedSnaps?.length === 1 && entry.mountedSnaps[0]) return entry.mountedSnaps[0];
	return "__unscoped__";
}

function isIndependentReadOnlyReviewer(
	entry: BatchEntry,
	writerAgentIds: ReadonlySet<string>,
	expectedSnapId?: SnapId,
): boolean {
	if (entry.authority !== undefined && entry.authority !== "read") return false;
	if (entry.authority === undefined && entry.scope?.access !== "read" && entry.purpose !== "review") return false;
	if (entry.details?.postEditCheck?.edited) return false;
	if (entry.forkedFrom || entry.handoff) return false;
	if (entry.agentId && writerAgentIds.has(entry.agentId)) return false;
	if (entryOutcome(entry) !== "done") return false;
	const review = entry.details?.handback?.review;
	if (!review || review.missingEvidence) return false;
	if (expectedSnapId && review.reviewedRevision && review.reviewedRevision !== expectedSnapId) return false;
	if (entry.reviewProof && expectedSnapId) {
		if (entry.reviewProof.ref !== expectedSnapId || (entry.runId && entry.reviewProof.runId !== entry.runId)) {
			return false;
		}
	}
	return true;
}

function classifySingleReview(
	entry: BatchEntry,
	writerAgentIds: ReadonlySet<string>,
	expectedSnapId?: SnapId,
): { state: "pass" | "changes-requested" | "inconclusive" | "pending"; blocking: string[] } {
	if (!isTerminal(entry.status)) {
		return { state: "pending", blocking: [] };
	}
	if (entry.status !== "completed" || reportTruncated(entry.details)) {
		return { state: "inconclusive", blocking: [] };
	}
	const review: Review | undefined = entry.details?.handback?.review;
	if (!review) {
		return { state: "inconclusive", blocking: [] };
	}
	const blocking = (review.findings ?? []).filter((f) => f.blocking).map((f) => f.description);
	// Adverse verdict or blocking finding is ALWAYS preserved regardless of other fields.
	if (review.verdict === "changes-requested" || blocking.length > 0) {
		return { state: "changes-requested", blocking };
	}
	if (review.verdict === "pass" && isIndependentReadOnlyReviewer(entry, writerAgentIds, expectedSnapId)) {
		return { state: "pass", blocking: [] };
	}
	return { state: "inconclusive", blocking: [] };
}

/**
 * Evaluates review runs for a specific SnapId (or across a group).
 * Enforces the non-masking invariant: an unresolved `changes-requested` verdict
 * (or blocking finding) on a SnapId is NEVER masked by a later `pass` on the same SnapId.
 */
export function evaluateReviewEvidence(
	allEntries: readonly BatchEntry[],
	options: { snapId?: SnapId; groupId?: string },
): ReviewEvidenceSummary {
	const visible = allEntries.filter(isVisibleEntry);
	const writerAgentIds = new Set<string>();
	for (const entry of visible) {
		if (entry.agentId && isWriteEntry(entry)) {
			writerAgentIds.add(entry.agentId);
		}
	}

	let relevantReviews: BatchEntry[];
	if (options.snapId) {
		const targetSnap = options.snapId;
		relevantReviews = visible.filter((e) => isReviewEntry(e) && reviewTargetsSnap(e, targetSnap));
		// Fallback to unscoped reviews inside the same group only when no review explicitly bound a SnapId.
		if (relevantReviews.length === 0 && options.groupId) {
			relevantReviews = visible.filter(
				(e) =>
					isReviewEntry(e) &&
					e.workId === options.groupId &&
					!e.base &&
					!e.details?.handback?.review?.reviewedRevision &&
					!e.mountedSnaps?.length,
			);
		}
	} else if (options.groupId) {
		relevantReviews = visible.filter((e) => isReviewEntry(e) && e.workId === options.groupId);
	} else {
		relevantReviews = visible.filter(isReviewEntry);
	}

	let passCount = 0;
	let changesRequestedCount = 0;
	let inconclusiveCount = 0;
	let pendingCount = 0;
	const blockingFindings: string[] = [];
	const reviewerRunIds: string[] = [];

	// Track adverse verdicts per target SnapId so a later pass on the same SnapId never masks them.
	const adverseTargets = new Set<string>();

	for (const entry of relevantReviews) {
		if (entry.runId) reviewerRunIds.push(entry.runId);
		const key = options.snapId ?? reviewTargetKey(entry);
		const classified = classifySingleReview(entry, writerAgentIds, options.snapId);
		if (classified.state === "changes-requested") {
			changesRequestedCount++;
			adverseTargets.add(key);
			blockingFindings.push(...classified.blocking);
		} else if (classified.state === "pass") {
			passCount++;
		} else if (classified.state === "pending") {
			pendingCount++;
		} else {
			inconclusiveCount++;
		}
	}

	let verdict: GroupReviewVerdict;
	if (changesRequestedCount > 0 || adverseTargets.size > 0) {
		verdict = "changes-requested";
	} else if (pendingCount > 0) {
		verdict = "pending";
	} else if (passCount > 0 && inconclusiveCount === 0) {
		verdict = "pass";
	} else if (passCount > 0 && inconclusiveCount > 0) {
		verdict = "inconclusive";
	} else if (inconclusiveCount > 0) {
		verdict = "inconclusive";
	} else {
		verdict = "none";
	}

	const independentPass = passCount > 0 && changesRequestedCount === 0 && adverseTargets.size === 0;

	return {
		verdict,
		independentPass,
		passCount,
		changesRequestedCount,
		inconclusiveCount,
		pendingCount,
		blockingFindings,
		reviewerRunIds,
	};
}

// ---------------------------------------------------------------------------
// Unified Inbox Projector
// ---------------------------------------------------------------------------

export type InboxBucketKind = "needs-input" | "ready-to-deliver" | "running" | "settled";

export interface UncertainDeliveryWarning {
	opId: DeliverOpId;
	snapId: SnapId;
	phase: DeliveryOperationRecord["phase"];
	originRoot: string;
	updated: number;
	note: string;
	message: string;
}

export interface InboxItem {
	bucket: InboxBucketKind;
	kind: "run" | "staged-group";
	runId?: string;
	agentId?: string;
	name: string;
	groupId?: string;
	snapId?: SnapId;
	status: RunStatus | "staged";
	authority?: TaskAuthority;
	reason: string;
	entry?: BatchEntry;
}

export interface InboxView {
	uncertainOps: UncertainDeliveryWarning[];
	warnings: string[];
	buckets: {
		needsInput: InboxItem[];
		readyToDeliver: InboxItem[];
		running: InboxItem[];
		settled: InboxItem[];
	};
	items: InboxItem[];
	counts: {
		uncertain: number;
		needsInput: number;
		readyToDeliver: number;
		running: number;
		settled: number;
		total: number;
	};
}

function hasSettledAttention(entry: BatchEntry): boolean {
	if (!isTerminal(entry.status)) return false;
	if (entry.details?.handback?.attention) return true;
	return entryOutcome(entry) === "blocked";
}

export function projectInboxView(
	entries: readonly BatchEntry[],
	deliveries: readonly DeliveryOperationRecord[] = [],
	stagedByGroup?: ReadonlyMap<string, SnapId> | Readonly<Record<string, SnapId>>,
): InboxView {
	const uncertainOps: UncertainDeliveryWarning[] = [];
	for (const op of deliveries) {
		if (op.phase === "uncertain" || op.phase === "armed") {
			uncertainOps.push({
				opId: op.opId,
				snapId: op.snapId,
				phase: op.phase,
				originRoot: op.originRoot,
				updated: op.updated,
				note: op.note,
				message: `Uncertain delivery ${op.opId} (${op.phase}) for ${op.snapId}: run reconcile before further deliveries.`,
			});
		}
	}
	uncertainOps.sort((a, b) => b.updated - a.updated || a.opId.localeCompare(b.opId));

	const deliveredSnaps = deliveredSnapIdSet(deliveries);
	const stagedPairs = stagedGroupEntries(stagedByGroup);
	const stagedSnapSet = new Set(stagedPairs.map(([, snapId]) => snapId));

	// Track latest index per agentId so superseded earlier runs of a resumed agent fall into settled.
	const latestIndexByAgent = new Map<string, number>();
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		if (entry && isVisibleEntry(entry) && entry.agentId) {
			latestIndexByAgent.set(entry.agentId, i);
		}
	}

	const needsInput: InboxItem[] = [];
	const readyToDeliver: InboxItem[] = [];
	const running: InboxItem[] = [];
	const settled: InboxItem[] = [];
	const representedStagedGroups = new Set<string>();

	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		if (!entry) continue;
		const name = entry.name ?? entry.requestedName ?? entry.runId ?? entry.agentId ?? "run";
		const snapId = entrySnapId(entry);
		const isSuperseded = Boolean(entry.agentId && latestIndexByAgent.get(entry.agentId) !== i);

		if (entry.failureKind === "rejected" || isSuperseded) {
			settled.push({
				bucket: "settled",
				kind: "run",
				runId: entry.runId,
				agentId: entry.agentId,
				name,
				groupId: entry.workId,
				snapId,
				status: entry.status,
				authority: entry.authority,
				reason: entry.failureKind === "rejected" ? "rejected" : "superseded",
				entry,
			});
			continue;
		}

		// Priority 1: needs-input (live blocked or settled attention)
		if (entry.status === "blocked" || hasSettledAttention(entry)) {
			needsInput.push({
				bucket: "needs-input",
				kind: "run",
				runId: entry.runId,
				agentId: entry.agentId,
				name,
				groupId: entry.workId,
				snapId,
				status: entry.status,
				authority: entry.authority,
				reason:
					entry.status === "blocked"
						? (entry.details?.prompt?.message ?? "waiting for live input")
						: (entry.details?.handback?.attention?.question ?? "attention required"),
				entry,
			});
			continue;
		}

		// Priority 2: ready-to-deliver (settled write with undelivered SnapId)
		const wtState = entry.details?.worktree?.state;
		const isReadyWrite =
			isTerminal(entry.status) &&
			entry.status === "completed" &&
			isWriteEntry(entry) &&
			snapId !== undefined &&
			!deliveredSnaps.has(snapId) &&
			wtState !== "applied" &&
			wtState !== "discarded" &&
			wtState !== "empty";

		if (isReadyWrite) {
			if (entry.workId && stagedSnapSet.has(snapId)) {
				representedStagedGroups.add(entry.workId);
			}
			readyToDeliver.push({
				bucket: "ready-to-deliver",
				kind: "run",
				runId: entry.runId,
				agentId: entry.agentId,
				name,
				groupId: entry.workId,
				snapId,
				status: entry.status,
				authority: entry.authority,
				reason: stagedSnapSet.has(snapId) ? `staged snapshot ${snapId}` : `undelivered snapshot ${snapId}`,
				entry,
			});
			continue;
		}

		// Priority 3: running (queued / running / finalizing / stopping)
		if (!isTerminal(entry.status)) {
			running.push({
				bucket: "running",
				kind: "run",
				runId: entry.runId,
				agentId: entry.agentId,
				name,
				groupId: entry.workId,
				snapId,
				status: entry.status,
				authority: entry.authority,
				reason: entry.status,
				entry,
			});
			continue;
		}

		// Priority 4: settled
		settled.push({
			bucket: "settled",
			kind: "run",
			runId: entry.runId,
			agentId: entry.agentId,
			name,
			groupId: entry.workId,
			snapId,
			status: entry.status,
			authority: entry.authority,
			reason: snapId && deliveredSnaps.has(snapId) ? "delivered" : entry.status,
			entry,
		});
	}

	// Surface nominated group stages that do not already correspond to an individual entry (e.g. combined snaps)
	for (const [groupId, snapId] of stagedPairs) {
		if (deliveredSnaps.has(snapId) || representedStagedGroups.has(groupId)) continue;
		readyToDeliver.push({
			bucket: "ready-to-deliver",
			kind: "staged-group",
			name: `group:${groupId}`,
			groupId,
			snapId,
			status: "staged",
			reason: `nominated stage ${snapId} for group ${groupId}`,
		});
	}

	const items: InboxItem[] = [...needsInput, ...readyToDeliver, ...running, ...settled];
	return {
		uncertainOps,
		warnings: uncertainOps.map((op) => op.message),
		buckets: {
			needsInput,
			readyToDeliver,
			running,
			settled,
		},
		items,
		counts: {
			uncertain: uncertainOps.length,
			needsInput: needsInput.length,
			readyToDeliver: readyToDeliver.length,
			running: running.length,
			settled: settled.length,
			total: items.length,
		},
	};
}

// ---------------------------------------------------------------------------
// Unified Group View Projector
// ---------------------------------------------------------------------------

export type GroupChecksState = "passed" | "failed" | "stale" | "unverified" | "not-run";

export type GroupViewStatus =
	| "uncertain-delivery"
	| "needs-input"
	| "running"
	| "changes-requested"
	| "checks-failed"
	| "ready-to-combine"
	| "ready-to-choose"
	| "ready-to-deliver"
	| "delivered"
	| "failed"
	| "empty";

export type GroupActionKind =
	| "reconcile"
	| "reply"
	| "wait"
	| "diff"
	| "compare"
	| "combine"
	| "check"
	| "check-main"
	| "stage"
	| "deliver"
	| "deliver-and-discard-siblings"
	| "discard"
	| "inspect";

export interface ProjectGroupViewInput {
	groupId: string;
	entries: readonly BatchEntry[];
	snaps?: readonly SnapManifestV1[];
	deliveries?: readonly DeliveryOperationRecord[];
	checkReceipts?: readonly SnapCheckReceipt[];
	stagedSnapId?: SnapId;
	mainIntegration?: VerificationResult;
}

export interface GroupView {
	groupId: string;
	goal?: string;
	summary: string;
	status: GroupViewStatus;
	topology: GroupTopologyKind;
	readySnaps: SnapId[];
	combinedSnap?: SnapManifestV1;
	stagedSnapId?: SnapId;
	uncertainOps: DeliveryOperationRecord[];
	reviewVerdict: GroupReviewVerdict;
	reviewEvidence: ReviewEvidenceSummary;
	checksState: GroupChecksState;
	recommendedAction: GroupActionKind;
	availableActions: GroupActionKind[];
}

function mapMainIntegrationState(result: VerificationResult): GroupChecksState {
	switch (result.state) {
		case "passed":
			return "passed";
		case "failed":
		case "conflicting evidence":
			return "failed";
		case "stale":
			return "stale";
		case "not run":
			return "not-run";
		default:
			return "unverified";
	}
}

export function detectGroupTopology(entries: readonly BatchEntry[], groupId: string): GroupTopologyKind {
	for (const entry of entries) {
		if (!isVisibleEntry(entry) || entry.workId !== groupId) continue;
		if (entry.groupTopology === "race" || entry.candidateGroupId) {
			return "race";
		}
	}
	return "partition";
}

export function projectGroupView(input: ProjectGroupViewInput): GroupView {
	const { groupId, entries, snaps = [], deliveries = [], checkReceipts = [], stagedSnapId, mainIntegration } = input;

	const groupEntries = entries.filter((e) => isVisibleEntry(e) && e.workId === groupId);
	const latestGroupEntries = latestEntriesByAgent(groupEntries);
	const topology = detectGroupTopology(entries, groupId);
	const deliveredSnaps = deliveredSnapIdSet(deliveries);

	// Collect all SnapIds associated with this group
	const groupSnapIds = new Set<SnapId>();
	for (const entry of groupEntries) {
		const id = entrySnapId(entry);
		if (id) groupSnapIds.add(id);
	}
	for (const snap of snaps) {
		if (snap.group === groupId) groupSnapIds.add(snap.snapId);
	}
	if (stagedSnapId && isSnapId(stagedSnapId)) {
		groupSnapIds.add(stagedSnapId);
	}

	const readySnaps = collectGroupReadySnaps(groupEntries, snaps, deliveredSnaps);

	// Locate the latest combined snap covering this group (preferring one covering all readySnaps)
	const combinedCandidates = snaps
		.filter((s) => {
			if (s.provenance.kind !== "combined") return false;
			if (s.group === groupId) return true;
			return s.provenance.inputs.length > 0 && s.provenance.inputs.every((id) => groupSnapIds.has(id));
		})
		.sort((a, b) => b.createdAt - a.createdAt || a.snapId.localeCompare(b.snapId));

	const coveringCombined =
		readySnaps.length >= 2
			? combinedCandidates.find((s) => {
					const prov = s.provenance;
					return prov.kind === "combined" && readySnaps.every((id) => prov.inputs.includes(id));
				})
			: undefined;
	const combinedSnap = coveringCombined ?? combinedCandidates[0];
	if (combinedSnap) groupSnapIds.add(combinedSnap.snapId);

	const uncertainOps = deliveries.filter(
		(op) => (op.phase === "uncertain" || op.phase === "armed") && groupSnapIds.has(op.snapId),
	);

	const activeStagedSnapId = stagedSnapId && isSnapId(stagedSnapId) ? stagedSnapId : undefined;
	const targetSnapId: SnapId | undefined =
		activeStagedSnapId ?? combinedSnap?.snapId ?? (readySnaps.length === 1 ? readySnaps[0] : undefined);

	// Review evidence (preserving adverse changes-requested without masking)
	const reviewEvidence = evaluateReviewEvidence(entries, { snapId: targetSnapId, groupId });
	const reviewVerdict = reviewEvidence.verdict;

	// Checks state
	let checksState: GroupChecksState = "not-run";
	const hasDelivered =
		[...groupSnapIds].some((id) => deliveredSnaps.has(id)) ||
		latestGroupEntries.some((e) => e.details?.worktree?.state === "applied");

	if (mainIntegration && (hasDelivered || readySnaps.length === 0)) {
		checksState = mapMainIntegrationState(mainIntegration);
	} else if (targetSnapId) {
		const matchingReceipts = checkReceipts
			.filter((r) => r.snapId === targetSnapId)
			.sort((a, b) => b.finishedAt - a.finishedAt);
		const latestReceipt = matchingReceipts[0];
		if (latestReceipt) {
			checksState = latestReceipt.passed ? "passed" : "failed";
		} else {
			const writerEntry = latestGroupEntries.find((e) => entrySnapId(e) === targetSnapId);
			const postEdit = writerEntry?.details?.postEditCheck;
			if (postEdit?.results?.length) {
				if (postEdit.results.some((r) => r.exitCode !== undefined && r.exitCode !== 0)) {
					checksState = "failed";
				} else if (
					postEdit.revision &&
					postEdit.results.every((r) => r.exitCode === 0 && r.revision === postEdit.revision)
				) {
					checksState = "passed";
				} else {
					checksState = "unverified";
				}
			}
		}
	} else if (readySnaps.length > 0) {
		const relevantReceipts = checkReceipts.filter((r) => readySnaps.includes(r.snapId));
		if (relevantReceipts.some((r) => !r.passed)) {
			checksState = "failed";
		} else if (readySnaps.every((id) => relevantReceipts.some((r) => r.snapId === id && r.passed))) {
			checksState = "passed";
		}
	} else {
		const postEdits = latestGroupEntries
			.map((e) => e.details?.postEditCheck)
			.filter((p): p is NonNullable<typeof p> => Boolean(p?.results?.length));
		if (
			postEdits.some((p) => (p.results ?? []).some((r) => r.exitCode !== undefined && r.exitCode !== 0) || !p.verified)
		) {
			checksState = "failed";
		} else if (postEdits.length > 0 && postEdits.every((p) => p.verified)) {
			checksState = "passed";
		}
	}

	// Deterministic status evaluation
	const hasBlockedInput = latestGroupEntries.some((e) => e.status === "blocked" || hasSettledAttention(e));
	const hasRunning = latestGroupEntries.some((e) => !isTerminal(e.status));
	const hasFailed = latestGroupEntries.some((e) => e.status === "failed");

	let status: GroupViewStatus;
	if (uncertainOps.length > 0) {
		status = "uncertain-delivery";
	} else if (hasBlockedInput) {
		status = "needs-input";
	} else if (hasRunning) {
		status = "running";
	} else if (reviewVerdict === "changes-requested") {
		status = "changes-requested";
	} else if (checksState === "failed") {
		status = "checks-failed";
	} else if (activeStagedSnapId && !deliveredSnaps.has(activeStagedSnapId)) {
		status = "ready-to-deliver";
	} else if (
		combinedSnap &&
		!deliveredSnaps.has(combinedSnap.snapId) &&
		readySnaps.length >= 2 &&
		topology === "partition"
	) {
		status = "ready-to-deliver";
	} else if (readySnaps.length >= 2) {
		status = topology === "race" ? "ready-to-choose" : "ready-to-combine";
	} else if (readySnaps.length === 1) {
		status = "ready-to-deliver";
	} else if (hasDelivered) {
		status = "delivered";
	} else if (hasFailed) {
		status = "failed";
	} else {
		status = "empty";
	}

	// Deterministic recommendedAction & availableActions
	let recommendedAction: GroupActionKind;
	let availableActions: GroupActionKind[];
	switch (status) {
		case "uncertain-delivery":
			recommendedAction = "reconcile";
			availableActions = ["reconcile", "inspect"];
			break;
		case "needs-input":
			recommendedAction = "reply";
			availableActions = ["reply", "inspect"];
			break;
		case "running":
			recommendedAction = "wait";
			availableActions = ["wait", "inspect"];
			break;
		case "changes-requested":
			recommendedAction = "inspect";
			availableActions = ["inspect", "diff", "discard"];
			break;
		case "checks-failed":
			recommendedAction = "inspect";
			availableActions = ["inspect", "diff", "check", "discard"];
			break;
		case "ready-to-choose":
			recommendedAction = "compare";
			availableActions = ["compare", "diff", "deliver-and-discard-siblings", "deliver", "stage", "discard"];
			break;
		case "ready-to-combine":
			recommendedAction = "combine";
			availableActions = ["combine", "diff", "discard"];
			break;
		case "ready-to-deliver":
			recommendedAction = topology === "race" && readySnaps.length > 1 ? "deliver-and-discard-siblings" : "deliver";
			availableActions =
				topology === "race"
					? ["deliver-and-discard-siblings", "deliver", "diff", "check", "stage", "discard"]
					: ["deliver", "diff", "check", "stage", "discard"];
			break;
		case "delivered":
			recommendedAction = mainIntegration?.state === "passed" ? "inspect" : "check-main";
			availableActions = ["check-main", "inspect"];
			break;
		case "failed":
			recommendedAction = "inspect";
			availableActions = ["inspect", "discard"];
			break;
		case "empty":
			recommendedAction = "inspect";
			availableActions = ["inspect"];
			break;
	}

	const summaryParts = [
		`group ${groupId}`,
		topology,
		status,
		`snaps: ${readySnaps.length}`,
		...(activeStagedSnapId ? [`staged: ${activeStagedSnapId}`] : []),
		...(combinedSnap ? [`combined: ${combinedSnap.snapId}`] : []),
		...(reviewVerdict !== "none" ? [`review: ${reviewVerdict}`] : []),
		...(checksState !== "not-run" ? [`checks: ${checksState}`] : []),
		...(uncertainOps.length > 0 ? [`uncertain ops: ${uncertainOps.length}`] : []),
	];

	const goal = groupEntries.find((e) => e.workGoal)?.workGoal;
	return {
		groupId,
		...(goal ? { goal } : {}),
		summary: summaryParts.join(" · "),
		status,
		topology,
		readySnaps,
		...(combinedSnap ? { combinedSnap } : {}),
		...(activeStagedSnapId ? { stagedSnapId: activeStagedSnapId } : {}),
		uncertainOps,
		reviewVerdict,
		reviewEvidence,
		checksState,
		recommendedAction,
		availableActions,
	};
}

export interface ProjectedWorkGroup {
	key: string;
	groupId: string;
	goal?: string;
	view: GroupView;
	entries: BatchEntry[];
	focus: BatchEntry;
	runningCount: number;
	readyCount: number;
}

export function projectWorkGroups(
	entries: readonly BatchEntry[],
	snaps: readonly SnapManifestV1[] = [],
	deliveries: readonly DeliveryOperationRecord[] = [],
	checkReceipts: readonly SnapCheckReceipt[] = [],
	stagedByGroup?: ReadonlyMap<string, SnapId> | Readonly<Record<string, SnapId | { snapId: SnapId }>>,
): ProjectedWorkGroup[] {
	const byGroup = new Map<string, BatchEntry[]>();
	const standalone: BatchEntry[] = [];
	for (const entry of entries) {
		if (!isVisibleEntry(entry)) continue;
		if (!entry.workId) {
			standalone.push(entry);
			continue;
		}
		const bucket = byGroup.get(entry.workId) ?? [];
		bucket.push(entry);
		byGroup.set(entry.workId, bucket);
	}

	const groups: ProjectedWorkGroup[] = [];
	for (const [groupId, groupEntries] of byGroup) {
		let stagedEntry: SnapId | { snapId: SnapId } | undefined;
		if (stagedByGroup instanceof Map) {
			stagedEntry = stagedByGroup.get(groupId);
		} else if (stagedByGroup && Object.hasOwn(stagedByGroup, groupId)) {
			stagedEntry = (stagedByGroup as Readonly<Record<string, SnapId | { snapId: SnapId }>>)[groupId];
		}
		const stagedSnapId =
			typeof stagedEntry === "string"
				? stagedEntry
				: stagedEntry && typeof stagedEntry === "object"
					? stagedEntry.snapId
					: undefined;
		const view = projectGroupView({
			groupId,
			entries,
			snaps,
			deliveries,
			checkReceipts,
			stagedSnapId,
		});
		const latest = latestEntriesByAgent(groupEntries);
		const focus =
			latest.find((e) => e.status === "blocked" || hasSettledAttention(e)) ??
			latest.find((e) => !isTerminal(e.status)) ??
			latest.find((e) => e.status === "failed" || e.details?.postEditCheck?.verified === false) ??
			latest.at(-1) ??
			groupEntries[groupEntries.length - 1];
		if (!focus) continue;
		const goal = groupEntries.find((e) => e.workGoal)?.workGoal;
		groups.push({
			key: `work:${groupId}`,
			groupId,
			...(goal ? { goal } : {}),
			view,
			entries: latest,
			focus,
			runningCount: latest.filter((e) => !isTerminal(e.status)).length,
			readyCount: view.readySnaps.length,
		});
	}

	for (const entry of latestEntriesByAgent(standalone)) {
		const id = entry.name ?? entry.runId ?? "solo";
		const key = `solo:${entry.agentId ?? entry.runId ?? id}`;
		const view = projectGroupView({
			groupId: id,
			entries: [{ ...entry, workId: id }],
			snaps,
			deliveries,
			checkReceipts,
		});
		groups.push({
			key,
			groupId: id,
			view,
			entries: [entry],
			focus: entry,
			runningCount: isTerminal(entry.status) ? 0 : 1,
			readyCount: view.readySnaps.length,
		});
	}

	const statusRank = (s: GroupViewStatus): number => {
		switch (s) {
			case "uncertain-delivery":
				return 0;
			case "needs-input":
				return 1;
			case "changes-requested":
			case "checks-failed":
				return 2;
			case "running":
				return 3;
			case "ready-to-combine":
			case "ready-to-choose":
			case "ready-to-deliver":
				return 4;
			default:
				return 5;
		}
	};

	return groups.sort(
		(a, b) => statusRank(a.view.status) - statusRank(b.view.status) || a.groupId.localeCompare(b.groupId),
	);
}
