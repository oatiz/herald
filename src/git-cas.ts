import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { validateSnapshotPath } from "./safe-path.ts";

export const MIB = 1024 * 1024;
export const MAX_TREE = 32 * MIB;
export const MAX_PACK = 72 * MIB;
export const MAX_TREE_FILES = 2048;
export const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export type HashAlgo = "sha1" | "sha256";
export type GitObjectType = "commit" | "tree" | "blob" | "tag";

export interface CasObject {
	readonly type: GitObjectType;
	readonly data: Buffer;
	readonly oid: string;
}

export interface TreeEntry {
	readonly path: string;
	readonly oid: string;
	readonly size: number;
	readonly mode: number;
}

export interface RevisionPack {
	base: string;
	result: string;
	pack: Buffer;
}

export interface ParsedRevisionPack {
	readonly algo: HashAlgo;
	readonly objects: Map<string, CasObject>;
	readonly before: TreeEntry[];
	readonly after: TreeEntry[];
}

export function algoForOid(oid: string): HashAlgo {
	if (!OID.test(oid)) throw new Error("Malformed Git object ID.");
	return oid.length === 40 ? "sha1" : "sha256";
}

export function hashGitObject(algo: HashAlgo, type: GitObjectType, data: Buffer): string {
	return createHash(algo).update(`${type} ${data.length}\0`).update(data).digest("hex");
}

export function checkTreeSize(files: number, bytes: number): void {
	if (files > MAX_TREE_FILES || bytes > MAX_TREE) {
		throw new Error("Revision tree exceeds 2048 files or 32 MiB.");
	}
}

function applyGitDelta(base: Buffer, delta: Buffer): Buffer {
	let pos = 0;
	const readVarint = (): number => {
		let val = 0;
		let shift = 0;
		while (pos < delta.length) {
			const byte = delta[pos++] ?? 0;
			val += (byte & 0x7f) * 2 ** shift;
			if ((byte & 0x80) === 0) return val;
			shift += 7;
			if (shift > 49) throw new Error("Oversized Git delta varint.");
		}
		throw new Error("Truncated Git delta header.");
	};

	const srcSize = readVarint();
	if (srcSize !== base.length) throw new Error("Git delta base size mismatch.");
	const dstSize = readVarint();
	if (dstSize > MAX_TREE + MIB) throw new Error("Git delta target exceeds size limit.");

	const out = Buffer.allocUnsafe(dstSize);
	let outPos = 0;

	while (pos < delta.length) {
		const cmd = delta[pos++] ?? 0;
		if ((cmd & 0x80) !== 0) {
			let cpOff = 0;
			let cpSize = 0;
			if (cmd & 0x01) cpOff |= delta[pos++] ?? 0;
			if (cmd & 0x02) cpOff |= (delta[pos++] ?? 0) << 8;
			if (cmd & 0x04) cpOff |= (delta[pos++] ?? 0) << 16;
			if (cmd & 0x08) cpOff = (cpOff | ((delta[pos++] ?? 0) << 24)) >>> 0;
			if (cmd & 0x10) cpSize |= delta[pos++] ?? 0;
			if (cmd & 0x20) cpSize |= (delta[pos++] ?? 0) << 8;
			if (cmd & 0x40) cpSize |= (delta[pos++] ?? 0) << 16;
			if (cpSize === 0) cpSize = 0x10000;
			if (pos > delta.length || cpOff + cpSize > base.length || outPos + cpSize > dstSize) {
				throw new Error("Git delta copy out of bounds.");
			}
			base.copy(out, outPos, cpOff, cpOff + cpSize);
			outPos += cpSize;
		} else if (cmd > 0) {
			if (pos + cmd > delta.length || outPos + cmd > dstSize) {
				throw new Error("Git delta insert out of bounds.");
			}
			delta.copy(out, outPos, pos, pos + cmd);
			pos += cmd;
			outPos += cmd;
		} else {
			throw new Error("Invalid Git delta opcode.");
		}
	}

	if (outPos !== dstSize) throw new Error("Git delta output size mismatch.");
	return out;
}

