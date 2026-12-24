import {
	chmodSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readSync,
	realpathSync,
	type Stats,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { isPlainRecord } from "./io.ts";

export interface LedgerContext {
	readonly db: DatabaseSync;
	stmt(sql: string): StatementSync;
}

export interface SqliteLedgerOptions {
	readonly dir: string;
	readonly file: string;
	readonly schemaSql: string;
	readonly brokenMessage: string;
	readonly requirePrivateDir?: boolean;
	readonly ensureParentDir?: boolean;
	readonly createFileOnlyWithDir?: boolean;
}

interface CachedConnection {
	db: DatabaseSync;
	headerFd: number;
	dev: number;
	ino: number;
	stmts: Map<string, StatementSync>;
}

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "ascii");

function readHeaderMagic(fd: number): boolean {
	const buf = Buffer.allocUnsafe(16);
	try {
		return readSync(fd, buf, 0, 16, 0) === 16 && buf.equals(SQLITE_MAGIC);
	} catch {
		return false;
	}
}

function hasValidSqliteHeader(filePath: string, size: number): boolean {
	if (size < 100) return false;
	let fd: number;
	try {
		fd = openSync(filePath, "r");
	} catch {
		return false;
	}
	try {
		return readHeaderMagic(fd);
	} finally {
		try {
			closeSync(fd);
		} catch {}
	}
}

function isSqliteCorruptionError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const msg = error.message.toLowerCase();
	return msg.includes("not a database") || msg.includes("malformed") || msg.includes("file is encrypted");
}

export class SqliteLedger {
	readonly dir: string;
	readonly file: string;
	openCount = 0;

	private readonly schemaSql: string;
	private readonly brokenMessage: string;
	private readonly requirePrivateDir: boolean;
	private readonly ensureParentDir: boolean;
	private readonly createFileOnlyWithDir: boolean;
	private conn?: CachedConnection;
	private poisoned = false;

	constructor(options: SqliteLedgerOptions) {
		this.dir = options.dir;
		this.file = options.file;
		this.schemaSql = options.schemaSql;
		this.brokenMessage = options.brokenMessage;
		this.requirePrivateDir = options.requirePrivateDir !== false;
		this.ensureParentDir = options.ensureParentDir === true;
		this.createFileOnlyWithDir = options.createFileOnlyWithDir === true;
	}

	exists(): boolean {
		return existsSync(this.file);
	}

	dirExists(): boolean {
		return existsSync(this.dir);
	}

	close(): void {
		if (!this.conn) return;
		const active = this.conn;
		this.conn = undefined;
		active.stmts.clear();
		const headerIntact = readHeaderMagic(active.headerFd);
		try {
			closeSync(active.headerFd);
		} catch {}
		if (headerIntact) {
			try {
				active.db.close();
			} catch {}
		} else {
			this.poisoned = true;
		}
	}

	read<T>(fn: (ctx: LedgerContext) => T): T {
		const active = this.acquire("read", false);
		active.db.exec("PRAGMA query_only = ON;");
		return fn(this.makeContext(active));
	}

	write<T>(fn: (ctx: LedgerContext) => T, options?: { allowInit?: boolean }): T {
		const allowInit = options?.allowInit !== false;
		const active = this.acquire("write", allowInit);
		active.db.exec("PRAGMA query_only = OFF;");
		this.tightenSidecars();
		active.db.exec("BEGIN IMMEDIATE");
		try {
			const result = fn(this.makeContext(active));
			active.db.exec("COMMIT");
			this.tightenSidecars();
			return result;
		} catch (error) {
			try {
				active.db.exec("ROLLBACK");
			} catch {}
			if (isSqliteCorruptionError(error)) {
				this.close();
				throw new Error(this.brokenMessage);
			}
			throw error;
		}
	}

	private makeContext(active: CachedConnection): LedgerContext {
		return {
			db: active.db,
			stmt(sql: string): StatementSync {
				let prepared = active.stmts.get(sql);
				if (!prepared) {
					prepared = active.db.prepare(sql);
					active.stmts.set(sql, prepared);
				}
				return prepared;
			},
		};
	}

	private tightenSidecars(): void {
		for (const suffix of ["-wal", "-shm"]) {
			try {
				chmodSync(`${this.file}${suffix}`, 0o600);
			} catch (error) {
				if (!isPlainRecord(error) || error.code !== "ENOENT") throw error;
			}
		}
	}

	private failBroken(): never {
		this.close();
		throw new Error(this.brokenMessage);
	}

