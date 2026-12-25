import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { inspectRevision } from "../../src/checks.ts";
import { DetachedJournal } from "../../src/detached.ts";
import {
	buildPackV2,
	buildTreesFromFiles,
	computeTreeSourceDigest,
	hashGitObject,
	materializeMemoryTree,
	parseRevisionPack,
	unpackPackV2,
} from "../../src/git-cas.ts";
import { GrantJournal } from "../../src/grant.ts";
import { PeerJournal } from "../../src/peer.ts";
import {
	isCanonicalRepairPath,
	isSafeArtifactRelPath,
	isSafeRepoPath,
	normalizeArtifactRelPath,
	normalizeRevisionScopes,
	validateSnapshotPath,
} from "../../src/safe-path.ts";
import { SessionEpochGuard } from "../../src/session-guard.ts";

const roots: string[] = [];
afterEach(async () => {
	for (const dir of roots.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
});

test("safe-path enforces uniform .git and .jj exclusion across repair, scope, and snapshot validators", () => {
	for (const forbidden of [
		".git/config",
		".jj/repo/store",
		"sub/.git/HEAD",
		"sub/.JJ/working_copy",
		"../escape",
		"a\\b",
	]) {
		assert.equal(isSafeRepoPath(forbidden), false, forbidden);
		assert.equal(isCanonicalRepairPath(forbidden), false, forbidden);
		assert.throws(() => validateSnapshotPath(forbidden));
		assert.throws(() => normalizeRevisionScopes([forbidden]));
	}

	assert.equal(isSafeRepoPath("src/git-cas.ts"), true);
	assert.equal(isCanonicalRepairPath("src/git-cas.ts"), true);
	assert.doesNotThrow(() => validateSnapshotPath(".env.example"));
	assert.throws(() => validateSnapshotPath(".env.production"), /secret/);
	assert.deepEqual(normalizeRevisionScopes(["src/b/", "src/a"]), ["src/a", "src/b"]);
	assert.equal(isSafeArtifactRelPath("docs/research/2026-v1.0/claude.md"), true);
	assert.equal(isSafeArtifactRelPath(".github/report.md"), true);
	assert.equal(isSafeArtifactRelPath(".env.example"), true);
	assert.equal(isSafeArtifactRelPath(".env"), false);
	assert.equal(isSafeArtifactRelPath(".env.local"), false);
	assert.equal(isSafeArtifactRelPath("../escape.md"), false);
	assert.equal(isSafeArtifactRelPath("/abs/path.md"), false);
	assert.equal(isSafeArtifactRelPath(".git/config"), false);
	assert.equal(isSafeArtifactRelPath(".ssh/id_ed25519"), false);
	assert.equal(normalizeArtifactRelPath("./reports/product-a.md"), "reports/product-a.md");
	assert.throws(() => normalizeArtifactRelPath("../outside.md"));
});

test("SqliteLedger keeps openCount === 1 across 200 reads and writes on all journals", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "herald-ledger-budget-")));
	roots.push(root);
	const sessionDir = join(root, "session-a");

	const peers = new PeerJournal(sessionDir);
	const grants = new GrantJournal(sessionDir);
	const detached = new DetachedJournal(sessionDir);

	try {
		for (let i = 0; i < 50; i++) {
			peers.post({
				workId: "orders",
				fromAgentId: "a1",
				fromName: "api",
				fromRunId: `run-${i}`,
				toName: "web",
				body: `Message ${i}`,
				attachLatestRevision: false,
			});
			peers.peekUnread("orders", "web");
			peers.readyTargets("orders");
		}
		const inbox = peers.readInbox("orders", "web", "web-run-1");
		assert.equal(inbox.messages.length, 50);
		assert.equal(peers.ledger.openCount, 1);

		const issued = grants.issue({
			parentId: "p1",
			origin: "/repo",
			workId: "orders",
			commands: ["bun test"],
			maxChecks: 32,
			maxRepairs: 2,
			maxReviews: 2,
		});
		for (let i = 0; i < 20; i++) {
			assert.equal(grants.consumeCheck(issued.id, ["bun test"], 0), true);
			assert.equal(grants.active("p1", "/repo", "orders")?.usedChecks, i + 1);
		}
		assert.equal(grants.ledger.openCount, 1);

		const runnerUuid = "01234567-89ab-4def-8123-456789abcdef";
		const { record, token } = detached.create({
			workId: "orders",
			origin: "/repo",
			sourceParentId: "p1",
			runnerParentId: runnerUuid,
			grantId: issued.id,
			coreId: "c1",
			socket: "/tmp/s",
			terminalId: "t1",
			createdMs: 100,
			provider: "p",
			model: "m",
			thinking: "medium",
			task: "Run task",
		});
		for (let i = 0; i < 25; i++) {
			assert.equal(detached.authenticate(record.id, token, runnerUuid, "/repo")?.id, record.id);
		}
		assert.equal(detached.ledger.openCount, 1);
	} finally {
		peers.close();
		grants.close();
		detached.close();
	}
});