export function unpackPackV2(pack: Buffer, algo: HashAlgo): Map<string, CasObject> {
	const hashLen = algo === "sha1" ? 20 : 32;
	if (
		pack.length > MAX_PACK ||
		pack.length < 12 + hashLen ||
		pack.toString("ascii", 0, 4) !== "PACK" ||
		pack.readUInt32BE(4) !== 2
	) {
		throw new Error("Invalid or damaged Git packfile.");
	}

	const bodyEnd = pack.length - hashLen;
	const expectedChecksum = pack.subarray(bodyEnd);
	const actualChecksum = createHash(algo).update(pack.subarray(0, bodyEnd)).digest();
	if (!expectedChecksum.equals(actualChecksum)) {
		throw new Error("Damaged Git packfile checksum.");
	}

	const count = pack.readUInt32BE(8);
	if (count > 32768) throw new Error("Git packfile object count exceeds revision limit.");

	const byOffset = new Map<number, CasObject>();
	const byOid = new Map<string, CasObject>();
	const deferredDeltas: Array<
		| { kind: "ofs"; entryStart: number; baseOffset: number; delta: Buffer }
		| { kind: "ref"; entryStart: number; refOid: string; delta: Buffer }
	> = [];
	let offset = 12;

	for (let i = 0; i < count; i++) {
		if (offset >= bodyEnd) throw new Error("Truncated Git packfile.");
		const entryStart = offset;
		let byte = pack[offset++] ?? 0;
		const objType = (byte >> 4) & 0x07;
		let size = byte & 0x0f;
		let shift = 4;

		while ((byte & 0x80) !== 0) {
			if (offset >= bodyEnd || shift > 46) throw new Error("Malformed Git pack object header.");
			byte = pack[offset++] ?? 0;
			size += (byte & 0x7f) * 2 ** shift;
			shift += 7;
		}
		if (size > MAX_TREE + MIB) throw new Error("Git pack object exceeds revision size limit.");

		let ofsBaseOffset = -1;
		let refOid = "";
		if (objType === 6) {
			if (offset >= bodyEnd) throw new Error("Truncated OFS_DELTA header.");
			byte = pack[offset++] ?? 0;
			let rel = byte & 0x7f;
			while ((byte & 0x80) !== 0) {
				if (offset >= bodyEnd) throw new Error("Truncated OFS_DELTA offset.");
				byte = pack[offset++] ?? 0;
				rel = (rel + 1) * 128 + (byte & 0x7f);
			}
			ofsBaseOffset = entryStart - rel;
			if (ofsBaseOffset < 12 || ofsBaseOffset >= entryStart) {
				throw new Error("Invalid OFS_DELTA base offset.");
			}
		} else if (objType === 7) {
			if (offset + hashLen > bodyEnd) throw new Error("Truncated REF_DELTA base ID.");
			refOid = pack.subarray(offset, offset + hashLen).toString("hex");
			offset += hashLen;
		} else if (objType < 1 || objType > 4) {
			throw new Error("Unsupported Git pack object type.");
		}

		const inflated = inflateSync(pack.subarray(offset, bodyEnd), {
			info: true,
			maxOutputLength: MAX_TREE + MIB,
		}) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };

		if (inflated.engine.bytesWritten <= 0 || offset + inflated.engine.bytesWritten > bodyEnd) {
			throw new Error("Malformed zlib stream in Git packfile.");
		}
		offset += inflated.engine.bytesWritten;
		if (inflated.buffer.length !== size) {
			throw new Error("Git pack object size mismatch.");
		}

		if (objType === 6) {
			const baseObj = byOffset.get(ofsBaseOffset);
			if (baseObj) {
				const data = applyGitDelta(baseObj.data, inflated.buffer);
				const oid = hashGitObject(algo, baseObj.type, data);
				const resolved: CasObject = { type: baseObj.type, data, oid };
				byOffset.set(entryStart, resolved);
				byOid.set(oid, resolved);
			} else {
				deferredDeltas.push({ kind: "ofs", entryStart, baseOffset: ofsBaseOffset, delta: inflated.buffer });
			}
		} else if (objType === 7) {
			deferredDeltas.push({ kind: "ref", entryStart, refOid, delta: inflated.buffer });
		} else {
			const typeName: GitObjectType =
				objType === 1 ? "commit" : objType === 2 ? "tree" : objType === 3 ? "blob" : "tag";
			const oid = hashGitObject(algo, typeName, inflated.buffer);
			const obj: CasObject = { type: typeName, data: inflated.buffer, oid };
			byOffset.set(entryStart, obj);
			byOid.set(oid, obj);
		}
	}

	if (offset !== bodyEnd) throw new Error("Trailing bytes in Git packfile.");

	let progressed = true;
	while (deferredDeltas.length > 0 && progressed) {
		progressed = false;
		for (let i = deferredDeltas.length - 1; i >= 0; i--) {
			const item = deferredDeltas[i];
			if (!item) continue;
			const baseObj = item.kind === "ofs" ? byOffset.get(item.baseOffset) : byOid.get(item.refOid);
			if (!baseObj) continue;
			const data = applyGitDelta(baseObj.data, item.delta);
			const oid = hashGitObject(algo, baseObj.type, data);
			const resolved: CasObject = { type: baseObj.type, data, oid };
			byOffset.set(item.entryStart, resolved);
			byOid.set(oid, resolved);
			deferredDeltas.splice(i, 1);
			progressed = true;
		}
	}
	if (deferredDeltas.length > 0) {
		throw new Error("Unresolved delta base object in self-contained revision pack.");
	}

	return byOid;
}

