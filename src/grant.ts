import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { isNonNegInt, isPlainRecord } from "./io.ts";
import { SqliteLedger } from "./sqlite-ledger.ts";
import { sanitizeInline, validWork } from "./types.ts";

export const GRANT_REF = /^g:[a-f0-9]{24}$/;
export const GRANT_ENTRY = "herald:grant-v1";
export const GRANT_USAGE =
	'Usage: /herald grant [list | status [workId] | revoke <workId> | <workId> [--check "CMD"]... [checks=0..32] [repairs=0..16] [reviews=0..16] [usd=LIMIT]]';

const MAX_COMMANDS = 32;
const MAX_COMMAND_LENGTH = 512;
const MAX_CHECKS = 32;
const MAX_REPAIRS = 16;
const MAX_REVIEWS = 16;
const CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const GRANT_STORAGE_BROKEN = "Grant journal missing or damaged. Inspect the private storage; no automatic recovery.";

export type GrantStatus = "active" | "revoked" | "superseded";
const GRANT_STATUSES: readonly GrantStatus[] = ["active", "revoked", "superseded"];

const GRANT_SCHEMA = `
	CREATE TABLE IF NOT EXISTS grants(
		id TEXT PRIMARY KEY,
		parent_id TEXT NOT NULL,
		origin TEXT NOT NULL,
		work_id TEXT NOT NULL,
		commands TEXT NOT NULL,
		max_checks INTEGER NOT NULL,
		max_repairs INTEGER NOT NULL,
		max_reviews INTEGER NOT NULL,
		max_usd REAL,
		used_checks INTEGER NOT NULL DEFAULT 0,
		used_repairs INTEGER NOT NULL DEFAULT 0,
		used_reviews INTEGER NOT NULL DEFAULT 0,
		status TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT;
	CREATE UNIQUE INDEX IF NOT EXISTS active_grant ON grants(parent_id, origin, work_id) WHERE status = 'active';
	CREATE INDEX IF NOT EXISTS grants_scope ON grants(parent_id, origin, created_at DESC);
`;

export interface GrantRecord {
	id: string;
	parentId: string;
	origin: string;
	workId: string;
	commands: string[];
	maxChecks: number;
	maxRepairs: number;
	maxReviews: number;
	maxUsd?: number;
	usedChecks: number;
	usedRepairs: number;
	usedReviews: number;
	status: GrantStatus;
	createdAt: number;
	updatedAt: number;
}

export interface GrantIssueInput {
	parentId: string;
	origin: string;
	workId: string;
	commands: readonly string[];
	maxChecks: number;
	maxRepairs: number;
	maxReviews: number;
	maxUsd?: number;
}

export type GrantCommand =
	| { action: "list"; workId?: string }
	| { action: "revoke"; workId: string }
	| {
			action: "issue";
			workId: string;
			commands: string[];
			checks?: number;
			repairs?: number;
			reviews?: number;
			usd?: number;
	  };

function generateGrantId(): string {
	return `g:${randomBytes(12).toString("hex")}`;
}

function isValidWorkId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && validWork({ workId: value });
}

function normalizeCommands(rawCommands: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of rawCommands) {
		if (typeof raw !== "string") throw new Error("Grant commands must be strings.");
		const cmd = raw.trim();
		if (!cmd || cmd.length > MAX_COMMAND_LENGTH || CONTROL_OR_FORMAT_RE.test(cmd)) {
			throw new Error("Grant commands must be single-line non-empty strings of at most 512 characters.");
		}
		if (!seen.has(cmd)) {
			seen.add(cmd);
			out.push(cmd);
		}
	}
	if (out.length > MAX_COMMANDS) {
		throw new Error(`Use at most ${MAX_COMMANDS} distinct check commands.`);
	}
	return out;
}

