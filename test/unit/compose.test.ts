import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { sourceRevision } from "../../src/checks.ts";
import type { HeraldManager, TaskRequest } from "../../src/manager.ts";
import { BranchWatch, workCommand } from "../../src/operations.ts";
import { workerReports } from "../../src/parent.ts";
import { entryReview, type Review } from "../../src/types.ts";
import { WorkDesk } from "../../src/work-desk.ts";
import { details, fixture, gate } from "../fixtures/manager.ts";

const refOf = (message: string) => {
	const ref = message.match(/v:[a-f0-9]{24}/)?.[0];
	assert.ok(ref, message);
	return ref;
};
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
const command = "node pair.mjs";
const workId = "orders";

async function setup(checks = [command], strategy?: Parameters<typeof fixture>[5]) {
	const local: number[] = [];
	const hold = gate();
	const started = gate();
	const repairCopies: string[] = [];
	const inspections: string[] = [];
	const f = await fixture(
		async (launch) => {
			if (launch.purpose === "review") {
				const { cwd } = launch.agent;
				assert.equal(launch.scope?.access, "read");
				assert.equal(launch.agent.trusted, false, "Review must not approve project-local extensions from the archive");
				assert.ok(launch.isolated && !launch.sessionFile && !launch.forked);
				assert.equal(launch.checks, undefined);
				assert.ok(launch.selection.allowedTools?.includes("group:read"));
				const reviewRevision = await sourceRevision(cwd);
				assert.ok(reviewRevision);
				const diff = await readFile(join(cwd, "../changes.diff"), "utf8");
				inspections.push(diff);
				assert.equal(await readFile(join(cwd, "../base/api"), "utf8"), "old");
				assert.equal(await readFile(join(cwd, "api"), "utf8"), "nextCursor");
				const review: Review = { verdict: "pass" };
				switch (launch.task) {
					case "v2":
						assert.equal(await readFile(join(cwd, "web"), "utf8"), "nextCursor");
						break;
					case "v1":
						review.verdict = "changes-requested";
						review.findings = [{ blocking: true, description: "Wrong cursor", evidence: "web:1" }];
						break;
					case "other":
						review.reviewedRevision = "v:111111111111111111111111";
						break;
					case "index":
						git(cwd, "rm", "--cached", "-f", "api");
						break;
					case "source":
						await writeFile(join(cwd, "web"), "changed");
						break;
					case "diff":
						await writeFile(join(cwd, "../changes.diff"), "changed");
						break;
					case "wait":
						started.release();
						await hold.entered;
						break;
				}
				return {
					...details(launch),
					reviewRevision: launch.task === "missing" ? undefined : reviewRevision,
					handback: { summary: "reviewed", outcome: "done", review },
				};
			}
			if (launch.task.startsWith("repair")) {
				assert.ok(launch.isolated);
				assert.equal(launch.sessionFile, undefined);
				repairCopies.push(launch.agent.cwd);
				if (launch.task === "repair:wait") {
					started.release();
					await hold.entered;
				}
				if (launch.task === "repair:unsafe") {
					await writeFile(join(launch.agent.cwd, ".env"), "do not retain");
					return details(launch);
				}
				if (launch.task === "repair:revert") {
					for (const file of ["api", "web"]) await writeFile(join(launch.agent.cwd, file), "old");
					return details(launch);
				}
				if (launch.task === "repair:none") return details(launch);
				assert.equal(await readFile(join(launch.agent.cwd, "api"), "utf8"), "nextCursor");
				assert.equal(await readFile(join(launch.agent.cwd, "web"), "utf8"), "cursor");
				assert.equal(await readFile(join(launch.agent.cwd, "note"), "utf8"), "keep dirty");
				await writeFile(join(launch.agent.cwd, "web"), "nextCursor");
				if (launch.task === "repair:partial") return { ...details(launch), outcome: "partial" };
				return details(launch);
			}
			const [name, value] = launch.task.split(":");
			await writeFile(join(launch.agent.cwd, name), value);
			const test = spawnSync("node", ["pair.mjs"], { cwd: launch.agent.cwd });
			assert.equal(test.status, 0);
			local.push(test.status);
			return details(launch);
		},
		2,
		{},
		{},
		true,
		strategy,
	);
	const repo = join(f.cwd, "repo");
	await mkdir(repo);
	f.ctx.cwd = repo;
	f.config.worktree = { backend: "git" };
	git(repo, "init", "-q");
	git(repo, "config", "user.name", "Herald test");
	git(repo, "config", "user.email", "test@example.invalid");
	for (const name of ["api", "web"]) await writeFile(join(repo, name), "old");
	await writeFile(
		join(repo, "pair.mjs"),
		`import {readFileSync} from 'node:fs';
const [a,b]=['api','web'].map(name=>readFileSync(name,'utf8'));
if(a!=='old' && b!=='old' && a!==b){console.error('orders: missing next page');process.exitCode=1}
`,
	);
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "initial");
	await writeFile(join(repo, "note"), "staged");
	git(repo, "add", "note");
	await writeFile(join(repo, "note"), "keep dirty");
	const calls: string[] = [];
	const watch = new BranchWatch();
	const pi: ExtensionAPI = {
		...f.pi,
		async exec(bin, args, options) {
			const cwd = options?.cwd;
			assert.ok(cwd && cwd !== repo);
			assert.equal(bin, "bash");
			calls.push(cwd);
			const r = spawnSync(bin, args, { cwd, encoding: "utf8" });
			return { code: r.status ?? 1, killed: !!r.signal, stdout: r.stdout, stderr: r.stderr, truncated: false };
		},
	};
	const run = (
		args: string,
		manager: HeraldManager = f.manager,
		confirm = async (_title: string, _body: string) => true,
	) => {
		const ctx: ExtensionContext = { ...f.ctx, mode: "tui", ui: { ...f.ctx.ui, confirm } };
		return workCommand("revision", args, ctx, pi, manager, f.cwd, watch);
	};
	const dispatch = async (name: string, task: string, work = workId) => {
		const batch = await f.manager.dispatch(
			[{ name, task, workId: work, workspace: "worktree", checks: checks.length ? checks : undefined }],
			false,
			f.ctx,
		);
		assert.equal(batch.tasks[0].status, "completed", batch.tasks[0].error ?? task);
		return refOf(await run(`save ${name}`));
	};
	const snapshot = async () => [
		git(repo, "show-ref"),
		git(repo, "ls-files", "--stage"),
		...(await Promise.all(["api", "web", "note"].map((file) => readFile(join(repo, file), "utf8")))),
	];
	const trusted: ExtensionContext = { ...f.ctx, mode: "tui", ui: { ...f.ctx.ui, confirm: async () => true } };
	return { ...f, run, dispatch, repo, calls, local, snapshot, trusted, hold, started, repairCopies, inspections };
}

