import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, realpath, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ignoreNotFound, isWithinDirectory, readOptional } from "./io.ts";
import {
	checkoutResult,
	computeTreeSourceDigest,
	git,
	MAX_TREE,
	openRevision,
	type RevisionPack,
	readRegularFile,
	readRegularHandle,
	type WorkingTreeObservation,
	workingTree,
} from "./revision-git.ts";
import { validateSnapshotPath } from "./safe-path.ts";

export interface TargetStamp {
	identity: string;
	head: string;
	branch: string;
	source: string;
	index: string;
}

export interface NetChange {
	path: string;
	before: string | null;
	after: string | null;
}

const markers = [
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
	"commondir",
	"objects/info/alternates",
];

async function inspectTarget(cwd: string): Promise<{ files: WorkingTreeObservation; stamp: TargetStamp }> {
	const dir = await lstat(cwd, { bigint: true });
	if (!dir.isDirectory()) throw new Error("Expected a write-back directory.");
	const root = await realpath(cwd);
	const gitDir = join(root, ".git");
	const meta = await lstat(gitDir, { bigint: true });
	if (!meta.isDirectory() || !(await lstat(join(gitDir, "index"))).isFile()) {
		throw new Error("Write-back requires an independent Git checkout.");
	}
	await Promise.all(
		markers.map(async (name) => {
			if (await ignoreNotFound(lstat(join(gitDir, name)), undefined)) {
				throw new Error(`Cannot write back with ${name}.`);
			}
		}),
	);

	const revParseOut = (
		await git(root, [
			"rev-parse",
			"--show-toplevel",
			"--absolute-git-dir",
			"HEAD^{commit}",
			"--symbolic-full-name",
			"HEAD",
			"--shared-index-path",
		])
	).toString();
	const lines = revParseOut.split("\n");
	const [top, absGitDir, head, ref, sharedIndex] = lines;
	if (lines.length !== 5 || top !== root || absGitDir !== gitDir || !head || !ref || sharedIndex !== "") {
		throw new Error("Write-back requires a single full Git checkout.");
	}
	if (ref !== "HEAD" && !ref.startsWith("refs/heads/")) {
		throw new Error("Unsupported write-back HEAD.");
	}

	const rawGitConfig = (await readOptional(join(gitDir, "config"))) ?? "";
	if (/sparse|worktreeconfig|include/i.test(rawGitConfig)) {
		if (
			(await git(root, ["config", "--bool", "--default=false", "core.sparseCheckout"])).toString().trim() !== "false"
		) {
			throw new Error("Write-back requires a single full Git checkout.");
		}
	}

	const identity = JSON.stringify([root, `${dir.dev}:${dir.ino}`, `${meta.dev}:${meta.ino}`]);
	const indexBefore = await lstat(join(gitDir, "index"), { bigint: true });
	const files = await workingTree(root, head.length === 40 ? "sha1" : "sha256", undefined, { strictStatus: true });
	const indexAfter = await lstat(join(gitDir, "index"), { bigint: true });
	if (indexBefore.ino !== indexAfter.ino || indexBefore.ctimeNs !== indexAfter.ctimeNs) {
		throw new Error("Git index changed during write-back inspection.");
	}

	const stamp: TargetStamp = {
		identity,
		head,
		branch: ref === "HEAD" ? "detached" : ref,
		source: files.sourceRevision,
		index: files.indexRevision,
	};
	return { files, stamp };
}

export async function observeTarget(cwd: string): Promise<TargetStamp> {
	return (await inspectTarget(cwd)).stamp;
}

async function dirtyFiles(cwd: string, head: string, files: WorkingTreeObservation) {
	const entries = (rows: string) =>
		new Map(
			rows
				.split("\0")
				.filter(Boolean)
				.map((row) => {
					const tab = row.indexOf("\t");
					return [row.slice(tab + 1), row.slice(0, tab).replace(/ (?:blob|commit) /, " ")];
				}),
		);
	const work = entries(files.index);
	const committed = entries((await git(cwd, ["ls-tree", "-rz", head])).toString());
	const index = new Map<string, string>();
	for (const row of files.listing.toString().split("\0")) {
		if (!row.startsWith("H ")) continue;
		const tab = row.indexOf("\t");
		index.set(row.slice(tab + 1), row.slice(2, tab - 2));
	}
	const paths = new Set([...committed.keys(), ...work.keys(), ...index.keys()]);
	return [...paths].sort().flatMap((path) => {
		const status = [];
		if (committed.get(path) !== index.get(path)) status.push("staged");
		if (work.get(path) !== index.get(path)) status.push(index.has(path) ? "unstaged" : "untracked");
		return status.length ? [{ path, status }] : [];
	});
}

function hashFileDigest(executable: boolean, data: Buffer): string {
	return createHash("sha256")
		.update(executable ? "x" : "-")
		.update(data)
		.digest("hex");
}

