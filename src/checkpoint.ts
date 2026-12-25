import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { errorMessage, ignoreNotFound, isPlainRecord, isWithinDirectory } from "./io.ts";
import { validateSnapshotPath } from "./safe-path.ts";
import {
	type AgentWorkspaceRecord,
	markAgentWorkspaceActive as invalidateSettledPatch,
	readWorkspaceRecord,
	type WorkspaceMemberRecord,
} from "./worktree.ts";

const exec = promisify(execFile);
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_FILES = 2048;
const DRIFT = "The isolated checkout differs from its settled result. Settle it again before saving or restoring.";
type File = { path: string; executable: boolean; data: string };
type Snapshot = Map<string, File>;

async function git(cwd: string, ...args: string[]): Promise<string> {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
	return (
		await exec(
			"git",
			[
				"--no-optional-locks",
				"--no-replace-objects",
				"-c",
				"core.fsmonitor=false",
				"-c",
				"core.untrackedCache=false",
				...args,
			],
			{
				cwd,
				env: { ...env, GIT_NO_LAZY_FETCH: "1" },
				timeout: 10000,
				maxBuffer: 4 * 1024 * 1024,
			},
		)
	).stdout;
}

async function isAncestor(cwd: string, base: string, descendant: string): Promise<boolean> {
	try {
		await git(cwd, "merge-base", "--is-ancestor", base, descendant);
		return true;
	} catch {
		return false;
	}
}

async function isolatedWorkspace(agentDir: string) {
	const record = await readWorkspaceRecord(agentDir);
	const member = record?.members[0];
	if (
		record?.state !== "ready" ||
		record.kind !== "single-repo" ||
		record.members.length !== 1 ||
		!member?.resultCommitId
	) {
		throw new Error("Checkpoints require a ready, isolated single-repository worktree.");
	}
	const root = record.wsRoot;
	const expected = resolve(agentDir, "..", "..", "workspaces", basename(agentDir));
	if (
		record.agentId !== basename(agentDir) ||
		root !== expected ||
		member.wsRepoPath !== root ||
		(await realpath(root)) !== root ||
		(await realpath(agentDir)) !== agentDir ||
		record.originRoot !== member.originRepoRoot ||
		isWithinDirectory(member.originRepoRoot, agentDir) ||
		isWithinDirectory(member.originRepoRoot, root) ||
		!(await ignoreNotFound(lstat(join(root, ".git")), undefined))?.isFile()
	) {
		throw new Error("Expected an isolated, linked Git worktree or colocated jj workspace.");
	}
	const [top, dir, common, head] = (
		await git(
			root,
			"rev-parse",
			"--show-toplevel",
			"--absolute-git-dir",
			"--path-format=absolute",
			"--git-common-dir",
			"--abbrev-ref",
			"HEAD",
		)
	).split("\n");
	const wsHead = (await git(root, "rev-parse", "HEAD")).trimEnd();
	const baseOk =
		member.backend === "jj"
			? (
					await git(
						root,
						"rev-parse",
						member.baseRefName ?? `refs/herald/bases/${record.agentId}-${member.slug}`,
					).catch(() => "")
				).trimEnd() === member.baseCommitId &&
				(wsHead === member.baseCommitId || (await isAncestor(root, member.baseCommitId, wsHead)))
			: wsHead === member.baseCommitId;
	if (
		top !== root ||
		dirname(dir) !== join(common, "worktrees") ||
		head !== "HEAD" ||
		(await git(member.originRepoRoot, "rev-parse", "--path-format=absolute", "--git-common-dir")).trimEnd() !==
			common ||
		!baseOk ||
		!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(member.resultCommitId)
	) {
		throw new Error("The isolated worktree or its base changed.");
	}
	return { record, member };
}

async function workspace(agentDir: string) {
	const { record, member } = await isolatedWorkspace(agentDir);
	const store = join(agentDir, "checkpoints");
	await mkdir(store, { recursive: true, mode: 0o700 });
	if ((await realpath(store)) !== store || (await lstat(store)).mode & 0o077)
		throw new Error("Expected private checkpoint storage.");
	return { store, member, excluded: new Set(record.symlinkedPaths) };
}

export { validateSnapshotPath } from "./safe-path.ts";

async function bytes(file: string, limit: number) {
	const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit)
			throw new Error("Checkpoints require bounded, regular files without links.");
		const data = await handle.readFile();
		if (data.length !== stat.size) throw new Error(DRIFT);
		return { data, executable: !!(stat.mode & 0o100) };
	} finally {
		await handle.close();
	}
}