test("Work detail binds choices to visible runs and versions, not the newest name or another goal", async () => {
	const f = await setup();
	try {
		const a = await f.dispatch("api", "api:nextCursor");
		const leaf = f.session.getLeafId()!;
		const b = await f.dispatch("web", "web:cursor");
		const both = await f.manager.workDetail(workId);
		assert.match(both.text, /2 inputs saved/);
		assert.doesNotMatch(both.text, /Save two inputs/);
		assert.equal(both.guide.next.kind, "joint");
		assert.deepEqual(
			both.guide.next.inputs.map((i) => i.ref),
			[a, b],
		);
		assert.ok(both.text.includes(`${a} + ${b}`));
		const combined = refOf(await f.run(`compose ${a} ${b}`));
		assert.deepEqual((await f.manager.workDetail(workId)).guide.next, { kind: "check", ref: combined });
		await f.run(`check ${combined}`);
		await f.dispatch("other", "api:nextCursor", "other");
		const before = await f.snapshot();
		const detail = await f.manager.workDetail(workId);
		assert.deepEqual(detail.versions.map((v) => v.ref).sort(), [a, b, combined].sort());
		assert.equal(detail.versions.find((v) => v.ref === combined)?.check.state, "failed");
		assert.match(detail.text, /missing next page/);
		assert.deepEqual(detail.guide.next, { kind: "fix", ref: combined });
		assert.equal(detail.text, await f.manager.inspectWork(workId));
		assert.equal(detail.ready.length, 0);
		assert.equal(f.calls.length, 1);
		assert.deepEqual(await f.snapshot(), before);
		f.session.branch(leaf);
		await f.manager.selectBranch(f.ctx);
		assert.deepEqual(
			(await f.manager.workDetail(workId)).versions.map((v) => v.ref),
			[a],
		);
		await assert.rejects(f.manager.workDetail("other"), /workId/);
	} finally {
		await f.cleanup();
	}
}, 30000);

function openDesk(f: Awaited<ReturnType<typeof setup>>) {
	let draft = "",
		closed = false;
	const theme = { bold: (s: string) => s, fg: (_: string, s: string) => s } as unknown as Theme;
	let redraw = () => {};
	const tui = { terminal: { rows: 24, columns: 80 }, requestRender: () => redraw() } as unknown as TUI;
	const ctx = {
		...f.trusted,
		hasUI: true,
		ui: {
			...f.trusted.ui,
			getEditorText: () => draft,
			setEditorText: (s: string) => {
				draft = s;
			},
		},
	};
	const desk = new WorkDesk(
		tui,
		theme,
		workId,
		f.manager,
		ctx,
		f.pi,
		() => {},
		() => {},
		() => {
			closed = true;
		},
	);
	const frame = () => desk.screen.render(75).join("\n");
	const send = (key: string) => desk.screen.handleInput(key);
	const until = async (pattern: RegExp) => {
		while (!pattern.test(frame()))
			await new Promise<void>((resolve) => {
				redraw = resolve;
			});
		return frame();
	};
	const choose = (label: string) => {
		for (let i = 0; i < 12; i++) {
			if (frame().includes(`› ${label}`)) {
				send("\r");
				return;
			}
			send("j");
		}
		assert.fail(`Missing ${label} in ${frame()}`);
	};
	return { desk, ctx, frame, until, choose, send, draft: () => draft, closed: () => closed };
}

test("Work shows manual composition and draft-first strategies without losing the optional shortcuts", async () => {
	const f = await setup(undefined, () => ({ name: "careful", prefer: { readyPair: "manual", failedCheck: "draft" } }));
	try {
		const a = await f.dispatch("api", "api:nextCursor"),
			b = await f.dispatch("web", "web:cursor");
		const detail = await f.manager.workDetail(workId);
		assert.deepEqual(detail.guide.next, { kind: "compose", left: a, right: b });
		const d = openDesk(f);
		const page = await d.until(/› Combine/);
		assert.match(page, /Strategy: careful/);
		assert.match(page, /Start joint check/);
		assert.equal(page.match(/Combine api \+ web/g)?.length, 1);
		const ref = refOf(await f.run(`compose ${a} ${b}`));
		await f.run(`check ${ref}`);
		d.desk.refresh();
		const failed = await d.until(/› Draft repair/);
		assert.match(failed, /Repair one file & recheck/);
		assert.match(failed, /missing next page/);
		assert.equal(f.manager.jobs().length, 2);
		assert.deepEqual(d.draft(), "");
		d.desk.dispose();
	} finally {
		await f.cleanup();
	}
}, 20000);

test("Work shows a failed combination's counterexample and drafts a repair without dispatching or losing existing text", async () => {
	const f = await setup();
	try {
		const a = await f.dispatch("api", "api:nextCursor");
		const b = await f.dispatch("web", "web:cursor");
		const ref = refOf(await f.run(`compose ${a} ${b}`));
		await f.run(`check ${ref}`);
		const d = openDesk(f);
		const goal = await d.until(/› Repair one file/);
		assert.match(goal, /Repair one file & recheck.*Next/);
		assert.match(goal, /Draft repair request in Pi/);
		assert.match(goal, /missing next page/);
		d.choose("Combined");
		assert.match(d.frame(), /Draft repair request/);
		assert.doesNotMatch(d.frame(), /Select write-back/);
		d.ctx.ui.setEditorText("unfinished user message");
		d.choose("Draft repair");
		assert.equal(d.draft(), "unfinished user message");
		assert.equal(d.closed(), false);
		d.ctx.ui.setEditorText("");
		d.send("\x1b");
		await d.until(/› Repair one file/);
		d.choose("Draft repair");
		assert.ok(d.draft().includes(ref));
		assert.equal(d.closed(), true);
		assert.equal(f.manager.jobs().length, 2);
		assert.equal(f.calls.length, 1);
		d.desk.dispose();
	} finally {
		await f.cleanup();
	}
}, 20000);

test("leaving Work after explicit approval does not send a stop to the in-flight write", async () => {
	const f = await setup();
	try {
		const a = await f.dispatch("api", "api:nextCursor");
		const b = await f.dispatch("web", "web:nextCursor");
		const ref = refOf(await f.run(`compose ${a} ${b}`));
		await f.run(`check ${ref}`);
		const id = previewOf(await f.run(`preview ${ref}`));
		const d = openDesk(f);
		await d.until(/› Review & apply/);
		const write = f.manager.writeback.bind(f.manager);
		let result: Promise<string> | undefined;
		f.manager.writeback = (...args) => {
			result = write(...args);
			return result;
		};
		let left = false;
		d.ctx.ui.confirm = async (title, body) => {
			assert.match(title, /Apply this exact preview/);
			assert.ok(body.includes(id));
			setImmediate(() => {
				d.desk.dispose();
				left = true;
			});
			return true;
		};
		d.choose("Review & apply");
		assert.ok(result);
		assert.match(await result, /^applied/);
		assert.ok(left);
		for (const file of ["api", "web"]) assert.equal(await readFile(join(f.repo, file), "utf8"), "nextCursor");
	} finally {
		await f.cleanup();
	}
}, 20000);

test("Work never offers apply for a changed target after refresh", async () => {
	const f = await setup();
	try {
		const a = await f.dispatch("api", "api:nextCursor");
		const b = await f.dispatch("web", "web:nextCursor");
		const ref = refOf(await f.run(`compose ${a} ${b}`));
		await f.run(`check ${ref}`);
		const id = previewOf(await f.run(`preview ${ref}`));
		const d = openDesk(f);
		assert.ok((await d.until(/› Review & apply/)).includes(id));
		git(f.repo, "add", "note");
		d.desk.refresh();
		const frame = await d.until(/Cancel preview/);
		assert.doesNotMatch(frame, /Review & apply/);
		assert.match(frame, /Target changed/);
		assert.equal(await readFile(join(f.repo, "api"), "utf8"), "old");
		d.desk.dispose();
	} finally {
		await f.cleanup();
	}
}, 20000);

