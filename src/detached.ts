import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";
import { isNonBlankString, isNonNegInt, isPlainRecord } from "./io.ts";
import { SqliteLedger } from "./sqlite-ledger.ts";
import { LEGACY_OR_SNAP_REF, sanitizeInline, uuid, validWork } from "./types.ts";

export const DETACHED_REF = /^d:[a-f0-9]{24}$/;
export const DETACHED_USAGE =
	"Usage: /herald detach [list | status <workId|d:...> | stop <workId|d:...> | adopt <workId|d:...> | <workId> <task>]";

const GRANT_REF_RE = /^g:[a-f0-9]{24}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const RESERVED_SUBCOMMANDS = new Set(["list", "status", "stop", "adopt"]);
const DETACHED_STORAGE_BROKEN =
	"Detached work journal missing or damaged. Inspect the private storage; no automatic recovery.";

export type DetachedStatus = "running" | "completed" | "failed" | "stopped";
const DETACHED_STATUSES: readonly DetachedStatus[] = ["running", "completed", "failed", "stopped"];

const DETACHED_SCHEMA = `
	CREATE TABLE IF NOT EXISTS detached_works(
		id TEXT PRIMARY KEY,
		token_hash TEXT NOT NULL,
		work_id TEXT NOT NULL,
		origin TEXT NOT NULL,
		source_parent_id TEXT NOT NULL,
		runner_parent_id TEXT NOT NULL,
		grant_id TEXT NOT NULL,
		core_id TEXT NOT NULL,
		socket TEXT NOT NULL,
		terminal_id TEXT NOT NULL,
		created_ms INTEGER NOT NULL,
		provider TEXT NOT NULL,
		model TEXT NOT NULL,
		thinking TEXT NOT NULL,
		task TEXT NOT NULL,
		status TEXT NOT NULL,
		latest_revision TEXT,
		summary TEXT,
		adopted_by TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT;
	CREATE UNIQUE INDEX IF NOT EXISTS running_detached ON detached_works(origin, work_id) WHERE status = 'running';
	CREATE INDEX IF NOT EXISTS detached_origin ON detached_works(origin, created_at DESC);
`;

export interface DetachedWorkRecord {
	id: string;
	tokenHash: string;
	workId: string;
	origin: string;
	sourceParentId: string;
	runnerParentId: string;
	grantId: string;
	coreId: string;
	socket: string;
	terminalId: string;
	createdMs: number;
	provider: string;
	model: string;
	thinking: string;
	task: string;
	status: DetachedStatus;
	latestRevision?: string;
	summary?: string;
	adoptedBy: string[];
	createdAt: number;
	updatedAt: number;
}

export interface DetachedCreateInput {
	workId: string;
	origin: string;
	sourceParentId: string;
	runnerParentId: string;
	grantId: string;
	coreId: string;
	socket: string;
	terminalId: string;
	createdMs: number;
	provider: string;
	model: string;
	thinking: string;
	task: string;
}

export type DetachedCommand =
	| { action: "list" }
	| { action: "status"; selector: string }
	| { action: "stop"; selector: string }
	| { action: "adopt"; selector: string }
	| { action: "start"; workId: string; task: string };

function sha256Hex(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function isValidWorkId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && validWork({ workId: value });
}

function isValidSelector(value: string): boolean {
	return DETACHED_REF.test(value) || isValidWorkId(value);
}

