import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { CoreLaunch } from "../../src/core.ts";
import type { WorkStrategy } from "../../src/strategy.ts";
import type { CheckExecutor } from "../../src/verification.ts";
import { details, fixture, gate } from "../fixtures/manager.ts";

const workId = "checkout";
const first = "node check.mjs";
const second = "test -f api";
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

async function pair(
	options: {
		mismatch?: boolean;
		conflict?: boolean;
		noChecks?: boolean;
		fix?: (launch: CoreLaunch) => Promise<void>;
		strategy?: () => WorkStrategy | undefined;
	} = {},
) {
	const f = await fixture(
		async (launch, _signal, update) => {
			if (launch.repairPath) {
				update({ ...details(launch), status: "running" });
				assert.ok(options.fix);
				await options.fix(launch);
				return details(launch);
			}
			const api = launch.agent.name === "api";
			await writeFile(
				join(launch.agent.cwd, api || options.conflict ? "api" : "web"),
				!api && (options.conflict || options.mismatch) ? "bad" : "nextCursor",
			);
			return details(launch);
		},
		2,
		{},
		{},
		true,
		options.strategy,
	);
	const repo = join(f.cwd, "shop");
	await mkdir(repo);
	f.ctx.cwd = repo;
	f.config.worktree = { backend: "git" };
	git(repo, "init", "-q");
	for (const name of ["api", "web"]) await writeFile(join(repo, name), "old");
	await writeFile(
		join(repo, "check.mjs"),
		`import {readFileSync} from 'node:fs'; if (['api','web'].some(p=>readFileSync(p,'utf8')!=='nextCursor')){ console.error('Error: missing nextCursor');process.exitCode=1;}`,
	);
	git(repo, "add", "-A");
	git(repo, "-c", "user.name=Herald", "-c", "user.email=local@example.invalid", "commit", "-qm", "sample");
	await writeFile(join(repo, "notes"), "staged");
	git(repo, "add", "notes");
	await writeFile(join(repo, "notes"), "uncommitted");
	const before = git(repo, "ls-files", "--stage");
	const batch = await f.manager.dispatch(
		["api", "web"].map((name, i) => ({
			name,
			workId,
			workGoal: "Show the next page",
			task: `private ${name} assignment`,
			workspace: "worktree" as const,
			checks: options.noChecks ? undefined : i ? [first, second] : [first],
		})),
		false,
		f.ctx,
	);
	for (const entry of batch.tasks) assert.equal(entry.status, "completed", entry.error ?? entry.task);
	const calls: string[] = [],
		dialogs: string[] = [];
	const ctx: ExtensionContext = {
		...f.ctx,
		hasUI: true,
		mode: "tui",
		ui: {
			...f.ctx.ui,
			confirm: async (title, body) => {
				dialogs.push(`${title}\n${body}`);
				return true;
			},
		},
	};
	const execute: CheckExecutor = async (cmd, cwd) => {
		assert.notEqual(cwd, repo);
		calls.push(cmd);
		assert.equal(await readFile(join(cwd, "notes"), "utf8"), "uncommitted");
		const p = spawnSync("bash", ["-c", cmd], { cwd, encoding: "utf8" });
		return { code: p.status ?? 1, killed: !!p.signal, stdout: p.stdout, stderr: p.stderr };
	};
	const inspect = () => f.manager.workDetail(workId);
	const select = async () => {
		const { guide } = await inspect();
		assert.equal(guide.next.kind, "joint");
		return guide.next;
	};
	const unchanged = async () => {
		for (const file of ["api", "web"]) assert.equal(await readFile(join(repo, file), "utf8"), "old");
		assert.equal(await readFile(join(repo, "notes"), "utf8"), "uncommitted");
		assert.equal(git(repo, "ls-files", "--stage"), before);
		assert.deepEqual((await inspect()).writes, []);
	};
	return { ...f, ctx, repo, calls, dialogs, execute, inspect, select, unchanged, batch };
}