test("two individually passing revisions fail together, leaving the original checkout, runs and inputs untouched", async () => {
	const f = await setup();
	const reopened = f.open();
	try {
		const a = await f.dispatch("api", "api:nextCursor");
		const b = await f.dispatch("web", "web:cursor");
		assert.deepEqual(f.local, [0, 0]);
		const before = await f.snapshot();
		const cmd = `compose ${a} ${b}`;
		const merged = refOf(await f.run(cmd));
		assert.ok(![a, b].includes(merged));
		assert.equal(refOf(await f.run(cmd)), merged);
		assert.equal(f.manager.jobs().length, 2);
		assert.ok(f.manager.jobs().every((j) => j.entry.details?.worktree?.state === "ready"));
		const diff = await f.run(`diff ${merged}`);
		assert.match(diff, /\+nextCursor/);
		assert.match(diff, /\+cursor/);
		assert.doesNotMatch(diff, /keep dirty/);
		assert.match(await f.run(`verify ${merged}`), /not run/i);
		assert.match(
			await f.run(`check ${merged}`, f.manager, async (_, message) => {
				assert.ok(message.includes(merged) && message.includes(a) && message.includes(b) && message.includes(command));
				assert.match(message, /not a sandbox/i);
				return false;
			}),
			/cancel/i,
		);
		assert.equal(f.calls.length, 0);
		const result = await f.run(`check ${merged}`);
		assert.match(result, /failed/i);
		assert.match(result, /missing next page/);
		assert.equal(f.calls.length, 1);
		await assert.rejects(lstat(f.calls[0]), { code: "ENOENT" });
		assert.deepEqual(await f.snapshot(), before);
		await reopened.selectBranch(f.ctx);
		for (const view of [
			await reopened.work(workId),
			await reopened.report(workId),
			await reopened.inspectWork(workId),
			await f.run(`verify ${merged}`, reopened),
		]) {
			assert.ok(view.includes(merged));
			assert.match(view, /isolated.*failed/i);
			assert.match(view, /exit 1/);
			assert.match(view, /missing next page/);
			assert.doesNotMatch(
				view,
				/Integrated work: review passed|Inspect and apply or discard|Apply or discard outstanding/,
			);
		}
		assert.equal(f.calls.length, 1);
		await assert.rejects(f.run(`release ${a}`), /retained|in use/i);
		assert.match(await f.run(`diff ${b}`), /\+cursor/);
		assert.match(await f.run(`release ${merged}`), /released/i);
		assert.match(await f.run(`release ${a}`), /released/i);
		assert.ok(!(await reopened.work(workId)).includes(merged));
	} finally {
		await reopened.shutdown();
		await f.cleanup();
	}
}, 30000);

test("candidate checks survive producer cleanup but never become main or other candidate evidence", async () => {
	const f = await setup();
	try {
		const a = await f.dispatch("api", "api:nextCursor"),
			b = await f.dispatch("web", "web:nextCursor");
		for (const job of f.manager.jobs()) await f.manager.discard(job);
		const before = await f.snapshot();
		const merged = refOf(await f.run(`compose ${a} ${b}`));
		const other = refOf(await f.run(`compose ${b} ${a}`));
		assert.notEqual(merged, other);
		const leaf = f.session.getLeafId()!;
		assert.match(await f.run(`check ${merged}`), /isolated.*passed/i);
		assert.match(await f.run(`verify ${other}`), /not run/i);
		const work = await f.manager.work(workId);
		assert.match(work, /isolated.*passed/i);
		assert.doesNotMatch(work, /Integration: passed|review passed/);
		assert.match(work, /Multiple isolated candidates/);
		assert.equal((await f.manager.workDetail(workId)).guide.next.kind, "choose");
		assert.doesNotMatch(work, /Work orders: incomplete/);
		const path = (await f.run(`export ${merged}`)).split("\n").at(-1)!;
		assert.equal(await readFile(join(path, "note"), "utf8"), "keep dirty");
		assert.equal(await readFile(join(path, "api"), "utf8"), "nextCursor");
		assert.equal(await readFile(join(path, "web"), "utf8"), "nextCursor");
		assert.deepEqual(await f.snapshot(), before);
		f.session.branch(leaf);
		await f.manager.selectBranch(f.ctx);
		assert.match(await f.run(`verify ${merged}`), /not run/i);
		assert.doesNotMatch(await f.manager.work(workId), /isolated.*passed/i);
	} finally {
		await f.cleanup();
	}
}, 30000);

test("conflict, duplicate, wrong goal and changed base publish no partial result", async () => {
	const f = await setup();
	try {
		const a = await f.dispatch("api", "api:left"),
			b = await f.dispatch("overlap", "api:right");
		const other = await f.dispatch("other", "web:right", "other");
		await writeFile(join(f.repo, "note"), "new base");
		const later = await f.dispatch("later", "web:right");
		const before = await f.snapshot();
		const list = await f.run("list");
		assert.match(await f.run(`compose ${a} ${b}`), /conflict[\s\S]*api/i);
		for (const ref of [a, other, later, "v:unknown"]) await assert.rejects(f.run(`compose ${a} ${ref}`));
		assert.equal(await f.run("list"), list);
		assert.deepEqual(await f.snapshot(), before);
		assert.equal(f.calls.length, 0);
		assert.match(await f.run(`diff ${a}`), /\+left/);
	} finally {
		await f.cleanup();
	}
}, 30000);

test("mutating a checked copy cannot certify the frozen version or edit the host", async () => {
	const f = await setup(["printf changed > api"]);
	try {
		const a = await f.dispatch("api", "api:new"),
			b = await f.dispatch("web", "web:new");
		const ref = refOf(await f.run(`compose ${a} ${b}`));
		const before = await f.snapshot();
		assert.match(await f.run(`check ${ref}`), /unverified/i);
		assert.match(await f.run(`verify ${ref}`), /unverified/i);
		assert.doesNotMatch(await f.run(`diff ${ref}`), /changed/);
		assert.deepEqual(await f.snapshot(), before);
		await assert.rejects(
			f.run(`check ${ref}`, f.manager, async () => {
				await f.manager.selectBranch(f.ctx);
				return true;
			}),
		);
		assert.equal(f.calls.length, 1);
	} finally {
		await f.cleanup();
	}
}, 30000);

test("interruption after check launch cannot revive an older pass or release either input", async () => {
	const f = await setup();
	const peer = f.open();
	try {
		const a = await f.dispatch("api", "api:next"),
			b = await f.dispatch("web", "web:next");
		const ref = refOf(await f.run(`compose ${a} ${b}`));
		await peer.selectBranch(f.ctx);
		assert.match(await f.run(`check ${ref}`), /checks passed/);
		let launches = 0;
		await assert.rejects(
			f.manager.revision(
				{
					action: "check",
					ref,
					execute: async (_, cwd, signal) => {
						launches++;
						assert.notEqual(cwd, f.calls[0]);
						assert.match(await f.run(`verify ${ref}`, peer), /checks unconfirmed/);
						await assert.rejects(f.run(`release ${ref}`, peer), /lease|worker/i);
						await f.manager.selectBranch(f.ctx);
						assert.equal(signal.aborted, true);
						return { code: 0, killed: false, stdout: "", stderr: "" };
					},
				},
				async () => true,
			),
		);
		assert.equal(launches, 1);
		for (const view of [await f.run(`verify ${ref}`, peer), await peer.work(workId)]) {
			assert.match(view, /checks unconfirmed/);
			assert.doesNotMatch(view, /checks passed/);
		}
		assert.equal(f.calls.length, 1);
	} finally {
		await peer.shutdown();
		await f.cleanup();
	}
}, 30000);