for (const algo of ["sha1", "sha256"] as const) {
	test(`${algo}: git-cas matches git write-tree, delta pack-objects, index-pack --strict, and inspectRevision`, async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), `herald-cas-${algo}-`)));
		roots.push(root);
		const repo = join(root, "repo");
		await mkdtemp(join(root, "unused-"));
		const git = (cwd: string, args: string[], input?: Buffer | string) =>
			execFileSync("git", args, {
				cwd,
				input,
				env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
			});

		execFileSync("git", ["init", "-q", `--object-format=${algo}`, repo]);
		git(repo, ["config", "user.name", "Test"]);
		git(repo, ["config", "user.email", "test@example.com"]);

		const trickyEntries = [
			{ path: "foo/x", mode: 0o644, data: Buffer.from("dir-before-dot\n") },
			{ path: "foo-bar", mode: 0o644, data: Buffer.from("dash-before-slash\n") },
			{ path: "foo.bar", mode: 0o755, data: Buffer.from("#!/bin/sh\necho dot\n") },
			{ path: "foo0", mode: 0o644, data: Buffer.from([0, 255, 13, 10, 42]) },
			{ path: "base-shared.txt", mode: 0o644, data: Buffer.from(`${"line ".repeat(1500)}\n`) },
		];

		const indexLines: string[] = [];
		const baseFiles = trickyEntries.map((item) => {
			const oid = git(repo, ["hash-object", "-w", "--stdin"], item.data).toString().trim();
			assert.equal(oid, hashGitObject(algo, "blob", item.data));
			indexLines.push(`${item.mode === 0o755 ? "100755" : "100644"} ${oid}\t${item.path}\n`);
			return { ...item, oid };
		});
		git(repo, ["update-index", "--index-info"], indexLines.join(""));
		const gitBaseTree = git(repo, ["write-tree"]).toString().trim();

		const builtBase = buildTreesFromFiles(baseFiles, algo);
		assert.equal(builtBase.rootOid, gitBaseTree, "TypeScript tree serializer must match git write-tree byte-for-byte");

		const editedData = Buffer.from(`${"line ".repeat(1500)}appended delta line\n`);
		const editedOid = git(repo, ["hash-object", "-w", "--stdin"], editedData).toString().trim();
		git(repo, ["update-index", "--cacheinfo", `100644,${editedOid},base-shared.txt`]);
		const gitResultTree = git(repo, ["write-tree"]).toString().trim();

		const objectList = git(repo, ["rev-list", "--objects", "--no-object-names", gitBaseTree, gitResultTree])
			.toString()
			.trim();
		const deltaPack = git(repo, ["pack-objects", "--stdout", "--delta-base-offset"], `${objectList}\n`);

		const unpacked = unpackPackV2(deltaPack, algo);
		assert.equal(unpacked.get(gitBaseTree)?.type, "tree");
		assert.equal(unpacked.get(gitResultTree)?.type, "tree");
		assert.deepEqual(unpacked.get(editedOid)?.data, editedData);

		const parsed = parseRevisionPack({ base: gitBaseTree, result: gitResultTree, pack: deltaPack });
		const rebuiltPack = buildPackV2(
			[...parsed.objects.values()].map((o) => ({ type: o.type as "tree" | "blob", data: o.data })),
			algo,
		);

		const strictRepo = join(root, "strict-verify");
		execFileSync("git", ["init", "--bare", "-q", `--object-format=${algo}`, strictRepo]);
		git(strictRepo, ["index-pack", "--stdin", "--strict"], rebuiltPack);

		const materialized = join(root, "materialized");
		await materializeMemoryTree(parsed, parsed.after, materialized);
		execFileSync("git", ["init", "-q", `--object-format=${algo}`], { cwd: materialized });
		const inspected = await inspectRevision(materialized);
		assert.equal(inspected.revision, computeTreeSourceDigest(parsed.after, parsed.objects));
	});
}