async function capture(
	member: WorkspaceMemberRecord,
	excluded: Set<string>,
	requireSettled: boolean,
): Promise<Snapshot> {
	const root = member.wsRepoPath;
	const listing = await git(root, "ls-files", "-zt", "--stage", "--others", "--exclude-standard");
	const files: Snapshot = new Map();
	let remaining = MAX_BYTES;
	for (const entry of listing.split("\0")) {
		if (!entry) continue;
		const match = /^(?:\? |H 100(?:644|755) [a-f0-9]+ 0\t)/.exec(entry);
		if (!match) throw new Error("Cannot checkpoint links, submodules, sparse or conflicted entries.");
		const path = entry.slice(match[0].length);
		const file = join(root, path);
		if (excluded.has(file)) continue;
		validateSnapshotPath(path);
		const stat = await ignoreNotFound(lstat(file), undefined);
		if (!stat) continue;
		if (!stat.isFile() || (await realpath(file)) !== file || files.size >= MAX_FILES)
			throw new Error("Unsafe path or too many files for a checkpoint.");
		const { data, executable } = await bytes(file, remaining);
		remaining -= data.length;
		files.set(path, { path, executable, data: data.toString("base64") });
	}
	if (requireSettled) {
		const tree = await git(root, "ls-tree", "-rz", String(member.resultCommitId));
		const entries = tree.split("\0").filter(Boolean);
		if (entries.length !== files.size) throw new Error(DRIFT);
		for (const entry of entries) {
			const [mode, , oid] = entry.slice(0, entry.indexOf("\t")).split(" ");
			const file = files.get(entry.slice(entry.indexOf("\t") + 1));
			if (!file || mode !== (file.executable ? "100755" : "100644")) throw new Error(DRIFT);
			const data = Buffer.from(file.data, "base64");
			const hash = createHash(oid.length === 40 ? "sha1" : "sha256")
				.update(`blob ${data.length}\0`)
				.update(data);
			if (hash.digest("hex") !== oid) throw new Error(DRIFT);
		}
	}
	return files;
}

export async function revisionSource(agentDir: string, runId: string, origin: string) {
	const { record, member } = await isolatedWorkspace(agentDir);
	const resultRef = `refs/herald/results/${runId}-root`;
	if (
		record.version !== 1 ||
		record.originRoot !== origin ||
		record.subpath ||
		(member.backend !== "git" && member.backend !== "jj") ||
		record.symlinkedPaths.length ||
		member.resultRefName !== resultRef ||
		!member.resultCommitId ||
		record.latestPatchPath !== resolve(agentDir, "../../runs", runId, "changes.patch")
	) {
		throw new Error(
			"A revision requires the exact settled run at a single Git repository root without linked directories.",
		);
	}
	let result: string | undefined;
	let base: string | undefined;
	let resultTree: string | undefined;
	let baseTree: string | undefined;
	if (member.backend === "jj") {
		const baseRef = member.baseRefName ?? `refs/herald/bases/${record.agentId}-root`;
		const refs = await git(
			member.wsRepoPath,
			"rev-parse",
			resultRef,
			baseRef,
			`${resultRef}^{tree}`,
			`${baseRef}^{tree}`,
		);
		[result, base, resultTree, baseTree] = refs.trimEnd().split("\n");
		if (
			result !== member.resultCommitId ||
			base !== member.baseCommitId ||
			baseTree === resultTree ||
			!(await isAncestor(member.wsRepoPath, base, result))
		) {
			throw new Error("The settled result or its base changed.");
		}
	} else {
		const refs = await git(
			member.wsRepoPath,
			"rev-parse",
			resultRef,
			`${resultRef}^`,
			`${resultRef}^{tree}`,
			"HEAD^{tree}",
		);
		[result, base, resultTree, baseTree] = refs.trimEnd().split("\n");
		if (result !== member.resultCommitId || base !== member.baseCommitId || baseTree === resultTree) {
			throw new Error("The settled result or its base changed.");
		}
	}
	await capture(member, new Set(), true);
	return { cwd: member.wsRepoPath, baseCommit: base, resultCommit: result, base: baseTree, result: resultTree };
}

async function save(store: string, name: string, base: string, files: Snapshot) {
	const json = JSON.stringify({ base, files: [...files.values()] });
	const digest = createHash("sha256").update(json).digest("hex");
	try {
		await writeFile(join(store, `${name}.snapshot`), `${digest}\n${json}`, { flag: "wx", mode: 0o400, flush: true });
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "EEXIST")
			throw new Error(`Checkpoint ${name} already exists.`);
		throw error;
	}
}

