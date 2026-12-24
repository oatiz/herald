import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { revisionSource } from "./checkpoint.ts";
import { inspectRevision } from "./checks.ts";
import { ignoreNotFound, isPlainRecord, isWithinDirectory } from "./io.ts";
import {
	captureRevision,
	checkoutRevision,
	composeManyPacks,
	MAX_PACK,
	packRevision,
	parseRevisionPack,
	prepareRevisionReview,
	type RevisionPack,
	revisionStepDiff,
	unpackRevision,
} from "./revision-git.ts";
import { REVISION_REF, type RevisionReviewProof, type RunDetails, uuid } from "./types.ts";
import type { CheckExecutor } from "./verification.ts";

export type RevisionRequest =
	| { action: "list" }
	| { action: "save"; agent: string }
	| { action: "compose"; refs: string[] }
	| { action: "check"; ref: string; execute: CheckExecutor }
	| { action: "verify"; ref: string }
	| { action: "diff"; ref: string; step?: boolean }
	| { action: "release"; ref: string }
	| { action: "export"; ref: string; side: "base" | "result" };
export type RevisionConfirm = (title: string, body: string, signal?: AbortSignal) => Promise<boolean>;

export interface RunRevision {
	runId: string;
	ref: string;
}
export interface Composition {
	inputs: RunRevision[];
	ref: string;
}
export interface DerivedRevision extends RunRevision {
	parentRef: string;
}
export type Candidate = Composition | DerivedRevision;
export type RevisionEntry = RunRevision | Candidate;

export function findRevision(records: RevisionEntry[], ref: string): RevisionEntry {
	const matches = records.filter((record) => record.ref === ref);
	if (matches.length !== 1) throw new Error(NO_REVISION);
	return matches[0];
}

interface Context {
	parentId: string;
	origin: string;
}
export interface RunOwner extends Context {
	runId: string;
	agentId: string;
	parentRef?: string;
}
interface CompositionOwner extends Context {
	inputs: Composition["inputs"];
}
export type Owner = RunOwner | CompositionOwner;
export interface RetentionPlan {
	ref: string;
	base: string;
	result: string;
	saved: boolean;
	owner: RunOwner;
	cwd: string;
	baseCommit: string;
	resultCommit: string;
}
export type ComposeResult =
	| { kind: "composed"; item: Composition; existing: boolean }
	| { kind: "conflict"; paths: string[] }
	| { kind: "unchanged" };
export interface RevisionSource {
	owner: Owner;
	runId: string;
	ref: string;
}

const MAX_HEADER = 16 * 1024;
const DAMAGED = "Damaged revision. Inspect the private archive before continuing.";
export const NO_REVISION = "Revision not available on this branch. Use /herald revision list.";

async function directory(session: string, origin: string, create: boolean) {
	const root = join(session, "revisions");
	if (isWithinDirectory(origin, session) || (await realpath(session)) !== session)
		throw new Error("Revision storage must be outside the project in a private session directory.");
	if (create) await mkdir(root, { mode: 0o700, recursive: true });
	const stat = await ignoreNotFound(lstat(root), undefined);
	if (stat && (!stat.isDirectory() || stat.mode & 0o077)) throw new Error("Expected a private revision directory.");
	return root;
}

const KEY = /^[0-9a-f]{24}$/;
async function readComposedIndex(file: string, ref: string, origin: string): Promise<Composition | undefined> {
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
		throw new Error(DAMAGED);
	}
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.mode & 0o077 || stat.size > MAX_PACK + MAX_HEADER) throw new Error(DAMAGED);
		const length = Math.min(stat.size, MAX_HEADER);
		if (length < 67) throw new Error(DAMAGED);
		const data = Buffer.allocUnsafe(length);
		let offset = 0;
		while (offset < length) {
			const { bytesRead } = await handle.read(data, offset, length - offset, offset);
			if (!bytesRead) break;
			offset += bytesRead;
		}
		const slice = data.subarray(0, offset);
		const end = slice.indexOf(10, 65);
		if (
			slice.length < 67 ||
			!/^[0-9a-f]{64}$/.test(slice.toString("utf8", 0, 64)) ||
			slice[64] !== 10 ||
			end < 66 ||
			end >= MAX_HEADER
		)
			throw new Error(DAMAGED);
		const header = slice.toString("utf8", 65, end);
		let meta: unknown;
		try {
			meta = JSON.parse(header);
		} catch {
			throw new Error(DAMAGED);
		}
		if (
			!isPlainRecord(meta) ||
			meta.version !== 2 ||
			typeof meta.parentId !== "string" ||
			typeof meta.origin !== "string" ||
			typeof meta.base !== "string" ||
			typeof meta.result !== "string" ||
			!Array.isArray(meta.inputs) ||
			meta.inputs.length < 3 ||
			meta.inputs.length > 16
		)
			throw new Error(DAMAGED);
		const inputs: RunRevision[] = [];
		for (const item of meta.inputs) {
			if (
				!Array.isArray(item) ||
				item.length !== 2 ||
				typeof item[0] !== "string" ||
				!uuid.test(item[0]) ||
				typeof item[1] !== "string" ||
				!REVISION_REF.test(item[1])
			)
				throw new Error(DAMAGED);
			inputs.push({ runId: item[0], ref: item[1] });
		}
		const expected = identity(
			{ parentId: meta.parentId, origin: meta.origin, inputs },
			{ base: meta.base, result: meta.result },
		);
		if (expected.ref !== ref || expected.header !== header) throw new Error(DAMAGED);
		if (meta.origin !== origin) return undefined;
		return { ref, inputs };
	} finally {
		await handle.close();
	}
}

