import { isUtf8 } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
	chmod,
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { hashGitObject, OID, parseRevisionPack } from "./git-cas.ts";
import {
	confirmedProcessExit,
	errorMessage,
	ignoreNotFound,
	isPlainRecord,
	isWithinDirectory,
	observeStep,
	tryUnlink,
} from "./io.ts";
import { isSafeRepoPath, validateSnapshotPath } from "./safe-path.ts";
import {
	captureWorkingTreeToGitTree,
	computeCasTreeDigest,
	computeGitTreeDigest,
	computeLooseDirectoryDigest,
	createLightweightCommit,
	execGit,
	execGitBuffer,
	mergeFileThreeWay,
	observeOriginStamp,
	parseMergeTreeConflictPaths,
	readSnap,
	runGitBuffer,
} from "./snap-store.ts";
import { type LedgerContext, SqliteLedger } from "./sqlite-ledger.ts";
import {
	DELIVER_OP_REF,
	type DeliverOpId,
	isDeliverOpId,
	SNAP_REF,
	type SnapId,
	type SnapMemberRecord,
	sanitizeInline,
	type TargetStamp,
	type WorkspaceFileChange,
} from "./types.ts";
import { withRepoLock } from "./worktree.ts";

export { observeOriginStamp } from "./snap-store.ts";

export const MAX_INLINE_DIFF_BYTES = 48_000;
export const MAX_INLINE_DIFF_LINES = 1_900;
const SUMMARY_PREVIEW_MAX_BYTES = 16_000;
const SUMMARY_PREVIEW_MAX_LINES = 200;

const GIT_MID_OP_MARKERS = [
	"MERGE_HEAD",
	"REBASE_HEAD",
	"CHERRY_PICK_HEAD",
	"REVERT_HEAD",
	"BISECT_LOG",
	"BISECT_START",
	"BISECT_HEAD",
	"AUTO_MERGE",
	"rebase-apply",
	"rebase-merge",
	"sequencer",
	"index.lock",
	"HEAD.lock",
] as const;

let fileWriteSeq = 0;

// ---------------------------------------------------------------------------
// IDs, escaping & hashing
// ---------------------------------------------------------------------------

export function generateDeliverOpId(): DeliverOpId {
	return `op:${randomBytes(12).toString("hex")}`;
}

export function escapeTerminalDiff(text: string): string {
	return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (ch) =>
		ch === "\n" ? ch : `\\u{${ch.codePointAt(0)?.toString(16)}}`,
	);
}

function hashFileEntry(mode: "100644" | "100755" | "120000", data: Buffer): string {
	return createHash("sha256").update(`${mode}\0`).update(data).digest("hex");
}

function fingerprintJson(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function defaultLedgerDir(sessionDir: string): string {
	return join(dirname(sessionDir), ".writebacks");
}

// ---------------------------------------------------------------------------
// Delivery Ledger v2 (`deliveries-v2.sqlite`) + Legacy v1 read-only check
// ---------------------------------------------------------------------------

export const DELIVERY_OP_PHASES = ["planned", "declined", "armed", "uncertain", "applied", "reconciled"] as const;
export type DeliveryOpPhase = (typeof DELIVERY_OP_PHASES)[number];

const nonEmpty = Type.String({ minLength: 1 });
const targetStampSchema = Type.Object({
	vcs: Type.Union([Type.Literal("git"), Type.Literal("colocated-jj"), Type.Literal("jj"), Type.Literal("loose")]),
	head: Type.Optional(Type.String()),
	branch: Type.Optional(Type.String()),
	gitCommonDir: Type.Optional(Type.String()),
	gitDir: Type.Optional(Type.String()),
	indexHash: Type.Optional(Type.String()),
	sourceDigest: nonEmpty,
	jjChangeId: Type.Optional(Type.String()),
	jjCommitId: Type.Optional(Type.String()),
	jjOpId: Type.Optional(Type.String()),
});

const storedPayloadSchema = Type.Object({
	opId: Type.String({ pattern: DELIVER_OP_REF.source }),
	sessionId: nonEmpty,
	snapId: Type.String({ pattern: SNAP_REF.source }),
	originRoot: nonEmpty,
	mode: Type.Union([Type.Literal("merge"), Type.Literal("exact")]),
	partialSelection: Type.Boolean(),
	changedPaths: Type.Array(nonEmpty),
	beforeDigests: Type.Record(Type.String(), Type.Union([Type.Null(), Type.String()])),
	expectedDigests: Type.Record(Type.String(), Type.Union([Type.Null(), Type.String()])),
	memberStamps: Type.Record(Type.String(), targetStampSchema),
	planDigest: nonEmpty,
});

type StoredDeliveryPayload = Static<typeof storedPayloadSchema>;

export interface DeliveryOperationRecord {
	opId: DeliverOpId;
	sessionId: string;
	snapId: SnapId;
	originRoot: string;
	mode: "merge" | "exact";
	partialSelection: boolean;
	phase: DeliveryOpPhase;
	updated: number;
	pid: number;
	note: string;
	changedPaths: string[];
	beforeDigests: Record<string, string | null>;
	expectedDigests: Record<string, string | null>;
	memberStamps: Record<string, TargetStamp>;
	planDigest: string;
}

const DELIVERIES_V2_BROKEN =
	"Delivery ledger v2 (deliveries-v2.sqlite) is missing or damaged. Inspect private storage before continuing.";

const DELIVERIES_V2_SCHEMA = `
	CREATE TABLE delivery_ops (
		id TEXT PRIMARY KEY,
		session_id TEXT NOT NULL,
		snap_id TEXT NOT NULL,
		origin_root TEXT NOT NULL,
		mode TEXT NOT NULL,
		phase TEXT NOT NULL,
		payload TEXT NOT NULL,
		seal TEXT NOT NULL,
		updated INTEGER NOT NULL,
		pid INTEGER NOT NULL,
		note TEXT NOT NULL DEFAULT ''
	) STRICT;
	CREATE UNIQUE INDEX delivery_active_claim ON delivery_ops(origin_root) WHERE phase IN ('armed', 'uncertain');
	CREATE TABLE delivery_events (
		id TEXT NOT NULL REFERENCES delivery_ops(id),
		phase TEXT NOT NULL,
		at INTEGER NOT NULL,
		note TEXT NOT NULL
	) STRICT;
`;

function decodeDeliveryRow(row: unknown): DeliveryOperationRecord {
	if (
		!isPlainRecord(row) ||
		typeof row.id !== "string" ||
		typeof row.payload !== "string" ||
		typeof row.seal !== "string" ||
		typeof row.phase !== "string" ||
		typeof row.updated !== "number" ||
		typeof row.pid !== "number" ||
		typeof row.note !== "string"
	) {
		throw new Error(DELIVERIES_V2_BROKEN);
	}
	const phase = DELIVERY_OP_PHASES.find((p) => p === row.phase);
	let parsed: unknown;
	try {
		parsed = JSON.parse(row.payload);
	} catch {
		throw new Error(DELIVERIES_V2_BROKEN);
	}
	if (
		!phase ||
		!Value.Check(storedPayloadSchema, parsed) ||
		row.seal !== fingerprintJson(parsed) ||
		parsed.opId !== row.id ||
		parsed.originRoot !== row.origin_root ||
		parsed.snapId !== row.snap_id
	) {
		throw new Error(DELIVERIES_V2_BROKEN);
	}
	return {
		opId: parsed.opId as DeliverOpId,
		sessionId: parsed.sessionId,
		snapId: parsed.snapId as SnapId,
		originRoot: parsed.originRoot,
		mode: parsed.mode,
		partialSelection: parsed.partialSelection,
		phase,
		updated: row.updated,
		pid: row.pid,
		note: row.note,
		changedPaths: parsed.changedPaths,
		beforeDigests: parsed.beforeDigests,
		expectedDigests: parsed.expectedDigests,
		memberStamps: parsed.memberStamps,
		planDigest: parsed.planDigest,
	};
}

/**
 * Read-only check against legacy v1 `<ledgerDir>/ledger.sqlite`.
 * If any unresolved v1 `armed` or `uncertain` write-back operation overlaps `originRoot`,
 * blocks new v2 deliveries until reconciled. Never writes to `ledger.sqlite`.
 */
export function checkLegacyV1LedgerBlockers(ledgerDir: string, originRoot: string): void {
	const legacyFile = join(ledgerDir, "ledger.sqlite");
	if (!existsSync(legacyFile)) return;

	const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
	let db: InstanceType<typeof DatabaseSync> | undefined;
	try {
		db = new DatabaseSync(legacyFile, { readOnly: true });
		db.exec("PRAGMA query_only = ON;");
		const tableExists = db
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'operations'")
			.get() as { name?: unknown } | undefined;
		if (!tableExists) return;

		const rows = db
			.prepare("SELECT id, origin, phase, parent FROM operations WHERE phase IN ('armed', 'uncertain')")
			.all() as Array<{ id?: unknown; origin?: unknown; phase?: unknown; parent?: unknown }>;
		for (const row of rows) {
			if (typeof row.origin !== "string" || typeof row.id !== "string") continue;
			if (isWithinDirectory(originRoot, row.origin) || isWithinDirectory(row.origin, originRoot)) {
				throw new Error(
					`Blocked by unresolved legacy v1 write-back operation ${row.id} (${String(row.phase)}) on ${row.origin}. Reconcile the v1 operation before delivering.`,
				);
			}
		}
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("Blocked by unresolved legacy v1")) {
			throw error;
		}
		throw new Error(`Unable to inspect legacy v1 ledger at ${legacyFile}: ${errorMessage(error)}`);
	} finally {
		try {
			db?.close();
		} catch {}
	}
}

