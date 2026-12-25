import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DeliveryEngine,
	type DeliveryOperationRecord,
	type DeliveryPlan,
	type ExecuteDeliveryResult,
	type ReconcileDeliveryResult,
} from "./deliver.ts";
import { type EmacsExecRunner, openDiffInEmacs } from "./emacs.ts";
import { EphemeralWorkspace } from "./ephemeral.ts";
import type { GrantJournal } from "./grant.ts";
import { ignoreNotFound, isPlainRecord, pathExists, readJson, writeJsonAtomic } from "./io.ts";
import { type SnapDiffResult, SnapStore } from "./snap-store.ts";
import {
	type BatchEntry,
	type DeliverOpId,
	entryOutcome,
	entryReview,
	isDeliverOpId,
	isSnapId,
	isTerminal,
	reportTruncated,
	type SnapId,
	type SnapManifestV1,
	sanitizeInline,
	type TargetRef,
	textPrefix,
	uuid,
	type WorktreeConfig,
} from "./types.ts";
import {
	type CheckExecutor,
	declaredCommands,
	describePlan,
	planChecks,
	type VerificationHistory,
	type VerificationPlan,
	type VerificationResult,
	verifyIntegration,
} from "./verification.ts";
import { discardAgentWorkspace } from "./worktree.ts";

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export interface SpaceServiceOptions {
	sessionDir: string;
	ledgerDir?: string;
	worktreeConfig?: WorktreeConfig;
	hotCacheCapacity?: number;
	discardWorktree?: (agentDir: string, options?: { signal?: AbortSignal }) => Promise<void>;
	isHandoffActive?: (runId: string) => Promise<boolean>;
	isExitConfirmed?: (runId: string) => Promise<boolean>;
	parentSessionId?: string;
}

export interface SnapCheckReceipt {
	version: 1;
	snapId: SnapId;
	commands: string[];
	codes: (number | null)[];
	passed: boolean;
	diagnostic?: string;
	stoppedAfterFailure?: true;
	finishedAt: number;
	workId?: string;
}

export interface StagedGroupRecord {
	groupId: string;
	snapId: SnapId;
	stagedAt: number;
	checkPassed?: boolean;
}

interface StagedGroupsFile {
	version: 1;
	groups: Record<string, StagedGroupRecord>;
}

export interface CheckGrantAuth {
	journal: GrantJournal;
	grantId: string;
	knownUsd?: number;
}

export interface SpaceDiffOptions {
	target: TargetRef;
	entries: readonly BatchEntry[];
	paths?: readonly string[];
	step?: boolean;
	openInEmacs?: boolean;
	emacsOptions?: { env?: NodeJS.ProcessEnv; exec?: EmacsExecRunner; signal?: AbortSignal };
	signal?: AbortSignal;
}

export interface SpaceDiffResult extends SnapDiffResult {
	patchPath?: string;
	emacs?: { opened: boolean; mode?: "vcs-diff" | "patch-file"; reason?: string };
}

export interface CheckSnapOptions {
	snapId: SnapId;
	commands: readonly string[];
	originCwd: string;
	executeCheck: CheckExecutor;
	confirm?: (request: { snapId: SnapId; commands: string[]; workId?: string }) => Promise<boolean>;
	grant?: CheckGrantAuth;
	workId?: string;
	signal?: AbortSignal;
}

export interface CheckSnapResult {
	receipt: SnapCheckReceipt;
	runId: string;
	checkoutDir: string;
}

export interface SpaceCombineOptions {
	targets: TargetRef | readonly TargetRef[];
	entries: readonly BatchEntry[];
	groupId?: string;
	runChecks?: boolean | readonly string[];
	originCwd?: string;
	executeCheck?: CheckExecutor;
	confirm?: (request: { snapId: SnapId; commands: string[]; workId?: string }) => Promise<boolean>;
	grant?: CheckGrantAuth;
	signal?: AbortSignal;
}

export type SpaceCombineResult =
	| {
			ok: true;
			snapId: SnapId;
			manifest: SnapManifestV1;
			existing: boolean;
			inputs: SnapId[];
			groupId?: string;
			checksPassed?: boolean;
			checkReceipt?: SnapCheckReceipt;
	  }
	| {
			ok: false;
			conflicts: string[];
			inputs: SnapId[];
			groupId?: string;
	  };

export interface SpaceStageOptions {
	target: TargetRef;
	entries: readonly BatchEntry[];
	groupId?: string;
}

export interface SpaceDeliverOptions {
	target: TargetRef;
	entries: readonly BatchEntry[];
	mode?: "merge" | "exact";
	paths?: readonly string[];
	hunks?: readonly number[];
	requireReview?: boolean;
	discardSiblings?: boolean;
	confirm: (plan: DeliveryPlan) => Promise<boolean>;
	signal?: AbortSignal;
	onArmed?: (opId: DeliverOpId, plan: DeliveryPlan) => Promise<void> | void;
}

export interface DiscardedSiblingRecord {
	agentId: string;
	runId?: string;
	snapId?: SnapId;
	worktreeRemoved: boolean;
}

export interface SpaceDeliverResult extends ExecuteDeliveryResult {
	snapId: SnapId;
	discardedSiblings: DiscardedSiblingRecord[];
}

export interface SpaceCheckMainOptions {
	groupId: string | undefined;
	entries: readonly BatchEntry[];
	cwd: string;
	paths?: string[];
	delivery?: { id: string; ref: string; runIds: string[]; covered: string[] };
	executeCheck?: CheckExecutor;
	history?: () => VerificationHistory;
	confirm?: (plan: VerificationPlan, description: string) => Promise<boolean>;
	stopOnFailure?: boolean;
	signal?: AbortSignal;
}

export interface SpaceExportOptions {
	target: TargetRef;
	entries: readonly BatchEntry[];
	destDir?: string;
	side?: "base" | "result";
	signal?: AbortSignal;
}

export interface SpaceDiscardOptions {
	target: TargetRef;
	entries: readonly BatchEntry[];
	agentDir?: string;
	signal?: AbortSignal;
}

