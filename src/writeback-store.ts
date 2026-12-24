import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { isPlainRecord, isWithinDirectory } from "./io.ts";
import { isSafeRepoPath } from "./safe-path.ts";
import { type LedgerContext, SqliteLedger } from "./sqlite-ledger.ts";
import { REVISION_REF, uuid } from "./types.ts";

export const PREVIEW_REF = /^p:[a-f0-9]{24}$/;

export function operationId(): string {
	return `p:${randomBytes(12).toString("hex")}`;
}

export function fingerprint(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function sessionStamp(file: string | undefined) {
	if (!file || !existsSync(file)) throw new Error("Write-back requires a saved Pi session. Send a message first.");
	const stat = lstatSync(file, { bigint: true });
	if (!stat.isFile() || stat.nlink !== 1n || !stat.size || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) {
		throw new Error("Expected one saved Pi session file.");
	}
	return {
		file,
		offset: Number(stat.size),
		identity: fingerprint([realpathSync(file), String(stat.dev), String(stat.ino)]),
	};
}

export function checkSessionTail(file: string | undefined, entry: unknown) {
	const saved = sessionStamp(file);
	const size = Buffer.byteLength(`${JSON.stringify(entry)}\n`);
	if (!entry || size > 16 * 1024 * 1024) throw new Error("Cannot confirm the saved session head. Reopen the session.");
	checkAnchor(file, saved.identity, saved.offset - size, entry, size);
	return saved;
}

export function checkAnchor(file: string | undefined, identity: string, offset: number, entry: unknown, limit = 4096) {
	const saved = sessionStamp(file);
	const expected = Buffer.from(`${JSON.stringify(entry)}\n`);
	if (
		saved.identity !== identity ||
		!Number.isSafeInteger(offset) ||
		offset < 1 ||
		expected.length > limit ||
		saved.offset < offset + expected.length
	) {
		throw new Error("Saved write-back anchor missing or replaced.");
	}
	const bytes = Buffer.alloc(expected.length);
	const fd = openSync(saved.file, "r");
	try {
		if (readSync(fd, bytes, 0, bytes.length, offset) !== bytes.length || !bytes.equals(expected)) {
			throw new Error("Saved write-back anchor changed.");
		}
	} finally {
		closeSync(fd);
	}
}

const text = Type.String({ minLength: 1 });
const digest = Type.String({ pattern: "^[a-f0-9]{64}$" });
const common = {
	id: Type.String({ pattern: PREVIEW_REF.source }),
	parent: text,
	origin: text,
	workId: Type.Optional(text),
	runIds: Type.Array(Type.String({ pattern: uuid.source }), { minItems: 1, maxItems: 16 }),
};
const change = Type.Object({
	path: text,
	before: Type.Union([Type.Null(), text]),
	after: Type.Union([Type.Null(), text]),
});
const requestSchema = Type.Union([
	Type.Object({
		...common,
		kind: Type.Literal("revision"),
		session: digest,
		presentation: digest,
		covered: Type.Array(Type.String({ pattern: uuid.source }), { minItems: 1 }),
		ref: Type.String({ pattern: REVISION_REF.source }),
		review: Type.Boolean(),
		target: Type.Object({ identity: text, head: text, branch: text, source: digest, index: digest }),
		expected: digest,
		changes: Type.Array(change, { minItems: 1, maxItems: 4096 }),
		diff: digest,
		evidence: digest,
	}),
	Type.Object({
		...common,
		kind: Type.Literal("manual"),
		selection: Type.Boolean(),
		paths: Type.Array(text),
		hunks: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
	}),
]);

export type WriteRequest = Static<typeof requestSchema>;
export type RevisionWrite = Extract<WriteRequest, { kind: "revision" }>;

const phases = [
	"preview",
	"superseded",
	"stale",
	"declined",
	"cancelled",
	"reserved",
	"not_sent",
	"armed",
	"uncertain",
	"applied",
	"acknowledged",
] as const;
type Phase = (typeof phases)[number];

export interface Operation {
	request: WriteRequest;
	phase: Phase;
	updated: number;
	pid: number;
	stopped: boolean;
	note: string;
}

const BROKEN = "Write-back journal missing or damaged. Inspect the private storage; no automatic recovery.";
const BUSY = "Another write is active or uncertain for this target. Inspect /herald revision status before continuing.";

const WRITEBACK_SCHEMA = `
	CREATE TABLE operations(
		id TEXT PRIMARY KEY,
		parent TEXT NOT NULL,
		origin TEXT NOT NULL,
		payload TEXT NOT NULL,
		seal TEXT NOT NULL,
		phase TEXT NOT NULL,
		updated INTEGER NOT NULL,
		pid INTEGER NOT NULL,
		stopped INTEGER NOT NULL DEFAULT 0,
		note TEXT NOT NULL DEFAULT ''
	) STRICT;
	CREATE UNIQUE INDEX target_claim ON operations(origin) WHERE phase IN ('reserved','armed','uncertain');
	CREATE UNIQUE INDEX selection ON operations(parent,origin) WHERE phase='preview';
	CREATE TABLE decisions(
		id TEXT NOT NULL REFERENCES operations(id),
		phase TEXT NOT NULL,
		at INTEGER NOT NULL,
		note TEXT NOT NULL
	) STRICT;
`;

function decode(row: unknown): Operation {
	if (
		!isPlainRecord(row) ||
		typeof row.payload !== "string" ||
		typeof row.updated !== "number" ||
		typeof row.pid !== "number" ||
		typeof row.note !== "string" ||
		!(row.stopped === 0 || row.stopped === 1)
	) {
		throw new Error(BROKEN);
	}
	const phase = phases.find((name) => name === row.phase);
	let request: unknown;
	try {
		request = JSON.parse(row.payload);
	} catch {
		throw new Error(BROKEN);
	}
	if (
		!phase ||
		!Value.Check(requestSchema, request) ||
		row.seal !== fingerprint(request) ||
		request.id !== row.id ||
		request.origin !== row.origin ||
		request.parent !== row.parent
	) {
		throw new Error(BROKEN);
	}
	if (request.kind === "revision" && request.changes.some((c) => !isSafeRepoPath(c.path))) {
		throw new Error(BROKEN);
	}
	return { request, phase, updated: row.updated, pid: row.pid, stopped: row.stopped === 1, note: row.note };
}

export class WriteJournal {
	readonly ledger: SqliteLedger;

	constructor(session: string) {
		const dir = join(dirname(session), ".writebacks");
		this.ledger = new SqliteLedger({
			dir,
			file: join(dir, "ledger.sqlite"),
			schemaSql: WRITEBACK_SCHEMA,
			brokenMessage: BROKEN,
			createFileOnlyWithDir: true,
		});
	}

	close(): void {
		this.ledger.close();
	}

	private get(ctx: LedgerContext, id: string): Operation {
		const row = ctx.stmt("SELECT * FROM operations WHERE id=?").get(id);
		if (!row) throw new Error("Write-back request unavailable. Use /herald revision status.");
		return decode(row);
	}

	private event(ctx: LedgerContext, id: string, phase: string, note = ""): void {
		ctx.stmt("INSERT INTO decisions VALUES(?,?,?,?)").run(id, phase, Date.now(), note);
	}

	private change(ctx: LedgerContext, op: Operation, phase: Phase, note = ""): void {
		const { id } = op.request;
		ctx
			.stmt("UPDATE operations SET phase=?,updated=?,pid=?,note=? WHERE id=?")
			.run(phase, Date.now(), process.pid, note, id);
		this.event(ctx, id, phase, note);
	}

	private requireFree(ctx: LedgerContext, origin: string): void {
		for (const row of ctx.stmt("SELECT * FROM operations WHERE phase IN ('reserved','armed','uncertain')").all()) {
			const op = decode(row);
			if (op.phase === "reserved" && ownerGone(op)) {
				this.change(ctx, op, "not_sent");
				continue;
			}
			if (
				typeof row.origin !== "string" ||
				isWithinDirectory(origin, row.origin) ||
				isWithinDirectory(row.origin, origin)
			) {
				throw new Error(`${BUSY} Open original session ${op.request.parent}, request ${op.request.id}.`);
			}
		}
	}

	list(parent: string, required = false): Operation[] {
		if (!required && !this.ledger.dirExists()) return [];
		return this.ledger.read((ctx) =>
			ctx
				.stmt("SELECT * FROM operations WHERE parent=? ORDER BY rowid DESC")
				.all(parent)
				.map((row) => {
					const op = decode(row);
					if (op.phase === "reserved" && ownerGone(op)) op.phase = "not_sent";
					return op;
				}),
		);
	}

	read(id: string): Operation {
		return this.ledger.read((ctx) => this.get(ctx, id));
	}

	start(request: WriteRequest, required = false): Operation {
		if (!Value.Check(requestSchema, request)) throw new Error("Invalid write-back request.");
		return this.ledger.write(
			(ctx) => {
				this.requireFree(ctx, request.origin);
				const manual = request.kind === "manual";
				for (const row of ctx.stmt("SELECT * FROM operations WHERE phase='preview' AND origin=?").all(request.origin)) {
					const op = decode(row);
					if (manual && op.request.parent === request.parent) {
						throw new Error(`Cancel preview ${op.request.id} before applying a manual patch to the same target.`);
					}
					if (manual || op.request.parent === request.parent) this.change(ctx, op, "superseded");
				}
				const phase = manual ? "armed" : "preview";
				ctx
					.stmt("INSERT INTO operations(id,parent,origin,payload,seal,phase,updated,pid) VALUES(?,?,?,?,?,?,?,?)")
					.run(
						request.id,
						request.parent,
						request.origin,
						JSON.stringify(request),
						fingerprint(request),
						phase,
						Date.now(),
						process.pid,
					);
				this.event(ctx, request.id, phase);
				return this.get(ctx, request.id);
			},
			{ allowInit: !required },
		);
	}

	finishPreview(request: RevisionWrite, phase: "reserved" | "declined" | "stale"): Operation | undefined {
		return this.ledger.write(
			(ctx) => {
				const op = this.get(ctx, request.id);
				if (fingerprint(op.request) !== fingerprint(request)) throw new Error(BROKEN);
				if (op.phase !== "preview") return op;
				if (phase === "reserved") this.requireFree(ctx, request.origin);
				this.change(ctx, op, phase);
				return undefined;
			},
			{ allowInit: false },
		);
	}

	stop(request: RevisionWrite): Operation {
		return this.ledger.write(
			(ctx) => {
				const op = this.get(ctx, request.id);
				if (fingerprint(op.request) !== fingerprint(request)) throw new Error(BROKEN);
				if (op.phase === "preview" || op.phase === "reserved") this.change(ctx, op, "cancelled");
				else if (op.phase === "armed" && !op.stopped) {
					ctx.stmt("UPDATE operations SET stopped=1 WHERE id=?").run(request.id);
					this.event(ctx, request.id, "stop");
				}
				return this.get(ctx, request.id);
			},
			{ allowInit: false },
		);
	}

	settleReservation(request: RevisionWrite, phase: "armed" | "not_sent"): Operation {
		return this.ledger.write(
			(ctx) => {
				const op = this.get(ctx, request.id);
				if (fingerprint(op.request) !== fingerprint(request)) throw new Error(BROKEN);
				if (op.phase !== "reserved" || op.pid !== process.pid) {
					if (phase === "not_sent") return op;
					throw new Error("Reservation cancelled or lost.");
				}
				this.change(ctx, op, phase);
				return this.get(ctx, request.id);
			},
			{ allowInit: false },
		);
	}

	guard(id: string): void {
		const row = this.ledger.read((ctx) => ctx.stmt("SELECT phase,pid,stopped FROM operations WHERE id=?").get(id)) as
			| { phase?: unknown; pid?: unknown; stopped?: unknown }
			| undefined;
		if (row?.phase !== "armed" || row.pid !== process.pid || row.stopped !== 0) {
			throw new Error("Write-back stopped or ownership changed.");
		}
	}

	finish(request: WriteRequest, phase: "applied" | "uncertain", note = ""): Operation {
		return this.ledger.write(
			(ctx) => {
				const op = this.get(ctx, request.id);
				if (op.phase !== "armed" || op.pid !== process.pid || fingerprint(op.request) !== fingerprint(request)) {
					throw new Error(BROKEN);
				}
				this.change(ctx, op, phase, note);
				return this.get(ctx, request.id);
			},
			{ allowInit: false },
		);
	}

	acknowledge(prior: Operation, note: string): Operation {
		return this.ledger.write(
			(ctx) => {
				const op = this.get(ctx, prior.request.id);
				if (!canReconcile(op) || fingerprint(op) !== fingerprint(prior)) {
					throw new Error("The write is still active or changed. Inspect again.");
				}
				this.change(ctx, op, "acknowledged", note);
				return this.get(ctx, prior.request.id);
			},
			{ allowInit: false },
		);
	}
}

export function canReconcile(op: Operation): boolean {
	return op.phase === "uncertain" || (op.phase === "armed" && ownerGone(op));
}

export function ownerGone(op: Operation): boolean {
	if (!Number.isSafeInteger(op.pid) || op.pid <= 0) return false;
	try {
		process.kill(op.pid, 0);
		return false;
	} catch (error) {
		return isPlainRecord(error) && error.code === "ESRCH";
	}
}