	private verifyDirectory(canCreate: boolean): boolean {
		let createdDir = false;
		if (canCreate) {
			if (this.ensureParentDir) {
				mkdirSync(dirname(this.dir), { recursive: true, mode: 0o700 });
			}
			if (!existsSync(this.dir)) {
				try {
					mkdirSync(this.dir, { mode: 0o700, recursive: !this.requirePrivateDir });
					createdDir = true;
				} catch (error) {
					if (!isPlainRecord(error) || error.code !== "EEXIST") throw error;
				}
			}
		}

		let dirStat: Stats;
		try {
			dirStat = lstatSync(this.dir);
		} catch {
			this.failBroken();
		}
		if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
			this.failBroken();
		}
		if (this.requirePrivateDir) {
			if (dirStat.mode & 0o077) this.failBroken();
			let realDir: string;
			let expectedDir: string;
			try {
				realDir = realpathSync(this.dir);
				expectedDir = join(realpathSync(dirname(this.dir)), basename(this.dir));
			} catch {
				this.failBroken();
			}
			if (realDir !== expectedDir) this.failBroken();
		}
		return createdDir;
	}

	private verifyFile(canCreateFile: boolean): { stat: Stats; createdEmpty: boolean } {
		let createdEmpty = false;
		if (canCreateFile && !existsSync(this.file)) {
			try {
				closeSync(openSync(this.file, "wx", 0o600));
				createdEmpty = true;
			} catch (error) {
				if (!isPlainRecord(error) || error.code !== "EEXIST") throw error;
			}
		}

		let fileStat: Stats;
		try {
			fileStat = lstatSync(this.file);
		} catch {
			this.failBroken();
		}
		if (
			!fileStat.isFile() ||
			fileStat.isSymbolicLink() ||
			fileStat.nlink !== 1 ||
			(fileStat.mode & 0o077) !== 0 ||
			(!createdEmpty && !canCreateFile && fileStat.size === 0) ||
			(this.createFileOnlyWithDir && !createdEmpty && fileStat.size === 0)
		) {
			this.failBroken();
		}
		return { stat: fileStat, createdEmpty };
	}

	private acquire(mode: "read" | "write", allowInit: boolean): CachedConnection {
		if (this.poisoned) {
			throw new Error(this.brokenMessage);
		}
		const canCreateDir = mode === "write" && allowInit;
		const createdDir = this.verifyDirectory(canCreateDir);
		const canCreateFile = canCreateDir && (!this.createFileOnlyWithDir || createdDir);
		const { stat, createdEmpty } = this.verifyFile(canCreateFile);

		if (this.conn) {
			if (this.conn.dev === stat.dev && this.conn.ino === stat.ino) {
				if (stat.size < 100 || !readHeaderMagic(this.conn.headerFd)) {
					this.failBroken();
				}
				return this.conn;
			}
			this.close();
			if (!canCreateFile || !createdEmpty) {
				this.failBroken();
			}
		}

		if (stat.size > 0 && !hasValidSqliteHeader(this.file, stat.size)) {
			this.failBroken();
		}

		const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
		let db: DatabaseSync;
		try {
			db = new DatabaseSync(this.file);
		} catch {
			this.failBroken();
		}
		this.openCount++;

		try {
			db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF;");
			const versionRow = db.prepare("PRAGMA user_version").get() as { user_version?: unknown } | undefined;
			const version = versionRow?.user_version;

			if (version === 0) {
				if (!canCreateFile) this.failBroken();
				db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
				this.tightenSidecars();
				db.exec(`BEGIN IMMEDIATE;\n${this.schemaSql}\nPRAGMA user_version = 1;\nCOMMIT;`);
				this.tightenSidecars();
			} else if (version !== 1) {
				db.close();
				throw new Error(this.brokenMessage);
			} else if (mode === "write") {
				db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
				this.tightenSidecars();
			}
		} catch (error) {
			try {
				db.close();
			} catch {}
			if (error instanceof Error && error.message === this.brokenMessage) throw error;
			throw new Error(this.brokenMessage);
		}

		const finalStat = lstatSync(this.file);
		let headerFd: number;
		try {
			headerFd = openSync(this.file, "r");
		} catch {
			try {
				db.close();
			} catch {}
			throw new Error(this.brokenMessage);
		}
		this.conn = { db, headerFd, dev: finalStat.dev, ino: finalStat.ino, stmts: new Map() };
		return this.conn;
	}
}