export interface SpaceDiscardResult {
	discarded: boolean;
	snapId?: SnapId;
	agentId?: string;
	groupId?: string;
	worktreeRemoved: boolean;
	unstaged: boolean;
}

export interface SpaceStatusOptions {
	originRoot?: string;
	phase?: DeliveryOperationRecord["phase"] | readonly DeliveryOperationRecord["phase"][];
	groupId?: string;
}

export interface SpaceStatusResult {
	snaps: SnapManifestV1[];
	deliveries: DeliveryOperationRecord[];
	uncertainOps: DeliveryOperationRecord[];
	stagedGroups: Record<string, StagedGroupRecord>;
	checkReceipts: SnapCheckReceipt[];
	hotWorktrees: ReturnType<SnapStore["hotCache"]["list"]>;
}

export interface SpaceReconcileOptions {
	opId: DeliverOpId;
	acceptCurrent: boolean;
	note?: string;
}

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

const STAGED_GROUPS_FILENAME = "staged-groups.json";
const SNAP_CHECKS_DIRNAME = "snap-checks";
let diffWriteSeq = 0;

function snapHex(snapId: SnapId): string {
	return snapId.slice(2);
}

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

function latestEntriesByAgent(entries: readonly BatchEntry[]): BatchEntry[] {
	const latestIndexByAgent = new Map<string, number>();
	for (let i = 0; i < entries.length; i++) {
		const agentId = entries[i]?.agentId;
		if (agentId) latestIndexByAgent.set(agentId, i);
	}
	const out: BatchEntry[] = [];
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		if (!entry) continue;
		if (!entry.agentId || latestIndexByAgent.get(entry.agentId) === i) {
			out.push(entry);
		}
	}
	return out;
}

function extractCheckDiagnostic(output: string): string | undefined {
	const lines = output.slice(0, 8192).split(/\r?\n/);
	let fallback: string | undefined;
	for (const raw of lines) {
		const line = sanitizeInline(raw).trim();
		if (!line) continue;
		if (
			/authorization|bearer|password|passwd|api[-_ ]?key|secret|token|credential|cookie|private key|:\/\/|[\w-]{32,}|[\p{Cf}\p{Zl}\p{Zp}]/iu.test(
				line,
			)
		) {
			continue;
		}
		if (/\b(?:\w*error\b(?:\s+\[[^\]]+\])?\s*:|expected\b|missing\b|failed\b|mismatch\b)|失败|错误|缺少/i.test(line)) {
			return textPrefix(line, 320, 1);
		}
		if (!fallback) fallback = textPrefix(line, 320, 1);
	}
	return fallback;
}

async function writeTextAtomic(filePath: string, text: string, mode = 0o600): Promise<void> {
	const tempPath = `${filePath}.${process.pid}.${++diffWriteSeq}.tmp`;
	await writeFile(tempPath, text, { encoding: "utf8", mode });
	await rename(tempPath, filePath);
}

function isRaceGroup(entries: readonly BatchEntry[], groupId: string): boolean {
	for (const entry of entries) {
		if (!isVisibleEntry(entry) || entry.workId !== groupId) continue;
		if (entry.groupTopology === "race" || entry.candidateGroupId) return true;
	}
	return false;
}

function reviewTargetsSnap(entry: BatchEntry, snapId: SnapId): boolean {
	if (entry.reviewProof?.ref === snapId) return true;
	if (entry.base === snapId) return true;
	if (entry.details?.handback?.review?.reviewedRevision === snapId) return true;
	if (entry.details?.reviewRevision === snapId) return true;
	if (entry.mountedSnaps?.includes(snapId)) return true;
	return false;
}

function isSingleSnapBoundPass(entry: BatchEntry, snapId: SnapId): boolean {
	if (entry.mountedSnaps && (entry.mountedSnaps.length !== 1 || entry.mountedSnaps[0] !== snapId)) {
		return false;
	}
	if (entry.base && entry.base !== snapId) {
		return false;
	}
	const proof = entry.reviewProof;
	if (!proof) return false;
	if (proof.ref !== snapId) return false;
	if (entry.runId && proof.runId !== entry.runId) return false;
	if (!proof.revision || proof.revision !== entry.details?.reviewRevision) return false;
	if (!proof.indexRevision) return false;
	return entryReview(entry)?.verdict === "pass";
}

function assertIndependentPassingReview(entries: readonly BatchEntry[], snapId: SnapId): void {
	const visible = entries.filter(isVisibleEntry);
	const writerAgentIds = new Set<string>();
	for (const entry of visible) {
		if (entry.agentId && isWriteEntry(entry)) writerAgentIds.add(entry.agentId);
	}

	const reviews = visible.filter((e) => isReviewEntry(e) && reviewTargetsSnap(e, snapId));
	let hasIndependentPass = false;

	for (const entry of reviews) {
		if (entry.status !== "completed" || reportTruncated(entry.details)) continue;
		const review = entry.details?.handback?.review;
		if (!review) continue;
		const hasBlocking = Boolean(review.findings?.some((f) => f.blocking));
		if (review.verdict === "changes-requested" || hasBlocking) {
			throw new Error(
				`Delivery blocked: snapshot ${snapId} has an unresolved changes-requested review (run ${entry.runId ?? entry.name ?? "review"}).`,
			);
		}
		if (review.verdict === "pass") {
			const isReadOnly =
				(entry.authority === "read" ||
					(entry.authority === undefined && (entry.scope?.access === "read" || entry.purpose === "review"))) &&
				!entry.details?.postEditCheck?.edited;
			const isIndependent =
				isReadOnly &&
				!entry.forkedFrom &&
				!entry.handoff &&
				(!entry.agentId || !writerAgentIds.has(entry.agentId)) &&
				entryOutcome(entry) === "done" &&
				!review.missingEvidence &&
				(!review.reviewedRevision || review.reviewedRevision === snapId) &&
				isSingleSnapBoundPass(entry, snapId);
			if (isIndependent) hasIndependentPass = true;
		}
	}

	if (!hasIndependentPass) {
		throw new Error(`Delivery blocked: snapshot ${snapId} requires an independent passing review before delivery.`);
	}
}