async function readPath(root: string, path: string) {
	validateSnapshotPath(path);
	let file = root;
	const parts = path.split("/");
	for (const part of parts.slice(0, -1)) {
		validateSnapshotPath(part);
		file = join(file, part);
		const dir = await ignoreNotFound(lstat(file), undefined);
		if (!dir) return null;
		if (
			!dir.isDirectory() ||
			(await realpath(file)) !== file ||
			(await ignoreNotFound(lstat(join(file, ".git")), undefined))
		) {
			throw new Error("Unsafe write-back directory or file/directory swap.");
		}
	}
	file = join(root, path);
	const stat = await ignoreNotFound(lstat(file), undefined);
	if (!stat) return null;
	if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_TREE || (await realpath(file)) !== file) {
		throw new Error("Unsafe write-back file or directory swap.");
	}
	const data = await readRegularFile(file, stat);
	const executable = Boolean(stat.mode & 0o100);
	const digest = hashFileDigest(executable, data);
	return { data, executable, digest, stat };
}

interface NextFilePayload {
	data: Buffer;
	executable: boolean;
	digest: string;
}

type Update = NetChange & { next: NextFilePayload | null };

export async function inspectChanges(cwd: string, changes: NetChange[]) {
	const states: { path: string; state: "before" | "after" | "other" }[] = [];
	for (const { path, before, after } of changes) {
		validateSnapshotPath(path);
		try {
			if (!(await lstat(cwd)).isDirectory()) throw new Error("Missing write-back directory.");
			const digest = (await readPath(await realpath(cwd), path))?.digest ?? null;
			states.push({ path, state: digest === before ? "before" : digest === after ? "after" : "other" });
		} catch {
			states.push({ path, state: "other" });
		}
	}
	return states;
}

type Destination = { change: Update; original: Awaited<ReturnType<typeof readPath>>; handle?: FileHandle };

async function checkPaths(cwd: string, repo: string, changes: Update[]) {
	const target = [`--git-dir=${join(cwd, ".git")}`, "--work-tree=.", "-c", "core.untrackedCache=false"];
	const ignored = ["ls-files", "-z", "--others", "--ignored", "--exclude-standard"];
	const hidden = await git(repo, [...target, ...ignored]);
	if (hidden.length) throw new Error("Result files would be ignored in Main.");
	if (changes.some((c) => /(^|\/)\.gitignore$/i.test(c.path))) {
		const local = await git(cwd, [...target, ...ignored]);
		if (local.length) {
			const kept = await git(repo, [...target, "check-ignore", "-z", "--no-index", "--stdin"], local).catch((error) => {
				if (error instanceof Error && "code" in error && error.code === 1) return Buffer.alloc(0);
				throw error;
			});
			if (!local.equals(kept)) throw new Error("Result would expose ignored files in Main.");
		}
	}
	const destinations: Destination[] = [];
	for (const change of changes) {
		const original = await readPath(cwd, change.path);
		if ((original?.digest ?? null) !== change.before) {
			throw new Error("Write-back path changed, is occupied, or is unsafe.");
		}
		destinations.push({ change, original });
	}
	return destinations;
}

const safeOpen = constants.O_NOFOLLOW | constants.O_NONBLOCK;

async function verifyOpen(handle: FileHandle, old: NonNullable<Destination["original"]>) {
	const stat = await handle.stat();
	if (
		!stat.isFile() ||
		stat.nlink !== 1 ||
		stat.dev !== old.stat.dev ||
		stat.ino !== old.stat.ino ||
		stat.mode !== old.stat.mode ||
		stat.size !== old.data.length ||
		!(await readRegularHandle(handle, stat)).equals(old.data)
	) {
		throw new Error("Write-back file changed while opening it.");
	}
}

async function dispatch(
	root: string,
	{ change: { path, before, next }, original, handle: existing }: Destination,
	start: () => void,
) {
	const file = join(root, path);
	start();
	const old = await readPath(root, path);
	if (
		(old?.digest ?? null) !== before ||
		old?.stat.dev !== original?.stat.dev ||
		old?.stat.ino !== original?.stat.ino ||
		old?.stat.mode !== original?.stat.mode
	) {
		throw new Error("Write-back path changed before dispatch.");
	}
	if (!next) {
		start();
		return unlink(file);
	}
	if (!old) {
		let dir = root;
		for (const part of path.split("/").slice(0, -1)) {
			dir = join(dir, part);
			if (!(await ignoreNotFound(lstat(dir), undefined))) {
				start();
				await mkdir(dir);
			}
			if (!(await lstat(dir)).isDirectory()) throw new Error("Unsafe write-back directory.");
		}
	}
	if (!existing) start();
	const handle =
		existing ?? (await open(file, safeOpen | constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600));
	try {
		if (old) {
			await verifyOpen(handle, old);
			start();
		} else {
			const stat = await handle.stat();
			if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unsafe new file.");
		}
		if (!old?.data.equals(next.data)) {
			await handle.writeFile(next.data);
			await handle.truncate(next.data.length);
		}
		if (!old || old.executable !== next.executable) {
			const mode = old ? old.stat.mode & 0o777 : 0o644;
			await handle.chmod(next.executable ? mode | 0o100 | ((mode & 0o044) >> 2) : mode & ~0o111);
		}
		await handle.sync();
	} finally {
		if (!existing) await handle.close();
	}
}

