import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sourceRevision } from "../../src/checks.ts";
import { BranchWatch, parseCompetition, workCommand } from "../../src/operations.ts";
import { details, fixture } from "../fixtures/manager.ts";

async function execute(cmd: string, cwd: string) {
	const result = spawnSync("bash", ["-c", cmd], { cwd, encoding: "utf8" });
	return { code: result.status ?? 1, killed: result.signal !== null, stderr: result.stderr, stdout: result.stdout };
}

async function checkout() {
	const f = await fixture(async (launch) => details(launch));
	execFileSync("git", ["init", "-q"], { cwd: f.cwd });
	await writeFile(join(f.cwd, ".gitignore"), `${f.session.getSessionId()}/\n`);
	await writeFile(join(f.cwd, "source"), "ok");
	const batch = await f.manager.dispatch(
		[{ name: "a", task: "test", workId: "release", checks: ["grep -qx ok source"] }],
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