test("no invented commands, nested compositions, or merging two alternatives", async () => {
	const f = await setup([]);
	try {
		const a = await f.dispatch("api", "api:new"),
			b = await f.dispatch("web", "web:new");
		const ref = refOf(await f.run(`compose ${a} ${b}`));
		await assert.rejects(f.run(`check ${ref}`), /no checks/i);
		assert.match(await f.run(`verify ${ref}`), /no checks/i);
		await assert.rejects(f.run(`compose ${ref} ${b}`), /independent/);
		await assert.rejects(f.run(`check ${a}`), /composed/);
		const batch = await f.manager.dispatch(
			[{ name: "race", task: "api:new", workId, candidates: ["offline/mock", "offline/mock"] }],
			false,
			f.ctx,
		);
		const [first, second] = batch.tasks;
		const p = refOf(await f.run(`save ${first.runId}`)),
			q = refOf(await f.run(`save ${second.runId}`));
		await assert.rejects(f.run(`compose ${p} ${q}`), /competition/);
		assert.equal(f.calls.length, 0);
	} finally {
		await f.cleanup();
	}
}, 30000);

test("a discarded experiment cannot prevent checking a pair of current contributions", async () => {
	const f = await setup();
	try {
		await f.dispatch("experiment", "api:unused");
		await f.manager.discard(f.manager.lookup("experiment"));
		const a = await f.dispatch("api", "api:nextCursor"),
			b = await f.dispatch("web", "web:nextCursor");
		const ref = refOf(await f.run(`compose ${a} ${b}`));
		const detail = await f.manager.workDetail(workId);
		assert.deepEqual(detail.guide.next, { kind: "check", ref });
		assert.doesNotMatch(detail.text, /does not cover all current writers/);
	} finally {
		await f.cleanup();
	}
}, 30000);

test("an older passing pair is not the assessment of an added writer", async () => {
	const f = await setup();
	try {
		const a = await f.dispatch("api", "api:new"),
			b = await f.dispatch("web", "web:new");
		const pair = refOf(await f.run(`compose ${a} ${b}`));
		await f.run(`check ${pair}`);
		assert.match(await f.manager.work(workId), /^Work orders: Isolated checks passed/);
		assert.deepEqual((await f.manager.workDetail(workId)).guide.next, { kind: "review", ref: pair });
		const preview = previewOf(await f.run(`preview ${pair}`));
		assert.deepEqual((await f.manager.workDetail(workId)).guide.next, { kind: "apply", preview });
		await f.dispatch("docs", "docs:updated");
		assert.notEqual((await f.manager.workDetail(workId)).guide.next.kind, "apply");
		await f.run(`cancel ${preview}`);
		const report = await f.manager.work(workId);
		assert.match(report, /does not cover all current writers/);
		assert.match(report, /Isolated candidate .*checks passed/);
	} finally {
		await f.cleanup();
	}
}, 30000);

test("an approved fresh worker sees V1, hands back V2 with the original base, and cannot apply a partial fix to Main", async () => {
	const f = await setup();
	const peer = f.open();
	try {
		const a = await f.dispatch("api", "api:nextCursor"),
			b = await f.dispatch("web", "web:cursor");
		const v1 = refOf(await f.run(`compose ${a} ${b}`));
		assert.match(await f.run(`check ${v1}`), /checks failed/);
		for (const job of f.manager.jobs()) await f.manager.discard(job);
		await writeFile(join(f.repo, "note"), "changed after V1");
		const before = await f.snapshot();
		const prompts: string[] = [];
		const ctx = {
			...f.trusted,
			ui: {
				...f.trusted.ui,
				confirm: async (_: string, body: string) => {
					prompts.push(body);
					return true;
				},
			},
		};
		const run = (
			await f.manager.dispatch(
				[{ task: "repair", name: "fix", base: v1, scope: { access: "write", paths: ["web"] } }],
				false,
				ctx,
			)
		).tasks[0];
		assert.equal(run.status, "completed", run.error ?? "repair");
		assert.equal(prompts.length, 1);
		assert.ok(prompts[0].includes(v1) && prompts[0].includes(command));
		assert.equal(run.workId, workId);
		assert.equal(run.base, v1);
		assert.deepEqual(run.checks, [command]);
		const v2 = run.revision;
		assert.ok(v2 && v2 !== v1);
		assert.ok(workerReports([run]).text.includes(v2));
		await assert.rejects(lstat(run.details!.cwd), { code: "ENOENT" });
		assert.equal(f.calls.length, 1);
		await peer.selectBranch(f.ctx);
		const fixed = peer.lookup("fix");
		assert.equal(fixed.entry.revision, v2);
		assert.equal(peer.canResumeJob(fixed), false);
		await assert.rejects(peer.apply(fixed));
		await assert.rejects(peer.apply(fixed, { dryRun: true }));
		await assert.rejects(peer.checkpoint(fixed, "save", "new"));
		assert.equal(
			(await peer.dispatch([{ resume: "fix", task: "again" }], false, ctx)).tasks[0].failureKind,
			"rejected",
		);
		const delta = await f.run(`diff ${v2} --step`, peer);
		assert.match(delta, /diff --git a\/web b\/web/);
		assert.doesNotMatch(delta, /a\/api|a\/note/);
		const net = await f.run(`diff ${v2}`, peer);
		assert.match(net, /a\/api/);
		assert.match(net, /a\/web/);
		assert.doesNotMatch(net, /a\/note/);
		assert.match(await f.run(`verify ${v2}`, peer), /not run/);
		assert.match(await f.run(`check ${v2}`, peer), /checks passed/);
		assert.match(await f.run(`verify ${v1}`, peer), /checks failed/);
		assert.match(await f.run(`diff ${v1}`, peer), /\+cursor/);
		const work = await peer.work(workId);
		assert.ok(work.includes(v1) && work.includes(v2));
		assert.doesNotMatch(work, /Check the isolated worktree|Apply or discard outstanding|Integration: passed/);
		assert.deepEqual(await f.snapshot(), before);
		await assert.rejects(f.run(`release ${v1}`, peer), /in use/);
		const reverted = (await peer.dispatch([{ task: "repair:revert", base: v2, checks: ["test -f api"] }], false, ctx))
			.tasks[0];
		assert.deepEqual(reverted.checks, [command, "test -f api"]);
		assert.ok(reverted.revision, reverted.error ?? "no revision");
		assert.match(await f.run(`diff ${reverted.revision}`, peer), /No net changes/i);
		assert.match(await f.run(`diff ${reverted.revision} --step`, peer), /a\/api/);
		assert.match(await f.run(`release ${reverted.revision}`, peer), /Released/);
		assert.deepEqual(await f.snapshot(), before);
		assert.match(await f.run(`release ${v2}`, peer), /Released/);
		assert.match(await f.run(`release ${v1}`, peer), /Released/);
		const [main] = (
			await peer.dispatch([{ name: "main", workId, task: "docs:updated", checks: ["test -f docs"] }], false, f.ctx)
		).tasks;
		assert.equal(main.status, "completed");
		const plan = peer.verificationPlan(workId);
		assert.deepEqual(plan.commands, ["test -f docs"]);
		assert.deepEqual(plan.writers, [main.runId]);
	} finally {
		await peer.shutdown();
		await f.cleanup();
	}
}, 30000);