export class DeliveryJournal {
	readonly ledger: SqliteLedger;
	readonly ledgerDir: string;

	constructor(ledgerDir: string) {
		this.ledgerDir = ledgerDir;
		this.ledger = new SqliteLedger({
			dir: ledgerDir,
			file: join(ledgerDir, "deliveries-v2.sqlite"),
			schemaSql: DELIVERIES_V2_SCHEMA,
			brokenMessage: DELIVERIES_V2_BROKEN,
			ensureParentDir: true,
		});
	}

	close(): void {
		this.ledger.close();
	}

	private recordEvent(ctx: LedgerContext, opId: DeliverOpId, phase: DeliveryOpPhase, note = ""): void {
		ctx.stmt("INSERT INTO delivery_events VALUES (?, ?, ?, ?)").run(opId, phase, Date.now(), note);
	}

	assertNoActiveBlockers(originRoot: string): void {
		checkLegacyV1LedgerBlockers(this.ledgerDir, originRoot);
		if (!this.ledger.exists()) return;
		this.ledger.read((ctx) => {
			const rows = ctx.stmt("SELECT * FROM delivery_ops WHERE phase IN ('armed', 'uncertain')").all();
			for (const row of rows) {
				const op = decodeDeliveryRow(row);
				if (isWithinDirectory(originRoot, op.originRoot) || isWithinDirectory(op.originRoot, originRoot)) {
					throw new Error(
						`Another delivery operation ${op.opId} (${op.phase}) is unresolved for ${op.originRoot}. Reconcile it before starting a new delivery.`,
					);
				}
			}
		});
	}

	recordDeclined(payload: StoredDeliveryPayload, note = "User declined delivery"): DeliveryOperationRecord {
		return this.ledger.write((ctx) => {
			const now = Date.now();
			const raw = JSON.stringify(payload);
			const seal = fingerprintJson(payload);
			ctx
				.stmt(
					"INSERT INTO delivery_ops (id, session_id, snap_id, origin_root, mode, phase, payload, seal, updated, pid, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.run(
					payload.opId,
					payload.sessionId,
					payload.snapId,
					payload.originRoot,
					payload.mode,
					"declined",
					raw,
					seal,
					now,
					process.pid,
					note,
				);
			this.recordEvent(ctx, payload.opId as DeliverOpId, "declined", note);
			return decodeDeliveryRow(ctx.stmt("SELECT * FROM delivery_ops WHERE id = ?").get(payload.opId));
		});
	}

	arm(payload: StoredDeliveryPayload): DeliveryOperationRecord {
		checkLegacyV1LedgerBlockers(this.ledgerDir, payload.originRoot);
		return this.ledger.write((ctx) => {
			const activeRows = ctx.stmt("SELECT * FROM delivery_ops WHERE phase IN ('armed', 'uncertain')").all();
			for (const row of activeRows) {
				const op = decodeDeliveryRow(row);
				if (
					isWithinDirectory(payload.originRoot, op.originRoot) ||
					isWithinDirectory(op.originRoot, payload.originRoot)
				) {
					throw new Error(
						`Another delivery operation ${op.opId} (${op.phase}) is unresolved for ${op.originRoot}. Reconcile it before starting a new delivery.`,
					);
				}
			}
			const now = Date.now();
			const raw = JSON.stringify(payload);
			const seal = fingerprintJson(payload);
			ctx
				.stmt(
					"INSERT INTO delivery_ops (id, session_id, snap_id, origin_root, mode, phase, payload, seal, updated, pid, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.run(
					payload.opId,
					payload.sessionId,
					payload.snapId,
					payload.originRoot,
					payload.mode,
					"armed",
					raw,
					seal,
					now,
					process.pid,
					"",
				);
			this.recordEvent(ctx, payload.opId as DeliverOpId, "armed", "");
			return decodeDeliveryRow(ctx.stmt("SELECT * FROM delivery_ops WHERE id = ?").get(payload.opId));
		});
	}

	transition(
		opId: DeliverOpId,
		fromPhases: readonly DeliveryOpPhase[],
		toPhase: DeliveryOpPhase,
		note = "",
	): DeliveryOperationRecord {
		return this.ledger.write((ctx) => {
			const row = ctx.stmt("SELECT * FROM delivery_ops WHERE id = ?").get(opId);
			if (!row) throw new Error(`Delivery operation ${opId} not found.`);
			const current = decodeDeliveryRow(row);
			if (!fromPhases.includes(current.phase)) {
				throw new Error(`Cannot transition delivery operation ${opId} from ${current.phase} to ${toPhase}.`);
			}
			const now = Date.now();
			ctx
				.stmt("UPDATE delivery_ops SET phase = ?, updated = ?, pid = ?, note = ? WHERE id = ?")
				.run(toPhase, now, process.pid, note, opId);
			this.recordEvent(ctx, opId, toPhase, note);
			return decodeDeliveryRow(ctx.stmt("SELECT * FROM delivery_ops WHERE id = ?").get(opId));
		});
	}