test("SessionEpochGuard invalidates assertCurrent on branch switch, planning mode, and closing", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "herald-epoch-")));
	roots.push(root);
	await writeFile(join(root, "marker"), "ok");

	const makeCtx = (cwd = root, sessionId = "p1", trusted = true) =>
		({
			cwd,
			mode: "tui",
			hasUI: true,
			isProjectTrusted: () => trusted,
			sessionManager: {
				getSessionId: () => sessionId,
				getBranch: () => [],
			},
		}) as unknown as ExtensionContext;

	const ctx = makeCtx();
	const guard = new SessionEpochGuard(ctx, "p1");
	const gen = guard.branchGeneration;
	const assertCurrent = guard.createAssertCurrent({
		ctx,
		origin: root,
		generation: gen,
		requireTui: true,
		requireUi: true,
		requireSameSessionId: true,
		disallowPlanning: true,
		mismatchMessage: "Epoch mismatch.",
		planningMessage: "Planning active.",
	});

	assert.doesNotThrow(() => assertCurrent());
	guard.planning = true;
	assert.throws(() => assertCurrent(), /Planning active/);
	guard.planning = false;
	assert.doesNotThrow(() => assertCurrent());

	const lifetimeSignal = guard.verificationLifetime.signal;
	guard.advanceBranch(makeCtx());
	assert.equal(lifetimeSignal.aborted, true);
	assert.throws(() => assertCurrent());

	const nextAssert = guard.createAssertCurrent({
		origin: root,
		generation: guard.branchGeneration,
		mismatchMessage: "Closed.",
	});
	assert.doesNotThrow(() => nextAssert());
	guard.markClosing();
	assert.throws(() => nextAssert());
});

test("SqliteLedger detects in-place corruption on the same inode without unlinking", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "herald-inplace-corrupt-")));
	roots.push(root);
	const sessionDir = join(root, "session");
	const grants = new GrantJournal(sessionDir);
	try {
		const issued = grants.issue({
			parentId: "p1",
			origin: "/repo",
			workId: "orders",
			commands: ["bun test"],
			maxChecks: 2,
			maxRepairs: 1,
			maxReviews: 1,
		});
		const beforeStat = await lstat(grants.ledger.file);
		const corrupted = "corrupted in place without unlink".repeat(8);
		await writeFile(grants.ledger.file, corrupted);
		const afterStat = await lstat(grants.ledger.file);
		assert.equal(afterStat.ino, beforeStat.ino);

		assert.throws(() => grants.active("p1", "/repo", "orders"), /missing or damaged/);
		assert.throws(() => grants.consumeCheck(issued.id, ["bun test"], 0), /missing or damaged/);
		const second = new GrantJournal(sessionDir);
		try {
			assert.throws(() => second.active("p1", "/repo", "orders"), /missing or damaged/);
		} finally {
			second.close();
		}
		assert.equal(await readFile(grants.ledger.file, "utf8"), corrupted);
	} finally {
		grants.close();
	}
});

test("unpackPackV2 resolves OFS_DELTA entries whose base is a deferred REF_DELTA", () => {
	const baseBytes = Buffer.from("hello base world!");
	const baseOid = hashGitObject("sha1", "blob", baseBytes);
	const midBytes = Buffer.from("hello mid world!");
	const finalBytes = Buffer.from("hello final world!");

	const makeInsertDelta = (srcLen: number, dst: Buffer): Buffer =>
		Buffer.concat([Buffer.from([srcLen, dst.length, dst.length]), dst]);

	const encodeHeader = (typeNum: number, size: number): Buffer => {
		const out: number[] = [];
		let s = size;
		let b = (typeNum << 4) | (s & 0x0f);
		s = Math.floor(s / 16);
		if (s > 0) b |= 0x80;
		out.push(b);
		while (s > 0) {
			let next = s & 0x7f;
			s = Math.floor(s / 128);
			if (s > 0) next |= 0x80;
			out.push(next);
		}
		return Buffer.from(out);
	};

	const packHeader = Buffer.alloc(12);
	packHeader.write("PACK", 0, "ascii");
	packHeader.writeUInt32BE(2, 4);
	packHeader.writeUInt32BE(3, 8);

	const delta1 = makeInsertDelta(baseBytes.length, midBytes);
	const entry1 = Buffer.concat([encodeHeader(7, delta1.length), Buffer.from(baseOid, "hex"), deflateSync(delta1)]);
	const entry1Start = 12;
	const entry2Start = entry1Start + entry1.length;
	const relOffset = entry2Start - entry1Start;

	const delta2 = makeInsertDelta(midBytes.length, finalBytes);
	const entry2 = Buffer.concat([encodeHeader(6, delta2.length), Buffer.from([relOffset]), deflateSync(delta2)]);
	const entry3 = Buffer.concat([encodeHeader(3, baseBytes.length), deflateSync(baseBytes)]);

	const body = Buffer.concat([packHeader, entry1, entry2, entry3]);
	const trailer = createHash("sha1").update(body).digest();
	const objects = unpackPackV2(Buffer.concat([body, trailer]), "sha1");

	assert.equal(objects.size, 3);
	assert.deepEqual(objects.get(hashGitObject("sha1", "blob", midBytes))?.data, midBytes);
	assert.deepEqual(objects.get(hashGitObject("sha1", "blob", finalBytes))?.data, finalBytes);
});