test("base rejects ambiguous requests, mismatched work and stale or missing consent before launch", async () => {
	const f = await setup();
	try {
		const base = await f.dispatch("api", "api:nextCursor");
		let approvals = 0;
		const ctx = {
			...f.trusted,
			ui: {
				...f.trusted.ui,
				confirm: async () => {
					approvals++;
					return false;
				},
			},
		};
		const request = { task: "repair:none", base };
		const invalid: Partial<TaskRequest>[] = [
			{ workspace: "inherit" },
			{ cwd: "." },
			{ resume: "api" },
			{ fork: true },
			{ handoff: true },
			{ after: ["api"] },
			{ candidates: ["a", "b"] },
			{ fromCheckpoint: { agent: "api", name: "x" } },
			{ scope: { access: "read" } },
			{ purpose: "review", scope: { access: "write" } },
			{ purpose: "review", checks: [command] },
			{ purpose: "review", scope: { access: "read", paths: ["web"] } },
			{ workId: "other" },
			{ base: "api" },
			{ base: "v:000000000000000000000000" },
		];
		for (const option of invalid) {
			const result = await f.manager.dispatch([{ ...request, ...option }], false, ctx);
			assert.equal(result.tasks.length, 1);
			assert.equal(result.tasks[0].failureKind, "rejected", JSON.stringify(option));
		}
		assert.equal((await f.manager.dispatch([request], false, f.ctx)).tasks[0].failureKind, "rejected");
		assert.equal(
			(await f.manager.dispatch([request], false, { ...ctx, isProjectTrusted: () => false })).tasks[0].failureKind,
			"rejected",
		);
		assert.equal(approvals, 0);
		for (const args of [request, { ...request, workspace: "worktree" as const }]) {
			assert.equal((await f.manager.dispatch([args], false, ctx)).tasks[0].failureKind, "rejected");
		}
		assert.equal(approvals, 2);
		assert.equal(f.repairCopies.length, 0);
		assert.equal(
			(await f.manager.dispatch([{ ...request, workspace: "worktree" }], false, f.trusted)).tasks[0].revision,
			base,
		);
		assert.equal((await f.run("list")).split("\n").length, 1);
		assert.match(await f.manager.work(workId), /unchanged/i);

		const leaf = f.session.getLeafId()!;
		const interrupted = {
			...ctx,
			ui: {
				...ctx.ui,
				confirm: async () => {
					f.session.branch(leaf);
					await f.manager.selectBranch(f.ctx);
					return true;
				},
			},
		};
		await assert.rejects(f.manager.dispatch([request], false, interrupted), /branch changed/i);
		assert.equal(f.repairCopies.length, 1);
	} finally {
		await f.cleanup();
	}
}, 30000);

test("a failed or partial revision run keeps its diagnostic copy without publishing a candidate", async () => {
	const f = await setup();
	try {
		const a = await f.dispatch("api", "api:nextCursor"),
			b = await f.dispatch("web", "web:cursor");
		const base = refOf(await f.run(`compose ${a} ${b}`));
		const list = await f.run("list");
		for (const task of ["repair:partial", "repair:unsafe"]) {
			const [run] = (await f.manager.dispatch([{ task, base }], false, f.trusted)).tasks;
			assert.equal(run.revision, undefined);
			assert.match(workerReports([run]).text, /No confirmed revision/);
			assert.equal(await f.run("list"), list);
			if (task === "repair:unsafe") {
				assert.match(run.error ?? "", /secret/);
				assert.equal(await readFile(join(run.details!.cwd, ".env"), "utf8"), "do not retain");
			} else {
				assert.equal(run.details?.outcome, "partial");
				assert.equal(await readFile(join(run.details!.cwd, "web"), "utf8"), "nextCursor");
			}
		}
	} finally {
		await f.cleanup();
	}
}, 30000);

test("a live repair pins the input; a branch switch during the run preserves the copy but grants no publication", async () => {
	const f = await setup();
	const peer = f.open();
	try {
		const a = await f.dispatch("api", "api:nextCursor"),
			b = await f.dispatch("web", "web:cursor");
		const base = refOf(await f.run(`compose ${a} ${b}`));
		const list = await f.run("list");
		await peer.selectBranch(f.ctx);
		const running = f.manager.dispatch([{ task: "repair:wait", base }], false, f.trusted);
		await Promise.race([
			f.started.entered,
			running.then((result) => {
				throw new Error(JSON.stringify(result));
			}),
		]);
		await assert.rejects(f.run(`release ${base}`, peer), /lease|worker/i);
		await f.manager.selectBranch(f.ctx);
		f.hold.release();
		const [run] = (await running).tasks;
		assert.equal(run.status, "failed");
		assert.equal(run.revision, undefined);
		assert.equal(await readFile(join(run.details!.cwd, "web"), "utf8"), "nextCursor");
		assert.equal(await f.run("list"), list);
	} finally {
		f.hold.release();
		await peer.shutdown();
		await f.cleanup();
	}
}, 30000);

test("a released base between confirmation and launch never falls back to the live project", async () => {
	const f = await setup();
	try {
		const base = await f.dispatch("api", "api:nextCursor");
		const before = await f.snapshot();
		const ctx = {
			...f.trusted,
			ui: {
				...f.trusted.ui,
				confirm: async () => {
					await f.run(`release ${base}`);
					return true;
				},
			},
		};
		const [run] = (await f.manager.dispatch([{ task: "repair:none", base }], false, ctx)).tasks;
		assert.equal(run.status, "failed");
		assert.equal(f.repairCopies.length, 0);
		assert.deepEqual(await f.snapshot(), before);
	} finally {
		await f.cleanup();
	}
}, 30000);

test("an archive without its completed run receipt is inspectable but not a check or launch target", async () => {
	const f = await setup();
	const reopened = f.open();
	try {
		const base = await f.dispatch("api", "api:nextCursor");
		const [run] = (await f.manager.dispatch([{ task: "repair:revert", name: "back", base }], false, f.trusted)).tasks;
		const ref = run.revision;
		assert.ok(ref && base !== ref);
		await f.run(`check ${ref}`);
		const job = f.manager.lookup("back");
		await writeFile(
			join(job.dir, "state.json"),
			JSON.stringify({ ...job.entry, revision: undefined, status: "stopped", details: undefined }),
		);
		await reopened.selectBranch(f.ctx);
		assert.match(await f.run("list", reopened), /unconfirmed/i);
		assert.doesNotMatch(await reopened.work(workId), /checks passed/);
		assert.match(await f.run(`diff ${ref}`, reopened), /No net changes/);
		await assert.rejects(f.run(`verify ${ref}`, reopened), /unconfirmed/i);
		await assert.rejects(f.run(`check ${ref}`, reopened), /unconfirmed/i);
		assert.equal(
			(await reopened.dispatch([{ task: "repair:none", base: ref }], false, f.trusted)).tasks[0].failureKind,
			"rejected",
		);
		assert.equal(f.repairCopies.length, 1);
		assert.match(await f.run(`release ${ref}`, reopened), /Released/);
	} finally {
		await reopened.shutdown();
		await f.cleanup();
	}
}, 30000);

