import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sourceRevision } from "../../src/checks.ts";
import { BranchWatch, parseCompetition, workCommand } from "../../src/operations.ts";
import { VERIFY_ENTRY } from "../../src/verification.ts";
import { details, fixture } from "../fixtures/manager.ts";

async function execute(cmd: string, cwd: string) {
	const result = spawnSync("bash", ["-c", cmd], { cwd, encoding: "utf8" });
	return { code: result.status ?? 1, killed: result.signal !== null, stderr: result.stderr, stdout: result.stdout };
}

async function checkout(command = "grep -qx ok source") {
	const f = await fixture(async (launch) => {
		if (launch.purpose !== "review") return details(launch);
		return {
			...details(launch),
			startedAt: Date.now(),
			reviewRevision: await sourceRevision(launch.agent.cwd),
			handback: { outcome: "done", summary: "Reviewed", review: { verdict: "pass" } },
		};
	});
	execFileSync("git", ["init", "-q"], { cwd: f.cwd });
	await writeFile(join(f.cwd, ".gitignore"), `${f.session.getSessionId()}/\n`);
	await writeFile(join(f.cwd, "source"), "ok");
	const batch = await f.manager.dispatch(
		[{ name: "a", task: "test", workId: "release", checks: [command] }],
		false,
		f.ctx,
	);
	assert.equal(batch.tasks[0].status, "completed");
	return f;
}

test("integrated checks require confirmation and expire on content drift across reload", async () => {
	const f = await checkout();
	try {
		const plan = f.manager.verificationPlan("release");
		assert.deepEqual(plan.commands, ["grep -qx ok source"]);
		assert.match(await f.manager.verify(plan), /not run/i);
		assert.match(await f.manager.verify(plan, execute), /integration: passed/i);
		const reopened = f.open();
		await reopened.selectBranch(f.ctx);
		assert.match(await reopened.verify(reopened.verificationPlan("release")), /integration: passed/i);
		await writeFile(join(f.cwd, "source"), "no");
		assert.match(await reopened.verify(reopened.verificationPlan("release")), /stale/i);
		assert.match(await f.manager.verify(plan, execute), /integration: failed/i);
		await reopened.shutdown();
	} finally {
		await f.cleanup();
	}
});

test("reopened evidence keeps a short diagnostic, not command output or credential lines", async () => {
	const f = await checkout(),
		peer = f.open();
	try {
		const plan = f.manager.verificationPlan("release");
		await f.manager.verify(plan, async () => ({
			code: 1,
			killed: false,
			stdout: "do not copy me",
			stderr:
				"node:internal/process/esm_loader:42\n  throw error\nError: token=private-value\n\x1b[31mAssertionError [ERR_ASSERTION]: expected $4.99, got Pending\x1b[0m\n  at file:///local/unused",
		}));
		const saved = JSON.stringify(f.session.getLeafEntry());
		assert.doesNotMatch(saved, /private-value|copy me|local\/unused|u001b/);
		await peer.selectBranch(f.ctx);
		for (const text of [await peer.work("release"), await peer.report("release"), await peer.verify(plan)]) {
			assert.match(text, /Integration: failed/);
			assert.match(text, /expected \$4.99, got Pending/);
			assert.doesNotMatch(text, /private-value|local\/unused/);
		}
		await f.manager.verify(plan, execute);
		assert.doesNotMatch(await f.manager.work("release"), /got Pending/);
	} finally {
		await peer.shutdown();
		await f.cleanup();
	}
});

test("a staged-only change expires the recorded pass in Work, Verify and Report", async () => {
	const f = await checkout("git diff --cached --check");
	try {
		const { manager, cwd } = f;
		const plan = manager.verificationPlan("release");
		await writeFile(join(cwd, "source"), "bad whitespace  \n");
		assert.match(await manager.verify(plan, execute), /Integration: passed/);
		const before = await sourceRevision(cwd);
		execFileSync("git", ["add", "source"], { cwd });
		assert.equal(await sourceRevision(cwd), before);
		for (const text of [await manager.work("release"), await manager.verify(plan), await manager.report("release")]) {
			assert.match(text, /Integration: stale.*index/i);
			assert.doesNotMatch(text, /Integration: passed|request independent review/i);
		}
		assert.match(await manager.verify(plan, execute), /exit 2/);
	} finally {
		await f.cleanup();
	}
});

test("old source-only receipts and commands changing the index cannot certify an integration", async () => {
	const f = await checkout("git add source");
	try {
		const plan = f.manager.verificationPlan("release");
		f.session.appendCustomEntry(VERIFY_ENTRY, {
			plan,
			codes: [0],
			revision: await sourceRevision(f.cwd),
			finishedAt: Date.now(),
		});
		assert.match(await f.manager.verify(plan), /unverified.*index/i);
		assert.match(await f.manager.verify(plan, execute), /unverified.*changed/i);
		assert.match(await f.manager.report("release"), /unverified.*changed/i);
		assert.match(await f.manager.verify(plan, execute), /Integration: passed/);
	} finally {
		await f.cleanup();
	}
});