function isValidCheckReceipt(value: unknown): value is SnapCheckReceipt {
	if (!isPlainRecord(value)) return false;
	if (!isSnapId(value.snapId)) return false;
	if (!Array.isArray(value.commands) || !value.commands.every((c) => typeof c === "string")) return false;
	if (
		!Array.isArray(value.codes) ||
		!value.codes.every((c) => c === null || (typeof c === "number" && Number.isSafeInteger(c)))
	) {
		return false;
	}
	if (typeof value.passed !== "boolean") return false;
	if (typeof value.finishedAt !== "number" || !Number.isFinite(value.finishedAt)) return false;
	return true;
}

// ---------------------------------------------------------------------------
// SpaceService
// ---------------------------------------------------------------------------

export class SpaceService {
	readonly sessionDir: string;
	readonly ledgerDir: string;
	readonly worktreeConfig?: WorktreeConfig;
	readonly parentSessionId?: string;
	readonly snapStore: SnapStore;
	readonly deliveryEngine: DeliveryEngine;
	readonly ephemeral: EphemeralWorkspace;
	private readonly discardWorktreeFn: (agentDir: string, options?: { signal?: AbortSignal }) => Promise<void>;
	private readonly isHandoffActiveFn?: (runId: string) => Promise<boolean>;
	private readonly isExitConfirmedFn?: (runId: string) => Promise<boolean>;

	constructor(options: SpaceServiceOptions) {
		this.sessionDir = options.sessionDir;
		this.worktreeConfig = options.worktreeConfig;
		this.parentSessionId = options.parentSessionId;
		this.discardWorktreeFn = options.discardWorktree ?? discardAgentWorkspace;
		this.isHandoffActiveFn = options.isHandoffActive;
		this.isExitConfirmedFn = options.isExitConfirmed;
		this.snapStore = new SnapStore(options.sessionDir, {
			capacity: options.hotCacheCapacity,
			discard: this.discardWorktreeFn,
		});
		this.deliveryEngine = new DeliveryEngine(options.sessionDir, options.ledgerDir);
		this.ledgerDir = this.deliveryEngine.ledgerDir;
		this.ephemeral = new EphemeralWorkspace(options.sessionDir);
	}

	// -------------------------------------------------------------------------
	// Persistence: staged-groups.json & snap-checks/<hex>.json
	// -------------------------------------------------------------------------

	private stagedGroupsPath(): string {
		return join(this.sessionDir, STAGED_GROUPS_FILENAME);
	}

	private snapCheckPath(snapId: SnapId): string {
		return join(this.sessionDir, SNAP_CHECKS_DIRNAME, `${snapHex(snapId)}.json`);
	}

	async readStagedGroups(): Promise<Record<string, StagedGroupRecord>> {
		const raw = await readJson<unknown>(this.stagedGroupsPath());
		if (!isPlainRecord(raw) || raw.version !== 1 || !isPlainRecord(raw.groups)) return {};
		const out: Record<string, StagedGroupRecord> = {};
		for (const [groupId, value] of Object.entries(raw.groups)) {
			if (
				isPlainRecord(value) &&
				typeof value.groupId === "string" &&
				isSnapId(value.snapId) &&
				typeof value.stagedAt === "number"
			) {
				out[groupId] = {
					groupId: value.groupId,
					snapId: value.snapId,
					stagedAt: value.stagedAt,
					...(typeof value.checkPassed === "boolean" ? { checkPassed: value.checkPassed } : {}),
				};
			}
		}
		return out;
	}

	async getStagedSnapId(groupId: string): Promise<SnapId | undefined> {
		const groups = await this.readStagedGroups();
		return groups[groupId]?.snapId;
	}

	async clearStagedGroup(groupId: string): Promise<boolean> {
		const groups = await this.readStagedGroups();
		if (!Object.hasOwn(groups, groupId)) return false;
		delete groups[groupId];
		const payload: StagedGroupsFile = { version: 1, groups };
		await mkdir(this.sessionDir, { recursive: true, mode: 0o700 });
		await writeJsonAtomic(this.stagedGroupsPath(), payload);
		return true;
	}

	async readCheckReceipt(snapId: SnapId): Promise<SnapCheckReceipt | undefined> {
		if (!isSnapId(snapId)) return undefined;
		const raw = await readJson<unknown>(this.snapCheckPath(snapId));
		return isValidCheckReceipt(raw) ? raw : undefined;
	}

	async listCheckReceipts(): Promise<SnapCheckReceipt[]> {
		const dir = join(this.sessionDir, SNAP_CHECKS_DIRNAME);
		const files = await ignoreNotFound(readdir(dir), []);
		const receipts: SnapCheckReceipt[] = [];
		for (const file of files) {
			if (!file.endsWith(".json")) continue;
			const raw = await readJson<unknown>(join(dir, file));
			if (isValidCheckReceipt(raw)) receipts.push(raw);
		}
		receipts.sort((a, b) => b.finishedAt - a.finishedAt || a.snapId.localeCompare(b.snapId));
		return receipts;
	}

	// -------------------------------------------------------------------------
	// Internal Target Resolution (aligned with projection.ts rules)
	// -------------------------------------------------------------------------

	private async collectGroupReadyEntries(
		groupId: string,
		entries: readonly BatchEntry[],
	): Promise<Array<{ entry: BatchEntry; snapId: SnapId }>> {
		const deliveries = await this.deliveryEngine.list({ phase: "applied" });
		const delivered = new Set(deliveries.map((d) => d.snapId));
		const groupEntries = entries.filter((e) => isVisibleEntry(e) && e.workId === groupId);
		const ready: Array<{ entry: BatchEntry; snapId: SnapId }> = [];
		const seen = new Set<SnapId>();
		for (const entry of latestEntriesByAgent(groupEntries)) {
			if (!isWriteEntry(entry) || entry.status !== "completed") continue;
			const wtState = entry.details?.worktree?.state;
			if (wtState === "discarded" || wtState === "applied" || wtState === "empty") continue;
			const snapId = entrySnapId(entry);
			if (!snapId || seen.has(snapId) || delivered.has(snapId)) continue;
			const manifest = await this.snapStore.read(snapId);
			if (manifest?.empty) continue;
			seen.add(snapId);
			ready.push({ entry, snapId });
		}
		return ready;
	}