export async function planWriteback(archive: RevisionPack, cwd: string, root: string) {
	const source = await realpath(cwd);
	const scratch = await realpath(root);
	if (!(await lstat(root)).isDirectory() || isWithinDirectory(source, scratch) || isWithinDirectory(scratch, source)) {
		throw new Error("Write-back requires separate source and scratch directories.");
	}
	const { repo, before, after, parsed } = await openRevision(archive, scratch, false);
	if (archive.base === archive.result) throw new Error("No changes to write back.");
	for (const tree of [before, after]) {
		if (tree.some(({ mode, path }, i) => !mode && !tree[i + 1]?.path.startsWith(`${path}/`))) {
			throw new Error("Cannot write back empty subtrees.");
		}
	}

	let diff: string;
	try {
		const args = [
			"diff",
			"--binary",
			"--no-renames",
			"--no-ext-diff",
			"--no-textconv",
			"--no-color",
			archive.base,
			archive.result,
			"--",
		];
		let bytes = await git(repo, args);
		if (!isUtf8(bytes)) {
			const attributes = join(scratch, "binary-attributes");
			await writeFile(attributes, "* -diff\n", { flag: "wx", mode: 0o600 });
			bytes = await git(repo, ["-c", `core.attributesFile=${attributes}`, ...args]);
			if (!isUtf8(bytes)) throw new Error("Cannot display the complete write-back diff.");
		}
		diff = bytes.toString();
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
			throw new Error("Write-back diff exceeds 4 MiB.");
		}
		throw error;
	}

	await checkoutResult(repo, archive.result, after, parsed);
	const baseSource = computeTreeSourceDigest(before, parsed.objects);
	const expected = computeTreeSourceDigest(after, parsed.objects);

	const { stamp: target, files } = await inspectTarget(cwd);
	if (target.source !== baseSource) {
		throw new Error("Main source does not match the revision base.");
	}

	const beforeByPath = new Map(before.filter((e) => e.mode !== 0).map((e) => [e.path, e]));
	const afterByPath = new Map(after.filter((e) => e.mode !== 0).map((e) => [e.path, e]));
	const allPaths = [...new Set([...beforeByPath.keys(), ...afterByPath.keys()])].sort();

	const changes: Update[] = [];
	for (const path of allPaths) {
		const oldEntry = beforeByPath.get(path);
		const nextEntry = afterByPath.get(path);
		if (oldEntry && nextEntry && oldEntry.oid === nextEntry.oid && oldEntry.mode === nextEntry.mode) {
			continue;
		}
		let beforeDigest: string | null = null;
		if (oldEntry) {
			const oldObj = parsed.objects.get(oldEntry.oid);
			if (oldObj?.type !== "blob") throw new Error("Missing revision blob.");
			beforeDigest = hashFileDigest(oldEntry.mode === 0o755, oldObj.data);
		}
		let nextPayload: NextFilePayload | null = null;
		if (nextEntry) {
			const nextObj = parsed.objects.get(nextEntry.oid);
			if (nextObj?.type !== "blob") throw new Error("Missing revision blob.");
			const executable = nextEntry.mode === 0o755;
			nextPayload = { data: nextObj.data, executable, digest: hashFileDigest(executable, nextObj.data) };
		}
		if (beforeDigest === (nextPayload?.digest ?? null)) continue;
		changes.push({ path, before: beforeDigest, after: nextPayload?.digest ?? null, next: nextPayload });
	}
	if (!changes.length || !diff) throw new Error("Empty write-back diff.");

	await checkPaths(source, repo, changes);
	const dirty = await dirtyFiles(source, target.head, files);
	if (!isDeepStrictEqual(await observeTarget(cwd), target)) {
		throw new Error("Write-back target changed while planning.");
	}

	return {
		dirty,
		target: { ...target },
		expected,
		changes: changes.map(({ path, before, after }) => ({ path, before, after })),
		diff,
		async write(guard: () => void, next?: () => void) {
			if (!isDeepStrictEqual(await observeTarget(cwd), target)) throw new Error("Write-back target changed.");
			const destinations = await checkPaths(source, repo, changes);
			let started = false;
			function start() {
				if (!started) guard();
				else next?.();
				started = true;
			}
			try {
				for (const dest of destinations) {
					if (!dest.original || !dest.change.next) continue;
					start();
					dest.handle = await open(join(source, dest.change.path), safeOpen | constants.O_RDWR);
					await verifyOpen(dest.handle, dest.original);
				}
				for (const dest of destinations) await dispatch(source, dest, start);
			} finally {
				await Promise.all(destinations.map((dest) => dest.handle?.close()));
			}
			if (!isDeepStrictEqual(await observeTarget(cwd), { ...target, source: expected })) {
				throw new Error("Write-back did not reproduce the expected source and Git state.");
			}
		},
	};
}