export async function revisionIndex(session: string, origin: string): Promise<RevisionEntry[]> {
	if (!(await ignoreNotFound(lstat(join(session, "revisions")), undefined))) return [];
	const root = await directory(session, origin, false);
	const files = await readdir(root, { withFileTypes: true });
	const entries: RevisionEntry[] = [];
	for (const file of files) {
		if (!file.isFile() || !file.name.endsWith(".rev")) continue;
		const parts = file.name.slice(0, -4).split(".");
		const key = parts.pop();
		if (!key || !KEY.test(key)) continue;
		const ref = `v:${key}`;
		if (parts.length === 1 && parts[0] === "composed") {
			const entry = await readComposedIndex(join(root, file.name), ref, origin);
			if (entry) entries.push(entry);
		}
		if (parts.length === 1 && uuid.test(parts[0])) entries.push({ ref, runId: parts[0] });
		if (parts.length === 2 && uuid.test(parts[0]) && KEY.test(parts[1]))
			entries.push({ ref, runId: parts[0], parentRef: `v:${parts[1]}` });
		if (parts.length === 4 && uuid.test(parts[0]) && KEY.test(parts[1]) && uuid.test(parts[2]) && KEY.test(parts[3])) {
			entries.push({
				ref,
				inputs: [
					{ runId: parts[0], ref: `v:${parts[1]}` },
					{ runId: parts[2], ref: `v:${parts[3]}` },
				],
			});
		}
	}
	return entries;
}

// Keep v1 headers byte-identical. Order and exact input refs are part of a composition's identity.
function identity(owner: Owner, { base, result }: Pick<RevisionPack, "base" | "result">) {
	const { parentId, origin } = owner;
	const header = JSON.stringify(
		"inputs" in owner
			? { version: 2, parentId, origin, inputs: owner.inputs.map(({ runId, ref }) => [runId, ref]), base, result }
			: owner.parentRef
				? {
						version: 3,
						parentId,
						runId: owner.runId,
						agentId: owner.agentId,
						origin,
						parentRef: owner.parentRef,
						base,
						result,
					}
				: { version: 1, parentId, runId: owner.runId, agentId: owner.agentId, origin, base, result },
	);
	const key = createHash("sha256").update(header).digest("hex").slice(0, 24);
	return { header, ref: `v:${key}` };
}

function archivePath(root: string, owner: Owner, ref: string) {
	if (!REVISION_REF.test(ref)) throw new Error(NO_REVISION);
	if ("inputs" in owner) {
		if (
			owner.inputs.length < 2 ||
			owner.inputs.length > 16 ||
			owner.inputs.some((input) => !uuid.test(input.runId) || !REVISION_REF.test(input.ref))
		)
			throw new Error(NO_REVISION);
		if (owner.inputs.length > 2) return join(root, `composed.${ref.slice(2)}.rev`);
		const parts = owner.inputs.flatMap((input) => [input.runId, input.ref.slice(2)]);
		return join(root, [...parts, ref.slice(2), "rev"].join("."));
	}
	const parts = owner.parentRef ? [owner.runId, owner.parentRef.slice(2)] : [owner.runId];
	if (parts.some((part, i) => !(i % 2 ? KEY : uuid).test(part))) throw new Error(NO_REVISION);
	return join(root, [...parts, ref.slice(2), "rev"].join("."));
}