	private async resolveSnapTarget(
		target: TargetRef,
		entries: readonly BatchEntry[],
	): Promise<{ snapId: SnapId; entry?: BatchEntry; groupId?: string }> {
		const raw = target.trim();
		if (!raw) throw new Error("Target reference is required.");

		const visible = entries.filter(isVisibleEntry);
		const stagedGroups = await this.readStagedGroups();
		const visibleGroups = new Set<string>();
		for (const entry of visible) {
			if (entry.workId) visibleGroups.add(entry.workId);
		}
		for (const groupId of Object.keys(stagedGroups)) {
			visibleGroups.add(groupId);
		}

		// Explicit SnapId
		if (raw.startsWith("s:")) {
			if (!isSnapId(raw)) throw new Error(`Invalid SnapId format: "${raw}".`);
			const entry = visible.findLast((e) => entrySnapId(e) === raw);
			return { snapId: raw, entry, groupId: entry?.workId };
		}

		// Explicit DeliverOpId
		if (raw.startsWith("op:")) {
			if (!isDeliverOpId(raw)) throw new Error(`Invalid DeliverOpId format: "${raw}".`);
			const ops = await this.deliveryEngine.list();
			const op = ops.find((item) => item.opId === raw);
			if (!op) throw new Error(`Delivery operation "${raw}" not found.`);
			const entry = visible.findLast((e) => entrySnapId(e) === op.snapId);
			return { snapId: op.snapId, entry, groupId: entry?.workId };
		}

		// Explicit run:<id>
		if (raw.startsWith("run:")) {
			const id = raw.slice("run:".length).trim();
			const entry = visible.findLast((e) => e.runId === id || e.details?.runId === id);
			if (!entry) throw new Error(`No visible run matches "${id}".`);
			const snapId = entrySnapId(entry);
			if (!snapId) throw new Error(`Run "${id}" has no associated SnapId.`);
			return { snapId, entry, groupId: entry.workId };
		}

		// Explicit agent:<name-or-id>
		if (raw.startsWith("agent:")) {
			const token = raw.slice("agent:".length).trim();
			const byAgentId = visible.filter((e) => e.agentId === token);
			const matches =
				byAgentId.length > 0 ? byAgentId : visible.filter((e) => e.name === token || e.requestedName === token);
			const latest = matches.at(-1);
			if (!latest) throw new Error(`No visible agent matches "${token}".`);
			const snapId = entrySnapId(latest);
			if (!snapId) throw new Error(`Agent "${token}" has no associated SnapId.`);
			return { snapId, entry: latest, groupId: latest.workId };
		}

		// Explicit group:<id>
		if (raw.startsWith("group:")) {
			const groupId = raw.slice("group:".length).trim();
			return this.resolveGroupToSingleSnap(groupId, visible, stagedGroups);
		}

		// Bare UUID -> runId or agentId
		if (uuid.test(raw)) {
			const byRun = visible.findLast((e) => e.runId === raw || e.details?.runId === raw);
			const matched = byRun ?? visible.findLast((e) => e.agentId === raw);
			if (!matched) throw new Error(`No visible run or agent matches UUID "${raw}".`);
			const snapId = entrySnapId(matched);
			if (!snapId) throw new Error(`Target "${raw}" has no associated SnapId.`);
			return { snapId, entry: matched, groupId: matched.workId };
		}

		// Bare string with fail-closed agent/group collision check
		const exactRun = visible.findLast((e) => e.runId === raw || e.details?.runId === raw);
		const byAgentId = visible.filter((e) => e.agentId === raw);
		const agentMatches =
			byAgentId.length > 0 ? byAgentId : visible.filter((e) => e.name === raw || e.requestedName === raw);
		const hasGroupMatch = visibleGroups.has(raw);

		if (agentMatches.length > 0 && hasGroupMatch) {
			throw new Error(
				`Ambiguous target "${raw}": matches both a visible agent and a work group. Disambiguate with "agent:${raw}" or "group:${raw}".`,
			);
		}

		if (exactRun) {
			const snapId = entrySnapId(exactRun);
			if (!snapId) throw new Error(`Run "${raw}" has no associated SnapId.`);
			return { snapId, entry: exactRun, groupId: exactRun.workId };
		}

		const latestAgent = agentMatches.at(-1);
		if (latestAgent) {
			const snapId = entrySnapId(latestAgent);
			if (!snapId) throw new Error(`Agent "${raw}" has no associated SnapId.`);
			return { snapId, entry: latestAgent, groupId: latestAgent.workId };
		}

		if (hasGroupMatch) {
			return this.resolveGroupToSingleSnap(raw, visible, stagedGroups);
		}

		throw new Error(`No visible snapshot, run, agent, or group matches "${raw}".`);
	}

	private async resolveGroupToSingleSnap(
		groupId: string,
		visibleEntries: readonly BatchEntry[],
		stagedGroups: Record<string, StagedGroupRecord>,
	): Promise<{ snapId: SnapId; entry?: BatchEntry; groupId: string }> {
		const staged = stagedGroups[groupId];
		if (staged) {
			const entry = visibleEntries.findLast((e) => entrySnapId(e) === staged.snapId);
			return { snapId: staged.snapId, entry, groupId };
		}
		const ready = await this.collectGroupReadyEntries(groupId, visibleEntries);
		if (ready.length > 1) {
			throw new Error(
				`Group "${groupId}" has ${ready.length} uncombined snapshots (${ready.map((r) => r.snapId).join(", ")}). Combine or stage them first, or specify an explicit SnapId.`,
			);
		}
		if (ready.length === 1 && ready[0]) {
			return { snapId: ready[0].snapId, entry: ready[0].entry, groupId };
		}
		throw new Error(`Group "${groupId}" has no ready snapshot.`);
	}

