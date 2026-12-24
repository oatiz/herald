import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { type FileHandle, lstat, mkdir, open, opendir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
	algoForOid,
	buildPackFromFiles,
	buildPackV2,
	checkTreeSize,
	type HashAlgo,
	MAX_PACK,
	MAX_TREE,
	MIB,
	materializeMemoryTree,
	OID,
	type ParsedRevisionPack,
	parseRevisionPack,
	type RevisionPack,
	type TreeEntry,
} from "./git-cas.ts";
import { ignoreNotFound, isWithinDirectory } from "./io.ts";
import { validateSnapshotPath } from "./safe-path.ts";

export {
	computeTreeSourceDigest,
	MAX_PACK,
	MAX_TREE,
	materializeMemoryTree,
	parseRevisionPack,
	type RevisionPack,
	type TreeEntry,
} from "./git-cas.ts";

const exec = promisify(execFile);

export async function git(cwd: string, args: string[], input?: string | Buffer, maxBuffer = 4 * MIB): Promise<Buffer> {
	const command = exec(
		"git",
		[
			"--no-optional-locks",
			"--no-replace-objects",
			"-c",
			"core.fsmonitor=false",
			"-c",
			"core.hooksPath=/dev/null",
			...args,
		],
		{
			cwd,
			env: {
				PATH: process.env.PATH,
				LC_ALL: "C",
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_ATTR_NOSYSTEM: "1",
				GIT_ALLOW_PROTOCOL: "",
				GIT_NO_LAZY_FETCH: "1",
			},
			encoding: "buffer",
			timeout: 30000,
			killSignal: "SIGKILL",
			maxBuffer,
		},
	);
	let writeError: Error | undefined;
	command.child.stdin
		?.on("error", (error) => {
			writeError = error;
		})
		.end(input);
	const { stdout, stderr } = await command;
	if (writeError) throw writeError;
	if (args.includes("ls-files") && stderr.length) throw new Error("Incomplete Git working tree listing.");
	return stdout;
}

async function inspectGitTree(cwd: string, tree: string): Promise<TreeEntry[]> {
	const listing = await git(cwd, ["ls-tree", "--full-tree", "-rltz", tree]);
	const entries: TreeEntry[] = [];
	let files = 0;
	let bytes = 0;
	for (const row of listing.toString().split("\0")) {
		if (!row) continue;
		const tab = row.indexOf("\t");
		if (tab < 0) throw new Error("Malformed Git tree entry.");
		const [mode, type, oid, length] = row.slice(0, tab).split(/ +/);
		if (!oid || !OID.test(oid) || oid.length !== tree.length) throw new Error("Malformed Git object ID.");
		const path = row.slice(tab + 1);
		validateSnapshotPath(path);
		if (mode === "040000" && type === "tree") {
			entries.push({ path, oid, size: 0, mode: 0 });
			continue;
		}
		const size = Number(length);
		if ((mode !== "100644" && mode !== "100755") || type !== "blob" || !Number.isSafeInteger(size) || size < 0) {
			throw new Error("Revisions require regular files without links or submodules.");
		}
		files++;
		bytes += size;
		checkTreeSize(files, bytes);
		entries.push({ path, oid, size, mode: mode === "100755" ? 0o755 : 0o644 });
	}
	return entries;
}

export async function packRevision(cwd: string, baseCommit: string, resultCommit: string): Promise<RevisionPack> {
	if (!OID.test(baseCommit) || !OID.test(resultCommit)) throw new Error("Expected full Git commit IDs.");
	const trees = await git(cwd, ["rev-parse", `${baseCommit}^{commit}^{tree}`, `${resultCommit}^{commit}^{tree}`]);
	const [base, result] = trees.toString().trim().split("\n");
	if (!base || !result) throw new Error("Expected two Git trees.");
	const before = await inspectGitTree(cwd, base);
	const after = base === result ? before : await inspectGitTree(cwd, result);
	return packEntries(cwd, base, result, before, after);
}

async function packEntries(
	cwd: string,
	base: string,
	result: string,
	before: readonly TreeEntry[],
	after: readonly TreeEntry[],
): Promise<RevisionPack> {
	const objects = new Set([base, result]);
	for (const entry of before) objects.add(entry.oid);
	if (after !== before) {
		for (const entry of after) objects.add(entry.oid);
	}
	const pack = await git(cwd, ["pack-objects", "--stdout", "--threads=1"], `${[...objects].join("\n")}\n`, MAX_PACK);
	return { base, result, pack };
}

