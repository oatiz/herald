import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { lstat, open, opendir, readlink, realpath } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { errorMessage, ignoreNotFound, isPlainRecord } from "./io.ts";
import { normalizeRevisionScopes } from "./safe-path.ts";
import { type CheckResult, checkStatus, type PostEditCheck } from "./types.ts";

const exec = promisify(execFile);
const MiB = 1024 * 1024;
const MAX_FILE = 32 * MiB;
const MAX_BYTES = 1024 * MiB;
const MAX_PATHS = 65_536;
const MAX_LISTING = 16 * MiB;
const MAX_REPOS = 32;
const IO_BATCH = 32;
const EXCLUDED_UMBRELLA_DIRS = new Set([".jj", ".cache", "node_modules", "dist", "target", "coverage"]);
const SHELL_STATE_BUILTIN_RE =
	/^(?:exit|return|logout|cd|pushd|popd|export|unset|declare|typeset|readonly|local|source|\.|eval|exec|umask|alias|unalias|shopt|set|trap|builtin|command|enable)(?:\s|$)/;

interface Entry {
	name: string;
	stamp: string;
	cacheable: boolean;
	size: number;
	mode: string;
}

function stamp(stat: BigIntStats): string {
	return [stat.dev, stat.ino, stat.mode, stat.size, stat.birthtimeNs, stat.mtimeNs, stat.ctimeNs].join(":");
}

function contains(parent: string, name: string): boolean {
	return parent === "." || name === parent || name.startsWith(`${parent}/`);
}

async function gitMarkerKind(dir: string): Promise<"none" | "dir" | "file"> {
	const marker = await ignoreNotFound(lstat(join(dir, ".git")), undefined);
	if (!marker) return "none";
	if (marker.isDirectory()) return "dir";
	if (marker.isFile()) return "file";
	throw new Error("Unsupported Git metadata entry.");
}

async function gitRoot(cwd: string): Promise<string | undefined> {
	for (let dir = cwd; ; dir = dirname(dir)) {
		if ((await gitMarkerKind(dir)) !== "none") return dir;
		if (dir === dirname(dir)) return undefined;
	}
}

async function git(cwd: string, ...args: string[]): Promise<string> {
	const { stdout, stderr } = await exec(
		"git",
		["--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false", ...args],
		{
			cwd,
			timeout: 5000,
			maxBuffer: MAX_LISTING,
		},
	);
	if (stderr) throw new Error("Git reported a warning during revision inspection.");
	return stdout;
}