test("switching Work strategy changes the suggestion, not checks, approvals or the available actions", async () => {
	let strategy: WorkStrategy | undefined;
	const f = await pair({
		strategy: () => strategy,
		mismatch: true,
		fix: async (launch) => {
			await writeFile(join(launch.agent.cwd, "web"), "nextCursor");
		},
	});
	try {
		const joint = await f.select();
		strategy = { name: "careful", prefer: { readyPair: "manual", failedCheck: "draft", passedCheck: "inspect" } };
		const manual = await f.inspect();
		assert.match(manual.text, /Strategy: careful/);
		assert.deepEqual(manual.guide.next, { kind: "save", runId: joint.inputs[0].runId });
		assert.deepEqual(manual.shortcuts.joint, joint);
		assert.equal(f.dialogs.length, 0);
		assert.deepEqual(f.calls, []);
		const result = await f.manager.jointCheck(joint, f.ctx, f.execute);
		assert.equal(result.kind, "checked");
		assert.equal(result.state, "failed");
		const failed = await f.inspect();
		assert.deepEqual(failed.guide.next, { kind: "repair", ref: result.ref });
		assert.equal(failed.shortcuts.repair, result.ref);
		assert.match(await f.manager.report(workId), /Strategy: careful/);
		assert.equal(f.dialogs.length, 1);
		assert.deepEqual(f.calls, [first]);
		await assert.rejects(f.manager.writeback({ action: "preview", ref: result.ref }, f.ctx), /failed/i);
		const options = await f.manager.repairOptions(workId, result.ref);
		const repaired = await f.manager.repairOnce(options, "web", f.ctx, f.execute);
		assert.equal(repaired.kind, "checked");
		assert.equal(repaired.state, "passed");
		const inspection = await f.inspect();
		assert.deepEqual(inspection.guide.next, { kind: "version", ref: repaired.ref });
		assert.equal(inspection.shortcuts.review, repaired.ref);
		strategy = undefined;
		const normal = await f.inspect();
		assert.deepEqual(normal.guide.next, { kind: "review", ref: repaired.ref });
		assert.doesNotMatch(normal.text, /Strategy:/);
		assert.deepEqual(normal.versions, inspection.versions);
		assert.deepEqual(normal.shortcuts, inspection.shortcuts);
		assert.equal(f.dialogs.length, 2);
		assert.deepEqual(f.calls, [first, first, second]);
		await f.unchanged();
	} finally {
		await f.cleanup();
	}
}, 30000);

test("one bounded approval saves, combines and checks both exact inputs once, never Main", async () => {
	const f = await pair();
	try {
		const plan = await f.select();
		const result = await f.manager.jointCheck(plan, f.ctx, f.execute);
		assert.equal(result.kind, "checked");
		assert.equal(result.state, "passed");
		assert.deepEqual(f.calls, [first, second]);
		assert.equal(f.dialogs.length, 1);
		const [view] = f.dialogs;
		for (const e of f.batch.tasks) assert.ok(view.includes(e.runId!));
		assert.ok(view.includes("Show the next page") && view.includes(f.repo));
		assert.equal(view.split(first).length, 2);
		assert.match(view, /not a sandbox/i);
		assert.match(view, /uncommitted/i);
		assert.doesNotMatch(view, /private api assignment/);
		const detail = await f.inspect();
		assert.equal(detail.versions.length, 3);
		assert.deepEqual(detail.guide.next, { kind: "review", ref: result.ref });
		assert.equal(detail.integration.state, "unavailable");
		await assert.rejects(f.manager.jointCheck(plan, f.ctx, f.execute), /changed|available/i);
		assert.equal(f.dialogs.length, 1);
		assert.equal(f.calls.length, 2);
		await f.unchanged();
	} finally {
		await f.cleanup();
	}
}, 30000);