async function assertEmptyDirectory(root: string): Promise<void> {
	if (!(await lstat(root)).isDirectory() || (await readdir(root)).length) {
		throw new Error("Revision reconstruction requires an empty directory.");
	}
}

async function initPackRepo(
	root: string,
	algo: HashAlgo,
	pack: Buffer,
	bare = true,
	maxInputBytes = MAX_PACK,
): Promise<string> {
	const repo = resolve(root, "repo");
	await mkdir(repo, { mode: 0o700 });
	await git(repo, ["init", ...(bare ? ["--bare"] : []), "--quiet", "--template=", `--object-format=${algo}`]);
	await git(repo, ["index-pack", "--stdin", "--strict", `--max-input-size=${maxInputBytes}`], pack);
	return repo;
}

export async function openRevision(
	archive: RevisionPack,
	root: string,
	bare = true,
): Promise<{ repo: string; before: TreeEntry[]; after: TreeEntry[]; parsed: ParsedRevisionPack }> {
	await assertEmptyDirectory(root);
	const parsed = parseRevisionPack(archive);
	const repo = await initPackRepo(root, parsed.algo, archive.pack, bare);
	return { repo, before: parsed.before, after: parsed.after, parsed };
}

export async function checkoutResult(
	repo: string,
	result: string,
	after: readonly TreeEntry[],
	parsed?: ParsedRevisionPack,
): Promise<string> {
	await git(repo, ["read-tree", result]);
	if (parsed) {
		await materializeMemoryTree(parsed, after, repo, false);
		return repo;
	}
	const input = after
		.filter((entry) => entry.mode)
		.map(({ oid }) => `${oid}\n`)
		.join("");
	const blobs = await git(repo, ["cat-file", "--batch"], input, MAX_TREE + MIB);
	let offset = 0;
	for (const { path, oid, mode, size } of after) {
		const file = join(repo, path);
		if (!mode) {
			await mkdir(file, { mode: 0o700 });
			continue;
		}
		const header = `${oid} blob ${size}\n`;
		if (blobs.toString("utf8", offset, offset + header.length) !== header) throw new Error("Unexpected revision blob.");
		offset += header.length;
		const data = blobs.subarray(offset, offset + size);
		offset += size;
		if (blobs[offset++] !== 10) throw new Error("Incomplete revision blob.");
		await writeFile(file, data, { flag: "wx", mode });
	}
	return repo;
}

export async function checkoutRevision(archive: RevisionPack, root: string): Promise<string> {
	const { repo, after, parsed } = await openRevision(archive, root, false);
	return checkoutResult(repo, archive.result, after, parsed);
}

export async function readRegularFile(file: string, stat: Stats): Promise<Buffer> {
	const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		return await readRegularHandle(handle, stat);
	} finally {
		await handle.close();
	}
}

export async function readRegularHandle(handle: FileHandle, stat: Stats): Promise<Buffer> {
	const data = Buffer.allocUnsafe(stat.size);
	let offset = 0;
	while (offset < data.length) {
		const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
		if (!bytesRead) throw new Error("File changed during revision capture.");
		offset += bytesRead;
	}
	const end = await handle.stat();
	if (
		!end.isFile() ||
		end.nlink !== 1 ||
		end.size !== stat.size ||
		end.dev !== stat.dev ||
		end.ino !== stat.ino ||
		end.ctimeMs !== stat.ctimeMs
	) {
		throw new Error("File changed during revision capture.");
	}
	return data;
}

async function reviewFingerprint(root: string, paths: Map<string, number | null>): Promise<string> {
	const dir = await lstat(root, { bigint: true });
	if (!dir.isDirectory()) throw new Error("Expected a review directory.");
	const hash = createHash("sha256").update(`${dir.dev}:${dir.ino}\0`);
	for (const [path, size] of paths) {
		const stat = await lstat(path);
		hash.update(`${stat.dev}:${stat.ino}:${stat.ctimeMs}:${stat.mode}\0`);
		if (size === null) {
			if (!stat.isDirectory()) throw new Error("Expected a review directory.");
			for await (const entry of await opendir(path)) {
				if (!paths.has(join(path, entry.name))) throw new Error("Unexpected entry in review materials.");
			}
		} else {
			if (!stat.isFile() || stat.nlink !== 1 || stat.size !== size) throw new Error("Invalid review file.");
			hash.update(await readRegularFile(path, stat));
		}
	}
	return hash.digest("hex");
}