async function inventory(cwd: string, scope?: string[]) {
	const enclosing = await gitRoot(cwd);
	const root = enclosing ?? cwd;
	const selected = scope?.map((path) => relative(root, join(cwd, path)).split(sep).join("/") || ".");
	const missing = new Set(selected);
	const repos: string[] = [];
	const files: Entry[] = [];
	const staged: string[] = [];
	const verifiedParents = new Map<string, Promise<boolean>>();
	let total = 0;
	let count = 0;
	let listingBytes = 0;

	const checkParent = (parent: string, tracked: boolean): Promise<boolean> => {
		let pending = verifiedParents.get(parent);
		if (!pending) {
			pending = ignoreNotFound(realpath(parent), undefined).then((actual) => {
				if (!actual) return false;
				if (actual !== parent) throw new Error("Unsafe revision path through a symlink.");
				return true;
			});
			verifiedParents.set(parent, pending);
		}
		return pending.then((exists) => {
			if (!exists && !tracked) throw new Error("File disappeared during revision inspection.");
			return exists;
		});
	};

	const inspectCandidate = async (name: string, tracked: boolean): Promise<Entry | undefined> => {
		const file = join(root, name);
		const parentOk = await checkParent(dirname(file), tracked);
		if (!parentOk) return undefined;
		const stat = await ignoreNotFound(lstat(file, { bigint: true }), undefined);
		if (!stat && tracked) return undefined;
		if (!stat) throw new Error("File disappeared during revision inspection.");
		if (!(stat.isFile() || stat.isSymbolicLink())) throw new Error("Unsupported revision file type.");
		if (stat.size > BigInt(MAX_FILE)) throw new Error("File exceeds 32 MiB revision limit.");
		for (const path of missing) {
			if (contains(path, name)) {
				if (path === name && stat.isSymbolicLink()) throw new Error("Cannot select a symlink as a revision path.");
				missing.delete(path);
			}
		}
		const mode = stat.isSymbolicLink() ? "120000" : stat.mode & 0o100n ? "100755" : "100644";
		const cacheable = stat.ino !== 0n && stat.ctimeNs % 1_000_000n !== 0n;
		return { name, stamp: stamp(stat), cacheable, size: Number(stat.size), mode };
	};

	const addBatch = async (items: ReadonlyArray<{ name: string; tracked: boolean }>): Promise<void> => {
		for (let i = 0; i < items.length; i += IO_BATCH) {
			const resolved = await Promise.all(
				items.slice(i, i + IO_BATCH).map(({ name, tracked }) => inspectCandidate(name, tracked)),
			);
			for (const entry of resolved) {
				if (!entry) continue;
				total += entry.size;
				if (total > MAX_BYTES) throw new Error("Revision exceeds 1 GiB.");
				files.push(entry);
			}
		}
	};

	async function repository(prefix: string) {
		const paths = selected
			?.filter((path) => contains(prefix, path) || contains(path, prefix))
			.map((path) => (contains(path, prefix) ? "." : path.slice(prefix === "." ? 0 : prefix.length + 1)));
		if (paths && !paths.length) return;
		if (repos.length >= MAX_REPOS) throw new Error("Too many Git repositories for revision inspection.");
		repos.push(prefix);
		const dir = join(root, prefix);
		const markerKind = await gitMarkerKind(dir);
		if (markerKind === "file" || (await realpath(dir)) !== dir) {
			if ((await git(dir, "rev-parse", "--show-toplevel")).slice(0, -1) !== dir) {
				throw new Error("Unexpected Git root.");
			}
		}
		const listing = await git(
			dir,
			"ls-files",
			"-zt",
			"--stage",
			"--others",
			"--exclude-standard",
			"--",
			...(paths ?? []),
		);
		listingBytes += Buffer.byteLength(listing);
		if (listingBytes > MAX_LISTING) throw new Error("Git listing exceeds 16 MiB.");
		if (listing.includes("\uFFFD")) throw new Error("Invalid Git listing.");

		const pendingItems: Array<{ name: string; tracked: boolean }> = [];
		for (let offset = 0; offset < listing.length; ) {
			const end = listing.indexOf("\0", offset);
			if (end <= offset) throw new Error("Incomplete Git listing.");
			const line = listing.slice(offset, end);
			offset = end + 1;
			if (++count > MAX_PATHS) throw new Error("Too many revision paths.");
			const tracked = !line.startsWith("? ");
			if (tracked && !/^H (100644|100755|120000) [0-9a-f]+ 0\t/.test(line)) {
				throw new Error("Unsupported Git index entry.");
			}
			const path = line.slice(tracked ? line.indexOf("\t") + 1 : 2);
			if (path.split("/").some((part) => !part || part === "." || part === ".." || part === ".git")) {
				throw new Error("Unsupported Git path or nested repository.");
			}
			if (tracked) staged.push(`${prefix}\0${line}`);
			pendingItems.push({ name: prefix === "." ? path : `${prefix}/${path}`, tracked });
		}
		await addBatch(pendingItems);
	}

	async function walkUmbrella() {
		const dirs = [""];
		let found = false;
		const loosePending: Array<{ name: string; tracked: boolean }> = [];
		for (const dir of dirs) {
			for await (const entry of await opendir(join(root, dir))) {
				if (++count > MAX_PATHS) throw new Error("Too many revision paths.");
				if (entry.name.includes("\uFFFD")) throw new Error("Unsupported umbrella filename.");
				const name = dir ? `${dir}/${entry.name}` : entry.name;
				if (!dir && entry.isDirectory() && (await gitMarkerKind(join(root, name))) !== "none") {
					found = true;
					await repository(name);
					continue;
				}
				if (entry.isDirectory() && EXCLUDED_UMBRELLA_DIRS.has(entry.name)) continue;
				if (selected && !selected.some((path) => contains(path, name) || contains(name, path))) continue;
				if (entry.name === ".git") throw new Error("Only direct child repositories are supported.");
				if (entry.isDirectory()) {
					if (name.split("/").length > 32) throw new Error("Umbrella directory is too deep.");
					dirs.push(name);
				} else {
					loosePending.push({ name, tracked: false });
				}
			}
			if (!found) throw new Error("Expected a Git checkout or direct child repositories.");
		}
		await addBatch(loosePending);
	}

	if (enclosing) await repository(".");
	else await walkUmbrella();
	if (missing.size) throw new Error("Revision path is missing, empty, or ignored.");
	repos.sort();
	files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	const legacy = enclosing && !scope && files.length <= 2048 && total <= MAX_FILE;
	const header = legacy ? undefined : `${JSON.stringify(["revision-v2", repos, selected])}\0`;
	const indexHash = createHash("sha256").update(`${JSON.stringify(["index-v1", repos, selected])}\0`);
	for (const entry of staged.sort()) indexHash.update(entry).update("\0");
	return { root, files, header, indexRevision: indexHash.digest("hex") };
}

const digests = new Map<string, Buffer>();