	get(opId: DeliverOpId): DeliveryOperationRecord | undefined {
		if (!this.ledger.exists()) return undefined;
		return this.ledger.read((ctx) => {
			const row = ctx.stmt("SELECT * FROM delivery_ops WHERE id = ?").get(opId);
			return row ? decodeDeliveryRow(row) : undefined;
		});
	}

	list(filter?: {
		originRoot?: string;
		phase?: DeliveryOpPhase | readonly DeliveryOpPhase[];
	}): DeliveryOperationRecord[] {
		if (!this.ledger.exists()) return [];
		const allowedPhases =
			filter?.phase === undefined ? undefined : new Set(Array.isArray(filter.phase) ? filter.phase : [filter.phase]);
		return this.ledger.read((ctx) => {
			const rows = ctx.stmt("SELECT * FROM delivery_ops ORDER BY updated DESC, id ASC").all();
			const ops: DeliveryOperationRecord[] = [];
			for (const row of rows) {
				const op = decodeDeliveryRow(row);
				if (allowedPhases && !allowedPhases.has(op.phase)) continue;
				if (filter?.originRoot && op.originRoot !== filter.originRoot) continue;
				ops.push(op);
			}
			return ops;
		});
	}
}

// ---------------------------------------------------------------------------
// Selection & Hunk filtering helpers
// ---------------------------------------------------------------------------

interface SelectionFilter {
	paths: Set<string>;
	missing: Set<string>;
	hunks?: Set<number>;
}

function parseDeliverySelection(paths?: readonly string[], hunks?: readonly number[]): SelectionFilter | undefined {
	if (paths === undefined && hunks === undefined) return undefined;
	if (!Array.isArray(paths) || paths.length === 0 || new Set(paths).size !== paths.length) {
		throw new Error("Select one or more distinct changed file paths.");
	}
	for (const p of paths) {
		if (!isSafeRepoPath(p) || p.trim() !== p || /[\r\n]/.test(p)) {
			throw new Error(`Unsafe file selection: ${p}. Use exact repository-relative paths.`);
		}
	}
	if (
		hunks !== undefined &&
		(paths.length !== 1 ||
			!Array.isArray(hunks) ||
			hunks.length === 0 ||
			new Set(hunks).size !== hunks.length ||
			hunks.some((n) => !Number.isSafeInteger(n) || n < 1))
	) {
		throw new Error("Select distinct 1-based hunk numbers for exactly one file.");
	}
	return {
		paths: new Set(paths),
		missing: new Set(paths),
		hunks: hunks ? new Set(hunks) : undefined,
	};
}

function selectTextHunks(patch: Buffer, hunks: ReadonlySet<number>): Buffer {
	const raw = patch.toString("utf8");
	const [header, ...parts] = raw.split(/(?<=\n)(?=@@ )/);
	if (
		!header ||
		!isUtf8(patch) ||
		patch.includes(0) ||
		!/^index [a-f0-9]+\.\.[a-f0-9]+ 100(?:644|755)$/m.test(header) ||
		parts.length === 0 ||
		raw.includes("\ndiff --git ")
	) {
		throw new Error("Hunk selection requires one modified regular UTF-8 text file without mode changes.");
	}
	for (const n of hunks) {
		if (n > parts.length) throw new Error(`Hunk ${n} not found in the patch.`);
	}
	let skipped = 0;
	let selected = header;
	for (const [idx, part] of parts.entries()) {
		const match = /^(@@ -\d+(?:,(\d+))? \+)(\d+)(?:,(\d+))? @@/.exec(part);
		if (!match) throw new Error("Unsupported unified diff hunk header.");
		const prefix = match[1] ?? "";
		const oldCount = match[2] ?? "1";
		const start = match[3] ?? "1";
		const newCount = match[4] ?? "1";
		if (hunks.has(idx + 1)) {
			selected += prefix + String(Number(start) - skipped) + part.slice(prefix.length + start.length);
		} else {
			skipped += Number(newCount) - Number(oldCount);
		}
	}
	return Buffer.from(selected, "utf8");
}

async function applyFilteredPatchToBaseTree(
	gitCommonDir: string,
	baseTreeOid: string,
	patchInput: Buffer,
	signal?: AbortSignal,
): Promise<string> {
	const tmpDir = await mkdtemp(join(tmpdir(), "herald-deliver-sel-"));
	const tempIndex = join(tmpDir, "index");
	const env = { GIT_INDEX_FILE: tempIndex };
	try {
		await execGit(["--git-dir", gitCommonDir, "read-tree", baseTreeOid], { env, signal });
		await execGit(["--git-dir", gitCommonDir, "apply", "--cached", "-p1", "--whitespace=nowarn"], {
			env,
			input: patchInput,
			signal,
		});
		const treeOid = (await execGit(["--git-dir", gitCommonDir, "write-tree"], { env, signal })).trim();
		if (!OID.test(treeOid)) throw new Error(`Unexpected selected tree OID: ${treeOid}`);
		return treeOid;
	} finally {
		await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
	}
}

// ---------------------------------------------------------------------------
// Safe on-disk file inspection & writing helpers
// ---------------------------------------------------------------------------

async function assertCleanGitDir(gitDir: string): Promise<void> {
	await Promise.all(
		GIT_MID_OP_MARKERS.map(async (marker) => {
			if (await ignoreNotFound(lstat(join(gitDir, marker)), undefined)) {
				throw new Error(`Cannot deliver while Git repository has active ${marker}.`);
			}
		}),
	);
}

async function assertSafeParentDirs(root: string, relPath: string, createMissing: boolean): Promise<void> {
	const parts = relPath.split("/");
	let current = root;
	for (const part of parts.slice(0, -1)) {
		if (!part || part === "." || part === ".." || part === ".git" || part === ".jj") {
			throw new Error(`Unsafe delivery path segment in ${relPath}.`);
		}
		current = join(current, part);
		const info = await ignoreNotFound(lstat(current), undefined);
		if (!info) {
			if (!createMissing) return;
			await mkdir(current, { mode: 0o755 });
			continue;
		}
		if (info.isSymbolicLink() || !info.isDirectory()) {
			throw new Error(`Unsafe delivery parent path (not a real directory): ${relPath}.`);
		}
		if (await ignoreNotFound(lstat(join(current, ".git")), undefined)) {
			throw new Error(`Refusing to deliver across nested .git boundary at ${relPath}.`);
		}
	}
}

async function readDiskEntryDigest(root: string, relPath: string): Promise<string | null> {
	const fullPath = join(root, relPath);
	const info = await ignoreNotFound(lstat(fullPath), undefined);
	if (!info) return null;
	if (info.isSymbolicLink()) {
		const target = await readlink(fullPath, { encoding: "buffer" });
		return hashFileEntry("120000", target);
	}
	if (info.isFile()) {
		const data = await readFile(fullPath);
		const mode: "100644" | "100755" = info.mode & 0o100 ? "100755" : "100644";
		return hashFileEntry(mode, data);
	}
	throw new Error(`Unsupported file type at delivery target path: ${relPath}.`);
}

// ---------------------------------------------------------------------------
// Plan Delivery
// ---------------------------------------------------------------------------

export interface PlanDeliveryOptions {
	sessionDir: string;
	snapId: SnapId;
	mode?: "merge" | "exact";
	paths?: readonly string[];
	hunks?: readonly number[];
	signal?: AbortSignal;
}