export function walkVerifiedTree(
	objects: ReadonlyMap<string, CasObject>,
	rootOid: string,
	hashLen: 20 | 32,
): TreeEntry[] {
	const rootObj = objects.get(rootOid);
	if (rootObj?.type !== "tree") {
		throw new Error("Expected two Git trees in the revision pack.");
	}

	const entries: TreeEntry[] = [];
	let fileCount = 0;
	let totalBytes = 0;
	const activeStack = new Set<string>();

	const walk = (treeOid: string, prefix: string, depth: number): void => {
		if (depth > 64 || activeStack.has(treeOid)) throw new Error("Malformed or cyclic Git tree.");
		const treeObj = objects.get(treeOid);
		if (treeObj?.type !== "tree") {
			throw new Error("Missing Git subtree object in revision pack.");
		}
		activeStack.add(treeOid);

		const buf = treeObj.data;
		let pos = 0;
		let prevSortKey: Buffer | undefined;

		while (pos < buf.length) {
			const spaceIdx = buf.indexOf(0x20, pos);
			if (spaceIdx <= pos) throw new Error("Malformed Git tree entry.");
			const nulIdx = buf.indexOf(0x00, spaceIdx + 1);
			if (nulIdx <= spaceIdx + 1 || nulIdx + 1 + hashLen > buf.length) {
				throw new Error("Malformed Git tree entry.");
			}

			const modeStr = buf.toString("ascii", pos, spaceIdx);
			const name = buf.toString("utf8", spaceIdx + 1, nulIdx);
			const childOid = buf.subarray(nulIdx + 1, nulIdx + 1 + hashLen).toString("hex");
			pos = nulIdx + 1 + hashLen;

			if (!name || name.includes("/")) throw new Error("Unsafe snapshot path.");
			const fullPath = prefix ? `${prefix}/${name}` : name;
			validateSnapshotPath(fullPath);

			const isDir = modeStr === "40000";
			const sortKey = Buffer.from(isDir ? `${name}/` : name, "utf8");
			if (prevSortKey && Buffer.compare(prevSortKey, sortKey) >= 0) {
				throw new Error("Unsorted or duplicate Git tree entries.");
			}
			prevSortKey = sortKey;

			if (isDir) {
				entries.push({ path: fullPath, oid: childOid, size: 0, mode: 0 });
				walk(childOid, fullPath, depth + 1);
				continue;
			}

			if (modeStr !== "100644" && modeStr !== "100755") {
				throw new Error("Revisions require regular files without links or submodules.");
			}
			const blobObj = objects.get(childOid);
			if (blobObj?.type !== "blob") {
				throw new Error("Missing Git blob object in revision pack.");
			}

			fileCount++;
			totalBytes += blobObj.data.length;
			checkTreeSize(fileCount, totalBytes);
			entries.push({
				path: fullPath,
				oid: childOid,
				size: blobObj.data.length,
				mode: modeStr === "100755" ? 0o755 : 0o644,
			});
		}

		activeStack.delete(treeOid);
	};

	walk(rootOid, "", 0);
	return entries;
}