function checksum(header: string, pack: Buffer) {
	return createHash("sha256").update(header).update("\n").update(pack).digest("hex");
}

async function load(file: string, owner: Owner, ref: string): Promise<RevisionPack> {
	const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.mode & 0o077 || stat.size > MAX_PACK + MAX_HEADER) throw new Error(DAMAGED);
		const data = await handle.readFile();
		const end = data.indexOf(10, 65);
		if (data.length !== stat.size || data[64] !== 10 || end < 66 || end >= MAX_HEADER) throw new Error(DAMAGED);
		const header = data.toString("utf8", 65, end);
		const pack = data.subarray(end + 1);
		if (pack.length > MAX_PACK || checksum(header, pack) !== data.toString("utf8", 0, 64)) throw new Error(DAMAGED);
		const meta: unknown = JSON.parse(header);
		if (!isPlainRecord(meta) || typeof meta.base !== "string" || typeof meta.result !== "string")
			throw new Error(DAMAGED);
		const { base, result } = meta;
		const expected = identity(owner, { base, result });
		if (ref !== expected.ref || header !== expected.header) throw new Error(DAMAGED);
		return { base, result, pack };
	} finally {
		await handle.close();
	}
}

function formatPublished(owner: Owner, ref: string) {
	const label =
		"inputs" in owner
			? `Composed ${ref} from ${owner.inputs.map((i) => i.ref).join(" + ")}. No changes applied.`
			: `Saved ${ref} from run ${owner.runId}.`;
	return `${label}\n/herald revision diff ${ref}\n/herald revision ${"inputs" in owner ? "check" : "export"} ${ref}`;
}

export async function prepareRetention(
	session: string,
	owner: RunOwner,
	assertCurrent: () => void,
): Promise<RetentionPlan> {
	assertCurrent();
	const agentDir = join(session, "agents", owner.agentId);
	const source = await revisionSource(agentDir, owner.runId, owner.origin);
	const { ref } = identity(owner, source);
	const root = await directory(session, owner.origin, false);
	const file = archivePath(root, owner, ref);
	assertCurrent();
	let saved = false;
	if (await ignoreNotFound(lstat(file), undefined)) {
		await load(file, owner, ref);
		assertCurrent();
		saved = true;
	}
	return {
		ref,
		base: source.base,
		result: source.result,
		saved,
		owner: { ...owner },
		cwd: source.cwd,
		baseCommit: source.baseCommit,
		resultCommit: source.resultCommit,
	};
}

export async function retainPrepared(session: string, plan: RetentionPlan, assertCurrent: () => void): Promise<void> {
	assertCurrent();
	const expected = identity(plan.owner, { base: plan.base, result: plan.result });
	if (plan.ref !== expected.ref) throw new Error("Revision plan identity mismatch.");
	const agentDir = join(session, "agents", plan.owner.agentId);
	const source = await revisionSource(agentDir, plan.owner.runId, plan.owner.origin);
	if (
		source.cwd !== plan.cwd ||
		source.baseCommit !== plan.baseCommit ||
		source.resultCommit !== plan.resultCommit ||
		source.base !== plan.base ||
		source.result !== plan.result ||
		identity(plan.owner, source).ref !== plan.ref
	)
		throw new Error("The settled revision changed during capture.");
	const root = await directory(session, plan.owner.origin, false);
	const file = archivePath(root, plan.owner, plan.ref);
	assertCurrent();
	if (await ignoreNotFound(lstat(file), undefined)) {
		await load(file, plan.owner, plan.ref);
		assertCurrent();
		return;
	}
	if (plan.saved) throw new Error("Saved revision disappeared. Inspect the input before continuing.");
	const archive = await packRevision(source.cwd, source.baseCommit, source.resultCommit);
	if (archive.base !== plan.base || archive.result !== plan.result) throw new Error("Revision changed during capture.");
	await directory(session, plan.owner.origin, true);
	await publish(root, plan.owner, archive, async () => {
		const after = await revisionSource(agentDir, plan.owner.runId, plan.owner.origin);
		if (
			after.cwd !== plan.cwd ||
			after.baseCommit !== plan.baseCommit ||
			after.resultCommit !== plan.resultCommit ||
			after.base !== plan.base ||
			after.result !== plan.result
		)
			throw new Error("The settled revision changed during capture.");
		assertCurrent();
	});
}