export interface PlannedFileUpdate {
	relRoot: string;
	memberRoot: string;
	path: string;
	displayPath: string;
	status: "added" | "modified" | "deleted";
	mode: "100644" | "100755" | "120000" | null;
	beforeDigest: string | null;
	afterDigest: string | null;
	data: Buffer | null;
	additions: number;
	deletions: number;
}

export interface DeliveryPlan {
	opId: DeliverOpId;
	snapId: SnapId;
	parentSessionId: string;
	originRoot: string;
	mode: "merge" | "exact";
	partialSelection: boolean;
	selectedPaths?: string[];
	selectedHunks?: number[];
	memberStamps: Record<string, TargetStamp>;
	updates: PlannedFileUpdate[];
	changedFiles: WorkspaceFileChange[];
	additions: number;
	deletions: number;
	diff: string;
	viewClipped: boolean;
	fullDiffPath?: string;
	fullView: string;
	summaryView: string;
	beforeDigests: Record<string, string | null>;
	expectedDigests: Record<string, string | null>;
	planDigest: string;
}

interface RawDiffEntry {
	oldMode: string;
	newMode: string;
	oldOid: string;
	newOid: string;
	statusChar: string;
	path: string;
}

function parseRawDiffZ(output: string): RawDiffEntry[] {
	const tokens = output.split("\0");
	const entries: RawDiffEntry[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const meta = tokens[i];
		if (!meta?.startsWith(":")) continue;
		const relPath = tokens[i + 1];
		if (!relPath) continue;
		i += 1;
		const parts = meta.slice(1).split(" ");
		const oldMode = parts[0] ?? "";
		const newMode = parts[1] ?? "";
		const oldOid = parts[2] ?? "";
		const newOid = parts[3] ?? "";
		const statusChar = parts[4]?.[0] ?? "M";
		entries.push({ oldMode, newMode, oldOid, newOid, statusChar, path: relPath });
	}
	return entries;
}

function parseNumstatMap(output: string): Map<string, { additions: number; deletions: number }> {
	const map = new Map<string, { additions: number; deletions: number }>();
	for (const token of output.split("\0")) {
		if (!token) continue;
		const match = /^(-|\d+)\t(-|\d+)\t(.+)$/.exec(token);
		if (!match) continue;
		const add = match[1] === "-" ? 0 : Number(match[1]) || 0;
		const del = match[2] === "-" ? 0 : Number(match[2]) || 0;
		const relPath = match[3];
		if (relPath) map.set(relPath, { additions: add, deletions: del });
	}
	return map;
}

function normalizeGitFileMode(rawMode: string): "100644" | "100755" | "120000" {
	if (rawMode === "100755") return "100755";
	if (rawMode === "120000") return "120000";
	if (rawMode === "100644") return "100644";
	throw new Error(`Unsupported Git file mode for delivery: ${rawMode}.`);
}

function buildSummaryView(params: {
	opId: DeliverOpId;
	snapId: SnapId;
	originRoot: string;
	mode: "merge" | "exact";
	partialSelection: boolean;
	updates: readonly PlannedFileUpdate[];
	additions: number;
	deletions: number;
	escapedFullDiff: string;
	fullDiffPath?: string;
	clip: boolean;
}): string {
	const headerLines = [
		`Delivery ${params.opId} · ${params.snapId} · mode=${params.mode}${params.partialSelection ? " · partial selection (not covered by full-tree checks/review)" : ""}`,
		`Target: ${sanitizeInline(params.originRoot)}`,
		`Changed files: ${params.updates.length} (+${params.additions} -${params.deletions}). Git index will NOT be modified.`,
		...params.updates.map((u) => {
			const code = u.status === "added" ? "A" : u.status === "deleted" ? "D" : "M";
			const beforeShort = u.beforeDigest ? u.beforeDigest.slice(0, 12) : "none";
			const afterShort = u.afterDigest ? u.afterDigest.slice(0, 12) : "deleted";
			return `  ${code} ${JSON.stringify(u.displayPath)} (+${u.additions} -${u.deletions}) sha256:${beforeShort}..${afterShort}`;
		}),
	];
	if (params.fullDiffPath) {
		headerLines.push(`Full unclipped diff written (read-only): ${sanitizeInline(params.fullDiffPath)}`);
	}

	if (!params.clip) {
		return [...headerLines, "", "Diff:", params.escapedFullDiff].join("\n");
	}

	// Build first-page preview bounded by SUMMARY_PREVIEW_MAX_BYTES and SUMMARY_PREVIEW_MAX_LINES
	const previewLines: string[] = [];
	let previewBytes = 0;
	let clippedPreview = false;
	for (const line of params.escapedFullDiff.split("\n")) {
		const lineBytes = Buffer.byteLength(line, "utf8") + 1;
		if (previewLines.length >= SUMMARY_PREVIEW_MAX_LINES || previewBytes + lineBytes > SUMMARY_PREVIEW_MAX_BYTES) {
			clippedPreview = true;
			break;
		}
		previewLines.push(line);
		previewBytes += lineBytes;
	}

	return [
		...headerLines,
		"",
		"Diff preview:",
		...previewLines,
		...(clippedPreview ? [`... [clipped; inspect full diff at ${params.fullDiffPath ?? "inline"}]`] : []),
	].join("\n");
}