test("failed joint checks keep the exact repair base, diagnostic and unexecuted tail after reopen", async () => {
	const f = await pair({ mismatch: true });
	const peer = f.open();
	try {
		const result = await f.manager.jointCheck(await f.select(), f.ctx, f.execute);
		assert.equal(result.kind, "checked");
		assert.equal(result.state, "failed");
		assert.deepEqual(f.calls, [first]);
		await peer.selectBranch(f.ctx);
		const info = await peer.workDetail(workId);
		assert.deepEqual(info.guide.next, { kind: "fix", ref: result.ref });
		assert.match(info.text, /missing nextCursor/);
		assert.match(info.text, /not run · test -f api/);
		assert.equal(peer.jobs().length, 2);
		await assert.rejects(peer.writeback({ action: "preview", ref: result.ref }, f.ctx), /failed/i);
		await f.unchanged();
	} finally {
		await peer.shutdown();
		await f.cleanup();
	}
}, 30000);

test("decline and stale working files publish nothing and never run checks", async () => {
	const f = await pair();
	try {
		const plan = await f.select();
		f.ctx.ui.confirm = async () => false;
		assert.equal((await f.manager.jointCheck(plan, f.ctx, f.execute)).kind, "declined");
		assert.equal((await f.inspect()).versions.length, 0);
		f.ctx.ui.confirm = async () => {
			await writeFile(join(f.batch.tasks[1].details!.cwd, "web"), "different");
			return true;
		};
		await assert.rejects(f.manager.jointCheck(plan, f.ctx, f.execute), /differ|changed/i);
		assert.equal((await f.inspect()).versions.length, 0);
		assert.equal(f.calls.length, 0);
		await f.unchanged();
	} finally {
		await f.cleanup();
	}
}, 30000);

test("an unseen append from a second Pi instance during consent must stop the plan", async () => {
	const f = await pair();
	try {
		const plan = await f.select();
		f.ctx.ui.confirm = async () => {
			const peer = SessionManager.open(f.session.getSessionFile()!);
			peer.appendCustomEntry("other-process", { updated: true });
			return true;
		};
		await assert.rejects(f.manager.jointCheck(plan, f.ctx, f.execute), /session|anchor/i);
		assert.equal((await f.inspect()).versions.length, 0);
		assert.deepEqual(f.calls, []);
	} finally {
		await f.cleanup();
	}
}, 30000);

test("the submitted commands cannot change between presentation and capture", async () => {
	const f = await pair();
	try {
		const plan = await f.select();
		f.ctx.ui.confirm = async () => {
			f.manager.lookup("api").entry.checks = ["echo different"];
			return true;
		};
		await assert.rejects(f.manager.jointCheck(plan, f.ctx, f.execute), /commands changed/i);
		assert.equal((await f.inspect()).versions.length, 0);
		assert.deepEqual(f.calls, []);
	} finally {
		await f.cleanup();
	}
}, 30000);

test("joint check reuses a saved input and stops on a merge conflict", async () => {
	const f = await pair({ conflict: true });
	try {
		await f.manager.revision({ action: "save", agent: "api" }, async () => true);
		const saved = (await f.inspect()).versions[0].ref;
		const result = await f.manager.jointCheck(await f.select(), f.ctx, f.execute);
		assert.equal(result.kind, "conflict");
		assert.deepEqual(result.paths, ["api"]);
		assert.ok(f.dialogs[0].includes(saved));
		assert.equal(f.calls.length, 0);
		assert.equal((await f.inspect()).versions.length, 2);
		await f.unchanged();
	} finally {
		await f.cleanup();
	}
}, 30000);

test("a held joint approval excludes duplicate execution and invalidates on a new writer", async () => {
	const f = await pair();
	const entered = gate(),
		release = gate();
	try {
		const plan = await f.select();
		f.ctx.ui.confirm = async () => {
			entered.release();
			await release.entered;
			return true;
		};
		const first = f.manager.jointCheck(plan, f.ctx, f.execute);
		await entered.entered;
		try {
			await assert.rejects(f.manager.jointCheck(plan, f.ctx, f.execute), /worker|lease|running/i);
			const batch = await f.manager.dispatch(
				[{ name: "extra", task: "extra", workId, workspace: "worktree" }],
				false,
				f.ctx,
			);
			assert.equal(batch.tasks[0].status, "completed");
		} finally {
			release.release();
		}
		await assert.rejects(first, /changed|available/i);
		assert.equal(f.calls.length, 0);
		assert.equal((await f.inspect()).versions.length, 0);
	} finally {
		release.release();
		await f.cleanup();
	}
}, 30000);