test("review the entire frozen V2, never its repair step, V1, another branch or Main", async () => {
	const f = await setup(),
		peer = f.open();
	try {
		const a = await f.dispatch("api", "api:nextCursor"),
			b = await f.dispatch("web", "web:cursor");
		const v1 = refOf(await f.run(`compose ${a} ${b}`));
		for (const job of f.manager.jobs()) await f.manager.discard(job);
		const [fix] = (await f.manager.dispatch([{ task: "repair", base: v1 }], false, f.trusted)).tasks;
		const v2 = fix.revision;
		assert.ok(v2);
		assert.match(await f.run(`check ${v2}`), /checks passed/);
		await writeFile(join(f.repo, "api"), "later");
		const before = await f.snapshot(),
			list = await f.run("list");
		const review = async (base: string, task: string) => {
			const approval: string[] = [];
			const ctx = {
				...f.trusted,
				ui: {
					...f.trusted.ui,
					confirm: async (title: string, message: string) => {
						approval.push(title + message);
						return true;
					},
				},
			};
			const [entry] = (await f.manager.dispatch([{ name: `audit-${task}`, task, purpose: "review", base }], false, ctx))
				.tasks;
			assert.equal(entry.status, "completed", entry.error ?? task);
			assert.equal(approval.length, 1);
			assert.ok(approval[0].includes(base));
			assert.match(approval[0], /read.only/i);
			assert.doesNotMatch(approval[0], /Declared check:|writer in a/i);
			assert.equal(entry.workId, workId);
			assert.notEqual(entry.agentId, fix.agentId);
			assert.equal(entry.revision, undefined);
			assert.ok(workerReports([entry]).text.includes(base));
			assert.doesNotMatch(workerReports([entry]).text, /No confirmed revision/);
			await assert.rejects(lstat(entry.details!.cwd), { code: "ENOENT" });
			return entry;
		};
		const first = await review(v1, "v1");
		assert.equal(entryReview(first)?.verdict, "changes-requested");
		const leaf = f.session.getLeafId()!;
		const accepted = await review(v2, "v2");
		assert.match((await f.manager.work(workId)).split("\n")[0], /checks passed.*independent review: pass/i);
		assert.equal(entryReview(accepted)?.verdict, "pass");
		assert.deepEqual((await f.manager.workDetail(workId)).guide.next, { kind: "preview", ref: v2 });
		assert.match(f.inspections[1], /a\/api/);
		assert.match(f.inspections[1], /a\/web/);
		assert.doesNotMatch(f.inspections[1], /\+cursor\b/);
		await peer.selectBranch(f.ctx);
		const target = await f.run(`verify ${v2}`, peer);
		assert.match(target, /checks passed/);
		assert.match(target, /independent review: pass/i);
		assert.doesNotMatch(target, /Wrong cursor/);
		assert.ok(target.includes(accepted.runId!));
		const previous = await f.run(`verify ${v1}`, peer);
		assert.match(previous, /checks not run/);
		assert.match(previous, /changes-requested[\s\S]+Wrong cursor[\s\S]+web:1/);
		assert.doesNotMatch(previous, /review: pass/);
		for (const view of [await peer.work(workId), await peer.report(workId)]) {
			assert.match(view, /independent review: pass/i);
			assert.ok(view.includes(v2));
			assert.match(view, /changes-requested/);
			assert.doesNotMatch(view, /Integrated work: review passed|Integration: passed/);
		}
		assert.equal(f.calls.length, 1);
		assert.equal(await f.run("list"), list);
		assert.deepEqual(await f.snapshot(), before);
		f.session.branch(leaf);
		await peer.selectBranch(f.ctx);
		assert.match(await f.run(`verify ${v2}`, peer), /independent review: not run/i);
		assert.match(await f.run(`verify ${v1}`, peer), /Wrong cursor/);
	} finally {
		await peer.shutdown();
		await f.cleanup();
	}
}, 30000);

test("a changed source, index or diff and missing or contradictory review evidence cannot revive an earlier pass", async () => {
	const f = await setup();
	try {
		const base = await f.dispatch("api", "api:nextCursor");
		const before = await f.snapshot();
		const review = async (task: string) =>
			(
				await f.manager.dispatch(
					[{ task, purpose: "review", workspace: "worktree", base, scope: { access: "read" } }],
					false,
					f.trusted,
				)
			).tasks[0];
		assert.equal(entryReview(await review("ok"))?.verdict, "pass");
		assert.match(await f.run(`verify ${base}`), /independent review: pass/i);
		f.config.profiles.noRead = { description: "Cannot read the revision", tools: { allow: [] } };
		const [denied] = (
			await f.manager.dispatch([{ base, task: "ok", purpose: "review", profile: "noRead" }], false, f.trusted)
		).tasks;
		assert.equal(denied.failureKind, "rejected");
		assert.match(denied.error ?? "", /read tool/);
		for (const task of ["index", "source", "diff", "missing", "other"]) {
			const result = await review(task);
			assert.notEqual(result.failureKind, "rejected", task);
			assert.notEqual(entryReview(result)?.verdict, "pass", task);
			assert.doesNotMatch(workerReports([result]).text, /review: pass/i);
			assert.match(await f.run(`verify ${base}`), /independent review: (unconfirmed|inconclusive)/i);
		}
		assert.equal(entryReview(await review("v1"))?.verdict, "changes-requested");
		const firstLine = (await f.manager.work(workId)).split("\n")[0];
		assert.match(firstLine, /Changes requested/);
		assert.doesNotMatch(firstLine, /apply or discard/i);
		assert.deepEqual(await f.snapshot(), before);
		assert.equal(f.calls.length, 0);
	} finally {
		await f.cleanup();
	}
}, 30000);

test("an isolated review holds its exact source until it exits and cannot finish on another branch", async () => {
	const f = await setup(),
		peer = f.open();
	try {
		const base = await f.dispatch("api", "api:nextCursor");
		await peer.selectBranch(f.ctx);
		const pending = f.manager.dispatch([{ task: "wait", base, purpose: "review" }], false, f.trusted);
		await Promise.race([
			f.started.entered,
			pending.then((result) => {
				throw new Error(JSON.stringify(result));
			}),
		]);
		assert.match(await f.run(`verify ${base}`), /independent review: active/);
		assert.match(await f.run(`verify ${base}`, peer), /independent review: (not run|active)/);
		await assert.rejects(f.run(`release ${base}`, peer), /worker|lease/i);
		await f.manager.selectBranch(f.ctx);
		f.hold.release();
		const [review] = (await pending).tasks;
		assert.notEqual(entryReview(review)?.verdict, "pass");
		assert.match(await f.run(`verify ${base}`), /independent review: unconfirmed/i);
		assert.match(await f.run(`release ${base}`, peer), /Released/);
	} finally {
		f.hold.release();
		await peer.shutdown();
		await f.cleanup();
	}
}, 30000);