async function planGitMember(options: {
	member: SnapMemberRecord;
	originRoot: string;
	mode: "merge" | "exact";
	selection?: SelectionFilter;
	signal?: AbortSignal;
}): Promise<{
	stamp: TargetStamp;
	updates: PlannedFileUpdate[];
	diffText: string;
}> {
	const { member, originRoot, mode, selection, signal } = options;
	const memberRoot = member.relRoot === "." ? originRoot : join(originRoot, member.relRoot);
	const prefix = member.relRoot === "." ? "" : `${member.relRoot}/`;
	const stamp = await observeOriginStamp(memberRoot, { signal });

	const gitCommonDir = stamp.gitCommonDir ?? member.originStamp.gitCommonDir;
	const gitDir = stamp.gitDir ?? member.originStamp.gitDir;
	if (!gitCommonDir || !gitDir) {
		throw new Error(`Unable to resolve Git directories for member ${member.relRoot}.`);
	}
	await assertCleanGitDir(gitDir);

	const baseSourceDigest = await computeGitTreeDigest(gitCommonDir, member.baseTreeOid, signal);
	if (mode === "exact" && stamp.sourceDigest !== baseSourceDigest) {
		throw new Error(
			`Main working tree at ${memberRoot} has drifted from snapshot base. Exact mode requires an unchanged base.`,
		);
	}

	// Resolve effective result tree (full or partial paths/hunks selection)
	let effectiveResultTreeOid = member.resultTreeOid;
	if (selection) {
		const matchedPaths: string[] = [];
		for (const file of member.changedFiles) {
			if (selection.paths.has(file.path)) {
				const repoRel = prefix && file.path.startsWith(prefix) ? file.path.slice(prefix.length) : file.path;
				matchedPaths.push(repoRel);
				selection.missing.delete(file.path);
			}
		}
		if (matchedPaths.length === 0) {
			return { stamp, updates: [], diffText: "" };
		}
		const patchBuf = await execGitBuffer(
			[
				"--git-dir",
				gitCommonDir,
				"diff",
				"--no-renames",
				"--binary",
				"--no-ext-diff",
				"--no-textconv",
				"--no-color",
				member.baseTreeOid,
				member.resultTreeOid,
				"--",
				...matchedPaths,
			],
			{ signal },
		);
		const selectedPatch = selection.hunks ? selectTextHunks(patchBuf, selection.hunks) : patchBuf;
		effectiveResultTreeOid = await applyFilteredPatchToBaseTree(
			gitCommonDir,
			member.baseTreeOid,
			selectedPatch,
			signal,
		);
	}

	// Determine mainTreeOid & targetTreeOid
	let mainTreeOid: string;
	let targetTreeOid: string;
	if (stamp.sourceDigest === baseSourceDigest) {
		mainTreeOid = member.baseTreeOid;
		targetTreeOid = effectiveResultTreeOid;
	} else {
		// mode === "merge": capture Main's live working tree into a temp Git tree (read-only on .git/index)
		mainTreeOid = await captureWorkingTreeToGitTree({
			workTreeDir: memberRoot,
			gitCommonDir,
			seedIndexPath: join(gitDir, "index"),
			signal,
		});
		const baseCommit =
			member.baseCommitOid ??
			(await createLightweightCommit(gitCommonDir, member.baseTreeOid, undefined, "herald-deliver-base", signal));
		const [mainCommit, resultCommit] = await Promise.all([
			createLightweightCommit(gitCommonDir, mainTreeOid, baseCommit, "herald-deliver-main", signal),
			effectiveResultTreeOid === member.resultTreeOid && member.resultCommitOid
				? Promise.resolve(member.resultCommitOid)
				: createLightweightCommit(gitCommonDir, effectiveResultTreeOid, baseCommit, "herald-deliver-result", signal),
		]);

		const mergeRes = await runGitBuffer(
			[
				"--git-dir",
				gitCommonDir,
				"merge-tree",
				"--write-tree",
				"--name-only",
				`--merge-base=${baseCommit}`,
				mainCommit,
				resultCommit,
			],
			{ signal },
		);
		if (mergeRes.exitCode !== 0) {
			const conflicts = parseMergeTreeConflictPaths(mergeRes.stdout.toString("utf8")).map((p) => `${prefix}${p}`);
			throw new Error(
				`Cannot merge delivery cleanly due to conflicts in: ${conflicts.length > 0 ? conflicts.join(", ") : mergeRes.stderr.toString("utf8").trim()}`,
			);
		}
		const mergedTree = mergeRes.stdout.toString("utf8").trim().split("\n")[0]?.trim();
		if (!mergedTree || !OID.test(mergedTree)) {
			throw new Error(`Unexpected git merge-tree output during delivery planning for ${member.relRoot}.`);
		}
		targetTreeOid = mergedTree;
	}

	if (mainTreeOid === targetTreeOid) {
		return { stamp, updates: [], diffText: "" };
	}

	const diffBaseArgs = ["--git-dir", gitCommonDir, "diff", "--no-renames", "--no-ext-diff", "--no-textconv"];
	const [rawOut, numstatOut, patchBuf] = await Promise.all([
		execGit([...diffBaseArgs, "--raw", "-z", mainTreeOid, targetTreeOid], { signal }),
		execGit([...diffBaseArgs, "--numstat", "-z", mainTreeOid, targetTreeOid], { signal }),
		execGitBuffer(
			[
				...diffBaseArgs,
				"--binary",
				"--no-color",
				`--src-prefix=a/${prefix}`,
				`--dst-prefix=b/${prefix}`,
				mainTreeOid,
				targetTreeOid,
			],
			{ signal },
		),
	]);

	const rawEntries = parseRawDiffZ(rawOut);
	const numMap = parseNumstatMap(numstatOut);
	const updates: PlannedFileUpdate[] = [];

	for (const entry of rawEntries) {
		validateSnapshotPath(entry.path);
		if (!isSafeRepoPath(entry.path)) {
			throw new Error(`Unsafe delivery path: ${entry.path}`);
		}
		await assertSafeParentDirs(memberRoot, entry.path, false);
		const beforeDigest = await readDiskEntryDigest(memberRoot, entry.path);
		const stats = numMap.get(entry.path) ?? { additions: 0, deletions: 0 };
		const displayPath = prefix ? `${prefix}${entry.path}` : entry.path;

		if (entry.statusChar === "D") {
			updates.push({
				relRoot: member.relRoot,
				memberRoot,
				path: entry.path,
				displayPath,
				status: "deleted",
				mode: null,
				beforeDigest,
				afterDigest: null,
				data: null,
				additions: stats.additions,
				deletions: stats.deletions,
			});
			continue;
		}

		const modeNorm = normalizeGitFileMode(entry.newMode);
		const data = await execGitBuffer(["--git-dir", gitCommonDir, "cat-file", "blob", entry.newOid], { signal });
		const afterDigest = hashFileEntry(modeNorm, data);
		if (beforeDigest === afterDigest) continue;

		updates.push({
			relRoot: member.relRoot,
			memberRoot,
			path: entry.path,
			displayPath,
			status: entry.statusChar === "A" ? "added" : "modified",
			mode: modeNorm,
			beforeDigest,
			afterDigest,
			data,
			additions: stats.additions,
			deletions: stats.deletions,
		});
	}

	return {
		stamp,
		updates,
		diffText: patchBuf.toString("utf8"),
	};
}