function decodeDetachedRow(row: unknown): DetachedWorkRecord {
	if (
		!isPlainRecord(row) ||
		typeof row.id !== "string" ||
		!DETACHED_REF.test(row.id) ||
		typeof row.token_hash !== "string" ||
		!SHA256_HEX_RE.test(row.token_hash) ||
		!isValidWorkId(row.work_id) ||
		typeof row.origin !== "string" ||
		!row.origin ||
		typeof row.source_parent_id !== "string" ||
		!row.source_parent_id ||
		typeof row.runner_parent_id !== "string" ||
		!uuid.test(row.runner_parent_id) ||
		typeof row.grant_id !== "string" ||
		!GRANT_REF_RE.test(row.grant_id) ||
		typeof row.core_id !== "string" ||
		typeof row.socket !== "string" ||
		typeof row.terminal_id !== "string" ||
		!isNonNegInt(row.created_ms) ||
		typeof row.provider !== "string" ||
		!row.provider ||
		typeof row.model !== "string" ||
		!row.model ||
		typeof row.thinking !== "string" ||
		!row.thinking ||
		typeof row.task !== "string" ||
		!isNonBlankString(row.task) ||
		!(
			row.latest_revision === null ||
			(typeof row.latest_revision === "string" && LEGACY_OR_SNAP_REF.test(row.latest_revision))
		) ||
		!(row.summary === null || typeof row.summary === "string") ||
		typeof row.adopted_by !== "string" ||
		!isNonNegInt(row.created_at) ||
		!isNonNegInt(row.updated_at)
	) {
		throw new Error(DETACHED_STORAGE_BROKEN);
	}

	const status = DETACHED_STATUSES.find((candidate) => candidate === row.status);
	if (!status) throw new Error(DETACHED_STORAGE_BROKEN);

	let parsedAdopted: unknown;
	try {
		parsedAdopted = JSON.parse(row.adopted_by);
	} catch {
		throw new Error(DETACHED_STORAGE_BROKEN);
	}
	if (!Array.isArray(parsedAdopted) || !parsedAdopted.every((item) => typeof item === "string" && item.length > 0)) {
		throw new Error(DETACHED_STORAGE_BROKEN);
	}

	return {
		id: row.id,
		tokenHash: row.token_hash,
		workId: row.work_id,
		origin: row.origin,
		sourceParentId: row.source_parent_id,
		runnerParentId: row.runner_parent_id,
		grantId: row.grant_id,
		coreId: row.core_id,
		socket: row.socket,
		terminalId: row.terminal_id,
		createdMs: row.created_ms,
		provider: row.provider,
		model: row.model,
		thinking: row.thinking,
		task: row.task,
		status,
		...(typeof row.latest_revision === "string" ? { latestRevision: row.latest_revision } : {}),
		...(typeof row.summary === "string" ? { summary: row.summary } : {}),
		adoptedBy: parsedAdopted,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

export class DetachedJournal {
	readonly ledger: SqliteLedger;

	constructor(sessionDir: string) {
		const dir = join(dirname(sessionDir), ".detached");
		this.ledger = new SqliteLedger({
			dir,
			file: join(dir, "ledger.sqlite"),
			schemaSql: DETACHED_SCHEMA,
			brokenMessage: DETACHED_STORAGE_BROKEN,
			ensureParentDir: true,
		});
	}

	close(): void {
		this.ledger.close();
	}

	create(input: DetachedCreateInput): { record: DetachedWorkRecord; token: string } {
		if (
			!isValidWorkId(input.workId) ||
			!input.origin ||
			!input.sourceParentId ||
			!uuid.test(input.runnerParentId) ||
			!GRANT_REF_RE.test(input.grantId) ||
			!isNonNegInt(input.createdMs) ||
			!input.provider ||
			!input.model ||
			!input.thinking ||
			!isNonBlankString(input.task)
		) {
			throw new Error("Invalid detached work specification.");
		}

		const id = `d:${randomBytes(12).toString("hex")}`;
		const token = randomBytes(32).toString("hex");
		const tokenHash = sha256Hex(token);

		const record = this.ledger.write((ctx) => {
			const existing = ctx
				.stmt("SELECT id FROM detached_works WHERE origin = ? AND work_id = ? AND status = 'running'")
				.get(input.origin, input.workId);
			if (existing) {
				throw new Error(`Detached work for ${input.workId} is already running.`);
			}

			const now = Date.now();
			ctx
				.stmt(
					`INSERT INTO detached_works(
					id, token_hash, work_id, origin, source_parent_id, runner_parent_id, grant_id,
					core_id, socket, terminal_id, created_ms,
					provider, model, thinking, task, status,
					latest_revision, summary, adopted_by, created_at, updated_at
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', NULL, NULL, '[]', ?, ?)`,
				)
				.run(
					id,
					tokenHash,
					input.workId,
					input.origin,
					input.sourceParentId,
					input.runnerParentId,
					input.grantId,
					input.coreId,
					input.socket,
					input.terminalId,
					input.createdMs,
					input.provider,
					input.model,
					input.thinking,
					input.task,
					now,
					now,
				);
			return decodeDetachedRow(ctx.stmt("SELECT * FROM detached_works WHERE id = ?").get(id));
		});

		return { record, token };
	}

	attachTerminal(
		id: string,
		terminal: { coreId: string; socket: string; terminalId: string; createdMs: number },
	): DetachedWorkRecord | undefined {
		if (!DETACHED_REF.test(id) || !this.ledger.exists()) return undefined;
		if (!isNonNegInt(terminal.createdMs)) throw new Error("Invalid detached terminal metadata.");
		return this.ledger.write((ctx) => {
			const row = ctx.stmt("SELECT * FROM detached_works WHERE id = ?").get(id);
			if (!row) return undefined;
			decodeDetachedRow(row);
			ctx
				.stmt(
					"UPDATE detached_works SET core_id = ?, socket = ?, terminal_id = ?, created_ms = ?, updated_at = ? WHERE id = ?",
				)
				.run(terminal.coreId, terminal.socket, terminal.terminalId, terminal.createdMs, Date.now(), id);
			return decodeDetachedRow(ctx.stmt("SELECT * FROM detached_works WHERE id = ?").get(id));
		});
	}

	authenticate(id: string, token: string, runnerParentId: string, origin: string): DetachedWorkRecord | undefined {
		if (!DETACHED_REF.test(id) || !token || !uuid.test(runnerParentId) || !origin || !this.ledger.exists()) {
			return undefined;
		}
		return this.ledger.read((ctx) => {
			const row = ctx.stmt("SELECT * FROM detached_works WHERE id = ?").get(id);
			if (!row) return undefined;
			const record = decodeDetachedRow(row);
			if (record.status !== "running" || record.runnerParentId !== runnerParentId || record.origin !== origin) {
				return undefined;
			}
			const actual = Buffer.from(sha256Hex(token), "hex");
			const expected = Buffer.from(record.tokenHash, "hex");
			if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return undefined;
			return record;
		});
	}

	finish(
		id: string,
		status: "completed" | "failed" | "stopped",
		latestRevision?: string,
		summary?: string,
	): DetachedWorkRecord | undefined {
		if (!DETACHED_REF.test(id) || !this.ledger.exists()) return undefined;
		if (latestRevision !== undefined && !LEGACY_OR_SNAP_REF.test(latestRevision)) {
			throw new Error("Invalid latest revision reference.");
		}
		return this.ledger.write((ctx) => {
			const row = ctx.stmt("SELECT * FROM detached_works WHERE id = ?").get(id);
			if (!row) return undefined;
			const current = decodeDetachedRow(row);
			if (current.status !== "running") return current;
			const nextRevision = latestRevision ?? current.latestRevision ?? null;
			const nextSummary = summary !== undefined ? summary.slice(0, 4000) : (current.summary ?? null);
			ctx
				.stmt("UPDATE detached_works SET status = ?, latest_revision = ?, summary = ?, updated_at = ? WHERE id = ?")
				.run(status, nextRevision, nextSummary, Date.now(), id);
			return decodeDetachedRow(ctx.stmt("SELECT * FROM detached_works WHERE id = ?").get(id));
		});
	}

	markAdopted(id: string, adopterParentId: string): DetachedWorkRecord {
		if (!DETACHED_REF.test(id) || !adopterParentId) {
			throw new Error("Invalid detached adoption target.");
		}
		return this.ledger.write((ctx) => {
			const row = ctx.stmt("SELECT * FROM detached_works WHERE id = ?").get(id);
			if (!row) throw new Error(`Detached work ${id} not found.`);
			const current = decodeDetachedRow(row);
			if (current.adoptedBy.includes(adopterParentId)) return current;
			const nextAdopted = [...current.adoptedBy, adopterParentId];
			ctx
				.stmt("UPDATE detached_works SET adopted_by = ?, updated_at = ? WHERE id = ?")
				.run(JSON.stringify(nextAdopted), Date.now(), id);
			return decodeDetachedRow(ctx.stmt("SELECT * FROM detached_works WHERE id = ?").get(id));
		});
	}

	find(origin: string, selector: string): DetachedWorkRecord | undefined {
		if (!origin || !selector || !this.ledger.exists()) return undefined;
		return this.ledger.read((ctx) => {
			const row = DETACHED_REF.test(selector)
				? ctx.stmt("SELECT * FROM detached_works WHERE origin = ? AND id = ?").get(origin, selector)
				: ctx
						.stmt(
							"SELECT * FROM detached_works WHERE origin = ? AND work_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
						)
						.get(origin, selector);
			return row ? decodeDetachedRow(row) : undefined;
		});
	}

	list(origin: string): DetachedWorkRecord[] {
		if (!origin || !this.ledger.exists()) return [];
		return this.ledger.read((ctx) =>
			ctx
				.stmt("SELECT * FROM detached_works WHERE origin = ? ORDER BY created_at DESC, rowid DESC")
				.all(origin)
				.map(decodeDetachedRow),
		);
	}
}

export function parseDetachedArgs(input: string): DetachedCommand {
	const trimmed = input.trim();
	if (!trimmed) return { action: "list" };

	const firstMatch = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
	const first = firstMatch?.[1] ?? "";
	const tail = (firstMatch?.[2] ?? "").trim();

	if (first === "list") {
		if (tail) throw new Error(DETACHED_USAGE);
		return { action: "list" };
	}

	if (first === "status" || first === "stop" || first === "adopt") {
		const parts = tail ? tail.split(/\s+/) : [];
		if (parts.length !== 1 || !parts[0] || !isValidSelector(parts[0])) {
			throw new Error(DETACHED_USAGE);
		}
		return { action: first, selector: parts[0] };
	}

	if (RESERVED_SUBCOMMANDS.has(first) || !isValidWorkId(first) || !isNonBlankString(tail)) {
		throw new Error(DETACHED_USAGE);
	}

	return { action: "start", workId: first, task: tail };
}

export function formatDetachedRecord(record: DetachedWorkRecord): string {
	const parts = [
		`Detached ${record.id}`,
		`work ${sanitizeInline(record.workId)}`,
		record.status,
		...(record.terminalId ? [`terminal ${sanitizeInline(record.terminalId)}`] : []),
		...(record.latestRevision ? [`revision ${record.latestRevision}`] : []),
		`grant ${record.grantId}`,
		`${sanitizeInline(record.provider)}/${sanitizeInline(record.model)}`,
		...(record.adoptedBy.length ? [`adopted: ${record.adoptedBy.length}`] : []),
	];
	const header = parts.join(" · ");
	return record.summary ? `${header}\n  ${sanitizeInline(record.summary)}` : header;
}
