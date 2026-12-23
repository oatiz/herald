import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { lstat, open, opendir, readlink, realpath } from "node:fs/promises";
import { dirname, join, posix, relative, sep } from "node:path";
import { promisify } from "node:util";
import { errorMessage, ignoreNotFound, isPlainRecord } from "./io.ts";
import { type CheckResult, checkStatus, type PostEditCheck } from "./types.ts";

const exec = promisify(execFile);
const MiB = 1024 * 1024;
const MAX_FILE = 32 * MiB;
const MAX_BYTES = 1024 * MiB;
const MAX_PATHS = 65_536;
const MAX_LISTING = 16 * MiB;
const MAX_REPOS = 32;
const EXCLUDED_UMBRELLA_DIRS = new Set([".jj", ".cache", "node_modules", "dist", "target", "coverage"]);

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

function scopes(paths: readonly string[]): string[] {
	if (!Array.isArray(paths) || !paths.length || paths.length > 256)
		throw new Error("Expected 1 to 256 revision paths.");
	const names = new Set<string>();
	for (const path of paths) {
		if (
			typeof path !== "string" ||
			!path.trim() ||
			path.length > 4096 ||
			path.includes("\0") ||
			path.includes("\\") ||
			path.startsWith("/") ||
			/^[a-z]:/i.test(path) ||
			path.split("/").some((part) => part === ".." || part.toLowerCase() === ".git")
		) {
			throw new Error("Expected safe, relative revision paths.");
		}
		names.add(posix.normalize(path).replace(/\/$/, ""));
	}
	return [...names].sort();
}

function contains(parent: string, name: string) {
	return parent === "." || name === parent || name.startsWith(`${parent}/`);
}

async function hasGit(dir: string) {
	const marker = await ignoreNotFound(lstat(join(dir, ".git")), undefined);
	if (!marker) return false;
	if (!marker.isFile() && !marker.isDirectory()) throw new Error("Unsupported Git metadata entry.");
	return true;
}

async function gitRoot(cwd: string) {
	for (let dir = cwd; ; dir = dirname(dir)) {
		if (await hasGit(dir)) return dir;
		if (dir === dirname(dir)) return undefined;
	}
}

async function git(cwd: string, ...args: string[]) {
	const { stdout, stderr } = await exec(
		"git",
		["--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false", ...args],
		{
			cwd,
			timeout: 5000,
			maxBuffer: MAX_LISTING,
		},
	);
	// Git can skip unreadable directories with a warning and exit successfully.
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
	const parents = new Set<string>();
	let total = 0;
	let count = 0;
	let listingBytes = 0;

	async function add(name: string, tracked: boolean) {
		const file = join(root, name);
		// A tracked directory may have been replaced by a link since it was staged.
		const parent = dirname(file);
		if (!parents.has(parent)) {
			const actual = await ignoreNotFound(realpath(parent), undefined);
			if (!actual && tracked) return;
			if (actual !== parent) throw new Error("Unsafe revision path through a symlink.");
			parents.add(parent);
		}
		const stat = await ignoreNotFound(lstat(file, { bigint: true }), undefined);
		if (!stat && tracked) return;
		if (!stat) throw new Error("File disappeared during revision inspection.");
		if (!(stat.isFile() || stat.isSymbolicLink())) throw new Error("Unsupported revision file type.");
		if (stat.size > BigInt(MAX_FILE)) throw new Error("File exceeds 32 MiB revision limit.");
		total += Number(stat.size);
		if (total > MAX_BYTES) throw new Error("Revision exceeds 1 GiB.");
		for (const path of missing) {
			if (contains(path, name)) {
				if (path === name && stat.isSymbolicLink()) throw new Error("Cannot select a symlink as a revision path.");
				missing.delete(path);
			}
		}
		const mode = stat.isSymbolicLink() ? "120000" : stat.mode & 0o100n ? "100755" : "100644";
		// Do not reuse bytes on filesystems with coarse change times or no inode identity.
		const cacheable = stat.ino !== 0n && stat.ctimeNs % 1_000_000n !== 0n;
		files.push({ name, stamp: stamp(stat), cacheable, size: Number(stat.size), mode });
	}

	async function repository(prefix: string) {
		const paths = selected
			?.filter((path) => contains(prefix, path) || contains(path, prefix))
			.map((path) => (contains(path, prefix) ? "." : path.slice(prefix === "." ? 0 : prefix.length + 1)));
		if (paths && !paths.length) return;
		if (repos.length >= MAX_REPOS) throw new Error("Too many Git repositories for revision inspection.");
		repos.push(prefix);
		const dir = join(root, prefix);
		if ((await git(dir, "rev-parse", "--show-toplevel")).slice(0, -1) !== dir) throw new Error("Unexpected Git root.");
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
		for (let offset = 0; offset < listing.length; ) {
			const end = listing.indexOf("\0", offset);
			if (end <= offset) throw new Error("Incomplete Git listing.");
			const line = listing.slice(offset, end);
			offset = end + 1;
			if (++count > MAX_PATHS) throw new Error("Too many revision paths.");
			const tracked = !line.startsWith("? ");
			if (tracked && !/^H (100644|100755|120000) [0-9a-f]+ 0\t/.test(line))
				throw new Error("Unsupported Git index entry.");
			const path = line.slice(tracked ? line.indexOf("\t") + 1 : 2);
			if (path.split("/").some((part) => !part || part === "." || part === ".." || part === ".git")) {
				throw new Error("Unsupported Git path or nested repository.");
			}
			await add(prefix === "." ? path : `${prefix}/${path}`, tracked);
		}
	}

	async function walkUmbrella() {
		const dirs = [""];
		let found = false;
		for (const dir of dirs) {
			for await (const entry of await opendir(join(root, dir))) {
				if (++count > MAX_PATHS) throw new Error("Too many revision paths.");
				if (entry.name.includes("\uFFFD")) throw new Error("Unsupported umbrella filename.");
				const name = dir ? `${dir}/${entry.name}` : entry.name;
				if (!dir && entry.isDirectory() && (await hasGit(join(root, name)))) {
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
				} else await add(name, false);
			}
			if (!found) throw new Error("Expected a Git checkout or direct child repositories.");
		}
	}
	if (enclosing) await repository(".");
	else await walkUmbrella();
	if (missing.size) throw new Error("Revision path is missing, empty, or ignored.");
	files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	const legacy = enclosing && !scope && files.length <= 2048 && total <= MAX_FILE;
	const header = legacy ? undefined : `${JSON.stringify(["revision-v2", repos.sort(), selected])}\0`;
	return { root, files, header };
}