export async function prepareRevisionReview(
	archive: RevisionPack,
	root: string,
): Promise<{ cwd: string; verify: () => Promise<void> }> {
	const { repo, before, after, parsed } = await openRevision(archive, root, false);
	const diff =
		archive.base === archive.result ? Buffer.alloc(0) : await diffTrees(repo, archive.base, archive.result, "review");
	const cwd = await checkoutResult(repo, archive.result, after, parsed);
	const base = resolve(root, "base");
	const changes = resolve(root, "changes.diff");
	await materializeMemoryTree(parsed, before, base);
	await writeFile(changes, diff, { flag: "wx", mode: 0o600 });
	const paths = new Map<string, number | null>([
		[base, null],
		[changes, diff.length],
	]);
	for (const entry of before) paths.set(join(base, entry.path), entry.mode ? entry.size : null);
	const directory = resolve(root);
	const original = await reviewFingerprint(directory, paths);
	if (!(await readFile(changes)).equals(diff)) throw new Error("Could not reproduce the review diff.");
	return {
		cwd,
		async verify() {
			if ((await reviewFingerprint(directory, paths)) !== original) throw new Error("Review materials changed.");
		},
	};
}

function indexInfo(entries: ReadonlyArray<{ path: string; oid: string; mode: number }>): string {
	return entries
		.filter(({ mode }) => mode)
		.map(({ path, oid, mode }) => `${mode === 0o755 ? "100755" : "100644"} ${oid}\t${path}\0`)
		.sort()
		.join("");
}

async function checkDirectory(dir: string, checked: Set<string>): Promise<void> {
	if (checked.has(dir)) return;
	const stat = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
		throw error;
	});
	if (stat?.isSymbolicLink() || (stat?.isDirectory() && (await ignoreNotFound(lstat(join(dir, ".git")), undefined)))) {
		throw new Error("Revisions require regular files without nested repositories or submodules.");
	}
	checked.add(dir);
}

export interface WorkingTreeObservation {
	listing: Buffer;
	index: string;
	files: Array<{ path: string; oid: string; size: number; mode: number; data: Buffer }>;
	sourceRevision: string;
	indexRevision: string;
}

export async function workingTree(
	cwd: string,
	algorithm: string,
	blobs?: Map<string, Buffer>,
	options?: { strictStatus?: boolean },
): Promise<WorkingTreeObservation> {
	const statusFlag = options?.strictStatus ? "-zv" : "-zt";
	const listing = await git(cwd, [
		"--git-dir=.git",
		"--work-tree=.",
		"-c",
		"core.untrackedCache=false",
		"ls-files",
		statusFlag,
		"--stage",
		"--others",
		"--exclude-standard",
	]);

	const checked = new Set<string>();
	const stagedLines: string[] = [];
	const candidates: Array<{ row: string; path: string }> = [];

	for (const row of listing.toString().split("\0")) {
		if (!row) continue;
		const prefix = /^(?:\? |H 100(?:644|755) [a-f0-9]+ 0\t)/.exec(row);
		if (!prefix) throw new Error("Revisions require regular files without links, conflicts or submodules.");
		const path = row.slice(prefix[0].length);
		const parts = path.split("/");
		for (const part of parts) validateSnapshotPath(part);
		let dir = cwd;
		for (let i = 0; i < parts.length - 1; i++) {
			dir = join(dir, parts[i] as string);
			await checkDirectory(dir, checked);
		}
		if (row.startsWith("H ")) stagedLines.push(`.\0${row}`);
		candidates.push({ row, path });
	}

	const files: Array<{ path: string; oid: string; size: number; mode: number; data: Buffer }> = [];
	let totalBytes = 0;
	const BATCH = 32;

	for (let i = 0; i < candidates.length; i += BATCH) {
		const slice = candidates.slice(i, i + BATCH);
		const loaded = await Promise.all(
			slice.map(async ({ row, path }) => {
				const file = join(cwd, path);
				const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
					if ((error.code === "ENOENT" || error.code === "ENOTDIR") && row.startsWith("H ")) return undefined;
					throw error;
				});
				if (!stat) return undefined;
				if (stat.isDirectory() && row.startsWith("H ")) {
					await checkDirectory(file, checked);
					return undefined;
				}
				if (!stat.isFile() || stat.nlink !== 1 || (await realpath(file)) !== file) {
					throw new Error("Unsafe revision path; expected regular files without links.");
				}
				if (stat.size > MAX_TREE) {
					throw new Error("Revision tree exceeds 2048 files or 32 MiB.");
				}
				const data = await readRegularFile(file, stat);
				const oid = createHash(algorithm).update(`blob ${data.length}\0`).update(data).digest("hex");
				return { path, oid, size: stat.size, mode: stat.mode & 0o100 ? 0o755 : 0o644, data };
			}),
		);

		for (const item of loaded) {
			if (!item) continue;
			totalBytes += item.size;
			checkTreeSize(files.length + 1, totalBytes);
			files.push(item);
			blobs?.set(item.oid, item.data);
		}
	}

	const sortedFiles = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const sourceHash = createHash("sha256");
	for (const item of sortedFiles) {
		sourceHash.update(`${item.mode === 0o755 ? "100755" : "100644"} ${item.path}\0${item.size}:`);
		sourceHash.update(item.data);
	}

	const indexHash = createHash("sha256").update(`${JSON.stringify(["index-v1", ["."], undefined])}\0`);
	for (const entry of stagedLines.sort()) indexHash.update(entry).update("\0");

	return {
		listing,
		index: indexInfo(files),
		files,
		sourceRevision: sourceHash.digest("hex"),
		indexRevision: indexHash.digest("hex"),
	};
}