	private resolveGroupTarget(target: TargetRef, entries: readonly BatchEntry[]): string | undefined {
		const raw = target.trim();
		if (!raw) return undefined;
		const visible = entries.filter(isVisibleEntry);
		const visibleGroups = new Set<string>();
		for (const entry of visible) {
			if (entry.workId) visibleGroups.add(entry.workId);
		}

		if (raw.startsWith("group:")) {
			const groupId = raw.slice("group:".length).trim();
			if (!groupId || !visibleGroups.has(groupId)) {
				throw new Error(`No visible work group matches "${groupId}".`);
			}
			return groupId;
		}
		if (raw.startsWith("s:") || raw.startsWith("op:") || raw.startsWith("d:") || raw.startsWith("run:")) {
			return undefined;
		}
		if (raw.startsWith("agent:")) {
			const token = raw.slice("agent:".length).trim();
			const matches = visible.filter((e) => e.agentId === token || e.name === token || e.requestedName === token);
			const groupIds = new Set(matches.map((m) => m.workId).filter((w): w is string => Boolean(w)));
			if (groupIds.size === 1) return [...groupIds][0];
			return undefined;
		}
		if (visibleGroups.has(raw)) return raw;

		// Bare agent name -> unique groupId
		const agentMatches = visible.filter((e) => e.agentId === raw || e.name === raw || e.requestedName === raw);
		const groupIds = new Set(agentMatches.map((m) => m.workId).filter((w): w is string => Boolean(w)));
		if (groupIds.size === 1) return [...groupIds][0];
		return undefined;
	}

	// -------------------------------------------------------------------------
	// 1. diff (+ cached .diff patch for Emacs even after K=2 eviction)
	// -------------------------------------------------------------------------

	async diff(options: SpaceDiffOptions): Promise<SpaceDiffResult> {
		const { target, entries, paths, step, openInEmacs, emacsOptions, signal } = options;
		const resolved = await this.resolveSnapTarget(target, entries);
		const diffResult = await this.snapStore.diff(resolved.snapId, { paths, step, signal });

		if (!openInEmacs) {
			return diffResult;
		}

		const snapsDir = join(this.sessionDir, "snaps");
		await mkdir(snapsDir, { recursive: true, mode: 0o700 });
		const patchPath = join(snapsDir, `${snapHex(resolved.snapId)}.diff`);
		await writeTextAtomic(patchPath, diffResult.diff, 0o600);

		const emacs = await openDiffInEmacs(
			{ patchPath },
			{
				...emacsOptions,
				signal: emacsOptions?.signal ?? signal,
			},
		);

		return {
			...diffResult,
			patchPath,
			emacs,
		};
	}

	// -------------------------------------------------------------------------
	// 2. checkSnap (isolated EphemeralWorkspace check runner + durable receipt)
	// -------------------------------------------------------------------------

	async checkSnap(options: CheckSnapOptions): Promise<CheckSnapResult> {
		const { snapId, commands, originCwd, executeCheck, confirm, grant, workId, signal } = options;
		if (!isSnapId(snapId)) {
			throw new Error(`Invalid SnapId: "${snapId}".`);
		}
		const distinctCommands = declaredCommands([{ checks: [...commands] }]);
		if (distinctCommands.length === 0) {
			throw new Error("Specify 1 to 32 distinct check commands.");
		}

		const manifest = await this.snapStore.read(snapId);
		if (!manifest) {
			throw new Error(`Snapshot ${snapId} not found.`);
		}

		// Authorize via GrantJournal allowance or interactive confirm
		if (grant) {
			const authorizedByGrant = grant.journal.consumeCheck(grant.grantId, distinctCommands, grant.knownUsd ?? 0);
			if (!authorizedByGrant) {
				if (confirm) {
					const approved = await confirm({ snapId, commands: distinctCommands, workId });
					if (!approved) throw new Error("Check execution declined.");
				} else {
					throw new Error("Active grant does not allow these check commands or check allowance is exhausted.");
				}
			}
		} else if (confirm) {
			const approved = await confirm({ snapId, commands: distinctCommands, workId });
			if (!approved) throw new Error("Check execution declined.");
		}

		const effectiveSignal = signal ?? new AbortController().signal;
		const runId = `snap-check-${snapHex(snapId).slice(0, 12)}-${Date.now()}-${randomBytes(4).toString("hex")}`;

		const ephemeralRecord = await this.ephemeral.create({
			runId,
			originCwd,
			snapId,
			worktreeConfig: this.worktreeConfig,
			signal: effectiveSignal,
		});

		try {
			const codes: (number | null)[] = distinctCommands.map(() => null);
			let diagnostic: string | undefined;
			let stoppedAfterFailure: true | undefined;

			for (let i = 0; i < distinctCommands.length; i++) {
				effectiveSignal.throwIfAborted();
				const cmd = distinctCommands[i];
				if (!cmd) continue;
				const result = await executeCheck(cmd, ephemeralRecord.workerCwd, effectiveSignal);
				const code = result.killed ? null : result.code;
				codes[i] = code;
				if (code !== 0) {
					diagnostic = extractCheckDiagnostic(result.stderr || result.stdout);
					if (i + 1 < distinctCommands.length) {
						stoppedAfterFailure = true;
					}
					break;
				}
			}

			const passed = codes.length === distinctCommands.length && codes.every((c) => c === 0);
			const receipt: SnapCheckReceipt = {
				version: 1,
				snapId,
				commands: distinctCommands,
				codes,
				passed,
				...(diagnostic ? { diagnostic } : {}),
				...(stoppedAfterFailure ? { stoppedAfterFailure } : {}),
				finishedAt: Date.now(),
				...(workId ? { workId } : manifest.group ? { workId: manifest.group } : {}),
			};

			const checksDir = join(this.sessionDir, SNAP_CHECKS_DIRNAME);
			await mkdir(checksDir, { recursive: true, mode: 0o700 });
			await writeJsonAtomic(this.snapCheckPath(snapId), receipt);

			return {
				receipt,
				runId,
				checkoutDir: ephemeralRecord.checkoutDir,
			};
		} finally {
			await this.ephemeral.cleanup(runId, { signal: undefined }).catch(() => {});
		}
	}