async function planLooseMember(options: {
	sessionDir: string;
	member: SnapMemberRecord;
	originRoot: string;
	mode: "merge" | "exact";
	selection?: SelectionFilter;
	signal?: AbortSignal;
}): Promise<{
	stamp: TargetStamp;
	updates: PlannedFileUpdate[];
	diffText: string;
}> {
	const { sessionDir, member, originRoot, mode, selection, signal } = options;
	if (!member.deltaPackFile) {
		throw new Error(`Missing loose pack for member ${member.relRoot}.`);
	}
	const stamp = await observeOriginStamp(originRoot, { signal });
	const packBuf = await readFile(join(sessionDir, "snaps", member.deltaPackFile));
	const parsed = parseRevisionPack({ base: member.baseTreeOid, result: member.resultTreeOid, pack: packBuf });

	const baseDigest = computeCasTreeDigest(parsed.before);
	if (mode === "exact") {
		const liveDigest = await computeLooseDirectoryDigest(originRoot, parsed.algo);
		if (liveDigest !== baseDigest) {
			throw new Error(`Main loose directory at ${originRoot} has drifted from snapshot base.`);
		}
	}

	const beforeMap = new Map<string, { mode: "100644" | "100755"; data: Buffer; oid: string }>();
	const afterMap = new Map<string, { mode: "100644" | "100755"; data: Buffer; oid: string }>();
	for (const entry of parsed.before) {
		if (!entry.mode) continue;
		const obj = parsed.objects.get(entry.oid);
		if (obj?.type === "blob") {
			beforeMap.set(entry.path, { mode: entry.mode === 0o755 ? "100755" : "100644", data: obj.data, oid: entry.oid });
		}
	}
	for (const entry of parsed.after) {
		if (!entry.mode) continue;
		const obj = parsed.objects.get(entry.oid);
		if (obj?.type === "blob") {
			afterMap.set(entry.path, { mode: entry.mode === 0o755 ? "100755" : "100644", data: obj.data, oid: entry.oid });
		}
	}

	const allPaths = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort();
	const updates: PlannedFileUpdate[] = [];
	const diffChunks: string[] = [];

	for (const relPath of allPaths) {
		const b = beforeMap.get(relPath);
		const a = afterMap.get(relPath);
		if (b && a && b.oid === a.oid && b.mode === a.mode) continue;

		if (selection) {
			if (!selection.paths.has(relPath)) continue;
			selection.missing.delete(relPath);
		}
		validateSnapshotPath(relPath);
		await assertSafeParentDirs(originRoot, relPath, false);

		const fullPath = join(originRoot, relPath);
		const liveInfo = await ignoreNotFound(lstat(fullPath), undefined);
		const liveData = liveInfo?.isFile() ? await readFile(fullPath) : undefined;
		const liveMode: "100644" | "100755" | undefined = liveInfo?.isFile()
			? liveInfo.mode & 0o100
				? "100755"
				: "100644"
			: undefined;
		const liveOid = liveData ? hashGitObject(parsed.algo, "blob", liveData) : undefined;
		const beforeDigest = liveData && liveMode ? hashFileEntry(liveMode, liveData) : null;

		let finalData: Buffer | null;
		let finalMode: "100644" | "100755" | null;
		const matchesBase = (!b && !liveData) || (Boolean(b && liveData) && b?.oid === liveOid && b?.mode === liveMode);

		if (matchesBase) {
			finalData = a ? a.data : null;
			finalMode = a ? a.mode : null;
		} else if (!a && !liveData) {
			continue;
		} else if (a && liveData && a.oid === liveOid && a.mode === liveMode) {
			continue;
		} else if (b && a && liveData && liveMode === a.mode) {
			const merged = await mergeFileThreeWay(b.data, liveData, a.data, signal);
			if (!merged.ok) {
				throw new Error(`Cannot merge loose file cleanly due to conflicts in: ${relPath}`);
			}
			finalData = merged.data;
			finalMode = a.mode;
		} else {
			throw new Error(`Cannot merge loose file cleanly due to conflicts in: ${relPath}`);
		}

		const tmpDir = await mkdtemp(join(tmpdir(), "herald-loose-plan-"));
		try {
			const pBefore = liveData ? join(tmpDir, "before") : "/dev/null";
			const pAfter = finalData ? join(tmpDir, "after") : "/dev/null";
			if (liveData) await writeFile(pBefore, liveData);
			if (finalData) await writeFile(pAfter, finalData);
			const [patchRes, numRes] = await Promise.all([
				runGitBuffer(["diff", "--no-index", "--binary", "--no-color", "--", pBefore, pAfter], { signal }),
				runGitBuffer(["diff", "--no-index", "--numstat", "--", pBefore, pAfter], { signal }),
			]);
			const patch = patchRes.stdout
				.toString("utf8")
				.replace(/^diff --git [^\n]+/m, `diff --git a/${relPath} b/${relPath}`)
				.replace(/^--- [^\n]+/m, liveData ? `--- a/${relPath}` : "--- /dev/null")
				.replace(/^\+\+\+ [^\n]+/m, finalData ? `+++ b/${relPath}` : "+++ /dev/null");
			if (patch) diffChunks.push(patch);
			const [addRaw, delRaw] = numRes.stdout.toString("utf8").trim().split("\t");
			const additions = addRaw === "-" ? 0 : Number(addRaw) || 0;
			const deletions = delRaw === "-" ? 0 : Number(delRaw) || 0;
			const afterDigest = finalData && finalMode ? hashFileEntry(finalMode, finalData) : null;
			updates.push({
				relRoot: member.relRoot,
				memberRoot: originRoot,
				path: relPath,
				displayPath: relPath,
				status: !liveData ? "added" : !finalData ? "deleted" : "modified",
				mode: finalMode,
				beforeDigest,
				afterDigest,
				data: finalData,
				additions,
				deletions,
			});
		} finally {
			await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		}
	}

	return { stamp, updates, diffText: diffChunks.join("") };
}

export async function planDelivery(options: PlanDeliveryOptions): Promise<DeliveryPlan> {
	const { sessionDir, snapId, mode = "merge", paths, hunks, signal } = options;
	const manifest = await readSnap(sessionDir, snapId);
	if (!manifest) {
		throw new Error(`Snapshot ${snapId} not found.`);
	}
	const selection = parseDeliverySelection(paths, hunks);
	const partialSelection = selection !== undefined;
	const opId = generateDeliverOpId();

	const memberStamps: Record<string, TargetStamp> = {};
	const allUpdates: PlannedFileUpdate[] = [];
	const diffChunks: string[] = [];

	for (const member of manifest.members) {
		const res =
			member.vcs === "loose"
				? await planLooseMember({
						sessionDir,
						member,
						originRoot: manifest.originRoot,
						mode,
						selection,
						signal,
					})
				: await planGitMember({
						member,
						originRoot: manifest.originRoot,
						mode,
						selection,
						signal,
					});
		memberStamps[member.relRoot] = res.stamp;
		allUpdates.push(...res.updates);
		if (res.diffText) diffChunks.push(res.diffText);
	}

	if (selection && selection.missing.size > 0) {
		throw new Error(`Selected paths not changed in snapshot ${snapId}: ${[...selection.missing].sort().join(", ")}`);
	}
	if (allUpdates.length === 0) {
		throw new Error(`No changes to deliver from snapshot ${snapId}.`);
	}

	const changedFiles: WorkspaceFileChange[] = allUpdates.map((u) => ({
		path: u.displayPath,
		status: u.status,
		additions: u.additions,
		deletions: u.deletions,
	}));
	const additions = allUpdates.reduce((sum, u) => sum + u.additions, 0);
	const deletions = allUpdates.reduce((sum, u) => sum + u.deletions, 0);

	const beforeDigests: Record<string, string | null> = {};
	const expectedDigests: Record<string, string | null> = {};
	for (const u of allUpdates) {
		beforeDigests[u.displayPath] = u.beforeDigest;
		expectedDigests[u.displayPath] = u.afterDigest;
	}

	const rawFullDiff = diffChunks.join("");
	const escapedFullDiff = escapeTerminalDiff(rawFullDiff);
	const escapedBytes = Buffer.byteLength(escapedFullDiff, "utf8");
	const escapedLines = escapedFullDiff.split("\n").length;
	const viewClipped = escapedBytes > MAX_INLINE_DIFF_BYTES || escapedLines > MAX_INLINE_DIFF_LINES;

	let fullDiffPath: string | undefined;
	if (viewClipped) {
		const deliveriesDir = join(sessionDir, "deliveries");
		await mkdir(deliveriesDir, { recursive: true, mode: 0o700 });
		await chmod(deliveriesDir, 0o700).catch(() => {});
		fullDiffPath = join(deliveriesDir, `${opId}.diff`);
		const tempDiff = `${fullDiffPath}.${process.pid}.${++fileWriteSeq}.tmp`;
		try {
			await writeFile(tempDiff, escapedFullDiff, { encoding: "utf8", mode: 0o400 });
			await chmod(tempDiff, 0o400);
			await rename(tempDiff, fullDiffPath);
		} catch (error) {
			await tryUnlink(tempDiff);
			throw error;
		}
	}

	const fullView = buildSummaryView({
		opId,
		snapId,
		originRoot: manifest.originRoot,
		mode,
		partialSelection,
		updates: allUpdates,
		additions,
		deletions,
		escapedFullDiff,
		fullDiffPath,
		clip: false,
	});
	const summaryView = viewClipped
		? buildSummaryView({
				opId,
				snapId,
				originRoot: manifest.originRoot,
				mode,
				partialSelection,
				updates: allUpdates,
				additions,
				deletions,
				escapedFullDiff,
				fullDiffPath,
				clip: true,
			})
		: fullView;

	const planDigest = fingerprintJson({
		snapId,
		originRoot: manifest.originRoot,
		mode,
		partialSelection,
		beforeDigests,
		expectedDigests,
		memberStamps,
	});

	return {
		opId,
		snapId,
		parentSessionId: manifest.parentSessionId,
		originRoot: manifest.originRoot,
		mode,
		partialSelection,
		...(paths !== undefined && { selectedPaths: [...paths] }),
		...(hunks !== undefined && { selectedHunks: [...hunks] }),
		memberStamps,
		updates: allUpdates,
		changedFiles,
		additions,
		deletions,
		diff: viewClipped ? summaryView : escapedFullDiff,
		viewClipped,
		...(fullDiffPath !== undefined && { fullDiffPath }),
		fullView,
		summaryView,
		beforeDigests,
		expectedDigests,
		planDigest,
	};
}