export async function captureRevision(
	parent: RevisionPack,
	cwd: string,
	root: string,
	repairPath?: string,
): Promise<RevisionPack> {
	await assertEmptyDirectory(root);
	const source = await realpath(cwd);
	const scratch = await realpath(root);
	if (!(await lstat(cwd)).isDirectory() || isWithinDirectory(source, scratch) || isWithinDirectory(scratch, source)) {
		throw new Error("Revision capture requires separate source and scratch directories.");
	}

	const parsedParent = parseRevisionPack(parent);
	const { before, after: original, algo } = parsedParent;
	if (original.some(({ mode, path }, i) => !mode && !original[i + 1]?.path.startsWith(`${path}/`))) {
		throw new Error("Cannot capture a revision containing empty subtrees.");
	}
	if (!(await lstat(join(source, ".git"))).isDirectory() || !(await lstat(join(source, ".git/index"))).isFile()) {
		throw new Error("Expected an independent Git checkout.");
	}

	const start = await workingTree(source, algo);
	const archive = buildPackFromFiles(algo, parent.base, before, parsedParent.objects, start.files);
	const parsedResult = parseRevisionPack(archive);
	if (indexInfo(parsedResult.after) !== start.index) {
		throw new Error("Could not reproduce the working tree.");
	}

	if (repairPath !== undefined) {
		const origFiles = original.filter((e) => e.mode !== 0);
		const afterFiles = parsedResult.after.filter((e) => e.mode !== 0);
		if (
			origFiles.length !== afterFiles.length ||
			origFiles.some(({ path, mode, oid }, i) => {
				const updated = afterFiles[i];
				return (
					!updated || path !== updated.path || mode !== updated.mode || (path !== repairPath && oid !== updated.oid)
				);
			})
		) {
			throw new Error("Repair changed another file, removed a file or changed file permissions. No version published.");
		}
	}

	const end = await workingTree(source, algo);
	if (!end.listing.equals(start.listing) || end.index !== start.index) {
		throw new Error("Checkout changed during revision capture.");
	}
	return archive;
}

function combineParsedObjects(
	parsedList: readonly ParsedRevisionPack[],
): Array<{ type: "tree" | "blob"; data: Buffer }> {
	const merged = new Map<string, { type: "tree" | "blob"; data: Buffer }>();
	for (const parsed of parsedList) {
		for (const [oid, obj] of parsed.objects) {
			if (obj.type === "tree" || obj.type === "blob") {
				merged.set(oid, { type: obj.type, data: obj.data });
			}
		}
	}
	return [...merged.values()];
}