const digests = new Map<string, Buffer>();

async function readEntry(file: string, entry: Entry) {
	if (entry.mode === "120000") {
		const data = await readlink(file, { encoding: "buffer" });
		if (data.length !== entry.size) throw new Error("Symlink changed during revision inspection.");
		return data;
	}
	const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		if (stamp(await handle.stat({ bigint: true })) !== entry.stamp)
			throw new Error("File changed before revision read.");
		const data = Buffer.allocUnsafe(entry.size);
		let offset = 0;
		while (offset < data.length) {
			const { bytesRead } = await handle.read(data, offset, data.length - offset);
			if (!bytesRead) throw new Error("Short revision read.");
			offset += bytesRead;
		}
		if (stamp(await handle.stat({ bigint: true })) !== entry.stamp)
			throw new Error("File changed during revision read.");
		return data;
	} finally {
		await handle.close();
	}
}

export async function inspectRevision(
	cwd: string,
	paths?: readonly string[],
): Promise<{ revision?: string; reason?: string; partial: boolean }> {
	const partial = paths !== undefined;
	try {
		const scope = paths === undefined ? undefined : scopes(paths);
		const dir = await realpath(cwd);
		const { root, files, header } = await inventory(dir, scope);
		const hash = createHash("sha256");
		if (header !== undefined) hash.update(header);
		const pending = new Map<string, Buffer>();
		for (const entry of files) {
			const file = join(root, entry.name);
			hash.update(`${entry.mode} ${entry.name}\0${entry.size}:`);
			if (header === undefined) {
				hash.update(await readEntry(file, entry));
				continue;
			}
			const key = `${file}\0${entry.stamp}`;
			let digest = digests.get(key);
			if (!digest) {
				digest = createHash("sha256")
					.update(await readEntry(file, entry))
					.digest();
				if (entry.cacheable) pending.set(key, digest);
			}
			hash.update(digest);
		}

		const after = await inventory(await realpath(cwd), scope);
		if (
			root !== after.root ||
			header !== after.header ||
			files.length !== after.files.length ||
			files.some(({ name, stamp }, i) => after.files[i].name !== name || after.files[i].stamp !== stamp)
		) {
			throw new Error("Checkout changed during revision inspection.");
		}
		for (const [key, digest] of pending) {
			digests.set(key, digest);
			if (digests.size > MAX_PATHS) digests.delete(digests.keys().next().value as string);
		}
		return { revision: hash.digest("hex"), partial };
	} catch (error) {
		const code = isPlainRecord(error) ? error.code : undefined;
		if (typeof code === "number") return { partial, reason: `Git failed during revision inspection (exit ${code}).` };
		return { partial, reason: code ? `Revision inspection failed: ${code}` : errorMessage(error) };
	}
}

export async function sourceRevision(cwd: string): Promise<string | undefined> {
	return (await inspectRevision(cwd)).revision;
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

export class CheckTracker {
	private edited = false;
	private readonly pending = new Map<string, CheckResult>();
	private readonly results: CheckResult[];

	constructor(checks: readonly string[] = []) {
		this.results = checks.map((command) => ({ command }));
	}

	async start(id: string, args: unknown, cwd: string): Promise<void> {
		if (!isPlainRecord(args) || args.run_in_background || args.ready) return;
		const { command } = args;
		if (typeof command !== "string") return;
		const index = this.results.findIndex((r) => r.command === command);
		if (index < 0) return;
		const item: CheckResult = { command };
		this.results[index] = item;
		this.pending.set(id, item);
		const revision = await sourceRevision(cwd);
		if (this.pending.has(id)) item.revision = revision;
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
		const item = this.pending.get(id);
		if (!item) return;
		this.pending.delete(id);
		item.exitCode = observedExit(result, isError);
	}

	async finish(cwd: string): Promise<PostEditCheck | undefined> {
		if (!this.results.length) return this.edited ? { edited: true, verified: false } : undefined;
		const revision = await sourceRevision(cwd);
		const check: PostEditCheck = { edited: this.edited, verified: false, results: this.results, revision };
		check.verified = checkStatus(check) === "passed";
		return check;
	}
}