export function parseRevisionPack({ base, result, pack }: RevisionPack): ParsedRevisionPack {
	if (!OID.test(base) || !OID.test(result) || base.length !== result.length || pack.length > MAX_PACK) {
		throw new Error("Invalid revision tree IDs or pack size.");
	}
	const algo: HashAlgo = base.length === 40 ? "sha1" : "sha256";
	const hashLen: 20 | 32 = algo === "sha1" ? 20 : 32;
	const objects = unpackPackV2(pack, algo);
	if (objects.get(base)?.type !== "tree" || objects.get(result)?.type !== "tree") {
		throw new Error("Expected two Git trees in the revision pack.");
	}
	const before = walkVerifiedTree(objects, base, hashLen);
	const after = base === result ? before : walkVerifiedTree(objects, result, hashLen);
	return { algo, objects, before, after };
}

export function buildPackV2(
	objects: ReadonlyArray<{ type: "tree" | "blob"; data: Buffer }>,
	algo: HashAlgo,
	maxBytes = MAX_PACK,
): Buffer {
	const chunks: Buffer[] = [];
	const header = Buffer.alloc(12);
	header.write("PACK", 0, "ascii");
	header.writeUInt32BE(2, 4);
	header.writeUInt32BE(objects.length, 8);
	chunks.push(header);

	for (const obj of objects) {
		const typeNum = obj.type === "tree" ? 2 : 3;
		let size = obj.data.length;
		const varHeader: number[] = [];
		let first = (typeNum << 4) | (size & 0x0f);
		size = Math.floor(size / 16);
		if (size > 0) first |= 0x80;
		varHeader.push(first);
		while (size > 0) {
			let next = size & 0x7f;
			size = Math.floor(size / 128);
			if (size > 0) next |= 0x80;
			varHeader.push(next);
		}
		chunks.push(Buffer.from(varHeader));
		chunks.push(deflateSync(obj.data));
	}

	const body = Buffer.concat(chunks);
	const trailer = createHash(algo).update(body).digest();
	const pack = Buffer.concat([body, trailer]);
	if (pack.length > maxBytes) throw new Error("Revision exceeds the archive limit.");
	return pack;
}

interface TreeBuilderNode {
	dirs: Map<string, TreeBuilderNode>;
	files: Map<string, { mode: number; oid: string }>;
}

export function buildTreesFromFiles(
	files: ReadonlyArray<{ path: string; mode: number; oid: string }>,
	algo: HashAlgo,
): { rootOid: string; trees: Map<string, Buffer> } {
	const root: TreeBuilderNode = { dirs: new Map(), files: new Map() };
	for (const entry of files) {
		if (!entry.mode) continue;
		const parts = entry.path.split("/");
		let current = root;
		for (let i = 0; i < parts.length - 1; i++) {
			const part = parts[i];
			if (!part) throw new Error("Unsafe snapshot path.");
			let next = current.dirs.get(part);
			if (!next) {
				next = { dirs: new Map(), files: new Map() };
				current.dirs.set(part, next);
			}
			current = next;
		}
		const leaf = parts[parts.length - 1];
		if (!leaf) throw new Error("Unsafe snapshot path.");
		current.files.set(leaf, { mode: entry.mode, oid: entry.oid });
	}

	const trees = new Map<string, Buffer>();
	const serialize = (node: TreeBuilderNode): string => {
		const items: Array<{ sortKey: Buffer; chunk: Buffer }> = [];
		for (const [name, child] of node.dirs) {
			const childOid = serialize(child);
			items.push({
				sortKey: Buffer.from(`${name}/`, "utf8"),
				chunk: Buffer.concat([Buffer.from(`40000 ${name}\0`, "utf8"), Buffer.from(childOid, "hex")]),
			});
		}
		for (const [name, file] of node.files) {
			const modeStr = file.mode === 0o755 ? "100755" : "100644";
			items.push({
				sortKey: Buffer.from(name, "utf8"),
				chunk: Buffer.concat([Buffer.from(`${modeStr} ${name}\0`, "utf8"), Buffer.from(file.oid, "hex")]),
			});
		}
		items.sort((a, b) => Buffer.compare(a.sortKey, b.sortKey));
		const buf = Buffer.concat(items.map((item) => item.chunk));
		const oid = hashGitObject(algo, "tree", buf);
		trees.set(oid, buf);
		return oid;
	};

	const rootOid = serialize(root);
	return { rootOid, trees };
}