test("a damaged later proof cannot expose the previous pass as current after reopening", async () => {
	const f = await setup(),
		peer = f.open();
	try {
		const base = await f.dispatch("api", "api:nextCursor");
		for (const name of ["first", "last"]) {
			const [review] = (await f.manager.dispatch([{ task: "audit", name, purpose: "review", base }], false, f.trusted))
				.tasks;
			assert.equal(entryReview(review)?.verdict, "pass");
		}
		const last = f.manager.lookup("last");
		assert.ok(last.entry.reviewProof);
		await writeFile(
			join(last.dir, "state.json"),
			JSON.stringify({
				...last.entry,
				reviewProof: { ...last.entry.reviewProof, runId: f.manager.lookup("first").id },
			}),
		);
		const warnings: string[] = [];
		f.ctx.ui.notify = (message) => {
			warnings.push(message);
		};
		await peer.selectBranch(f.ctx);
		const result = await f.run(`verify ${base}`, peer);
		assert.match(result, /independent review: (inconclusive|unconfirmed)/i);
		assert.ok(result.includes(last.id));
		assert.match(result, /Invalid revision review record/);
		assert.match(await peer.work(workId), /independent review: unconfirmed/i);
		assert.match(await readFile(join(last.dir, "state.json"), "utf8"), /reviewProof/);
		assert.equal(warnings.length, 0);
		assert.doesNotMatch(result, /review: pass/);
	} finally {
		await peer.shutdown();
		await f.cleanup();
	}
}, 30000);

const previewOf = (text: string) => {
	const id = text.match(/p:[a-f0-9]{24}/)?.[0];
	assert.ok(id, text);
	return id;
};

test("deliver exactly the reviewed B to V2 change once, including both contributions without staging", async () => {
	const f = await setup(),
		peer = f.open();
	try {
		const a = await f.dispatch("api", "api:nextCursor"),
			b = await f.dispatch("web", "web:cursor");
		const v1 = refOf(await f.run(`compose ${a} ${b}`));
		await f.run(`check ${v1}`);
		await assert.rejects(f.run(`preview ${v1}`), /check.*failed/i);
		const [fix] = (await f.manager.dispatch([{ task: "repair", base: v1 }], false, f.trusted)).tasks;
		const v2 = fix.revision!;
		await assert.rejects(f.run(`preview ${v2}`), /check/i);
		await f.run(`check ${v2}`);
		await assert.rejects(f.run(`preview ${v2} --review`), /review/i);
		await f.manager.dispatch([{ task: "v2", base: v2, purpose: "review" }], false, f.trusted);
		const before = await f.snapshot();
		const cancelled = previewOf(await f.run(`preview ${v2} --review`));
		await f.run(`cancel ${cancelled}`);
		const preview = await f.run(`preview ${v2} --review`);
		const id = previewOf(preview);
		assert.match(preview, /a\/api/);
		assert.match(preview, /a\/web/);
		assert.ok(preview.includes(f.repo) && preview.includes(v2));
		assert.match(preview, /staged \+ unstaged · "note"/);
		assert.doesNotMatch(preview, /staged · "api"/);
		assert.deepEqual(await f.snapshot(), before);
		await assert.rejects(f.run(`release ${v2}`), /in use|pinned/i);
		await assert.rejects(f.run(`apply ${v2}`));
		await assert.rejects(f.run(`apply ${id} --path api`));
		assert.match(await f.manager.work(workId), /preview/i);
		const confirmations: string[] = [];
		const receipt = await f.run(`apply ${id}`, f.manager, async (title, body) => {
			confirmations.push(title);
			assert.ok(body.includes(id) && body.includes(v2) && body.includes(f.repo));
			assert.match(body, /api[\s\S]+web/);
			return true;
		});
		assert.match(receipt, /applied/i);
		assert.ok(receipt.includes(id) && receipt.includes(f.repo));
		assert.equal(confirmations.length, 1);
		const after = await f.snapshot();
		assert.deepEqual(after, [before[0], before[1], "nextCursor", "nextCursor", "keep dirty"]);
		await peer.selectBranch(f.ctx);
		for (const view of [await peer.work(workId), await peer.report(workId), await f.run(`status ${id}`, peer)]) {
			assert.match(view, /applied/i);
			assert.ok(view.includes(id) && view.includes(v2));
			assert.doesNotMatch(view, /Integration: passed|Integrated work: review passed/);
		}
		const plan = peer.verificationPlan(workId);
		assert.deepEqual(plan.commands, [command]);
		assert.match(await peer.work(workId), /Integration: not run/);
		assert.equal((await peer.workDetail(workId)).guide.next.kind, "main");
		const verified = await peer.verify(plan, async (cmd, cwd) => {
			assert.equal(cwd, f.repo);
			const result = spawnSync("bash", ["-c", cmd], { cwd, encoding: "utf8" });
			return { code: result.status ?? 1, killed: false, stdout: result.stdout, stderr: result.stderr };
		});
		assert.match(verified, /Integration: passed/);
		assert.ok(
			verified
				.split("\n")
				.slice(0, 10)
				.some((line) => line.includes("Integration: passed") && line.includes(v2) && line.includes(id)),
			verified,
		);
		assert.doesNotMatch(verified, /Integrated work: review passed/);
		assert.equal((await peer.workDetail(workId)).guide.next.kind, "evidence");
		assert.ok(verified.indexOf("Integration: passed") < verified.indexOf(cancelled), verified);
		await writeFile(join(f.repo, "api"), "user edit after delivery");
		assert.match(await f.run(`apply ${id}`, peer, async () => assert.fail("must not ask twice")), /applied/i);
		assert.match(await peer.work(workId), /drift|changed since/i);
		assert.match(await peer.work(workId), /Integration: stale/);
		assert.equal(await readFile(join(f.repo, "api"), "utf8"), "user edit after delivery");
		assert.equal(f.calls.length, 2);
	} finally {
		await peer.shutdown();
		await f.cleanup();
	}
}, 45000);

test("later check or review invalidates a delivery preview without reusing consent", async () => {
	const f = await setup();
	try {
		const a = await f.dispatch("api", "api:nextCursor"),
			b = await f.dispatch("web", "web:nextCursor");
		const ref = refOf(await f.run(`compose ${a} ${b}`));
		await f.run(`check ${ref}`);
		const before = await f.snapshot();
		const id = previewOf(await f.run(`preview ${ref}`));
		await f.run(`check ${ref}`);
		const never = async () => assert.fail("stale preview asked for consent");
		const obsolete = await f.manager.workDetail(workId);
		assert.deepEqual(obsolete.guide.next, { kind: "cancel", preview: id });
		assert.doesNotMatch(obsolete.text, /Review \/herald revision apply/);
		await assert.rejects(f.run(`apply ${id}`, f.manager, never), /stale|evidence/i);
		const current = previewOf(await f.run(`preview ${ref}`));
		await assert.rejects(
			f.run(`apply ${current}`, f.manager, async () => {
				const [review] = (await f.manager.dispatch([{ task: "v1", purpose: "review", base: ref }], false, f.trusted))
					.tasks;
				assert.equal(entryReview(review)?.verdict, "changes-requested");
				return true;
			}),
			/review|evidence|stale/i,
		);
		assert.deepEqual(await f.snapshot(), before);
		await assert.rejects(f.run(`preview ${ref}`), /changes-requested|review/i);
	} finally {
		await f.cleanup();
	}
}, 30000);