// ---------------------------------------------------------------------------
// Execute Delivery (confirmed, locked, stamp-reverified, atomic ledger)
// ---------------------------------------------------------------------------

// Only the fault hook can unwind with a live PID before the write loop starts.
// Never infer local ownership merely from PID equality (other isolates share it).
const interruptedBeforeWrite = new Set<DeliverOpId>();

export interface ExecuteDeliveryOptions {
	observe?: (step: "Arm" | "Write" | "Verified" | "Finish" | "Interrupt") => void;
	ledgerDir?: string;
	sessionDir: string;
	snapId: SnapId;
	mode?: "merge" | "exact";
	paths?: readonly string[];
	hunks?: readonly number[];
	confirm: (plan: DeliveryPlan) => Promise<boolean>;
	signal?: AbortSignal;
	/** Optional hook fired immediately after arming in deliveries-v2.sqlite (useful for crash-recovery testing). */
	onArmed?: (opId: DeliverOpId, plan: DeliveryPlan) => Promise<void> | void;
}

export interface ExecuteDeliveryResult {
	ok: boolean;
	opId: DeliverOpId;
	phase: DeliveryOpPhase;
	plan: DeliveryPlan;
	appliedFiles: number;
	declined?: boolean;
	error?: string;
}

async function withRepoLocks<T>(repoRoots: readonly string[], fn: () => Promise<T>): Promise<T> {
	const sorted = [...new Set(repoRoots.map((r) => resolve(r)))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	const step = (idx: number): Promise<T> => {
		const root = sorted[idx];
		if (!root) return fn();
		return withRepoLock(root, () => step(idx + 1));
	};
	return step(0);
}

function stampsMatch(a: TargetStamp, b: TargetStamp): boolean {
	return (
		a.vcs === b.vcs &&
		a.sourceDigest === b.sourceDigest &&
		a.indexHash === b.indexHash &&
		a.head === b.head &&
		a.jjOpId === b.jjOpId
	);
}

async function applyFileUpdate(update: PlannedFileUpdate): Promise<void> {
	validateSnapshotPath(update.path);
	const fullPath = join(update.memberRoot, update.path);
	await assertSafeParentDirs(update.memberRoot, update.path, update.status !== "deleted");

	// Re-verify target file digest before mutating it
	const currentDigest = await readDiskEntryDigest(update.memberRoot, update.path);
	if (currentDigest !== update.beforeDigest) {
		throw new Error(`Delivery target file changed before write: ${update.displayPath}`);
	}

	if (update.status === "deleted" || update.data === null || update.mode === null) {
		await unlink(fullPath);
		return;
	}

	if (update.mode === "120000") {
		const existing = await ignoreNotFound(lstat(fullPath), undefined);
		if (existing) {
			if (existing.isDirectory()) throw new Error(`Cannot replace directory with symlink: ${update.displayPath}`);
			await unlink(fullPath);
		}
		await symlink(update.data.toString("utf8"), fullPath);
		return;
	}

	const existing = await ignoreNotFound(lstat(fullPath), undefined);
	if (existing?.isDirectory()) {
		throw new Error(`Cannot overwrite directory with file: ${update.displayPath}`);
	}
	const fileMode = update.mode === "100755" ? 0o755 : 0o644;
	const tempPath = join(dirname(fullPath), `.herald-deliver-${process.pid}-${++fileWriteSeq}.tmp`);
	try {
		await writeFile(tempPath, update.data, { mode: fileMode });
		await chmod(tempPath, fileMode);
		await rename(tempPath, fullPath);
	} catch (error) {
		await tryUnlink(tempPath);
		throw error;
	}
}

export async function executeDelivery(options: ExecuteDeliveryOptions): Promise<ExecuteDeliveryResult> {
	const { sessionDir, snapId, mode = "merge", paths, hunks, confirm, signal, onArmed } = options;
	const ledgerDir = options.ledgerDir ?? defaultLedgerDir(sessionDir);
	const journal = new DeliveryJournal(ledgerDir);

	try {
		const plan = await planDelivery({ sessionDir, snapId, mode, paths, hunks, signal });

		// Fail fast if an unresolved v1 or v2 operation already blocks this originRoot
		journal.assertNoActiveBlockers(plan.originRoot);

		const storedPayload: StoredDeliveryPayload = {
			opId: plan.opId,
			sessionId: plan.parentSessionId,
			snapId: plan.snapId,
			originRoot: plan.originRoot,
			mode: plan.mode,
			partialSelection: plan.partialSelection,
			changedPaths: plan.updates.map((u) => u.displayPath),
			beforeDigests: plan.beforeDigests,
			expectedDigests: plan.expectedDigests,
			memberStamps: plan.memberStamps,
			planDigest: plan.planDigest,
		};

		const approved = await confirm(plan);
		if (!approved) {
			journal.recordDeclined(storedPayload);
			return {
				ok: false,
				opId: plan.opId,
				phase: "declined",
				plan,
				appliedFiles: 0,
				declined: true,
			};
		}

		const memberRoots = [
			plan.originRoot,
			...Object.keys(plan.memberStamps)
				.filter((rel) => rel !== "." && rel !== ":loose")
				.map((rel) => join(plan.originRoot, rel)),
		];

		return await withRepoLocks(memberRoots, async () => {
			// Re-verify v1 & v2 blockers and observeOriginStamp under lock before arming
			journal.assertNoActiveBlockers(plan.originRoot);

			for (const [relRoot, plannedStamp] of Object.entries(plan.memberStamps)) {
				const memberRoot = relRoot === "." || relRoot === ":loose" ? plan.originRoot : join(plan.originRoot, relRoot);
				const currentStamp = await observeOriginStamp(memberRoot, { signal });
				if (!stampsMatch(plannedStamp, currentStamp)) {
					throw new Error(
						`Origin state at ${memberRoot} drifted after delivery plan was approved. Re-plan delivery before writing.`,
					);
				}
			}

			// Arm in deliveries-v2.sqlite BEFORE writing any file
			journal.arm(storedPayload);
			observeStep(options.observe, "Arm");

			// Allow test hook to simulate crash immediately after arming (keeps phase === 'armed')
			if (onArmed) {
				try {
					await onArmed(plan.opId, plan);
				} catch (error) {
					interruptedBeforeWrite.add(plan.opId);
					throw error;
				}
			}

			try {
				for (const update of plan.updates) {
					await applyFileUpdate(update);
					observeStep(options.observe, "Write");
				}

				// Post-write verification: confirm every file digest matches expectedDigests
				for (const update of plan.updates) {
					const actualDigest = await readDiskEntryDigest(update.memberRoot, update.path);
					if (actualDigest !== update.afterDigest) {
						throw new Error(
							`Post-write digest mismatch for ${update.displayPath}: expected ${update.afterDigest ?? "deleted"}, got ${actualDigest ?? "deleted"}.`,
						);
					}
				}

				// Verify .git/index was NOT touched on any Git or colocated-jj member
				for (const [relRoot, plannedStamp] of Object.entries(plan.memberStamps)) {
					if (plannedStamp.vcs !== "git" && plannedStamp.vcs !== "colocated-jj") continue;
					const memberRoot = relRoot === "." ? plan.originRoot : join(plan.originRoot, relRoot);
					const postStamp = await observeOriginStamp(memberRoot, { signal });
					if (postStamp.indexHash !== plannedStamp.indexHash) {
						throw new Error(`Git index changed unexpectedly during delivery on ${memberRoot}.`);
					}
				}

				observeStep(options.observe, "Verified");
				journal.transition(plan.opId, ["armed"], "applied", `Applied ${plan.updates.length} file(s).`);
				observeStep(options.observe, "Finish");
				return {
					ok: true,
					opId: plan.opId,
					phase: "applied",
					plan,
					appliedFiles: plan.updates.length,
				};
			} catch (error) {
				// Leave operation unresolved (`uncertain`) so caller must explicitly inspect & reconcile
				try {
					journal.transition(plan.opId, ["armed"], "uncertain", `Write interrupted: ${errorMessage(error)}`);
					observeStep(options.observe, "Interrupt");
				} catch {}
				throw error;
			}
		});
	} finally {
		journal.close();
	}
}

// ---------------------------------------------------------------------------
// List & Reconcile Delivery Operations
// ---------------------------------------------------------------------------

export interface ListDeliveryOperationsOptions {
	ledgerDir?: string;
	sessionDir?: string;
	originRoot?: string;
	phase?: DeliveryOpPhase | readonly DeliveryOpPhase[];
}

export async function listDeliveryOperations(
	options: ListDeliveryOperationsOptions,
): Promise<DeliveryOperationRecord[]> {
	const ledgerDir = options.ledgerDir ?? (options.sessionDir ? defaultLedgerDir(options.sessionDir) : undefined);
	if (!ledgerDir) {
		throw new Error("listDeliveryOperations requires ledgerDir or sessionDir.");
	}
	const canonicalOrigin = options.originRoot
		? await ignoreNotFound(realpath(options.originRoot), options.originRoot)
		: undefined;
	const journal = new DeliveryJournal(ledgerDir);
	try {
		return journal.list({ originRoot: canonicalOrigin, phase: options.phase });
	} finally {
		journal.close();
	}
}

export interface ReconcileDeliveryOptions {
	observe?: (step: "View" | "Refuse" | "Scan" | "Inspect" | "Accept") => void;
	ledgerDir?: string;
	sessionDir?: string;
	acceptCurrent: boolean;
	note?: string;
}

export interface ReconcileDeliveryResult {
	op: DeliveryOperationRecord;
	observed: Array<{ path: string; state: "before" | "after" | "other" }>;
	reconciled: boolean;
}

export async function reconcileDelivery(
	opId: DeliverOpId,
	options: ReconcileDeliveryOptions,
): Promise<ReconcileDeliveryResult> {
	if (!isDeliverOpId(opId)) {
		throw new Error(`Invalid DeliverOpId: ${opId}`);
	}
	const ledgerDir = options.ledgerDir ?? (options.sessionDir ? defaultLedgerDir(options.sessionDir) : undefined);
	if (!ledgerDir) {
		throw new Error("reconcileDelivery requires ledgerDir or sessionDir.");
	}

	const journal = new DeliveryJournal(ledgerDir);
	try {
		const op = journal.get(opId);
		if (!op) {
			throw new Error(`Delivery operation ${opId} not found.`);
		}
		if (op.phase !== "armed" && op.phase !== "uncertain") {
			throw new Error(`Delivery operation ${opId} is in phase "${op.phase}" and does not require reconciliation.`);
		}

		// Decide before the first await: a writer could finish halfway through the scan.
		// An uncertain transition already ends the write loop; armed requires exit evidence.
		const readOnly = op.phase === "armed" && !interruptedBeforeWrite.has(opId) && !confirmedProcessExit(op.pid);
		if (readOnly && options.acceptCurrent) {
			observeStep(options.observe, "Refuse");
			throw new Error(`Delivery ${opId} may still be writing. Confirm writer exit before accepting current state.`);
		}
		observeStep(options.observe, readOnly ? "View" : "Scan");
		const observed: Array<{ path: string; state: "before" | "after" | "other" }> = [];
		for (const displayPath of op.changedPaths) {
			const before = op.beforeDigests[displayPath] ?? null;
			const after = op.expectedDigests[displayPath] ?? null;
			try {
				const actual = await readDiskEntryDigest(op.originRoot, displayPath);
				const state: "before" | "after" | "other" = actual === after ? "after" : actual === before ? "before" : "other";
				observed.push({ path: displayPath, state });
			} catch {
				observed.push({ path: displayPath, state: "other" });
			}
		}

		if (readOnly) return { op, observed, reconciled: false };

		if (options.acceptCurrent) {
			const updated = journal.transition(
				opId,
				["armed", "uncertain"],
				"reconciled",
				options.note ?? "User accepted current target state during reconciliation.",
			);
			interruptedBeforeWrite.delete(opId);
			observeStep(options.observe, "Accept");
			return { op: updated, observed, reconciled: true };
		}

		const updated =
			op.phase === "armed"
				? journal.transition(
						opId,
						["armed"],
						"uncertain",
						options.note ?? "Marked uncertain; awaiting explicit user reconciliation.",
					)
				: op;
		interruptedBeforeWrite.delete(opId);
		observeStep(options.observe, "Inspect");
		return { op: updated, observed, reconciled: false };
	} finally {
		journal.close();
	}
}

// ---------------------------------------------------------------------------
// Ergonomic DeliveryEngine facade
// ---------------------------------------------------------------------------

export class DeliveryEngine {
	readonly ledgerDir: string;

	constructor(
		readonly sessionDir: string,
		ledgerDir?: string,
	) {
		this.ledgerDir = ledgerDir ?? defaultLedgerDir(sessionDir);
	}

	observe(repoRoot: string, options?: { signal?: AbortSignal }): Promise<TargetStamp> {
		return observeOriginStamp(repoRoot, options);
	}

	plan(options: Omit<PlanDeliveryOptions, "sessionDir">): Promise<DeliveryPlan> {
		return planDelivery({ ...options, sessionDir: this.sessionDir });
	}

	execute(options: Omit<ExecuteDeliveryOptions, "sessionDir" | "ledgerDir">): Promise<ExecuteDeliveryResult> {
		return executeDelivery({ ...options, sessionDir: this.sessionDir, ledgerDir: this.ledgerDir });
	}

	list(filter?: { originRoot?: string; phase?: DeliveryOpPhase | readonly DeliveryOpPhase[] }) {
		return listDeliveryOperations({ ...filter, ledgerDir: this.ledgerDir });
	}

	reconcile(opId: DeliverOpId, options: { acceptCurrent: boolean; note?: string }) {
		return reconcileDelivery(opId, { ...options, ledgerDir: this.ledgerDir });
	}
}