test("the same branch-local recommendation survives reload and flags a later partial failure without rerunning", async () => {
	const f = await checkout("grep -qx ready generated");
	const { manager, session, cwd } = f;
	const reopened = f.open();
	try {
		await writeFile(join(cwd, ".git", "info", "exclude"), "generated\n");
		await writeFile(join(cwd, "generated"), "ready\n");
		const plan = manager.verificationPlan("release");
		await manager.verify(plan, execute);
		await manager.dispatch([{ task: "review", purpose: "review", workId: "release" }], false, f.ctx);
		const good = session.getLeafId()!;
		for (const text of [await manager.work("release"), await manager.verify(plan), await manager.report("release")]) {
			assert.match(text, /Integrated work: review passed/);
			assert.ok(text.includes(cwd));
			assert.doesNotMatch(text, /Run the declared checks|unverified/);
		}
		await writeFile(join(cwd, "generated"), "failed\n");
		const part = manager.verificationPlan("release", ["source"]);
		assert.match(await manager.verify(part, execute), /Integration: failed/);
		const bad = session.getLeafId()!;
		await reopened.selectBranch(f.ctx);
		const entries = session.getEntries().length;
		const consumed = reopened.jobs().map((j) => j.consumed);
		for (const text of [
			await reopened.work("release"),
			await reopened.verify(plan),
			await reopened.report("release"),
		]) {
			assert.match(text, /later partial.*source.*exit 1/i);
			assert.doesNotMatch(text, /Integrated work: review passed|for human review|Integration: failed/);
		}
		assert.match(await reopened.verify(part), /Integration: failed/);
		assert.equal(session.getEntries().length, entries);
		assert.deepEqual(
			reopened.jobs().map((j) => j.consumed),
			consumed,
		);
		session.branch(good);
		await reopened.selectBranch(f.ctx);
		assert.match(await reopened.work("release"), /Integrated work: review passed/);
		session.branch(bad);
		await reopened.selectBranch(f.ctx);
		assert.match(await reopened.work("release"), /later partial/i);
		await writeFile(join(cwd, "generated"), "ready\n");
		assert.match(await reopened.verify(plan, execute), /needs review/);
		assert.doesNotMatch(await reopened.work("release"), /later partial|Integrated work: review passed/i);
	} finally {
		await reopened.shutdown();
		await f.cleanup();
	}
});

test("partial evidence stays scoped to its work and cannot clear a warning without a new full check", async () => {
	const f = await checkout();
	try {
		const { manager, ctx } = f;
		const plan = manager.verificationPlan("release");
		await manager.verify(plan, execute);
		await manager.dispatch([{ task: "other", workId: "other", checks: plan.commands }], false, ctx);
		const interrupted = async () => ({ code: 0, killed: true, stdout: "", stderr: "" });
		await manager.verify(manager.verificationPlan("other", ["source"]), interrupted);
		assert.match(await manager.inspectWork("release"), /Integration: passed/);
		const partial = manager.verificationPlan("release", ["source"]);
		await manager.verify(partial, interrupted);
		assert.match(await manager.inspectWork("release"), /Later partial check.*unconfirmed/);
		assert.match(await manager.verify(partial, execute), /partial checks passed/);
		assert.match(await manager.inspectWork("release"), /conflicting evidence/);
		await manager.verify(plan, execute);
		assert.doesNotMatch(await manager.inspectWork("release"), /conflicting evidence/);
	} finally {
		await f.cleanup();
	}
});

test("a read-only goal has no integration plan or advice to add a writer", async () => {
	const f = await fixture(async (launch) => details(launch));
	try {
		await f.manager.dispatch([{ task: "inspect", workId: "research", scope: { access: "read" } }], false, f.ctx);
		for (const text of [
			await f.manager.work("research"),
			await f.manager.report("research"),
			await f.manager.inspectWork(),
		]) {
			assert.match(text, /read-only.*Inspect the findings/);
			assert.doesNotMatch(text, /Declare 1 to 32|Integration unavailable|needs review/);
		}
		assert.match(await f.manager.work("missing"), /No Herald runs/);
		await assert.rejects(f.manager.report("missing"), /Specify a workId/);
	} finally {
		await f.cleanup();
	}
});

test("changing branches during a current work inspection does not return the previous branch's evidence", async () => {
	const f = await checkout();
	try {
		const pending = f.manager.work("release");
		const changed = f.manager.selectBranch(f.ctx);
		await assert.rejects(pending);
		await changed;
		assert.match(await f.manager.work("release"), /Integration: not run/);
	} finally {
		await f.cleanup();
	}
});

test("another admission invalidates a confirmed plan, and a command editing sources cannot certify itself", async () => {
	const f = await checkout();
	try {
		const plan = f.manager.verificationPlan("release");
		await f.manager.dispatch([{ task: "again", workId: "release", checks: ["printf ok > second"] }], false, f.ctx);
		await assert.rejects(f.manager.verify(plan, execute), /changed/i);
		const changed = f.manager.verificationPlan("release");
		assert.match(await f.manager.verify(changed, execute), /unverified|changed/i);
		assert.equal(await readFile(join(f.cwd, "second"), "utf8"), "ok");
	} finally {
		await f.cleanup();
	}
});