export async function retainRevision(
	session: string,
	owner: RunOwner,
	confirm: RevisionConfirm,
	assertCurrent: () => void,
) {
	const plan = await prepareRetention(session, owner, assertCurrent);
	if (plan.saved) return `Already saved ${plan.ref}.`;
	const approved = await confirm(
		"Keep both complete Git trees?",
		[
			plan.owner.origin,
			`Run: ${plan.owner.runId}`,
			`Base: ${plan.base}`,
			`Result: ${plan.result}`,
			"Includes unchanged and uncommitted files, not just the patch. Files may contain private data. The local archive survives worktree cleanup until you release it.",
		].join("\n"),
	);
	if (!approved) return "Save cancelled.";
	await retainPrepared(session, plan, assertCurrent);
	return formatPublished(plan.owner, plan.ref);
}

async function publish(root: string, owner: Owner, archive: RevisionPack, beforePublish: () => Promise<void>) {
	const { header, ref } = identity(owner, archive);
	const file = archivePath(root, owner, ref);
	if (archive.pack.length > MAX_PACK || Buffer.byteLength(header) + 65 >= MAX_HEADER)
		throw new Error("Revision exceeds the archive limit.");
	const scratch = await mkdtemp(join(root, ".save-"));
	try {
		const temp = join(scratch, "archive");
		const handle = await open(temp, "wx", 0o400);
		try {
			await handle.writeFile(`${checksum(header, archive.pack)}\n${header}\n`);
			await handle.writeFile(archive.pack);
			await handle.sync();
		} finally {
			await handle.close();
		}
		parseRevisionPack(await load(temp, owner, ref));
		await beforePublish();
		await link(temp, file);
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

export async function adoptRevisionArchive(
	sourceSession: string,
	targetSession: string,
	sourceOwner: Owner,
	sourceRef: string,
	targetOwner: Owner,
	assertCurrent: () => void,
): Promise<string> {
	assertCurrent();
	const sourceRoot = await directory(sourceSession, sourceOwner.origin, false);
	const archive = await load(archivePath(sourceRoot, sourceOwner, sourceRef), sourceOwner, sourceRef);
	assertCurrent();
	const targetRoot = await directory(targetSession, targetOwner.origin, true);
	const { ref: targetRef } = identity(targetOwner, archive);
	const targetFile = archivePath(targetRoot, targetOwner, targetRef);
	if (await ignoreNotFound(lstat(targetFile), undefined)) {
		await load(targetFile, targetOwner, targetRef);
		assertCurrent();
		return targetRef;
	}
	await publish(targetRoot, targetOwner, archive, async () => assertCurrent());
	return targetRef;
}

export async function composeRevisionSources(
	session: string,
	sources: readonly RevisionSource[],
	assertCurrent: () => void,
): Promise<ComposeResult> {
	assertCurrent();
	if (sources.length < 2 || sources.length > 16) throw new Error("Choose 2 to 16 independent run revisions.");
	const [{ owner: firstOwner }] = sources;
	const { parentId, origin } = firstOwner;
	if (sources.some((source) => source.owner.parentId !== parentId || source.owner.origin !== origin))
		throw new Error("Revisions must belong to the same project and branch.");
	const root = await directory(session, origin, false);
	const inputs: Composition["inputs"] = sources.map(({ runId, ref }) => ({ runId, ref }));
	const owner: CompositionOwner = { parentId, origin, inputs };
	const packs: RevisionPack[] = [];
	for (const source of sources)
		packs.push(await load(archivePath(root, source.owner, source.ref), source.owner, source.ref));
	if (packs.some((pack) => pack.base !== packs[0].base))
		throw new Error("Revisions must have the same captured Git base.");
	const scratch = await mkdtemp(join(root, ".compose-"));
	try {
		assertCurrent();
		const merged = await composeManyPacks(packs, scratch);
		assertCurrent();
		if (merged.kind === "conflict") return { kind: "conflict", paths: merged.paths };
		if (merged.kind === "unchanged") return { kind: "unchanged" };
		const { archive } = merged;
		const { ref } = identity(owner, archive);
		const file = archivePath(root, owner, ref);
		if (await ignoreNotFound(lstat(file), undefined)) {
			await load(file, owner, ref);
			assertCurrent();
			return { kind: "composed", item: { inputs, ref }, existing: true };
		}
		await publish(root, owner, archive, async () => assertCurrent());
		return { kind: "composed", item: { inputs, ref }, existing: false };
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

export async function composePrepared(
	session: string,
	sources: readonly (RunOwner & { ref: string })[],
	assertCurrent: () => void,
): Promise<ComposeResult> {
	return composeRevisionSources(
		session,
		sources.map((source) => ({ owner: source, runId: source.runId, ref: source.ref })),
		assertCurrent,
	);
}

export async function composeRevisions(
	session: string,
	sources: readonly (RunOwner & { ref: string })[],
	assertCurrent: () => void,
) {
	const result = await composePrepared(session, sources, assertCurrent);
	if (result.kind === "conflict")
		return ["Composition conflict. No candidate published.", ...result.paths.map((path) => JSON.stringify(path))].join(
			"\n",
		);
	if (result.kind === "unchanged") return "No net change. No candidate published.";
	if (result.existing) return `Already composed ${result.item.ref}. No changes applied.`;
	return formatPublished(
		{ parentId: sources[0].parentId, origin: sources[0].origin, inputs: result.item.inputs },
		result.item.ref,
	);
}

export async function inspectCandidate(session: string, owner: Owner, ref: string) {
	const root = await directory(session, owner.origin, false);
	await load(archivePath(root, owner, ref), owner, ref);
}

export async function withRevisionPack<T>(
	session: string,
	owner: Owner,
	ref: string,
	use: (archive: RevisionPack, scratch: string) => Promise<T>,
) {
	const root = await directory(session, owner.origin, false);
	const archive = await load(archivePath(root, owner, ref), owner, ref);
	const scratch = await mkdtemp(join(root, ".operation-"));
	try {
		return await use(archive, scratch);
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

export async function withCandidate<T>(
	session: string,
	owner: Owner,
	ref: string,
	use: (checkout: string) => Promise<T>,
) {
	return withRevisionPack(session, owner, ref, async (archive, scratch) =>
		use(await checkoutRevision(archive, scratch)),
	);
}

async function createSource(session: string, runId: string) {
	if (!uuid.test(runId)) throw new Error("Invalid revision run.");
	const copy = join(session, "runs", runId, "source");
	await mkdir(copy, { mode: 0o700 });
	if ((await realpath(copy)) !== copy) throw new Error("Expected a private revision checkout.");
	return copy;
}

export async function checkoutReadOnlyRevision(
	session: string,
	owner: Owner,
	ref: string,
	runId: string,
	assertCurrent: () => void,
): Promise<string> {
	assertCurrent();
	const root = await directory(session, owner.origin, false);
	const archive = await load(archivePath(root, owner, ref), owner, ref);
	const copy = await createSource(session, runId);
	const cwd = await checkoutRevision(archive, copy);
	assertCurrent();
	return cwd;
}

export async function reviewRevision(
	session: string,
	owner: Owner,
	ref: string,
	runId: string,
	run: (cwd: string) => Promise<RunDetails>,
	assertCurrent: () => void,
): Promise<{ details: RunDetails; proof?: RevisionReviewProof }> {
	assertCurrent();
	const root = await directory(session, owner.origin, false);
	const archive = await load(archivePath(root, owner, ref), owner, ref);
	const copy = await createSource(session, runId);
	const { cwd, verify } = await prepareRevisionReview(archive, copy);
	const original = await lstat(copy, { bigint: true });
	const { revision, indexRevision } = await inspectRevision(cwd);
	if (!revision || !indexRevision) throw new Error("Could not verify the isolated review checkout.");
	assertCurrent();
	const details = await run(cwd);
	if (details.status !== "completed") return { details };
	assertCurrent();
	if (details.runId !== runId || details.cwd !== cwd) throw new Error("Unexpected revision reviewer identity.");
	await verify();
	const after = await inspectRevision(cwd);
	if (after.revision !== revision || after.indexRevision !== indexRevision || details.postEditCheck?.edited)
		throw new Error("Source or Git index changed during the isolated review. No verdict confirmed.");
	const current = await lstat(copy, { bigint: true });
	if (current.dev !== original.dev || current.ino !== original.ino || (await realpath(copy)) !== copy)
		throw new Error("Review directory was replaced.");
	assertCurrent();
	await rm(copy, { recursive: true });
	assertCurrent();
	return { details, proof: details.reviewRevision === revision ? { ref, runId, revision, indexRevision } : undefined };
}

export async function repairFiles(session: string, owner: Owner, ref: string, allowed: Set<string>): Promise<string[]> {
	const root = await directory(session, owner.origin, false);
	const archive = await load(archivePath(root, owner, ref), owner, ref);
	const { before, after } = parseRevisionPack(archive);
	const original = new Map(before.map((e) => [e.path, e.oid]));
	return after.filter((e) => e.mode && original.get(e.path) !== e.oid && allowed.has(e.path)).map((e) => e.path);
}

export async function deriveRevision(
	session: string,
	parent: Owner,
	owner: RunOwner & { parentRef: string },
	run: (cwd: string) => Promise<boolean>,
	assertCurrent: () => void,
	repairPath?: string,
) {
	const root = await directory(session, owner.origin, false);
	const file = archivePath(root, parent, owner.parentRef);
	assertCurrent();
	const copy = await createSource(session, owner.runId);
	const cwd = await checkoutRevision(await load(file, parent, owner.parentRef), copy);
	const original = await lstat(cwd, { bigint: true });
	assertCurrent();
	if (!(await run(cwd))) return;
	assertCurrent();
	const verifyCopy = async () => {
		const current = await lstat(cwd, { bigint: true });
		if (current.ino !== original.ino || current.dev !== original.dev || (await realpath(cwd)) !== cwd)
			throw new Error("Revision checkout was replaced. Inspect the run files.");
	};
	await verifyCopy();
	const scratch = await mkdtemp(join(root, ".derive-"));
	try {
		const base = await load(file, parent, owner.parentRef);
		const archive = await captureRevision(base, cwd, scratch, repairPath);
		const changed = archive.result !== base.result;
		if (changed)
			await publish(root, owner, archive, async () => {
				await verifyCopy();
				assertCurrent();
			});
		await verifyCopy();
		assertCurrent();
		await rm(cwd, { recursive: true });
		return changed ? identity(owner, archive).ref : owner.parentRef;
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

export async function diffRevisionStep(
	session: string,
	owner: Owner,
	parent: Owner,
	item: DerivedRevision,
	assertCurrent: () => void,
) {
	const root = await directory(session, owner.origin, false);
	const before = await load(archivePath(root, parent, item.parentRef), parent, item.parentRef);
	const after = await load(archivePath(root, owner, item.ref), owner, item.ref);
	const scratch = await mkdtemp(join(root, ".step-"));
	try {
		const diff = await revisionStepDiff(before, after, scratch);
		assertCurrent();
		return `${item.parentRef} → ${item.ref} · this run only\n${diff}`;
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

export async function useRevision(
	session: string,
	owner: Owner,
	request: Extract<RevisionRequest, { action: "release" | "diff" | "export" }>,
	confirm: RevisionConfirm,
	assertCurrent: () => void,
) {
	const root = await directory(session, owner.origin, false);
	const file = archivePath(root, owner, request.ref);
	const source =
		"inputs" in owner
			? owner.inputs.map((i) => i.ref).join(" + ")
			: owner.parentRef
				? `from ${owner.parentRef} · run ${owner.runId}`
				: `run ${owner.runId}`;
	assertCurrent();
	if (request.action === "release") {
		if (
			(await revisionIndex(session, owner.origin)).some((entry) =>
				"inputs" in entry
					? entry.inputs.some((i) => i.ref === request.ref)
					: "parentRef" in entry && entry.parentRef === request.ref,
			)
		)
			throw new Error("Revision is in use. Release the composition or derived revision first.");
		const before = await lstat(file, { bigint: true });
		if (!before.isFile()) throw new Error(NO_REVISION);
		if (
			!(await confirm(
				"Release this revision?",
				`${request.ref} · ${source}\nDelete the private archive. Exported copies, worktrees and patches will not change.`,
			))
		)
			return "Release cancelled.";
		await directory(session, owner.origin, false);
		const current = await lstat(file, { bigint: true });
		if (current.dev !== before.dev || current.ino !== before.ino || current.ctimeNs !== before.ctimeNs)
			throw new Error("Revision changed during confirmation. Nothing was released.");
		assertCurrent();
		await unlink(file);
		return `Released ${request.ref}.`;
	}
	const archive = await load(file, owner, request.ref);
	const scratch = await mkdtemp(join(root, ".read-"));
	try {
		const output = await unpackRevision(archive, scratch, request.action === "diff" ? "diff" : request.side);
		assertCurrent();
		if (request.action === "diff")
			return `${request.ref} · ${source}\n${archive.base} → ${archive.result}\n${output || "No net changes from the original base."}`;
		const dest = join(root, `export-${randomUUID()}`);
		await rename(output, dest);
		return `Exported ${request.side} of ${request.ref}. Independent source copy, not a Git checkout.\n${dest}`;
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}