async function readEntry(file: string, entry: Entry): Promise<Buffer> {
	if (entry.mode === "120000") {
		const data = await readlink(file, { encoding: "buffer" });
		if (data.length !== entry.size) throw new Error("Symlink changed during revision inspection.");
		return data;
	}
	const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		if (stamp(await handle.stat({ bigint: true })) !== entry.stamp) {
			throw new Error("File changed before revision read.");
		}
		const data = Buffer.allocUnsafe(entry.size);
		let offset = 0;
		while (offset < data.length) {
			const { bytesRead } = await handle.read(data, offset, data.length - offset);
			if (!bytesRead) throw new Error("Short revision read.");
			offset += bytesRead;
		}
		if (stamp(await handle.stat({ bigint: true })) !== entry.stamp) {
			throw new Error("File changed during revision read.");
		}
		return data;
	} finally {
		await handle.close();
	}
}

export async function inspectRevision(
	cwd: string,
	paths?: readonly string[],
): Promise<{ revision?: string; indexRevision?: string; reason?: string; partial: boolean }> {
	const partial = paths !== undefined;
	try {
		const scope = paths === undefined ? undefined : normalizeRevisionScopes(paths);
		const dir = await realpath(cwd);
		const { root, files, header, indexRevision } = await inventory(dir, scope);
		const hash = createHash("sha256");
		if (header !== undefined) hash.update(header);
		const pending = new Map<string, Buffer>();

		if (header === undefined) {
			for (let i = 0; i < files.length; i += IO_BATCH) {
				const slice = files.slice(i, i + IO_BATCH);
				const chunks = await Promise.all(slice.map((entry) => readEntry(join(root, entry.name), entry)));
				for (let j = 0; j < slice.length; j++) {
					const entry = slice[j];
					const chunk = chunks[j];
					if (!entry || !chunk) continue;
					hash.update(`${entry.mode} ${entry.name}\0${entry.size}:`);
					hash.update(chunk);
				}
			}
		} else {
			for (let i = 0; i < files.length; i += IO_BATCH) {
				const slice = files.slice(i, i + IO_BATCH);
				const sliceDigests = await Promise.all(
					slice.map(async (entry) => {
						const file = join(root, entry.name);
						const key = `${file}\0${entry.stamp}`;
						const cached = digests.get(key);
						if (cached) return { key, digest: cached, newlyComputed: false, cacheable: entry.cacheable };
						const data = await readEntry(file, entry);
						const digest = createHash("sha256").update(data).digest();
						return { key, digest, newlyComputed: true, cacheable: entry.cacheable };
					}),
				);
				for (let j = 0; j < slice.length; j++) {
					const entry = slice[j];
					const res = sliceDigests[j];
					if (!entry || !res) continue;
					hash.update(`${entry.mode} ${entry.name}\0${entry.size}:`);
					hash.update(res.digest);
					if (res.newlyComputed && res.cacheable) pending.set(res.key, res.digest);
				}
			}
		}

		const after = await inventory(await realpath(cwd), scope);
		if (
			root !== after.root ||
			header !== after.header ||
			indexRevision !== after.indexRevision ||
			files.length !== after.files.length ||
			files.some(({ name, stamp: s }, i) => after.files[i]?.name !== name || after.files[i]?.stamp !== s)
		) {
			throw new Error("Checkout changed during revision inspection.");
		}
		for (const [key, digest] of pending) {
			digests.set(key, digest);
			if (digests.size > MAX_PATHS) digests.delete(digests.keys().next().value as string);
		}
		return { revision: hash.digest("hex"), indexRevision, partial };
	} catch (error) {
		const code = isPlainRecord(error) ? error.code : undefined;
		if (typeof code === "number") return { partial, reason: `Git failed during revision inspection (exit ${code}).` };
		return { partial, reason: code ? `Revision inspection failed: ${code}` : errorMessage(error) };
	}
}

export async function sourceRevision(cwd: string): Promise<string | undefined> {
	return (await inspectRevision(cwd)).revision;
}

export async function gitHeadIdentity(cwd: string): Promise<string | undefined> {
	if (!(await gitRoot(cwd))) return undefined;
	const inside = await git(cwd, "rev-parse", "--is-inside-work-tree").catch(() => "");
	if (inside.trim() !== "true") return undefined;
	const head = await git(cwd, "rev-parse", "--verify", "HEAD").catch(() => undefined);
	if (head) return head.trim();
	const sym = await git(cwd, "symbolic-ref", "-q", "HEAD").catch(() => undefined);
	return sym ? `unborn:${sym.trim()}` : undefined;
}

function observedExit(result: unknown, isError: boolean): number | undefined {
	if (!isPlainRecord(result)) return undefined;
	const details = isPlainRecord(result.details) ? result.details : undefined;
	if (details?.status === "running") return undefined;
	const code =
		(isPlainRecord(result.structuredContent) ? result.structuredContent.exit_code : undefined) ?? details?.exitCode;
	if (typeof code === "number" && Number.isInteger(code) && !(code === 0 && isError)) return code;
	return undefined;
}