	// -------------------------------------------------------------------------
	// 3. combine (pure tree algebra + race refusal + optional isolated runChecks)
	// -------------------------------------------------------------------------

	async combine(options: SpaceCombineOptions): Promise<SpaceCombineResult> {
		const { targets, entries, groupId, runChecks, originCwd, executeCheck, confirm, grant, signal } = options;
		const targetList = Array.isArray(targets) ? [...targets] : [targets];
		if (targetList.length === 0) {
			throw new Error("combine requires a group target or 2 to 16 snapshot targets.");
		}

		let snapIds: SnapId[] = [];
		let contributingEntries: BatchEntry[] = [];
		let effectiveGroupId = groupId;

		if (targetList.length === 1 && targetList[0] !== undefined) {
			const resolvedGroup = this.resolveGroupTarget(targetList[0], entries);
			if (!resolvedGroup) {
				throw new Error("combine requires a group target with 2..16 ready snapshots, or 2..16 explicit targets.");
			}
			// Fail-closed guard: NEVER auto-combine competing race branches!
			if (isRaceGroup(entries, resolvedGroup)) {
				throw new Error(
					`Group ${resolvedGroup} is a competing race; pick a winning SnapId or pass explicit SnapIds instead of auto-combining competitors.`,
				);
			}
			effectiveGroupId = effectiveGroupId ?? resolvedGroup;
			const ready = await this.collectGroupReadyEntries(resolvedGroup, entries);
			if (ready.length < 2 || ready.length > 16) {
				throw new Error(
					`Group "${resolvedGroup}" has ${ready.length} ready snapshot(s); combine requires 2 to 16 snapshots.`,
				);
			}
			snapIds = ready.map((r) => r.snapId);
			contributingEntries = ready.map((r) => r.entry);
		} else {
			if (targetList.length < 2 || targetList.length > 16) {
				throw new Error(`combine requires 2 to 16 snapshot targets (received ${targetList.length}).`);
			}
			for (const ref of targetList) {
				const resolved = await this.resolveSnapTarget(ref, entries);
				snapIds.push(resolved.snapId);
				if (resolved.entry) contributingEntries.push(resolved.entry);
				if (!effectiveGroupId && resolved.groupId) effectiveGroupId = resolved.groupId;
			}
		}

		const combineRes = await this.snapStore.combine({
			snapIds,
			parentSessionId: this.parentSessionId,
			group: effectiveGroupId,
			signal,
		});

		if (!combineRes.ok) {
			return {
				ok: false,
				conflicts: combineRes.conflicts,
				inputs: snapIds,
				...(effectiveGroupId ? { groupId: effectiveGroupId } : {}),
			};
		}

		let checkReceipt: SnapCheckReceipt | undefined;
		if (runChecks) {
			const commands = Array.isArray(runChecks)
				? declaredCommands([{ checks: [...runChecks] }])
				: declaredCommands(contributingEntries);
			if (commands.length > 0) {
				if (!executeCheck) {
					throw new Error("executeCheck is required when runChecks executes verification commands.");
				}
				const checkRes = await this.checkSnap({
					snapId: combineRes.manifest.snapId,
					commands,
					originCwd: originCwd ?? combineRes.manifest.originRoot,
					executeCheck,
					confirm,
					grant,
					workId: effectiveGroupId,
					signal,
				});
				checkReceipt = checkRes.receipt;
			}
		}

		return {
			ok: true,
			snapId: combineRes.manifest.snapId,
			manifest: combineRes.manifest,
			existing: combineRes.existing,
			inputs: snapIds,
			...(effectiveGroupId ? { groupId: effectiveGroupId } : {}),
			...(checkReceipt ? { checksPassed: checkReceipt.passed, checkReceipt } : {}),
		};
	}

	// -------------------------------------------------------------------------
	// 4. stage (non-blocking group nomination persisted to staged-groups.json)
	// -------------------------------------------------------------------------

	async stage(options: SpaceStageOptions): Promise<StagedGroupRecord> {
		const { target, entries, groupId } = options;
		const resolved = await this.resolveSnapTarget(target, entries);
		const manifest = await this.snapStore.read(resolved.snapId);
		if (!manifest) {
			throw new Error(`Snapshot ${resolved.snapId} not found.`);
		}
		const effectiveGroupId = groupId ?? resolved.groupId ?? manifest.group;
		if (!effectiveGroupId) {
			throw new Error(`Cannot stage snapshot ${resolved.snapId} without a groupId.`);
		}

		const existingCheck = await this.readCheckReceipt(resolved.snapId);
		if (existingCheck && existingCheck.passed === false) {
			throw new Error(
				`Cannot stage snapshot ${resolved.snapId}: isolated checks failed${existingCheck.diagnostic ? ` (${existingCheck.diagnostic})` : ""}.`,
			);
		}
		let checkPassed: boolean | undefined = existingCheck?.passed;
		if (checkPassed === undefined) {
			const groupWriters = entries.filter(
				(e) =>
					isVisibleEntry(e) &&
					isWriteEntry(e) &&
					(e.workId === effectiveGroupId || (e.snapId ?? e.details?.snapId) === resolved.snapId),
			);
			const hasDeclaredChecks = groupWriters.some((e) => Boolean(e.checks?.length));
			if (hasDeclaredChecks) {
				const matchingSingleWriter =
					manifest.provenance.kind === "run"
						? groupWriters.find((e) => (e.snapId ?? e.details?.snapId) === resolved.snapId)
						: undefined;
				if (matchingSingleWriter?.details?.postEditCheck?.verified === true) {
					checkPassed = true;
				} else {
					throw new Error(
						`Cannot stage snapshot ${resolved.snapId}: declared checks have not been verified yet (run herald_space check or combine with runChecks: true first).`,
					);
				}
			}
		}
		const groups = await this.readStagedGroups();
		const record: StagedGroupRecord = {
			groupId: effectiveGroupId,
			snapId: resolved.snapId,
			stagedAt: Date.now(),
			...(checkPassed !== undefined ? { checkPassed } : {}),
		};
		groups[effectiveGroupId] = record;

		const payload: StagedGroupsFile = { version: 1, groups };
		await mkdir(this.sessionDir, { recursive: true, mode: 0o700 });
		await writeJsonAtomic(this.stagedGroupsPath(), payload);
		return record;
	}