export function buildPackFromFiles(
	algo: HashAlgo,
	baseTreeOid: string,
	baseEntries: readonly TreeEntry[],
	baseObjects: ReadonlyMap<string, CasObject>,
	resultFiles: ReadonlyArray<{ path: string; mode: number; oid: string; data: Buffer }>,
): RevisionPack {
	const { rootOid: resultTreeOid, trees: resultTrees } = buildTreesFromFiles(resultFiles, algo);
	const uniqueObjects = new Map<string, { type: "tree" | "blob"; data: Buffer }>();

	const baseRoot = baseObjects.get(baseTreeOid);
	if (baseRoot?.type !== "tree") throw new Error("Missing base Git tree object.");
	uniqueObjects.set(baseTreeOid, { type: "tree", data: baseRoot.data });

	for (const entry of baseEntries) {
		const obj = baseObjects.get(entry.oid);
		if (!obj || (obj.type !== "tree" && obj.type !== "blob")) {
			throw new Error("Missing base Git object.");
		}
		uniqueObjects.set(entry.oid, { type: obj.type, data: obj.data });
	}

	for (const [treeOid, treeBuf] of resultTrees) {
		uniqueObjects.set(treeOid, { type: "tree", data: treeBuf });
	}
	for (const file of resultFiles) {
		uniqueObjects.set(file.oid, { type: "blob", data: file.data });
	}

	const pack = buildPackV2([...uniqueObjects.values()], algo);
	return { base: baseTreeOid, result: resultTreeOid, pack };
}

export function computeTreeSourceDigest(
	entries: readonly TreeEntry[],
	objects: ReadonlyMap<string, CasObject>,
): string {
	const files = entries
		.filter((entry) => entry.mode !== 0)
		.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

	const hash = createHash("sha256");
	for (const entry of files) {
		const blob = objects.get(entry.oid);
		if (blob?.type !== "blob") throw new Error("Missing revision blob.");
		const modeStr = entry.mode === 0o755 ? "100755" : "100644";
		hash.update(`${modeStr} ${entry.path}\0${blob.data.length}:`);
		hash.update(blob.data);
	}
	return hash.digest("hex");
}

export async function materializeMemoryTree(
	parsed: ParsedRevisionPack,
	entries: readonly TreeEntry[],
	dest: string,
	createRoot = true,
): Promise<void> {
	if (createRoot) await mkdir(dest, { mode: 0o700 });

	const files: TreeEntry[] = [];
	for (const entry of entries) {
		if (!entry.mode) {
			await mkdir(join(dest, entry.path), { mode: 0o700 });
		} else {
			files.push(entry);
		}
	}

	const BATCH_SIZE = 32;
	for (let i = 0; i < files.length; i += BATCH_SIZE) {
		const slice = files.slice(i, i + BATCH_SIZE);
		await Promise.all(
			slice.map(async ({ path, oid, mode }) => {
				const blob = parsed.objects.get(oid);
				if (blob?.type !== "blob") throw new Error("Unexpected revision blob.");
				const file = join(dest, path);
				await writeFile(file, blob.data, { flag: "wx", mode });
				await chmod(file, mode);
				const stat = await lstat(file);
				if (!stat.isFile() || (stat.mode & 0o777) !== mode || !(await readFile(file)).equals(blob.data)) {
					throw new Error("Could not reproduce revision bytes and mode.");
				}
			}),
		);
	}
}