export function splitSafeAndClauses(command: string): string[] | undefined {
	const clauses: string[] = [];
	let quote: "'" | '"' | undefined;
	let start = 0;

	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (quote === "'") {
			if (ch === "'") quote = undefined;
			continue;
		}
		if (quote === '"') {
			if (ch === "\\") {
				if (i + 1 >= command.length) return undefined;
				i++;
				continue;
			}
			if (ch === '"') quote = undefined;
			continue;
		}
		if (ch === "\\") {
			if (i + 1 >= command.length) return undefined;
			i++;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (
			ch === ";" ||
			ch === "|" ||
			ch === "\n" ||
			ch === "\r" ||
			ch === "(" ||
			ch === ")" ||
			ch === "{" ||
			ch === "}" ||
			ch === "#" ||
			ch === "`" ||
			ch === "<" ||
			ch === ">" ||
			(ch === "$" && command[i + 1] === "(")
		) {
			return undefined;
		}
		if (ch === "&") {
			if (command[i + 1] !== "&") return undefined;
			const clause = command.slice(start, i).trim();
			if (!clause) return undefined;
			clauses.push(clause);
			i++;
			start = i + 1;
		}
	}

	if (quote) return undefined;
	const tail = command.slice(start).trim();
	if (!tail) return undefined;
	clauses.push(tail);
	return clauses;
}

export class CheckTracker {
	private edited = false;
	private readonly pending = new Map<string, { items: CheckResult[]; chained: boolean }>();
	private readonly results: CheckResult[];

	constructor(checks: readonly string[] = []) {
		this.results = checks.map((command) => ({ command }));
	}

	async start(id: string, args: unknown, cwd: string): Promise<void> {
		if (!isPlainRecord(args) || args.run_in_background || args.ready) return;
		const { command } = args;
		if (typeof command !== "string") return;

		const exactIndex = this.results.findIndex((r) => r.command === command);
		let matchedIndices: number[];
		if (exactIndex >= 0) {
			matchedIndices = [exactIndex];
		} else {
			const clauses = splitSafeAndClauses(command);
			if (!clauses || clauses.length < 2) return;
			const declaredByCommand = new Map<string, number>();
			for (let i = 0; i < this.results.length; i++) {
				const candidate = this.results[i];
				if (candidate && !declaredByCommand.has(candidate.command)) {
					declaredByCommand.set(candidate.command, i);
				}
			}
			if (clauses.some((clause) => !declaredByCommand.has(clause) || SHELL_STATE_BUILTIN_RE.test(clause))) {
				return;
			}
			const matched = new Set<number>();
			for (const clause of clauses) {
				const index = declaredByCommand.get(clause);
				if (index !== undefined) matched.add(index);
			}
			matchedIndices = [...matched].sort((a, b) => a - b);
		}
		if (matchedIndices.length === 0) return;

		const items: CheckResult[] = [];
		for (const index of matchedIndices) {
			const existing = this.results[index];
			if (!existing) continue;
			const item: CheckResult = { command: existing.command };
			this.results[index] = item;
			items.push(item);
		}
		this.pending.set(id, { items, chained: exactIndex < 0 });
		const revision = await sourceRevision(cwd);
		if (this.pending.has(id)) {
			for (const item of items) item.revision = revision;
		}
	}

	end(id: string, tool: string, result: unknown, isError: boolean): void {
		if (!isError && (tool === "edit" || tool === "write")) {
			this.edited = true;
			this.pending.clear();
			for (const item of this.results) {
				item.revision = undefined;
				item.exitCode = undefined;
			}
			return;
		}
		const entry = this.pending.get(id);
		if (!entry?.items.length) return;
		this.pending.delete(id);
		const code = observedExit(result, isError);
		if (code === 0) {
			for (const item of entry.items) item.exitCode = 0;
			return;
		}
		if (!entry.chained && entry.items.length === 1) {
			const first = entry.items[0];
			if (first) first.exitCode = code;
			return;
		}
		for (const item of entry.items) {
			item.exitCode = undefined;
			item.revision = undefined;
		}
	}

	async inspect(cwd: string): Promise<PostEditCheck | undefined> {
		if (!this.results.length) return this.edited ? { edited: true, verified: false } : undefined;
		const revision = await sourceRevision(cwd);
		const results = this.results.map((r) => ({ ...r }));
		const check: PostEditCheck = { edited: this.edited, verified: false, results, revision };
		check.verified = checkStatus(check) === "passed";
		return check;
	}

	finish(cwd: string): Promise<PostEditCheck | undefined> {
		return this.inspect(cwd);
	}
}