	// -------------------------------------------------------------------------
	// 5. deliver (review gate + DeliveryEngine + optional discardSiblings)
	// -------------------------------------------------------------------------

	async deliver(options: SpaceDeliverOptions): Promise<SpaceDeliverResult> {
		const { target, entries, mode, paths, hunks, requireReview, discardSiblings, confirm, signal, onArmed } = options;
		const resolved = await this.resolveSnapTarget(target, entries);
		const snapId = resolved.snapId;

		if (requireReview) {
			assertIndependentPassingReview(entries, snapId);
		}

		const result = await this.deliveryEngine.execute({
			snapId,
			mode,
			paths,
			hunks,
			confirm,
			signal,
			onArmed,
		});

		const discardedSiblings: DiscardedSiblingRecord[] = [];
		if (result.ok && result.phase === "applied") {
			// Clear staged nomination if it pointed to this delivered SnapId
			const staged = await this.readStagedGroups();
			for (const [gid, rec] of Object.entries(staged)) {
				if (rec.snapId === snapId) {
					await this.clearStagedGroup(gid);
				}
			}

			if (discardSiblings) {
				const manifest = await this.snapStore.read(snapId);
				const winnerEntry = resolved.entry ?? entries.findLast((e) => isVisibleEntry(e) && entrySnapId(e) === snapId);
				const winnerAgentId =
					winnerEntry?.agentId ?? (manifest?.provenance.kind === "run" ? manifest.provenance.agentId : undefined);
				const winnerCandidateGroup = winnerEntry?.candidateGroupId;
				const winnerGroupId = resolved.groupId ?? winnerEntry?.workId ?? manifest?.group;

				const excludedSnaps = new Set<SnapId>([snapId]);
				if (manifest?.provenance.kind === "combined") {
					for (const inputId of manifest.provenance.inputs) excludedSnaps.add(inputId);
				}

				const seenAgents = new Set<string>();
				for (const entry of latestEntriesByAgent(entries.filter(isVisibleEntry))) {
					if (!isWriteEntry(entry)) continue;
					if (!entry.agentId || entry.agentId === winnerAgentId || seenAgents.has(entry.agentId)) continue;
					const siblingSnap = entrySnapId(entry);
					if (siblingSnap && excludedSnaps.has(siblingSnap)) continue;

					const isSibling = winnerCandidateGroup
						? entry.candidateGroupId === winnerCandidateGroup
						: Boolean(winnerGroupId && entry.workId === winnerGroupId && !entry.candidateGroupId);
					if (!isSibling) continue;

					const protectedReason = await this.discardProtectionReason(entry, entry.agentId);
					if (protectedReason) continue;

					seenAgents.add(entry.agentId);
					const hot = this.snapStore.hotCache.get(entry.agentId);
					let worktreeRemoved = false;

					if (hot) {
						await this.discardWorktreeFn(hot.agentDir, { signal }).catch(() => {});
						this.snapStore.hotCache.remove(entry.agentId);
						worktreeRemoved = true;
					} else {
						const defaultAgentDir = join(this.sessionDir, "agents", entry.agentId);
						if (await pathExists(defaultAgentDir, { directory: true })) {
							await this.discardWorktreeFn(defaultAgentDir, { signal }).catch(() => {});
							worktreeRemoved = true;
						}
					}

					discardedSiblings.push({
						agentId: entry.agentId,
						runId: entry.runId,
						snapId: siblingSnap,
						worktreeRemoved,
					});
				}
			}
		}

		return {
			...result,
			snapId,
			discardedSiblings,
		};
	}

	// -------------------------------------------------------------------------
	// 6. checkMain, export, discard, status, reconcile
	// -------------------------------------------------------------------------

	async checkMain(options: SpaceCheckMainOptions): Promise<{ plan: VerificationPlan; result: VerificationResult }> {
		const { groupId, entries, cwd, paths, delivery, executeCheck, history, confirm, stopOnFailure, signal } = options;
		const plan = planChecks([...entries], cwd, groupId, paths, delivery);
		if (executeCheck && confirm) {
			const approved = await confirm(plan, describePlan(plan));
			if (!approved) throw new Error("Integration verification declined.");
		}
		const effectiveSignal = signal ?? new AbortController().signal;
		const result = await verifyIntegration(plan, history, effectiveSignal, executeCheck, stopOnFailure);
		return { plan, result };
	}

	async export(options: SpaceExportOptions): Promise<{
		snapId: SnapId;
		destDir: string;
		side: "base" | "result";
		manifest: SnapManifestV1;
	}> {
		const { target, entries, destDir, side = "result", signal } = options;
		const resolved = await this.resolveSnapTarget(target, entries);
		const manifest = await this.snapStore.read(resolved.snapId);
		if (!manifest) {
			throw new Error(`Snapshot ${resolved.snapId} not found.`);
		}
		const effectiveDestDir = destDir ?? (await mkdtemp(join(tmpdir(), "herald-export-")));
		if (!destDir) {
			await chmod(effectiveDestDir, 0o700).catch(() => {});
		}
		await this.snapStore.export(resolved.snapId, effectiveDestDir, side, { signal });
		return {
			snapId: resolved.snapId,
			destDir: effectiveDestDir,
			side,
			manifest,
		};
	}