test("3-writer composition uses composed.<key>.rev, survives restart, passes work/check/review/preview/apply, and fails closed on pack corruption", async () => {
	const f = await setup();
	const reopened = f.open();
	try {
		const a = await f.dispatch("api", "api:nextCursor");
		const b = await f.dispatch("web", "web:nextCursor");
		const c = await f.dispatch("docs", "docs:updated");
		const combined = refOf(await f.run(`compose ${a} ${b} ${c}`));
		assert.ok(![a, b, c].includes(combined));
		assert.equal(refOf(await f.run(`compose ${a} ${b} ${c}`)), combined);

		const store = join(f.cwd, f.session.getSessionId(), "revisions");
		const filename = `composed.${combined.slice(2)}.rev`;
		assert.equal(filename.length, 37);
		assert.ok((await readdir(store)).includes(filename));

		await reopened.selectBranch(f.ctx);
		const list = await f.run("list", reopened);
		assert.ok(list.includes(combined) && list.includes(`${a} + ${b} + ${c}`));

		const beforeCheck = await reopened.workDetail(workId);
		assert.deepEqual(beforeCheck.guide.next, { kind: "check", ref: combined });
		assert.doesNotMatch(beforeCheck.text, /does not cover all current writers/);

		assert.match(await f.run(`check ${combined}`, reopened), /checks passed/i);
		assert.deepEqual((await reopened.workDetail(workId)).guide.next, { kind: "review", ref: combined });

		const [review] = (
			await reopened.dispatch([{ name: "audit-3", task: "v2", purpose: "review", base: combined }], false, f.trusted)
		).tasks;
		assert.equal(entryReview(review)?.verdict, "pass");
		assert.deepEqual((await reopened.workDetail(workId)).guide.next, { kind: "preview", ref: combined });

		const preview = previewOf(await f.run(`preview ${combined} --review`, reopened));
		assert.deepEqual((await reopened.workDetail(workId)).guide.next, { kind: "apply", preview });
		assert.match(await f.run(`apply ${preview}`, reopened), /applied/i);
		assert.equal(await readFile(join(f.repo, "api"), "utf8"), "nextCursor");
		assert.equal(await readFile(join(f.repo, "web"), "utf8"), "nextCursor");
		assert.equal(await readFile(join(f.repo, "docs"), "utf8"), "updated");
		assert.match(await reopened.work(workId), /applied/i);

		const archiveFile = join(store, filename);
		const bytes = await readFile(archiveFile);
		bytes[bytes.length - 1] ^= 1;
		await rm(archiveFile);
		await writeFile(archiveFile, bytes, { mode: 0o600 });
		assert.ok((await f.run("list", reopened)).includes(combined));
		await assert.rejects(f.run(`diff ${combined}`, reopened), /damaged/i);
		await assert.rejects(f.run(`verify ${combined}`, reopened), /damaged/i);
		bytes[66] ^= 1;
		await rm(archiveFile);
		await writeFile(archiveFile, bytes, { mode: 0o600 });
		await assert.rejects(f.run(`diff ${combined}`, reopened), /damaged/i);
		await assert.rejects(f.run(`release ${a}`, reopened), /damaged/i);
	} finally {
		await reopened.shutdown();
		await f.cleanup();
	}
}, 45000);

test("concurrent base revision reviews share read leases while blocking release and aggregating panel verdicts", async () => {
	const startedA = gate();
	const startedB = gate();
	const holdA = gate();
	const holdB = gate();
	const f = await fixture(
		async (launch) => {
			if (launch.purpose === "review") {
				const reviewRevision = await sourceRevision(launch.agent.cwd);
				assert.ok(reviewRevision);
				if (launch.task === "panel-inconclusive") {
					startedA.release();
					await holdA.entered;
					return {
						...details(launch),
						reviewRevision,
						handback: {
							summary: "inconclusive review",
							outcome: "done",
							review: { verdict: "inconclusive" as const, missingEvidence: "incomplete trace" },
						},
					};
				}
				if (launch.task === "panel-pass") {
					startedB.release();
					await holdB.entered;
				}
				return {
					...details(launch),
					reviewRevision,
					handback: { summary: "passed review", outcome: "done", review: { verdict: "pass" as const } },
				};
			}
			await writeFile(join(launch.agent.cwd, "api"), launch.task);
			return details(launch);
		},
		2,
		{},
		{},
		true,
	);
	const peer = f.open();
	try {
		const repo = join(f.cwd, "repo");
		await mkdir(repo);
		f.ctx.cwd = repo;
		f.config.worktree = { backend: "git" };
		git(repo, "init", "-q");
		git(repo, "config", "user.name", "Herald test");
		git(repo, "config", "user.email", "test@example.invalid");
		await writeFile(join(repo, "api"), "old");
		git(repo, "add", "-A");
		git(repo, "commit", "-qm", "initial");
		const watch = new BranchWatch();
		const run = (args: string, manager: HeraldManager = f.manager) => {
			const ctx: ExtensionContext = { ...f.ctx, mode: "tui", ui: { ...f.ctx.ui, confirm: async () => true } };
			return workCommand("revision", args, ctx, f.pi, manager, f.cwd, watch);
		};
		const trusted: ExtensionContext = { ...f.ctx, mode: "tui", ui: { ...f.ctx.ui, confirm: async () => true } };

		const writeBatch = await f.manager.dispatch(
			[{ name: "api", task: "next", workId, workspace: "worktree" }],
			false,
			f.ctx,
		);
		assert.equal(writeBatch.tasks[0]?.status, "completed");
		const ref = refOf(await run("save api"));
		await peer.selectBranch(f.ctx);

		const panelRun = f.manager.dispatch(
			[
				{ name: "rev-a", task: "panel-inconclusive", purpose: "review", base: ref },
				{ name: "rev-b", task: "panel-pass", purpose: "review", base: ref },
			],
			false,
			trusted,
		);
		await Promise.all([startedA.entered, startedB.entered]);
		await assert.rejects(run(`release ${ref}`, peer), /worker|lease/i);
		await assert.rejects(run(`release ${ref}`, f.manager), /worker|lease/i);

		holdA.release();
		await Bun.sleep(20);
		await assert.rejects(run(`release ${ref}`, peer), /worker|lease/i);

		holdB.release();
		const panel = await panelRun;
		assert.deepEqual(
			panel.tasks.map((t) => t.status),
			["completed", "completed"],
		);
		assert.match(await run(`verify ${ref}`), /independent review: inconclusive/i);

		const retryPanel = await f.manager.dispatch(
			[
				{ name: "rev-c", task: "pass-1", purpose: "review", base: ref },
				{ name: "rev-d", task: "pass-2", purpose: "review", base: ref },
			],
			false,
			trusted,
		);
		assert.deepEqual(
			retryPanel.tasks.map((t) => t.status),
			["completed", "completed"],
		);
		assert.match(await run(`verify ${ref}`), /independent review: pass/i);
		assert.match(await run(`release ${ref}`, peer), /Released/i);
	} finally {
		holdA.release();
		holdB.release();
		await peer.shutdown();
		await f.cleanup();
	}
}, 30000);