async function load(store: string, name: string, base: string): Promise<Snapshot> {
	const content = await ignoreNotFound(bytes(join(store, `${name}.snapshot`), 2 * MAX_BYTES), undefined);
	if (!content) throw new Error(`No checkpoint named ${name}.`);
	const raw = content.data.toString("utf8");
	const json = raw.slice(65);
	if (raw[64] !== "\n" || createHash("sha256").update(json).digest("hex") !== raw.slice(0, 64))
		throw new Error("Damaged checkpoint.");
	const saved: unknown = JSON.parse(json);
	if (!isPlainRecord(saved) || saved.base !== base || !Array.isArray(saved.files) || saved.files.length > MAX_FILES)
		throw new Error("Invalid or incompatible checkpoint.");
	const files: Snapshot = new Map();
	for (const file of saved.files) {
		if (
			!isPlainRecord(file) ||
			typeof file.path !== "string" ||
			typeof file.data !== "string" ||
			typeof file.executable !== "boolean" ||
			files.has(file.path)
		)
			throw new Error("Invalid checkpoint entry.");
		const { path, executable, data } = file;
		validateSnapshotPath(path);
		files.set(path, { path, executable, data });
	}
	return files;
}

async function write(root: string, file: File) {
	const dest = join(root, file.path);
	await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
	if ((await realpath(dirname(dest))) !== dirname(dest)) throw new Error("Unsafe checkpoint destination.");
	await writeFile(dest, Buffer.from(file.data, "base64"), { flag: "wx", mode: file.executable ? 0o755 : 0o644 });
}

async function materialize(root: string, files: Snapshot) {
	await mkdir(root, { recursive: true, mode: 0o700 });
	for (const file of files.values()) await write(root, file);
}

async function diff(store: string, saved: Snapshot, current: Snapshot) {
	const tmp = await mkdtemp(join(store, ".diff-"));
	try {
		await materialize(join(tmp, "saved"), saved);
		await materialize(join(tmp, "current"), current);
		try {
			await git(tmp, "diff", "--no-index", "--no-ext-diff", "--no-textconv", "--no-color", "--", "saved", "current");
			return "No changes since checkpoint.";
		} catch (error) {
			if (
				error instanceof Error &&
				"code" in error &&
				error.code === 1 &&
				"stdout" in error &&
				typeof error.stdout === "string"
			)
				return error.stdout;
			throw error;
		}
	} finally {
		await rm(tmp, { recursive: true, force: true });
	}
}

export async function checkpoint(
	agentDir: string,
	action: "save" | "list" | "diff" | "restore" | "fork",
	name?: string,
): Promise<string> {
	const { store, member, excluded } = await workspace(agentDir);
	if (action === "list") {
		const names = (await readdir(store))
			.filter((file) => file.endsWith(".snapshot"))
			.map((file) => basename(file, ".snapshot"))
			.filter((name) => NAME.test(name));
		return names.sort().join("\n") || "No checkpoints.";
	}
	if (typeof name !== "string" || !NAME.test(name))
		throw new Error(
			"Use a checkpoint name of 1-64 letters, digits, dots, dashes or underscores, starting with a letter or digit.",
		);
	const { baseCommitId: base, wsRepoPath: root } = member;
	if (action === "save") {
		await save(store, name, base, await capture(member, excluded, true));
		return `Saved checkpoint ${name}.`;
	}
	const saved = await load(store, name, base);
	if (action === "fork") {
		const fork = await mkdtemp(join(store, `fork-${name}-`));
		await materialize(fork, saved);
		return `Editable copy of ${name} (no Git metadata or agent):\n${fork}`;
	}
	if (action === "diff") return diff(store, saved, await capture(member, excluded, false));
	if (action !== "restore") throw new Error("Unknown checkpoint action.");
	const current = await capture(member, excluded, true);
	const changed = await restorePaths(root, current, saved);
	const recovery = `recovery-${randomUUID()}`;
	await save(store, recovery, base, current);
	await invalidateSettledPatch(agentDir);
	try {
		await replacePaths(root, current, saved, changed);
	} catch (error) {
		throw new Error(`Restore interrupted. Recovery checkpoint: ${recovery}. ${errorMessage(error)}`);
	}
	return `Restored ${name}. Recovery checkpoint: ${recovery}. Run checks and review again.`;
}

