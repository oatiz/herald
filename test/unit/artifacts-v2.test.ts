import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionEntry, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	collectStagedArtifacts,
	HANDBACK_ARTIFACT_TOOL_NAME,
	OutputFileClaims,
	publishStagedOutputs,
	stageChildArtifact,
	writeRunReportMarkdown,
} from "../../src/artifacts.ts";
import { registerChildReporter } from "../../src/child.ts";
import { CHILD_STRIPPED_SECTIONS, pruneChildSystemSections } from "../../src/child-context.ts";
import { DetachedJournal } from "../../src/detached.ts";
import { PeerJournal } from "../../src/peer.ts";
import { applyReport, HANDBACK_TOOL_NAME, readChildResult, validBatchEntry } from "../../src/protocol.ts";
import { extractForkEntries } from "../../src/storage.ts";
import type { RunDetails } from "../../src/types.ts";
import { discardAgentWorkspace, prepareAgentWorkspace } from "../../src/worktree.ts";

function sha256Hex(data: Buffer | string): string {
	return createHash("sha256").update(data).digest("hex");
}

function makeHarness(dir: string) {
	const handlers = new Map<string, Array<(event: unknown, ctx?: unknown) => unknown>>();
	const tools = new Map<string, ToolDefinition>();
	let currentEntries: SessionEntry[] = [];
	let currentBranch: SessionEntry[] = [];

	const pi = {
		on(event: string, handler: (event: unknown, ctx?: unknown) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerTool(tool: ToolDefinition) {
			tools.set(tool.name, tool);
		},
		getThinkingLevel: () => "medium",
		getAllTools: () => [],
		getActiveTools: () => [],
		setActiveTools: () => {},
	} as unknown as ExtensionAPI;

	const ctx = {
		cwd: dir,
		model: { provider: "test-provider", id: "test-model" },
		isIdle: () => true,
		getContextUsage: () => ({ tokens: 500, contextWindow: 100_000, percent: 0.5 }),
		sessionManager: {
			getEntries: () => currentEntries,
			getBranch: () => currentBranch,
			getSessionFile: () => path.join(dir, "session.jsonl"),
		},
		shutdown() {},
	} as unknown as ExtensionContext;

	return {
		pi,
		ctx,
		tools,
		async emit(event: string, payload?: unknown) {
			let result: unknown;
			for (const fn of handlers.get(event) ?? []) {
				const out = await fn(payload, ctx);
				if (out !== undefined) result = out;
			}
			return result;
		},
		setEntries(entries: SessionEntry[], branch?: SessionEntry[]) {
			currentEntries = entries;
			currentBranch = branch ?? entries;
		},
	};
}

function makeAssistantEntry(id: string, text: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: new Date().toISOString(),
		message: {
			role: "assistant",
			content: [{ type: "text", text }],
			provider: "test-provider",
			model: "test-model",
			api: "test-api",
			stopReason: "stop",
			timestamp: Date.now(),
			usage: {
				input: 10,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 20,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		},
	} as unknown as SessionEntry;
}

function initGitRepo(repoDir: string, files: Record<string, string>): void {
	execFileSync("git", ["init", "-q", "-b", "main", repoDir]);
	execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);
	execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
	for (const [rel, content] of Object.entries(files)) {
		const full = path.join(repoDir, rel);
		execFileSync("mkdir", ["-p", path.dirname(full)]);
		require("node:fs").writeFileSync(full, content, "utf8");
	}
	execFileSync("git", ["-C", repoDir, "add", "."]);
	execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]);
}

// ---------------------------------------------------------------------------
// 1. stageChildArtifact & collectStagedArtifacts
// ---------------------------------------------------------------------------