export async function revisionStepDiff(parent: RevisionPack, child: RevisionPack, root: string): Promise<string> {
	if (parent.base !== child.base) throw new Error("Revisions must have the same base tree.");
	await assertEmptyDirectory(root);
	const p1 = parseRevisionPack(parent);
	const p2 = parseRevisionPack(child);
	if (parent.result === child.result) return "";
	const scratchCap = MAX_PACK * 2;
	const combinedPack = buildPackV2(combineParsedObjects([p1, p2]), p1.algo, scratchCap);
	const repo = await initPackRepo(root, p1.algo, combinedPack, true, scratchCap);
	return (await diffTrees(repo, parent.result, child.result, "preview")).toString();
}

export async function composeManyPacks(
	packs: readonly RevisionPack[],
	root: string,
): Promise<{ kind: "merged"; archive: RevisionPack } | { kind: "conflict"; paths: string[] } | { kind: "unchanged" }> {
	if (packs.length < 2 || packs.length > 16) throw new Error("Composition requires 2 to 16 revisions.");
	await assertEmptyDirectory(root);
	const base = packs[0]?.base ?? "";
	if (packs.some((pack) => pack.base !== base)) throw new Error("Revisions must have the same base tree.");

	const parsedPacks = packs.map(parseRevisionPack);
	if (packs.every((pack) => pack.result === base)) return { kind: "unchanged" };

	const algo = parsedPacks[0]?.algo ?? algoForOid(base);
	const scratchCap = MAX_PACK * packs.length;
	const combinedPack = buildPackV2(combineParsedObjects(parsedPacks), algo, scratchCap);
	const repo = await initPackRepo(root, algo, combinedPack, true, scratchCap);

	let current = packs[0]?.result ?? base;
	for (let i = 1; i < packs.length; i++) {
		const nextResult = packs[i]?.result;
		if (!nextResult || nextResult === base || nextResult === current) continue;
		let output: Buffer;
		try {
			output = await git(repo, [
				"merge-tree",
				"--write-tree",
				`--merge-base=${base}`,
				"--name-only",
				"--no-messages",
				"-z",
				current,
				nextResult,
			]);
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === 1)) throw error;
			if (!("stdout" in error && Buffer.isBuffer(error.stdout))) throw error;
			const [tree, ...paths] = error.stdout.toString().split("\0");
			if (!tree || !OID.test(tree) || tree.length !== base.length || paths.pop() !== "" || !paths.length) throw error;
			for (const path of paths) validateSnapshotPath(path);
			return { kind: "conflict", paths };
		}
		const result = output.toString().slice(0, -1);
		if (output.at(-1) !== 0 || !OID.test(result) || result.length !== base.length) {
			throw new Error("Unexpected Git merge result.");
		}
		current = result;
	}
	if (current === base) return { kind: "unchanged" };
	const after = await inspectGitTree(repo, current);
	return { kind: "merged", archive: await packEntries(repo, base, current, parsedPacks[0]?.before ?? [], after) };
}

export async function composePacks(
	left: RevisionPack,
	right: RevisionPack,
	root: string,
): Promise<{ kind: "merged"; archive: RevisionPack } | { kind: "conflict"; paths: string[] } | { kind: "unchanged" }> {
	return composeManyPacks([left, right], root);
}

async function diffTrees(repo: string, base: string, result: string, purpose: "preview" | "review"): Promise<Buffer> {
	try {
		return await git(repo, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", base, result, "--"]);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")) throw error;
		if (purpose === "review") throw new Error("Revision review diff exceeds 4 MiB.");
		if (!("stdout" in error && Buffer.isBuffer(error.stdout))) throw error;
		return Buffer.concat([error.stdout, Buffer.from("\n[Revision diff truncated at 4 MiB.]\n")]);
	}
}

export async function unpackRevision(
	archive: RevisionPack,
	root: string,
	action: "check" | "diff" | "base" | "result",
): Promise<string> {
	await assertEmptyDirectory(root);
	const parsed = parseRevisionPack(archive);
	if (action === "check") return "";
	if (action === "diff") {
		if (archive.base === archive.result) return "";
		const repo = await initPackRepo(root, parsed.algo, archive.pack, true);
		return (await diffTrees(repo, archive.base, archive.result, "preview")).toString();
	}
	const dest = resolve(root, "tree");
	await materializeMemoryTree(parsed, action === "base" ? parsed.before : parsed.after, dest);
	return dest;
}