async function replacePaths(root: string, current: Snapshot, saved: Snapshot, changed: Set<string>) {
	for (const path of changed) {
		const before = current.get(path);
		if (before) {
			const dest = join(root, path);
			if ((await realpath(dest)) !== dest) throw new Error(DRIFT);
			const { data, executable } = await bytes(dest, MAX_BYTES);
			if (data.toString("base64") !== before.data || executable !== before.executable) throw new Error(DRIFT);
			await unlink(dest);
		}
		const after = saved.get(path);
		if (after) await write(root, after);
	}
}

export async function settledWorktreeSeed(agentDir: string) {
	const { member, excluded } = await workspace(agentDir);
	const saved = await capture(member, excluded, true);
	const tree = await git(member.wsRepoPath, "rev-parse", `${member.baseCommitId}^{tree}`);
	return async (record: AgentWorkspaceRecord) => {
		const target = record.members[0];
		if (
			!target ||
			record.kind !== "single-repo" ||
			record.members.length !== 1 ||
			target.originRepoRoot !== member.originRepoRoot ||
			target.wsRepoPath === member.wsRepoPath ||
			target.wsRepoPath === target.originRepoRoot ||
			target.wsRepoPath !== record.wsRoot
		)
			throw new Error("fromWorktree requires another isolated worktree of the same repository.");
		const root = target.wsRepoPath;
		if (tree !== (await git(root, "rev-parse", `${target.baseCommitId}^{tree}`)))
			throw new Error("Source worktree base changed since origin snapshot. Apply or save a revision first.");
		const current = await capture(
			{ ...target, resultCommitId: target.baseCommitId },
			new Set(record.symlinkedPaths),
			true,
		);
		await replacePaths(root, current, saved, await restorePaths(root, current, saved));
	};
}

export async function checkpointSeed(agentDir: string, name: string) {
	if (typeof name !== "string" || !NAME.test(name)) throw new Error("Invalid checkpoint name.");
	const { store, member } = await workspace(agentDir);
	const saved = await load(store, name, member.baseCommitId);
	const tree = await git(member.wsRepoPath, "rev-parse", `${member.baseCommitId}^{tree}`);
	return async (record: AgentWorkspaceRecord) => {
		const target = record.members[0];
		if (
			!target ||
			record.kind !== "single-repo" ||
			record.members.length !== 1 ||
			target.originRepoRoot !== member.originRepoRoot ||
			target.wsRepoPath === member.wsRepoPath ||
			target.wsRepoPath === target.originRepoRoot ||
			target.wsRepoPath !== record.wsRoot
		)
			throw new Error("Checkpoint requires another isolated worktree of the same repository.");
		const root = target.wsRepoPath;
		if (tree !== (await git(root, "rev-parse", `${target.baseCommitId}^{tree}`)))
			throw new Error("Checkpoint base changed. Start a fresh task instead.");
		const current = await capture(
			{ ...target, resultCommitId: target.baseCommitId },
			new Set(record.symlinkedPaths),
			true,
		);
		await replacePaths(root, current, saved, await restorePaths(root, current, saved));
	};
}

async function restorePaths(root: string, current: Snapshot, saved: Snapshot) {
	if (await git(root, "diff", "--cached", "--name-only", "--no-ext-diff", "--no-textconv", "HEAD", "--")) {
		throw new Error("Cannot restore over staged changes in the isolated checkout.");
	}
	const additions: string[] = [];
	const changed = new Set([...current.keys(), ...saved.keys()]);
	for (const path of changed) {
		const before = current.get(path);
		const after = saved.get(path);
		if (before?.data === after?.data && before?.executable === after?.executable) {
			changed.delete(path);
			continue;
		}
		if (basename(path) === ".gitignore") throw new Error("Cannot safely restore changed ignore rules.");
		if (before) continue;
		additions.push(`./${path}`);
		const dest = join(root, path);
		if (await ignoreNotFound(lstat(dest), undefined)) throw new Error("Restore would overwrite an ignored file.");
		for (let dir = dirname(dest); dir !== root; dir = dirname(dir)) {
			const stat = await ignoreNotFound(lstat(dir), undefined);
			if (stat && !stat.isDirectory()) throw new Error("Unsafe restore destination.");
		}
	}
	if (additions.length) {
		const ignored = await git(root, "check-ignore", "--", ...additions).catch((error: unknown) => {
			if (error instanceof Error && "code" in error && error.code === 1) return "";
			throw error;
		});
		if (ignored) throw new Error("Cannot restore a path that Git now ignores.");
	}
	return changed;
}