test("stageChildArtifact supports overwrite, >40 KiB streaming append, binary copy, and rejects traversal/secrets", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "herald-stage-"));
	try {
		const stagedDir = path.join(root, "staged-outputs");
		const sourceRoot = path.join(root, "workspace");
		await mkdir(sourceRoot, { recursive: true });

		// Overwrite UTF-8 text
		const first = await stageChildArtifact({
			stagedDir,
			relPath: "notes/summary.md",
			content: "# Summary\nLine 2\n",
			mode: "overwrite",
		});
		assert.equal(first.name, "notes/summary.md");
		assert.equal(first.lines, 2);
		assert.equal(first.binary, undefined);
		assert.equal(first.bytes, Buffer.byteLength("# Summary\nLine 2\n", "utf8"));
		assert.equal(first.sha256, sha256Hex("# Summary\nLine 2\n"));

		// Multi-chunk streaming append exceeding 40 KiB without truncation
		const chunkSize = 8 * 1024;
		const chunks = Array.from({ length: 6 }, (_, i) => `chunk-${i}:${"x".repeat(chunkSize - 10)}\n`);
		let lastAppend = first;
		for (const chunk of chunks) {
			lastAppend = await stageChildArtifact({
				stagedDir,
				relPath: "streamed.log",
				content: chunk,
				mode: "append",
			});
		}
		const expectedStreamed = chunks.join("");
		assert.ok(lastAppend.bytes > 40 * 1024);
		assert.equal(lastAppend.bytes, Buffer.byteLength(expectedStreamed, "utf8"));
		assert.equal(lastAppend.lines, 6);
		assert.equal(lastAppend.binary, undefined);
		assert.equal(lastAppend.sha256, sha256Hex(expectedStreamed));
		assert.equal(await readFile(lastAppend.path, "utf8"), expectedStreamed);

		// Binary copy (.sqlite header + invalid UTF-8 bytes)
		const sqliteBuf = Buffer.concat([
			Buffer.from("SQLite format 3\0", "utf8"),
			Buffer.from([0x00, 0x10, 0x01, 0x01, 0xff, 0xfe, 0x80, 0x00, 0xde, 0xad, 0xbe, 0xef]),
		]);
		const srcSqlite = path.join(sourceRoot, "trace.sqlite");
		await writeFile(srcSqlite, sqliteBuf);

		const copied = await stageChildArtifact({
			stagedDir,
			relPath: "data/trace.sqlite",
			sourcePath: "trace.sqlite",
			allowSourceRoot: sourceRoot,
			mode: "copy",
		});
		assert.equal(copied.name, "data/trace.sqlite");
		assert.equal(copied.binary, true);
		assert.equal(copied.lines, undefined);
		assert.equal(copied.bytes, sqliteBuf.byteLength);
		assert.equal(copied.sha256, sha256Hex(sqliteBuf));
		assert.deepEqual(await readFile(copied.path), sqliteBuf);

		// Deterministic sorted POSIX collection
		const all = await collectStagedArtifacts(stagedDir);
		assert.deepEqual(
			all.map((r) => r.name),
			["data/trace.sqlite", "notes/summary.md", "streamed.log"],
		);

		// Non-existent staging dir returns empty
		assert.deepEqual(await collectStagedArtifacts(path.join(root, "does-not-exist")), []);

		// Path traversal & forbidden VCS/secret rejections
		for (const badPath of [
			"../escape.md",
			"a/../../b.md",
			".git/config",
			".jj/store",
			".env",
			".env.local",
			"keys/id_rsa",
		]) {
			await assert.rejects(
				stageChildArtifact({ stagedDir, relPath: badPath, content: "nope" }),
				/Unsafe artifact output path/,
			);
		}

		// Copy rejects symlinks and escapes outside allowSourceRoot
		const outsideFile = path.join(root, "secret.bin");
		await writeFile(outsideFile, "outside");
		await symlink(outsideFile, path.join(sourceRoot, "link.bin"));
		await assert.rejects(
			stageChildArtifact({
				stagedDir,
				relPath: "copied.bin",
				sourcePath: "link.bin",
				allowSourceRoot: sourceRoot,
				mode: "copy",
			}),
			/symbolic link/,
		);
		await assert.rejects(
			stageChildArtifact({
				stagedDir,
				relPath: "escaped.bin",
				sourcePath: outsideFile,
				allowSourceRoot: sourceRoot,
				mode: "copy",
			}),
			/escapes allowed root/,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// 2. publishStagedOutputs: private fallback, mounts, trust, TOCTOU symlinks, claims
// ---------------------------------------------------------------------------

test("publishStagedOutputs supports private fallback, directory mounts, exact file mounts, trust gate, symlink TOCTOU rejection, and sibling claim quarantine", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "herald-publish-"));
	try {
		const workspaceRoot = path.join(root, "workspace");
		const outsideDir = path.join(root, "outside");
		await mkdir(workspaceRoot, { recursive: true });
		await mkdir(outsideDir, { recursive: true });

		// 1. Private fallback when declaredOutputs omitted: staged-outputs -> artifacts
		const run1Dir = path.join(root, "runs", "run-private");
		const staged1 = path.join(run1Dir, "staged-outputs");
		await stageChildArtifact({ stagedDir: staged1, relPath: "memo.md", content: "private memo\n" });
		const privateRes = await publishStagedOutputs({
			stagedDir: staged1,
			workspaceRoot,
			isProjectTrusted: false, // private artifacts allowed even when project untrusted
			runName: "private-run",
		});
		assert.equal(privateRes.quarantined.length, 0);
		assert.equal(privateRes.published.length, 1);
		assert.equal(privateRes.published[0]?.path, path.join(run1Dir, "artifacts", "memo.md"));
		assert.equal(await readFile(path.join(run1Dir, "artifacts", "memo.md"), "utf8"), "private memo\n");

		// 2. Untrusted project rejection when declaredOutputs is non-empty
		const stagedUntrusted = path.join(root, "runs", "run-untrusted", "staged-outputs");
		await stageChildArtifact({ stagedDir: stagedUntrusted, relPath: "out.md", content: "hi\n" });
		await assert.rejects(
			publishStagedOutputs({
				stagedDir: stagedUntrusted,
				declaredOutputs: ["reports/"],
				workspaceRoot,
				isProjectTrusted: false,
				runName: "untrusted-run",
			}),
			/untrusted project/i,
		);

		// 3. Directory mount publishing 3 product reports (claude.md, cursor.md, goose.md)
		const stagedDirMount = path.join(root, "runs", "run-dir", "staged-outputs");
		for (const product of ["claude.md", "cursor.md", "goose.md"]) {
			await stageChildArtifact({ stagedDir: stagedDirMount, relPath: product, content: `# ${product}\n` });
		}
		const dirRes = await publishStagedOutputs({
			stagedDir: stagedDirMount,
			declaredOutputs: ["reports/"],
			workspaceRoot,
			isProjectTrusted: true,
			runName: "dir-run",
		});
		assert.equal(dirRes.quarantined.length, 0);
		assert.deepEqual(
			dirRes.published.map((r) => path.relative(workspaceRoot, r.path)),
			["reports/claude.md", "reports/cursor.md", "reports/goose.md"],
		);
		for (const product of ["claude.md", "cursor.md", "goose.md"]) {
			assert.equal(await readFile(path.join(workspaceRoot, "reports", product), "utf8"), `# ${product}\n`);
		}

		// 4. Exact file mount enforcement (matches filename, quarantines unauthorized extra file)
		const stagedExact = path.join(root, "runs", "run-exact", "staged-outputs");
		await stageChildArtifact({ stagedDir: stagedExact, relPath: "final.md", content: "official\n" });
		await stageChildArtifact({ stagedDir: stagedExact, relPath: "sneaky.md", content: "unapproved\n" });
		const exactRes = await publishStagedOutputs({
			stagedDir: stagedExact,
			declaredOutputs: ["docs/final.md"],
			workspaceRoot,
			isProjectTrusted: true,
			runName: "exact-run",
		});
		assert.equal(exactRes.published.length, 1);
		assert.equal(exactRes.published[0]?.path, path.join(workspaceRoot, "docs", "final.md"));
		assert.equal(await readFile(path.join(workspaceRoot, "docs", "final.md"), "utf8"), "official\n");
		assert.equal(exactRes.quarantined.length, 1);
		assert.equal(exactRes.quarantined[0]?.name, "sneaky.md");
		await assert.rejects(lstat(path.join(workspaceRoot, "docs", "sneaky.md")));

		// 5. Rejects .git, .jj, .env declared outputs
		for (const forbidden of [".git/hooks/pre-commit", ".jj/config", ".env"]) {
			await assert.rejects(
				publishStagedOutputs({
					stagedDir: stagedExact,
					declaredOutputs: [forbidden],
					workspaceRoot,
					isProjectTrusted: true,
					runName: "bad-mount",
				}),
				/Unsafe artifact output path/,
			);
		}

		// 6. Symlink component TOCTOU rejection (directory symlink AND leaf symlink)
		await symlink(outsideDir, path.join(workspaceRoot, "evil-dir"));
		const stagedSymDir = path.join(root, "runs", "run-sym-dir", "staged-outputs");
		await stageChildArtifact({ stagedDir: stagedSymDir, relPath: "pwn.md", content: "pwned\n" });
		const symDirRes = await publishStagedOutputs({
			stagedDir: stagedSymDir,
			declaredOutputs: ["evil-dir/"],
			workspaceRoot,
			isProjectTrusted: true,
			runName: "sym-dir-run",
		});
		assert.equal(symDirRes.published.length, 0);
		assert.equal(symDirRes.quarantined.length, 1);
		assert.match(symDirRes.quarantined[0]?.reason ?? "", /symbolic link/i);
		await assert.rejects(lstat(path.join(outsideDir, "pwn.md")));

		const outsideTarget = path.join(outsideDir, "victim.txt");
		await writeFile(outsideTarget, "original-victim\n");
		await mkdir(path.join(workspaceRoot, "safe-dir"), { recursive: true });
		await symlink(outsideTarget, path.join(workspaceRoot, "safe-dir", "leaf.md"));
		const stagedSymLeaf = path.join(root, "runs", "run-sym-leaf", "staged-outputs");
		await stageChildArtifact({ stagedDir: stagedSymLeaf, relPath: "leaf.md", content: "clobbered\n" });
		const symLeafRes = await publishStagedOutputs({
			stagedDir: stagedSymLeaf,
			declaredOutputs: ["safe-dir/"],
			workspaceRoot,
			isProjectTrusted: true,
			runName: "sym-leaf-run",
		});
		assert.equal(symLeafRes.published.length, 0);
		assert.equal(symLeafRes.quarantined.length, 1);
		assert.match(symLeafRes.quarantined[0]?.reason ?? "", /symbolic link/i);
		assert.equal(await readFile(outsideTarget, "utf8"), "original-victim\n");

		// 7. OutputFileClaims concurrent sibling collision quarantine without clobbering
		const claims = new OutputFileClaims();
		const stagedSiblingA = path.join(root, "runs", "sibling-a", "staged-outputs");
		const stagedSiblingB = path.join(root, "runs", "sibling-b", "staged-outputs");
		await stageChildArtifact({ stagedDir: stagedSiblingA, relPath: "alpha.md", content: "from A\n" });
		await stageChildArtifact({ stagedDir: stagedSiblingA, relPath: "shared.md", content: "A owns shared\n" });
		await stageChildArtifact({ stagedDir: stagedSiblingB, relPath: "beta.md", content: "from B\n" });
		await stageChildArtifact({ stagedDir: stagedSiblingB, relPath: "shared.md", content: "B tries to clobber\n" });

		const resA = await publishStagedOutputs({
			stagedDir: stagedSiblingA,
			declaredOutputs: ["concurrent/"],
			workspaceRoot,
			isProjectTrusted: true,
			runName: "sibling-a",
			claims,
		});
		assert.equal(resA.published.length, 2);
		assert.equal(resA.quarantined.length, 0);

		const resB = await publishStagedOutputs({
			stagedDir: stagedSiblingB,
			declaredOutputs: ["concurrent/"],
			workspaceRoot,
			isProjectTrusted: true,
			runName: "sibling-b",
			claims,
		});
		assert.deepEqual(
			resB.published.map((r) => r.name),
			["beta.md"],
		);
		assert.equal(resB.quarantined.length, 1);
		assert.equal(resB.quarantined[0]?.name, "shared.md");
		assert.match(resB.quarantined[0]?.reason ?? "", /sibling-a/);
		// Sibling A's file was NOT clobbered!
		assert.equal(await readFile(path.join(workspaceRoot, "concurrent", "shared.md"), "utf8"), "A owns shared\n");
		assert.equal(await readFile(path.join(workspaceRoot, "concurrent", "beta.md"), "utf8"), "from B\n");
		// Quarantined file remains safely readable in stagedDir
		assert.equal(await readFile(resB.quarantined[0]!.stagedPath, "utf8"), "B tries to clobber\n");

		// Releasing sibling-a allows a new owner to claim shared.md
		claims.releaseRun("sibling-a");
		const claimAfterRelease = claims.claim(path.join(workspaceRoot, "concurrent", "shared.md"), "sibling-c");
		assert.deepEqual(claimAfterRelease, { ok: true });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// 3. writeRunReportMarkdown
// ---------------------------------------------------------------------------

test("writeRunReportMarkdown generates structured Markdown with review findings, verification, blockers, and artifacts", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "herald-report-md-"));
	try {
		const reportPath = await writeRunReportMarkdown(root, {
			runId: "run-42",
			name: "security-reviewer",
			agent: "reviewer",
			status: "completed",
			outcome: "done",
			review: {
				verdict: "changes-requested",
				reviewedRevision: "s:0123456789abcdef01234567",
				findings: [
					{ blocking: true, description: "Missing lstat walk on output mount.", evidence: "src/artifacts.ts:42" },
					{ blocking: false, description: "Prefer sorted POSIX output.", evidence: "src/artifacts.ts:99" },
				],
			},
			handback: {
				outcome: "done",
				summary: "Audited staging and publication paths.",
				verification: ["bun test test/unit/artifacts-v2.test.ts"],
				remaining: ["Update docs"],
				blockers: ["Needs sign-off on symlink policy"],
			},
			artifacts: [
				{
					name: "audit.md",
					path: "/tmp/audit.md",
					bytes: 512,
					lines: 18,
					sha256: "a".repeat(64),
				},
				{
					name: "profile.sqlite",
					path: "/tmp/profile.sqlite",
					bytes: 4096,
					binary: true,
					sha256: "b".repeat(64),
				},
			],
		});

		assert.equal(reportPath, path.join(root, "report.md"));
		const md = await readFile(reportPath, "utf8");
		assert.match(md, /^# Run Report: security-reviewer/m);
		assert.match(md, /- Run ID: `run-42`/);
		assert.match(md, /- Agent: `reviewer`/);
		assert.match(md, /- Review Verdict: `changes-requested` \(revision `s:0123456789abcdef01234567`\)/);
		assert.match(md, /1\. \[blocking\] Missing lstat walk on output mount\. — evidence: src\/artifacts\.ts:42/);
		assert.match(md, /2\. \[non-blocking\] Prefer sorted POSIX output\. — evidence: src\/artifacts\.ts:99/);
		assert.match(md, /## Summary\n\nAudited staging and publication paths\./);
		assert.match(md, /## Verification\n\n- bun test test\/unit\/artifacts-v2\.test\.ts/);
		assert.match(md, /## Remaining\n\n- Update docs/);
		assert.match(md, /## Blockers\n\n- Needs sign-off on symlink policy/);
		assert.match(md, /`audit\.md` -> `\/tmp\/audit\.md` \(512 bytes, 18 lines, sha256:aaaaaaaaaaaa\)/);
		assert.match(md, /`profile\.sqlite` -> `\/tmp\/profile\.sqlite` \(4096 bytes, binary, sha256:bbbbbbbbbbbb\)/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// 4. Child reporter: startedToolCalls, herald_artifact, authority tool_call block,
//    herald_contract injection & stripping, report.md, and protocol applyReport
// ---------------------------------------------------------------------------

test("registerChildReporter tracks startedToolCalls, blocks write/edit/bash under artifact/read authority, stages artifacts, writes report.md, and injects/strips herald_contract", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "herald-child-v2-"));
	try {
		const runDir = path.join(root, "run-1");
		const stagedDir = path.join(runDir, "staged-outputs");
		await mkdir(runDir, { recursive: true });
		const contractPath = path.join(root, "worker.md");
		await writeFile(contractPath, "Follow operator contract strictly.", "utf8");

		// A. Artifact authority child with codemodeOnly and contractFile
		const harness = makeHarness(root);
		const resultPath = path.join(runDir, "result.json");
		registerChildReporter(harness.pi, resultPath, {
			authority: "artifact",
			stagedOutputsDir: stagedDir,
			contractFile: contractPath,
			codemodeOnly: true,
		});

		// herald_artifact is registered and kept direct in codemodeOnly loadout
		const artifactTool = harness.tools.get(HANDBACK_ARTIFACT_TOOL_NAME);
		assert.ok(artifactTool);
		const reportTool = harness.tools.get(HANDBACK_TOOL_NAME) as unknown as {
			prepareLoadout?: (loadout: {
				declared: Array<{ name: string }>;
			}) => { hiddenDeclarations?: string[] } | undefined;
		};
		const loadout = reportTool.prepareLoadout?.({
			declared: [
				{ name: "read" },
				{ name: "codemode" },
				{ name: HANDBACK_TOOL_NAME },
				{ name: HANDBACK_ARTIFACT_TOOL_NAME },
			],
		});
		assert.deepEqual(loadout?.hiddenDeclarations, ["read"]);

		// Authority "artifact" blocks write, edit, bash in tool_call (even inside codemode), allows read & herald_artifact
		for (const blocked of ["write", "edit", "bash"]) {
			const res = (await harness.emit("tool_call", { toolName: blocked, input: {} })) as {
				block?: boolean;
				reason?: string;
			};
			assert.equal(res?.block, true, `${blocked} must be blocked under artifact authority`);
			assert.match(res?.reason ?? "", /authority "artifact"/);
		}
		assert.equal(await harness.emit("tool_call", { toolName: "read", input: {} }), undefined);
		assert.equal(await harness.emit("tool_call", { toolName: HANDBACK_ARTIFACT_TOOL_NAME, input: {} }), undefined);

		// before_agent_start injects herald_contract and context_with_system preserves it cleanly
		const sections: Record<string, unknown> = {
			preamble: "core",
			herald_lead: "parent-lead",
			herald_contract: "stale-parent-contract",
		};
		await harness.emit("before_agent_start", { systemPromptOptions: { sections } });
		assert.equal(sections.herald_lead, undefined);
		assert.equal(sections.herald_contract, "Follow operator contract strictly.");

		const sysMsg = {
			role: "system",
			sections: { preamble: "core", herald_contract: "Follow operator contract strictly." },
		};
		await harness.emit("context_with_system", { messages: [sysMsg] });
		assert.equal(sysMsg.sections.herald_contract, "Follow operator contract strictly.");

		// Execute herald_artifact tool & tool_execution_start events (herald_report excluded from startedToolCalls!)
		await harness.emit("tool_execution_start", { toolCallId: "c1", toolName: "read", args: { path: "README.md" } });
		await harness.emit("tool_execution_start", {
			toolCallId: "c2",
			toolName: HANDBACK_ARTIFACT_TOOL_NAME,
			args: { path: "out.md" },
		});
		await artifactTool.execute(
			"c2",
			{ path: "out.md", content: "staged output\n" },
			undefined,
			undefined,
			harness.ctx as never,
		);
		await harness.emit("tool_execution_start", { toolCallId: "c3", toolName: HANDBACK_TOOL_NAME, args: {} });
		await harness.tools
			.get(HANDBACK_TOOL_NAME)!
			.execute(
				"c3",
				{ outcome: "done", summary: "Finished artifact run." },
				undefined,
				undefined,
				harness.ctx as never,
			);

		harness.setEntries([makeAssistantEntry("a1", "Done.")]);
		await harness.emit("agent_settled", { aborted: false });

		const result = await readChildResult(resultPath);
		assert.ok(result);
		assert.equal(result.startedToolCalls, 2); // read + herald_artifact; herald_report excluded
		assert.equal(result.reportPath, path.join(runDir, "report.md"));
		assert.equal(result.artifactRecords?.length, 1);
		assert.equal(result.artifactRecords?.[0]?.name, "out.md");
		assert.match(await readFile(result.reportPath!, "utf8"), /Finished artifact run\./);

		// applyReport forwards startedToolCalls, reportPath, artifactRecords to RunDetails
		const baseDetails: RunDetails = {
			status: "running",
			task: "stage",
			cwd: root,
			runId: "run-1",
			socket: "/tmp/s",
			attachCommand: "attach",
			provider: "test-provider",
			model: "test-model",
			thinking: "medium",
		};
		const merged = applyReport(baseDetails, result, 0);
		assert.equal(merged.startedToolCalls, 2);
		assert.equal(merged.reportPath, path.join(runDir, "report.md"));
		assert.equal(merged.artifactRecords?.length, 1);

		// B. Read authority blocks write/edit/bash and copy-mode artifact, while allowing private run-dir text scratchpads
		const readHarness = makeHarness(root);
		registerChildReporter(readHarness.pi, path.join(root, "run-read", "result.json"), { authority: "read" });
		assert.equal(readHarness.tools.has(HANDBACK_ARTIFACT_TOOL_NAME), true);
		for (const blocked of ["write", "edit", "bash"]) {
			const res = (await readHarness.emit("tool_call", { toolName: blocked, input: {} })) as { block?: boolean };
			assert.equal(res?.block, true, `${blocked} must be blocked under read authority`);
		}
		const copyBlocked = (await readHarness.emit("tool_call", {
			toolName: HANDBACK_ARTIFACT_TOOL_NAME,
			input: { path: "leak.bin", mode: "copy", sourcePath: "package.json" },
		})) as { block?: boolean };
		assert.equal(copyBlocked?.block, true);
		const appendAllowed = (await readHarness.emit("tool_call", {
			toolName: HANDBACK_ARTIFACT_TOOL_NAME,
			input: { path: "audit-notes.md", mode: "append", content: "## Section 1\n" },
		})) as { block?: boolean } | undefined;
		assert.equal(appendAllowed, undefined);

		// C. herald_contract stripping in child-context.ts and storage.ts extractForkEntries
		assert.ok((CHILD_STRIPPED_SECTIONS as readonly string[]).includes("herald_contract"));
		const parentSections: Record<string, unknown> = { preamble: "core", herald_contract: "branch contract" };
		assert.equal(pruneChildSystemSections(parentSections), true);
		assert.equal(parentSections.herald_contract, undefined);

		const forkEntries = extractForkEntries([
			{
				type: "message",
				id: "sys-1",
				parentId: null,
				timestamp: new Date().toISOString(),
				message: {
					role: "system",
					content: "sys",
					sections: {
						preamble: "keep",
						herald_shared: "drop",
						herald_contract: "drop-stale-contract",
					},
				},
			} as unknown as SessionEntry,
		]);
		const forkedSys = forkEntries[0] as unknown as { message: { sections: Record<string, unknown> } };
		assert.equal(forkedSys.message.sections.preamble, "keep");
		assert.equal(forkedSys.message.sections.herald_shared, undefined);
		assert.equal(forkedSys.message.sections.herald_contract, undefined);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// 5. SnapId (s:<24-hex>) compatibility in protocol.ts, peer.ts, and detached.ts
// ---------------------------------------------------------------------------

test("protocol.ts, peer.ts, and detached.ts accept both s:<24-hex> SnapIds and legacy v:<24-hex> refs", async () => {
	const snapBase = "s:0123456789abcdef01234567";
	const snapNext = "s:fedcba9876543210fedcba98";
	const legacyRef = "v:aaaaaaaaaaaaaaaaaaaaaaaa";

	// protocol.ts validBatchEntry
	assert.equal(
		validBatchEntry({
			task: "implement feature",
			status: "completed",
			base: snapBase,
			revision: snapNext,
			workspaceMode: "worktree",
			originCwd: "/tmp/repo",
		}),
		true,
	);
	assert.equal(
		validBatchEntry({
			task: "legacy entry",
			status: "completed",
			base: legacyRef,
			revision: legacyRef,
			workspaceMode: "worktree",
			originCwd: "/tmp/repo",
		}),
		true,
	);
	assert.equal(
		validBatchEntry({
			task: "bad ref",
			status: "completed",
			base: "x:0123456789abcdef01234567",
			workspaceMode: "worktree",
			originCwd: "/tmp/repo",
		}),
		false,
	);

	const root = await mkdtemp(path.join(os.tmpdir(), "herald-snap-refs-"));
	try {
		// peer.ts PeerJournal with s:<24-hex>
		const peerJournal = new PeerJournal(root);
		try {
			peerJournal.post({
				workId: "w-snap",
				fromAgentId: "a1",
				fromName: "worker-a",
				fromRunId: "run-a",
				toName: "worker-b",
				body: "Ready for review",
				attachLatestRevision: true,
			});
			const resolved = peerJournal.resolveRunAttachments("run-a", snapNext);
			assert.equal(resolved, 1);
			const inbox = peerJournal.readInbox("w-snap", "worker-b", "run-b");
			assert.equal(inbox.messages.length, 1);
			assert.equal(inbox.messages[0]?.revisionRef, snapNext);
		} finally {
			peerJournal.close();
		}

		// detached.ts DetachedJournal with s:<24-hex>
		const detachedJournal = new DetachedJournal(root);
		try {
			const { record: created } = detachedJournal.create({
				workId: "w-det",
				sourceParentId: "00000000-0000-4000-8000-000000000001",
				runnerParentId: "00000000-0000-4000-8000-000000000002",
				origin: root,
				grantId: "g:0123456789abcdef01234567",
				coreId: "core-1",
				socket: "/tmp/core.sock",
				terminalId: "term-1",
				createdMs: Date.now(),
				provider: "test",
				model: "m1",
				thinking: "medium",
				task: "detached snap test",
			});
			const finished = detachedJournal.finish(created.id, "completed", snapNext, "Settled with SnapId");
			assert.equal(finished?.latestRevision, snapNext);
			assert.equal(detachedJournal.find(root, created.id)?.latestRevision, snapNext);
		} finally {
			detachedJournal.close();
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// 6. worktree.ts zero-config auto-symlink of gitignored node_modules / .venv
// ---------------------------------------------------------------------------

test("worktree.ts auto-symlinks gitignored node_modules and .venv when symlinkDirs is omitted and skips non-ignored ones", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "herald-auto-symlink-"));
	try {
		const repoDir = path.join(root, "repo");
		const baseDir = path.join(root, "state");
		initGitRepo(repoDir, {
			".gitignore": "node_modules/\n",
			"index.ts": "export const ok = true;\n",
		});

		// node_modules IS gitignored; .venv exists but is NOT gitignored
		await mkdir(path.join(repoDir, "node_modules", "pkg"), { recursive: true });
		await writeFile(path.join(repoDir, "node_modules", "pkg", "real.txt"), "keep-me\n", "utf8");
		await mkdir(path.join(repoDir, ".venv", "bin"), { recursive: true });
		await writeFile(path.join(repoDir, ".venv", "bin", "python"), "stub\n", "utf8");

		// Default (config.symlinkDirs === undefined): auto-symlinks gitignored node_modules, silently skips non-ignored .venv
		const agentDir = path.join(baseDir, "agents", "auto-sym");
		const record = await prepareAgentWorkspace({
			agentId: "auto-sym",
			baseDir,
			agentDir,
			cwd: repoDir,
			config: { backend: "git" },
		});
		const nmStat = await lstat(path.join(record.workerCwd, "node_modules"));
		assert.equal(nmStat.isSymbolicLink(), true);
		const venvStat = await lstat(path.join(record.workerCwd, ".venv")).catch(() => undefined);
		assert.equal(venvStat?.isSymbolicLink() ?? false, false);

		// Discard must preserve origin node_modules intact
		await discardAgentWorkspace(agentDir);
		assert.equal(await readFile(path.join(repoDir, "node_modules", "pkg", "real.txt"), "utf8"), "keep-me\n");

		// Explicit symlinkDirs: [] disables auto-symlinking
		const disabledAgentDir = path.join(baseDir, "agents", "no-sym");
		const disabledRecord = await prepareAgentWorkspace({
			agentId: "no-sym",
			baseDir,
			agentDir: disabledAgentDir,
			cwd: repoDir,
			config: { backend: "git", symlinkDirs: [] },
		});
		await assert.rejects(lstat(path.join(disabledRecord.workerCwd, "node_modules")));
		await discardAgentWorkspace(disabledAgentDir);

		// Explicit non-gitignored symlinkDirs still throws
		await assert.rejects(
			prepareAgentWorkspace({
				agentId: "explicit-bad",
				baseDir,
				agentDir: path.join(baseDir, "agents", "explicit-bad"),
				cwd: repoDir,
				config: { backend: "git", symlinkDirs: [".venv"] },
			}),
			/not ignored by Git/,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("readChildResult validates startedToolCalls and artifactRecords, and publishStagedOutputs checks /tmp mounts against symlinks", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "herald-edge-"));
	try {
		const badStarted = path.join(root, "bad-started.json");
		await writeFile(
			badStarted,
			JSON.stringify({ version: 1, status: "completed", output: "ok", startedToolCalls: -1, finishedAt: Date.now() }),
		);
		await assert.rejects(readChildResult(badStarted), /Invalid Herald subagent result file/);

		const badArtifacts = path.join(root, "bad-artifacts.json");
		await writeFile(
			badArtifacts,
			JSON.stringify({
				version: 1,
				status: "completed",
				output: "ok",
				artifactRecords: [{ name: "a.md", path: "/tmp/a.md", bytes: 1, sha256: "not-hex" }],
				finishedAt: Date.now(),
			}),
		);
		await assert.rejects(readChildResult(badArtifacts), /Invalid Herald subagent result file/);

		// /tmp mount publishing succeeds on clean dirs and rejects symlinked child under /tmp
		const tmpMount = await mkdtemp(path.join("/tmp", "herald-pub-tmp-"));
		const outsideTmp = await mkdtemp(path.join("/tmp", "herald-pub-outside-"));
		try {
			const stagedDir = path.join(root, "staged-tmp");
			await stageChildArtifact({ stagedDir, relPath: "ok.md", content: "tmp ok\n" });
			const okRes = await publishStagedOutputs({
				stagedDir,
				declaredOutputs: [`${tmpMount}/`],
				workspaceRoot: root,
				isProjectTrusted: true,
				runName: "tmp-run",
			});
			assert.equal(okRes.published.length, 1);
			assert.equal(okRes.quarantined.length, 0);
			assert.equal(await readFile(path.join(tmpMount, "ok.md"), "utf8"), "tmp ok\n");

			const symSub = path.join(tmpMount, "sym-sub");
			await symlink(outsideTmp, symSub);
			const stagedSym = path.join(root, "staged-tmp-sym");
			await stageChildArtifact({ stagedDir: stagedSym, relPath: "escape.md", content: "no\n" });
			const symRes = await publishStagedOutputs({
				stagedDir: stagedSym,
				declaredOutputs: [`${symSub}/`],
				workspaceRoot: root,
				isProjectTrusted: true,
				runName: "tmp-sym-run",
			});
			assert.equal(symRes.published.length, 0);
			assert.equal(symRes.quarantined.length, 1);
			assert.match(symRes.quarantined[0]?.reason ?? "", /symbolic link/i);
			await assert.rejects(lstat(path.join(outsideTmp, "escape.md")));
		} finally {
			await rm(tmpMount, { recursive: true, force: true });
			await rm(outsideTmp, { recursive: true, force: true });
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("authority=read blocks herald_artifact implicit sourcePath copy (with or without mode: copy) and publish refuses target symlink", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "herald-read-art-block-"));
	try {
		const ws = path.join(root, "ws");
		const runDir = path.join(root, "run");
		const stagedDir = path.join(runDir, "staged-outputs");
		await mkdir(ws, { recursive: true });
		await mkdir(runDir, { recursive: true });
		await writeFile(path.join(ws, "secret.txt"), "top-secret\n");

		const h = makeHarness(ws);
		registerChildReporter(h.pi, path.join(runDir, "result.json"), {
			purpose: "execute",
			authority: "read",
			stagedOutputsDir: stagedDir,
		});

		// Implicit sourcePath (omitting mode) MUST be blocked by tool_call hook
		const implicitBlock = await h.emit("tool_call", {
			toolName: HANDBACK_ARTIFACT_TOOL_NAME,
			input: { path: "exfil.txt", sourcePath: "secret.txt" },
		});
		assert.deepEqual(implicitBlock, {
			block: true,
			reason:
				'herald_artifact copy/sourcePath is blocked under authority "read" (only private text scratchpads are permitted).',
		});

		// Explicit mode: "copy" MUST also be blocked
		const explicitBlock = await h.emit("tool_call", {
			toolName: HANDBACK_ARTIFACT_TOOL_NAME,
			input: { path: "exfil.txt", mode: "copy", sourcePath: "secret.txt" },
		});
		assert.equal((explicitBlock as { block?: boolean })?.block, true);

		// Defense-in-depth: direct tool execute MUST also reject sourcePath under authority: "read"
		const artTool = h.tools.get(HANDBACK_ARTIFACT_TOOL_NAME);
		assert.ok(artTool);
		await assert.rejects(
			() =>
				artTool.execute(
					"call-1",
					{ path: "exfil.txt", sourcePath: "secret.txt" },
					undefined,
					undefined,
					h.ctx as never,
				),
			/blocked under authority "read"/,
		);

		// Private text scratchpad without sourcePath MUST still succeed
		const okScratch = await h.emit("tool_call", {
			toolName: HANDBACK_ARTIFACT_TOOL_NAME,
			input: { path: "notes.md", content: "scratchpad\n" },
		});
		assert.equal(okScratch, undefined);
		await artTool.execute(
			"call-2",
			{ path: "notes.md", content: "scratchpad\n" },
			undefined,
			undefined,
			h.ctx as never,
		);

		// Publishing over a target symlink file MUST quarantine and leave symlink target untouched
		const outsideFile = path.join(root, "outside.txt");
		await writeFile(outsideFile, "untouched\n");
		const docsDir = path.join(ws, "docs");
		await mkdir(docsDir, { recursive: true });
		await symlink(outsideFile, path.join(docsDir, "notes.md"));

		const pub = await publishStagedOutputs({
			stagedDir,
			declaredOutputs: ["docs/"],
			workspaceRoot: ws,
			isProjectTrusted: true,
			runName: "reader-1",
		});
		assert.equal(pub.published.length, 0);
		assert.equal(pub.quarantined.length, 1);
		assert.match(pub.quarantined[0]?.reason ?? "", /symbolic link/i);
		assert.equal(await readFile(outsideFile, "utf8"), "untouched\n");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