	private async discardProtectionReason(entry?: BatchEntry, agentId?: string): Promise<string | undefined> {
		if (entry) {
			if (!isTerminal(entry.status)) {
				return `job ${entry.name ?? entry.runId ?? "worker"} is still running`;
			}
			if (entry.failureKind === "exit-unconfirmed") {
				const confirmed = this.isExitConfirmedFn && entry.runId ? await this.isExitConfirmedFn(entry.runId) : false;
				if (!confirmed) {
					return `worker exit is unconfirmed for ${entry.name ?? entry.runId ?? "worker"}`;
				}
			}
			if (entry.handoff) {
				if (this.isHandoffActiveFn && entry.runId) {
					if (await this.isHandoffActiveFn(entry.runId)) {
						return `handoff terminal is still active for ${entry.name ?? entry.runId}`;
					}
				} else if (
					!entrySnapId(entry) &&
					(!entry.details?.worktree?.state || entry.details.worktree.state === "active")
				) {
					return `handoff terminal exit is not confirmed for ${entry.name ?? entry.runId ?? "worker"}`;
				}
			}
		}
		if (agentId && this.snapStore.hotCache.isPinned(agentId)) {
			return `workspace for agent ${agentId} is pinned in hotCache`;
		}
		return undefined;
	}

	async discard(options: SpaceDiscardOptions): Promise<SpaceDiscardResult> {
		const { target, entries, agentDir, signal } = options;
		const raw = target.trim();
		if (!raw) throw new Error("Target reference is required for discard.");

		let snapId: SnapId | undefined;
		let agentId: string | undefined;
		let groupId: string | undefined;
		let matchedEntry: BatchEntry | undefined;
		const visible = entries.filter(isVisibleEntry);

		const staged = await this.readStagedGroups();
		if (raw.startsWith("group:")) {
			groupId = raw.slice("group:".length).trim();
			snapId = staged[groupId]?.snapId;
		} else {
			try {
				const resolved = await this.resolveSnapTarget(raw, entries);
				snapId = resolved.snapId;
				matchedEntry = resolved.entry;
				agentId = resolved.entry?.agentId;
				groupId = resolved.groupId;
				if (!agentId) {
					const manifest = await this.snapStore.read(resolved.snapId);
					if (manifest?.provenance.kind === "run") agentId = manifest.provenance.agentId;
				}
			} catch {
				// Allow discarding an agent checkout directly even when no SnapId exists yet
				const token = raw.startsWith("agent:") ? raw.slice("agent:".length).trim() : raw;
				const match = visible.findLast(
					(e) => e.agentId === token || e.name === token || e.requestedName === token || e.runId === token,
				);
				if (match) {
					matchedEntry = match;
					agentId = match.agentId;
					groupId = match.workId;
					snapId = entrySnapId(match);
				} else if (Object.hasOwn(staged, raw)) {
					groupId = raw;
					snapId = staged[raw]?.snapId;
				} else {
					throw new Error(`No visible snapshot, agent, or staged group matches "${raw}".`);
				}
			}
		}

		const latestAgentEntry = agentId ? visible.findLast((e) => e.agentId === agentId) : matchedEntry;
		const protectedReason =
			(await this.discardProtectionReason(matchedEntry, agentId)) ??
			(latestAgentEntry && latestAgentEntry !== matchedEntry
				? await this.discardProtectionReason(latestAgentEntry, agentId)
				: undefined);
		if (protectedReason) {
			throw new Error(`Cannot discard "${raw}": ${protectedReason}.`);
		}

		let worktreeRemoved = false;
		const hotEntry = agentId ? this.snapStore.hotCache.get(agentId) : undefined;
		const dirToDiscard =
			agentDir ?? hotEntry?.agentDir ?? (agentId ? join(this.sessionDir, "agents", agentId) : undefined);

		if (dirToDiscard && (hotEntry || (await pathExists(dirToDiscard, { directory: true })))) {
			await this.discardWorktreeFn(dirToDiscard, { signal });
			if (agentId) this.snapStore.hotCache.remove(agentId);
			worktreeRemoved = true;
		}

		let unstaged = false;
		if (groupId && Object.hasOwn(staged, groupId)) {
			if (!snapId || staged[groupId]?.snapId === snapId) {
				unstaged = await this.clearStagedGroup(groupId);
			}
		} else if (snapId) {
			for (const [gid, rec] of Object.entries(staged)) {
				if (rec.snapId === snapId) {
					if (await this.clearStagedGroup(gid)) unstaged = true;
				}
			}
		}

		return {
			discarded: worktreeRemoved || unstaged,
			...(snapId ? { snapId } : {}),
			...(agentId ? { agentId } : {}),
			...(groupId ? { groupId } : {}),
			worktreeRemoved,
			unstaged,
		};
	}

	async status(options: SpaceStatusOptions = {}): Promise<SpaceStatusResult> {
		const [snaps, deliveries, stagedGroups, checkReceipts] = await Promise.all([
			this.snapStore.list({ originRoot: options.originRoot, group: options.groupId }),
			this.deliveryEngine.list({ originRoot: options.originRoot, phase: options.phase }),
			this.readStagedGroups(),
			this.listCheckReceipts(),
		]);

		const uncertainOps = deliveries.filter((op) => op.phase === "uncertain" || op.phase === "armed");

		return {
			snaps,
			deliveries,
			uncertainOps,
			stagedGroups,
			checkReceipts,
			hotWorktrees: this.snapStore.hotCache.list(),
		};
	}

	async reconcile(options: SpaceReconcileOptions): Promise<ReconcileDeliveryResult> {
		const { opId, acceptCurrent, note } = options;
		if (!isDeliverOpId(opId)) {
			throw new Error(`Invalid DeliverOpId: "${opId}". Expected op:<24-hex>.`);
		}
		return this.deliveryEngine.reconcile(opId, { acceptCurrent, note });
	}
}