function decodeGrantRow(row: unknown): GrantRecord {
	if (
		!isPlainRecord(row) ||
		typeof row.id !== "string" ||
		!GRANT_REF.test(row.id) ||
		typeof row.parent_id !== "string" ||
		!row.parent_id ||
		typeof row.origin !== "string" ||
		!row.origin ||
		!isValidWorkId(row.work_id) ||
		typeof row.commands !== "string" ||
		!isNonNegInt(row.max_checks, MAX_CHECKS) ||
		!isNonNegInt(row.max_repairs, MAX_REPAIRS) ||
		!isNonNegInt(row.max_reviews, MAX_REVIEWS) ||
		!(row.max_usd === null || (typeof row.max_usd === "number" && Number.isFinite(row.max_usd) && row.max_usd > 0)) ||
		!isNonNegInt(row.used_checks) ||
		!isNonNegInt(row.used_repairs) ||
		!isNonNegInt(row.used_reviews) ||
		!isNonNegInt(row.created_at) ||
		!isNonNegInt(row.updated_at)
	) {
		throw new Error(GRANT_STORAGE_BROKEN);
	}
	const status = GRANT_STATUSES.find((candidate) => candidate === row.status);
	if (!status) throw new Error(GRANT_STORAGE_BROKEN);

	let parsedCommands: unknown;
	try {
		parsedCommands = JSON.parse(row.commands);
	} catch {
		throw new Error(GRANT_STORAGE_BROKEN);
	}
	if (!Array.isArray(parsedCommands) || parsedCommands.length > MAX_COMMANDS) {
		throw new Error(GRANT_STORAGE_BROKEN);
	}
	const seen = new Set<string>();
	const commands: string[] = [];
	for (const item of parsedCommands) {
		if (
			typeof item !== "string" ||
			!item ||
			item !== item.trim() ||
			item.length > MAX_COMMAND_LENGTH ||
			CONTROL_OR_FORMAT_RE.test(item) ||
			seen.has(item)
		) {
			throw new Error(GRANT_STORAGE_BROKEN);
		}
		seen.add(item);
		commands.push(item);
	}

	return {
		id: row.id,
		parentId: row.parent_id,
		origin: row.origin,
		workId: row.work_id,
		commands,
		maxChecks: row.max_checks,
		maxRepairs: row.max_repairs,
		maxReviews: row.max_reviews,
		...(typeof row.max_usd === "number" ? { maxUsd: row.max_usd } : {}),
		usedChecks: row.used_checks,
		usedRepairs: row.used_repairs,
		usedReviews: row.used_reviews,
		status,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

function underUsdLimit(record: GrantRecord, knownUsd: number): boolean {
	if (record.maxUsd === undefined) return true;
	return Number.isFinite(knownUsd) && knownUsd < record.maxUsd;
}

export class GrantJournal {
	readonly ledger: SqliteLedger;

	constructor(sessionDir: string) {
		const dir = join(dirname(sessionDir), ".grants");
		this.ledger = new SqliteLedger({
			dir,
			file: join(dir, "ledger.sqlite"),
			schemaSql: GRANT_SCHEMA,
			brokenMessage: GRANT_STORAGE_BROKEN,
			ensureParentDir: true,
		});
	}

	close(): void {
		this.ledger.close();
	}

	issue(input: GrantIssueInput): GrantRecord {
		if (!input.parentId || !input.origin || !isValidWorkId(input.workId)) {
			throw new Error("Invalid grant target.");
		}
		const commands = normalizeCommands(input.commands);
		if (!isNonNegInt(input.maxChecks, MAX_CHECKS)) {
			throw new Error(`checks must be an integer between 0 and ${MAX_CHECKS}.`);
		}
		if (!isNonNegInt(input.maxRepairs, MAX_REPAIRS)) {
			throw new Error(`repairs must be an integer between 0 and ${MAX_REPAIRS}.`);
		}
		if (!isNonNegInt(input.maxReviews, MAX_REVIEWS)) {
			throw new Error(`reviews must be an integer between 0 and ${MAX_REVIEWS}.`);
		}
		if (input.maxUsd !== undefined && (!Number.isFinite(input.maxUsd) || input.maxUsd <= 0)) {
			throw new Error("usd must be a positive finite number.");
		}

		return this.ledger.write((ctx) => {
			const now = Date.now();
			ctx
				.stmt(
					"UPDATE grants SET status = 'superseded', updated_at = ? WHERE parent_id = ? AND origin = ? AND work_id = ? AND status = 'active'",
				)
				.run(now, input.parentId, input.origin, input.workId);

			const id = generateGrantId();
			ctx
				.stmt(
					`INSERT INTO grants(
					id, parent_id, origin, work_id, commands,
					max_checks, max_repairs, max_reviews, max_usd,
					used_checks, used_repairs, used_reviews,
					status, created_at, updated_at
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 'active', ?, ?)`,
				)
				.run(
					id,
					input.parentId,
					input.origin,
					input.workId,
					JSON.stringify(commands),
					input.maxChecks,
					input.maxRepairs,
					input.maxReviews,
					input.maxUsd ?? null,
					now,
					now,
				);
			return decodeGrantRow(ctx.stmt("SELECT * FROM grants WHERE id = ?").get(id));
		});
	}

	revoke(parentId: string, origin: string, workId: string): GrantRecord | undefined {
		if (!this.ledger.exists()) return undefined;
		return this.ledger.write((ctx) => {
			const row = ctx
				.stmt("SELECT * FROM grants WHERE parent_id = ? AND origin = ? AND work_id = ? AND status = 'active'")
				.get(parentId, origin, workId);
			if (!row) return undefined;
			const current = decodeGrantRow(row);
			ctx.stmt("UPDATE grants SET status = 'revoked', updated_at = ? WHERE id = ?").run(Date.now(), current.id);
			return decodeGrantRow(ctx.stmt("SELECT * FROM grants WHERE id = ?").get(current.id));
		});
	}

	transfer(sourceGrantId: string, runnerParentId: string, maxUsd?: number): GrantRecord {
		if (!GRANT_REF.test(sourceGrantId) || !runnerParentId) {
			throw new Error("Invalid grant transfer target.");
		}
		if (maxUsd !== undefined && (!Number.isFinite(maxUsd) || maxUsd <= 0)) {
			throw new Error("usd must be a positive finite number.");
		}
		if (!this.ledger.exists()) {
			throw new Error("Active grant is no longer available.");
		}
		return this.ledger.write((ctx) => {
			const row = ctx.stmt("SELECT * FROM grants WHERE id = ?").get(sourceGrantId);
			if (!row) throw new Error("Active grant is no longer available.");
			const record = decodeGrantRow(row);
			if (record.status !== "active") {
				throw new Error("Active grant is no longer available.");
			}
			const remChecks = Math.max(0, record.maxChecks - record.usedChecks);
			const remRepairs = Math.max(0, record.maxRepairs - record.usedRepairs);
			const remReviews = Math.max(0, record.maxReviews - record.usedReviews);
			if (remChecks === 0 && remRepairs === 0 && remReviews === 0) {
				throw new Error("Active grant has no remaining allowances to transfer.");
			}
			const transferredUsd =
				maxUsd !== undefined ? (record.maxUsd !== undefined ? Math.min(record.maxUsd, maxUsd) : maxUsd) : record.maxUsd;

			const now = Date.now();
			ctx.stmt("UPDATE grants SET status = 'revoked', updated_at = ? WHERE id = ?").run(now, record.id);
			ctx
				.stmt(
					"UPDATE grants SET status = 'superseded', updated_at = ? WHERE parent_id = ? AND origin = ? AND work_id = ? AND status = 'active'",
				)
				.run(now, runnerParentId, record.origin, record.workId);

			const id = generateGrantId();
			ctx
				.stmt(
					`INSERT INTO grants(
					id, parent_id, origin, work_id, commands,
					max_checks, max_repairs, max_reviews, max_usd,
					used_checks, used_repairs, used_reviews,
					status, created_at, updated_at
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 'active', ?, ?)`,
				)
				.run(
					id,
					runnerParentId,
					record.origin,
					record.workId,
					JSON.stringify(record.commands),
					remChecks,
					remRepairs,
					remReviews,
					transferredUsd ?? null,
					now,
					now,
				);
			return decodeGrantRow(ctx.stmt("SELECT * FROM grants WHERE id = ?").get(id));
		});
	}

	active(
		parentId: string,
		origin: string,
		workId: string,
		visibleGrantIds?: ReadonlySet<string>,
	): GrantRecord | undefined {
		if (!this.ledger.exists()) return undefined;
		return this.ledger.read((ctx) => {
			const row = ctx
				.stmt("SELECT * FROM grants WHERE parent_id = ? AND origin = ? AND work_id = ? AND status = 'active'")
				.get(parentId, origin, workId);
			if (!row) return undefined;
			const record = decodeGrantRow(row);
			return visibleGrantIds && !visibleGrantIds.has(record.id) ? undefined : record;
		});
	}

	list(parentId: string, origin: string, visibleGrantIds?: ReadonlySet<string>): GrantRecord[] {
		if (!this.ledger.exists()) return [];
		return this.ledger.read((ctx) => {
			const rows = ctx
				.stmt("SELECT * FROM grants WHERE parent_id = ? AND origin = ? ORDER BY created_at DESC, rowid DESC")
				.all(parentId, origin)
				.map(decodeGrantRow);
			return visibleGrantIds ? rows.filter((record) => visibleGrantIds.has(record.id)) : rows;
		});
	}

	private consumeQuota(
		grantId: string,
		knownUsd: number,
		kind: "checks" | "repairs" | "reviews",
		requiredCommands?: readonly string[],
		requireNonEmptyCommands = false,
	): boolean {
		if (!GRANT_REF.test(grantId) || !this.ledger.exists()) return false;
		return this.ledger.write((ctx) => {
			const row = ctx.stmt("SELECT * FROM grants WHERE id = ?").get(grantId);
			if (!row) return false;
			const record = decodeGrantRow(row);
			if (record.status !== "active" || !underUsdLimit(record, knownUsd)) return false;
			if (requireNonEmptyCommands && (!requiredCommands || requiredCommands.length === 0)) return false;
			if (requiredCommands && !requiredCommands.every((cmd) => record.commands.includes(cmd))) return false;

			if (kind === "checks") {
				if (record.usedChecks >= record.maxChecks) return false;
				ctx
					.stmt("UPDATE grants SET used_checks = used_checks + 1, updated_at = ? WHERE id = ?")
					.run(Date.now(), grantId);
				return true;
			}
			if (kind === "repairs") {
				if (record.usedRepairs >= record.maxRepairs) return false;
				ctx
					.stmt("UPDATE grants SET used_repairs = used_repairs + 1, updated_at = ? WHERE id = ?")
					.run(Date.now(), grantId);
				return true;
			}
			if (record.usedReviews >= record.maxReviews) return false;
			ctx
				.stmt("UPDATE grants SET used_reviews = used_reviews + 1, updated_at = ? WHERE id = ?")
				.run(Date.now(), grantId);
			return true;
		});
	}

	consumeCheck(grantId: string, commands: readonly string[], knownUsd: number): boolean {
		return this.consumeQuota(grantId, knownUsd, "checks", commands, true);
	}

	consumeRepair(grantId: string, extraCommands: readonly string[], knownUsd: number): boolean {
		return this.consumeQuota(grantId, knownUsd, "repairs", extraCommands);
	}

	consumeReview(grantId: string, knownUsd: number): boolean {
		return this.consumeQuota(grantId, knownUsd, "reviews");
	}

	allowPreview(grantId: string, knownUsd: number): boolean {
		if (!GRANT_REF.test(grantId) || !this.ledger.exists()) return false;
		return this.ledger.read((ctx) => {
			const row = ctx.stmt("SELECT * FROM grants WHERE id = ?").get(grantId);
			if (!row) return false;
			const record = decodeGrantRow(row);
			return record.status === "active" && underUsdLimit(record, knownUsd);
		});
	}
}

function parseBoundedInt(raw: string, name: string, max: number): number {
	if (!/^\d+$/.test(raw)) throw new Error(`${name} must be an integer between 0 and ${max}.`);
	const value = Number.parseInt(raw, 10);
	if (!isNonNegInt(value, max)) {
		throw new Error(`${name} must be an integer between 0 and ${max}.`);
	}
	return value;
}

export function parseGrantArgs(input: string): GrantCommand {
	const trimmed = input.trim();
	if (!trimmed) return { action: "list" };

	const firstMatch = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
	const first = firstMatch?.[1] ?? "";
	const tail = (firstMatch?.[2] ?? "").trim();

	if (first === "list") {
		if (tail) throw new Error(GRANT_USAGE);
		return { action: "list" };
	}

	if (first === "status") {
		if (!tail) return { action: "list" };
		const parts = tail.split(/\s+/);
		if (parts.length !== 1 || !isValidWorkId(parts[0])) throw new Error(GRANT_USAGE);
		return { action: "list", workId: parts[0] };
	}

	if (first === "revoke") {
		const parts = tail ? tail.split(/\s+/) : [];
		if (parts.length !== 1 || !isValidWorkId(parts[0])) throw new Error(GRANT_USAGE);
		return { action: "revoke", workId: parts[0] };
	}

	if (!isValidWorkId(first)) throw new Error(GRANT_USAGE);

	const commands: string[] = [];
	let checks: number | undefined;
	let repairs: number | undefined;
	let reviews: number | undefined;
	let usd: number | undefined;

	let remaining = tail;
	while (remaining.length > 0) {
		if (remaining.startsWith("--check")) {
			const checkMatch = /^--check\s+("(?:[^"\\]|\\.)*"|'[^']*')(?=\s|$)/.exec(remaining);
			if (!checkMatch?.[1]) throw new Error(GRANT_USAGE);
			let rawCmd: string;
			if (checkMatch[1].startsWith('"')) {
				try {
					rawCmd = JSON.parse(checkMatch[1]) as string;
				} catch {
					throw new Error(GRANT_USAGE);
				}
			} else {
				rawCmd = checkMatch[1].slice(1, -1);
			}
			const cmd = rawCmd.trim();
			if (!cmd || cmd.length > MAX_COMMAND_LENGTH || CONTROL_OR_FORMAT_RE.test(cmd)) {
				throw new Error("Grant commands must be single-line non-empty strings of at most 512 characters.");
			}
			if (commands.includes(cmd) || commands.length >= MAX_COMMANDS) {
				throw new Error(`Use up to ${MAX_COMMANDS} distinct non-empty check commands of at most 512 characters.`);
			}
			commands.push(cmd);
			remaining = remaining.slice(checkMatch[0].length).trimStart();
			continue;
		}

		const tokenMatch = /^(\S+)(?:\s+([\s\S]*))?$/.exec(remaining);
		const token = tokenMatch?.[1] ?? "";
		const kvMatch = /^(checks|repairs|reviews|usd)=(.+)$/.exec(token);
		if (!kvMatch) throw new Error(GRANT_USAGE);
		const key = kvMatch[1];
		const value = kvMatch[2] ?? "";

		if (key === "checks") {
			if (checks !== undefined) throw new Error("Duplicate checks= option.");
			checks = parseBoundedInt(value, "checks", MAX_CHECKS);
		} else if (key === "repairs") {
			if (repairs !== undefined) throw new Error("Duplicate repairs= option.");
			repairs = parseBoundedInt(value, "repairs", MAX_REPAIRS);
		} else if (key === "reviews") {
			if (reviews !== undefined) throw new Error("Duplicate reviews= option.");
			reviews = parseBoundedInt(value, "reviews", MAX_REVIEWS);
		} else if (key === "usd") {
			if (usd !== undefined) throw new Error("Duplicate usd= option.");
			if (!/^\d+(?:\.\d+)?$/.test(value)) throw new Error("usd must be a positive number.");
			const parsed = Number(value);
			if (!Number.isFinite(parsed) || parsed <= 0) throw new Error("usd must be a positive number.");
			usd = parsed;
		}
		remaining = (tokenMatch?.[2] ?? "").trimStart();
	}

	return {
		action: "issue",
		workId: first,
		commands,
		...(checks !== undefined ? { checks } : {}),
		...(repairs !== undefined ? { repairs } : {}),
		...(reviews !== undefined ? { reviews } : {}),
		...(usd !== undefined ? { usd } : {}),
	};
}

export function formatGrant(record: GrantRecord): string {
	const parts = [
		`Grant ${record.id}`,
		`work ${sanitizeInline(record.workId)}`,
		record.status,
		`checks ${record.usedChecks}/${record.maxChecks}`,
		`repairs ${record.usedRepairs}/${record.maxRepairs}`,
		`reviews ${record.usedReviews}/${record.maxReviews}`,
		...(record.maxUsd !== undefined ? [`usd limit $${record.maxUsd}`] : []),
		`commands: ${record.commands.length}`,
	];
	return parts.join(" · ");
}