test("joint checks require declared commands and a trusted, current, non-planning TUI", async () => {
	const unchecked = await pair({ noChecks: true });
	try {
		assert.notEqual((await unchecked.inspect()).guide.next.kind, "joint");
	} finally {
		await unchecked.cleanup();
	}
	const f = await pair();
	try {
		const plan = await f.select();
		await assert.rejects(f.manager.jointCheck(plan, { ...f.ctx, mode: "rpc" }, f.execute), /trusted|TUI/);
		f.manager.setOrchestratorState(undefined, true);
		await assert.rejects(f.manager.jointCheck(plan, f.ctx, f.execute), /planning/);
		f.manager.setOrchestratorState(undefined, false);
		f.ctx.ui.confirm = async () => {
			await f.manager.selectBranch(f.ctx);
			return true;
		};
		await assert.rejects(f.manager.jointCheck(plan, f.ctx, f.execute), /abort|branch/i);
		assert.equal(f.calls.length, 0);
		assert.equal((await f.inspect()).versions.length, 0);
	} finally {
		await f.cleanup();
	}
}, 30000);

async function brokenPair(fix: (launch: CoreLaunch) => Promise<void>) {
	const f = await pair({ mismatch: true, fix });
	try {
		const result = await f.manager.jointCheck(await f.select(), f.ctx, f.execute);
		assert.equal(result.kind, "checked");
		assert.equal(result.state, "failed");
		const proposal = await f.manager.repairOptions(workId, result.ref);
		assert.deepEqual(proposal.paths.toSorted(), ["api", "web"]);
		f.calls.length = 0;
		f.dialogs.length = 0;
		return { ...f, proposal, repair: () => f.manager.repairOnce(proposal, "web", f.ctx, f.execute) };
	} catch (error) {
		await f.cleanup();
		throw error;
	}
}

test("one approved repair uses the failed version, limits one file, then runs the original checks in a new copy", async () => {
	let launches = 0;
	const f = await brokenPair(async (launch) => {
		launches++;
		assert.equal(launch.repairPath, "web");
		assert.equal(launch.agent.trusted, false);
		assert.deepEqual(launch.selection.allowedTools, ["read", "write"]);
		assert.deepEqual(launch.scope, { access: "write", paths: ["web"] });
		assert.equal(await readFile(join(launch.agent.cwd, "api"), "utf8"), "nextCursor");
		assert.equal(await readFile(join(launch.agent.cwd, "web"), "utf8"), "bad");
		await writeFile(join(launch.agent.cwd, "web"), "nextCursor");
	});
	const peer = f.open();
	try {
		await assert.rejects(f.manager.repairOnce(f.proposal, "notes", f.ctx, f.execute), /file|path|scope/i);
		assert.equal(f.dialogs.length, 0);
		const result = await f.repair();
		assert.equal(result.kind, "checked");
		assert.equal(result.state, "passed");
		assert.equal(f.dialogs.length, 1);
		for (const term of [f.proposal.ref, "offline/mock", "web", first, second, "missing nextCursor", "not a sandbox"])
			assert.ok(f.dialogs[0].includes(term), term);
		assert.deepEqual(f.calls, [first, second]);
		assert.equal(launches, 1);
		assert.equal(f.manager.jobs().length, 3);
		const step = await f.manager.revision({ action: "diff", ref: result.ref, step: true }, async () => assert.fail());
		assert.match(step, /\+nextCursor/);
		assert.doesNotMatch(step, /a\/api/);
		await peer.selectBranch(f.ctx);
		const current = await peer.workDetail(workId);
		assert.deepEqual(current.guide.next, { kind: "review", ref: result.ref });
		assert.ok(current.text.includes("missing nextCursor"));
		assert.equal(current.versions.length, 4);
		await assert.rejects(peer.repairOnce(f.proposal, "web", f.ctx, f.execute), /used|available|changed|spent/i);
		assert.equal(launches, 1);
		assert.equal(f.dialogs.length, 1);
		await f.unchanged();
	} finally {
		await peer.shutdown();
		await f.cleanup();
	}
}, 30000);