test("context pack transfers only selected material, not arbitrary local file contents", async () => {
	const f = await fixture(async (launch) => details(launch));
	try {
		await writeFile(join(f.cwd, "private"), "never included");
		const result = await f.manager.dispatch(
			[{ task: "implement", context: { files: ["private"], decisions: ["Keep API"], excerpts: ["old note"] } }],
			false,
			f.ctx,
		);
		const input = result.tasks[0].details?.task ?? "";
		assert.match(input, /old note/);
		assert.match(input, /private/);
		assert.match(input, /Keep API/);
		assert.doesNotMatch(input, /never included/);
	} finally {
		await f.cleanup();
	}
});

test("partial checks cannot verify the entire checkout and export never overwrites a report", async () => {
	const f = await checkout();
	try {
		const partial = f.manager.verificationPlan("release", ["source"]);
		assert.match(await f.manager.verify(partial, execute), /partial checks passed/);
		assert.match(await f.manager.verify(f.manager.verificationPlan("release")), /not run/);
		await f.manager.verify(f.manager.verificationPlan("release"), execute);
		const path = await f.manager.report("release", true);
		assert.match(await readFile(path, "utf8"), /Integration: passed/);
		await writeFile(join(f.cwd, "other"), "changed");
		assert.match(await f.manager.report("release"), /stale/);
		assert.notEqual(await f.manager.report("release", true), path);
		assert.match(await readFile(path, "utf8"), /Integration: passed/);
	} finally {
		await f.cleanup();
	}
});

test("a branch change aborts ongoing commands and never records a pass for the wrong branch", async () => {
	const f = await checkout();
	try {
		const plan = f.manager.verificationPlan("release");
		await assert.rejects(
			f.manager.verify(plan, async (_, __, signal) => {
				await f.manager.selectBranch(f.ctx);
				assert.equal(signal.aborted, true);
				return { code: 0, killed: false, stdout: "", stderr: "" };
			}),
		);
		assert.match(await f.manager.verify(plan), /not run/);
	} finally {
		await f.cleanup();
	}
});

test("slash commands require confirmation and bind review to the subsequent integrated snapshot", async () => {
	const f = await fixture(async (launch) => {
		if (launch.purpose !== "review") return details(launch);
		return {
			...details(launch),
			startedAt: Date.now(),
			reviewRevision: await sourceRevision(launch.agent.cwd),
			handback: { outcome: "done", summary: "Review", review: { verdict: "pass" } },
		};
	});
	const watch = new BranchWatch();
	try {
		execFileSync("git", ["init", "-q"], { cwd: f.cwd });
		await writeFile(join(f.cwd, ".gitignore"), `${f.session.getSessionId()}/\n`);
		await f.manager.dispatch(
			[{ workId: "changes", name: "code", task: "implement", checks: ["test -f config.json"] }],
			false,
			f.ctx,
		);
		let approved = false;
		let calls = 0;
		const ctx = {
			...f.ctx,
			mode: "tui",
			ui: {
				...f.ctx.ui,
				confirm: async (_: string, message: string) => {
					assert.match(message, /test -f config.json/);
					return approved;
				},
			},
		} as ExtensionContext;
		const pi = {
			exec: async (shell: string, args: string[], options: { cwd: string }) => {
				calls++;
				assert.equal(shell, "bash");
				return execute(args[1], options.cwd);
			},
			appendEntry: (type: string, data: unknown) => f.session.appendCustomEntry(type, data),
		} as unknown as ExtensionAPI;
		const command = (name: string, args: string) => workCommand(name, args, ctx, pi, f.manager, f.cwd, watch);
		assert.match(await command("watch", "idle=12 repeat=3 work=2"), /idle=12.*work=2/);
		assert.match(await command("watch", "off"), /off/);
		await assert.rejects(command("watch", "repeat=7"));
		await assert.rejects(command("compare", "code --review"));
		assert.match(await command("verify", "--run changes"), /Cancelled/);
		assert.equal(calls, 0);
		approved = true;
		assert.match(await command("verify", "--run changes"), /needs review/);
		assert.equal(calls, 1);
		await f.manager.dispatch([{ task: "inspect", purpose: "review", workId: "changes" }], false, f.ctx);
		assert.match(await command("verify", "changes"), /Integrated work: review passed/);
		await writeFile(join(f.cwd, "another"), "drift");
		assert.match(await command("verify", "changes"), /Integration: stale/);
		assert.equal(calls, 1);
	} finally {
		watch.stop();
		await f.cleanup();
	}
});

test("best-of passes the same checks to every alternative, preserving quoted commands", () => {
	assert.deepEqual(parseCompetition(`--check 'bun test' --fork --check "bun run check" a,b Make it work`), {
		options: { fork: true, checks: ["bun test", "bun run check"] },
		remaining: "a,b Make it work",
	});
	assert.throws(() => parseCompetition("--check bun test a,b Make it work"));
});