test("cancelling a repair creates no run; new failure evidence invalidates an open file selection", async () => {
	const f = await brokenPair(async () => assert.fail());
	try {
		f.ctx.ui.confirm = async () => false;
		assert.equal((await f.repair()).kind, "declined");
		assert.equal(f.manager.jobs().length, 2);
		assert.deepEqual(f.calls, []);
		await f.manager.revision({ action: "check", ref: f.proposal.ref, execute: f.execute }, async () => true);
		await assert.rejects(f.repair(), /changed|stale/i);
		assert.equal(f.manager.jobs().length, 2);
	} finally {
		await f.cleanup();
	}
}, 30000);

test("a second modified path blocks publication and rechecking even if a repair worker reports done", async () => {
	const f = await brokenPair(async (launch) => {
		await writeFile(join(launch.agent.cwd, "web"), "nextCursor");
		await writeFile(join(launch.agent.cwd, "check.mjs"), "");
	});
	try {
		const result = await f.repair();
		assert.equal(result.kind, "stopped");
		assert.match(result.message, /scope|outside|file/i);
		assert.equal((await f.inspect()).versions.length, 3);
		assert.deepEqual(f.calls, []);
		await f.unchanged();
	} finally {
		await f.cleanup();
	}
}, 30000);

test("a failed retry stays failed and never starts another worker or checks a skipped tail", async () => {
	const f = await brokenPair(async (launch) => {
		await writeFile(join(launch.agent.cwd, "web"), "still wrong");
	});
	try {
		const result = await f.repair();
		assert.equal(result.kind, "checked");
		assert.equal(result.state, "failed");
		assert.deepEqual(f.calls, [first]);
		assert.equal(f.manager.jobs().length, 3);
		await assert.rejects(f.manager.repairOptions(workId, result.ref), /combined|available/i);
		await assert.rejects(f.repair(), /used|changed|spent|available/i);
		await f.unchanged();
	} finally {
		await f.cleanup();
	}
}, 30000);

test("a live approved repair rejects steering and prompt changes, but can be stopped", async () => {
	const started = gate(),
		release = gate();
	const f = await brokenPair(async () => {
		started.release();
		await release.entered;
	});
	const pending = f.repair();
	try {
		await started.entered;
		const job = f.manager.jobs().find((j) => j.entry.base === f.proposal.ref)!;
		assert.equal(job.entry.status, "running");
		const message = await f.manager.steer(job, "Change the plan", AbortSignal.timeout(250));
		assert.match(message, /fixed|approved repair/i);
		await assert.rejects(f.manager.resolveJobInput(job, "additional instruction", f.ctx), /fixed|approved repair/i);
		f.manager.requestStop(job);
		release.release();
		assert.equal((await pending).kind, "stopped");
		assert.deepEqual(f.calls, []);
		assert.equal((await f.inspect()).versions.length, 3);
	} finally {
		release.release();
		await pending.catch(() => {});
		await f.cleanup();
	}
}, 30000);

test("a repair attempt is consumed across reversed inputs even when the worker returns an unchanged tree", async () => {
	const f = await brokenPair(async () => {});
	try {
		const res = await f.repair();
		assert.equal(res.kind, "stopped");
		assert.match(res.message, /No source change/);
		assert.deepEqual(f.calls, []);
		const [a, b] = f.proposal.inputs;
		const { repairSpent } = await import("../../src/repair.ts");
		const reverse = { inputs: [b, a] as [typeof a, typeof b], ref: `v:${"0".repeat(24)}` };
		assert.equal(repairSpent(join(f.cwd, f.session.getSessionId()), reverse), true);
		await assert.rejects(f.repair(), /available|used/i);
		assert.equal(f.manager.jobs().length, 3);
	} finally {
		await f.cleanup();
	}
}, 30000);
