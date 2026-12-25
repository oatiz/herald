import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { buildHeraldCompletions } from "../../src/command-spec.ts";
import type { HeraldManager } from "../../src/manager.ts";
import { BranchWatch, workCommand } from "../../src/operations.ts";
import type { BatchEntry, Review, RunDetails } from "../../src/types.ts";
import { projectWork } from "../../src/work.ts";
import { WriteJournal } from "../../src/writeback-store.ts";
import { details, fixture, writeSession } from "../fixtures/manager.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const refOf = (output: string) => {
	const ref = output.match(/v:[a-f0-9]+/)?.[0];
	assert.ok(ref, output);
	return ref;
};

async function project() {
	const f = await fixture(
		async (launch, signal, update) => {
			const root = launch.agent.cwd;
			await writeFile(join(root, "api"), launch.task);
			await writeFile(join(root, "bin"), new Uint8Array([255, 0, 1]), { mode: 0o755 });
			await rm(join(root, "old"), { force: true });
			if (launch.task === "partial") return { ...details(launch), outcome: "partial" };
			return writeSession(launch, signal, update);
		},
		2,
		{},
		{},
		true,
	);
	const repo = join(f.cwd, "project");
	await mkdir(repo);
	f.ctx.cwd = repo;
	f.config.worktree = { backend: "git" };
	git(repo, "init", "-q");
	git(repo, "config", "user.name", "Revision test");
	git(repo, "config", "user.email", "fixture@example.invalid");
	git(repo, "config", "core.autocrlf", "false");
	await writeFile(join(repo, "api"), "HEAD");
	await writeFile(join(repo, "old"), "delete this");
	await writeFile(join(repo, ".gitignore"), ".env\n");
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "initial");
	await writeFile(join(repo, "api"), "staged");
	git(repo, "add", "api");
	await writeFile(join(repo, "api"), "unstaged");
	await writeFile(join(repo, "note"), "keep me");
	await writeFile(join(repo, ".env"), "excluded");
	const watch = new BranchWatch();
	const run = (
		args: string,
		manager: HeraldManager = f.manager,
		confirm = async (_title: string, _body: string) => true,
	) => {
		const ctx: ExtensionContext = { ...f.ctx, mode: "tui", ui: { ...f.ctx.ui, confirm } };
		return workCommand("revision", args, ctx, f.pi, manager, f.cwd, watch);
	};
	const dispatch = async (task = "v1") => {
		const batch = await f.manager.dispatch(
			[{ name: "writer", workId: "change", task, workspace: "worktree" }],
			false,
			f.ctx,
		);
		assert.equal(batch.tasks[0].status, "completed", batch.tasks[0].error ?? task);
		return f.manager.lookup("writer");
	};
	return { ...f, repo, run, dispatch, store: join(f.cwd, f.session.getSessionId(), "revisions") };
}

test("a private revision reconstructs the dirty Git base and exact result after discard, restart and removal of source objects", async () => {
	const f = await project();
	const reopened = f.open();
	try {
		const job = await f.dispatch();
		const index = git(f.repo, "ls-files", "--stage");
		const refs = git(f.repo, "show-ref");
		const ref = refOf(await f.run("save writer"));
		assert.equal(refOf(await f.run(`save ${job.id}`)), ref);
		assert.equal(git(f.repo, "show-ref"), refs);
		assert.equal(git(f.repo, "ls-files", "--stage"), index);
		assert.equal(await readFile(join(f.repo, "api"), "utf8"), "unstaged");
		assert.equal(job.entry.details?.worktree?.state, "ready");
		await f.manager.discard(job);
		await assert.rejects(lstat(job.entry.details!.worktree!.path), { code: "ENOENT" });
		await rm(job.entry.details!.worktree!.patchPath!);
		await rename(join(f.repo, ".git"), join(f.cwd, "objects-offline"));
		await reopened.selectBranch(f.ctx);
		const list = await f.run("list", reopened);
		assert.equal(list.match(/v:[a-f0-9]+/g)?.length, 1);
		assert.ok(list.includes(ref) && list.includes(job.id));
		assert.match(list, /work change · writer/);
		const diff = await f.run(`diff ${ref}`, reopened);
		assert.match(diff, /-unstaged/);
		assert.match(diff, /\+v1/);
		assert.doesNotMatch(diff, /keep me|excluded|-HEAD/);
		const base = (await f.run(`export ${ref} base`, reopened)).split("\n").at(-1)!;
		const result = (await f.run(`export ${ref}`, reopened)).split("\n").at(-1)!;
		assert.equal(await readFile(join(base, "api"), "utf8"), "unstaged");
		assert.equal(await readFile(join(base, "old"), "utf8"), "delete this");
		assert.equal(await readFile(join(result, "api"), "utf8"), "v1");
		assert.deepEqual([...(await readFile(join(result, "bin")))], [255, 0, 1]);
		assert.ok((await lstat(join(result, "bin"))).mode & 0o100);
		assert.deepEqual((await readdir(result)).sort(), [".gitignore", "api", "bin", "note"]);
		assert.equal(await readFile(join(result, "note"), "utf8"), "keep me");
		await writeFile(join(result, "api"), "external edit");
		assert.equal(await f.run(`diff ${ref}`, reopened), diff);
		assert.match(await f.run(`release ${ref}`, reopened, async () => false), /cancel/i);
		assert.match(await f.run(`release ${ref}`, reopened), /released/i);
		await assert.rejects(f.run(`diff ${ref}`, reopened), /not available/i);
		assert.equal(await readFile(join(result, "api"), "utf8"), "external edit");
	} finally {
		await reopened.shutdown();
		await f.cleanup();
	}
}, 20000);

test("a revision does not follow a resumed agent or cross a hidden branch", async () => {
	const f = await project();
	try {
		const before = f.session.appendCustomEntry("before", {});
		const first = await f.dispatch();
		const v1 = refOf(await f.run("save writer"));
		const batch = await f.manager.dispatch([{ task: "v2", resume: "writer" }], false, f.ctx);
		assert.equal(batch.tasks[0].status, "completed", batch.tasks[0].error ?? "resume");
		await assert.rejects(f.run(`save ${first.id}`));
		const v2 = refOf(await f.run("save writer"));
		assert.notEqual(v1, v2);
		assert.match(await f.run(`diff ${v1}`), /\+v1/);
		assert.match(await f.run(`diff ${v2}`), /\+v2/);
		await assert.rejects(f.run("diff writer"));
		await assert.rejects(f.run(`export ${v1} ../project`));
		f.session.branch(before);
		await f.manager.selectBranch(f.ctx);
		assert.doesNotMatch(await f.run("list"), /v:/);
		await assert.rejects(f.run(`diff ${v1}`), /not available/i);
		await assert.rejects(f.run(`release ${v1}`), /not available/i);
	} finally {
		await f.cleanup();
	}
}, 20000);

test("declined saves, changed checkouts and interrupted confirmations publish nothing", async () => {
	const f = await project();
	try {
		const job = await f.dispatch();
		assert.match(
			await f.run("save writer", f.manager, async (_title, body) => {
				assert.ok(body.includes(job.id) && body.includes(f.repo));
				return false;
			}),
			/cancel/i,
		);
		await assert.rejects(
			f.run("save writer", f.manager, async () => {
				await f.manager.selectBranch(f.ctx);
				return true;
			}),
		);
		const file = join(job.entry.details!.worktree!.path, "api");
		await writeFile(file, "unsettled");
		await assert.rejects(f.run("save writer"), /differs|changed/i);
		assert.doesNotMatch(await f.run("list"), /v:/);
		assert.equal(await readFile(file, "utf8"), "unsettled");
		assert.equal(job.entry.details?.worktree?.state, "ready");
	} finally {
		await f.cleanup();
	}
});

test("a damaged archive cannot fall back to the original workspace or be replaced by a retry", async () => {
	const f = await project();
	try {
		await f.dispatch();
		const ref = refOf(await f.run("save writer"));
		const path = join(f.store, (await readdir(f.store)).find((name) => name.endsWith(".rev"))!);
		assert.equal((await lstat(path)).mode & 0o077, 0);
		const data = await readFile(path);
		data[data.length - 1] ^= 1;
		await rm(path);
		await writeFile(path, data, { mode: 0o600 });
		await assert.rejects(f.run(`export ${ref}`), /damaged/i);
		await assert.rejects(f.run("save writer"), /damaged/i);
		assert.deepEqual(await readFile(path), data);
	} finally {
		await f.cleanup();
	}
}, 10000);

test("only an explicit trusted TUI save can retain a successful checkout", async () => {
	const f = await project();
	try {
		const job = await f.dispatch("partial");
		assert.equal(job.entry.details?.worktree?.state, "ready");
		await assert.rejects(f.run("save writer"), /successful/);
		await assert.rejects(
			workCommand("revision", "list", f.ctx, f.pi, f.manager, f.cwd, new BranchWatch()),
			/trusted project TUI/,
		);
		f.ctx.isProjectTrusted = () => false;
		await assert.rejects(f.run("save writer"), /trusted project TUI/);
		await assert.rejects(lstat(f.store), { code: "ENOENT" });
	} finally {
		await f.cleanup();
	}
});

test("a normalized checkout is not silently promoted to a reproducible revision", async () => {
	const f = await project();
	try {
		await writeFile(join(f.repo, ".gitattributes"), "api text eol=lf\n");
		const job = await f.dispatch("same\r\n");
		const file = join(job.entry.details!.worktree!.path, "api");
		await assert.rejects(f.run("save writer"), /differs/);
		assert.equal(await readFile(file, "utf8"), "same\r\n");
		assert.match(await f.run("list"), /No saved revisions/);
	} finally {
		await f.cleanup();
	}
});

test("a second manager cannot release a revision while the first holds its confirmation", async () => {
	const f = await project();
	const peer = f.open();
	try {
		await f.dispatch();
		const ref = refOf(await f.run("save writer"));
		await peer.selectBranch(f.ctx);
		const release = `release ${ref}`;
		assert.match(
			await f.run(release, f.manager, async () => {
				await assert.rejects(f.run(release, peer), /previous worker|lease/i);
				return false;
			}),
			/cancel/i,
		);
		assert.match(await f.run(`diff ${ref}`, peer), /\+v1/);
	} finally {
		await peer.shutdown();
		await f.cleanup();
	}
}, 10000);

test("changes during confirmation leave the original patch and do not publish a stale revision", async () => {
	const f = await project();
	try {
		const job = await f.dispatch();
		const file = join(job.entry.details!.worktree!.path, "api");
		await assert.rejects(
			f.run("save writer", f.manager, async () => {
				await writeFile(file, "changed during confirmation");
				return true;
			}),
			/differs|changed/,
		);
		assert.equal(await readFile(file, "utf8"), "changed during confirmation");
		assert.match(await f.run("list"), /No saved revisions/);
		assert.match(await f.manager.diff(job), /\+v1/);
	} finally {
		await f.cleanup();
	}
}, 10000);

test("a release must still refer to the file presented for confirmation", async () => {
	const f = await project();
	try {
		await f.dispatch();
		const ref = refOf(await f.run("save writer"));
		const path = join(f.store, (await readdir(f.store)).find((name) => name.endsWith(".rev"))!);
		await assert.rejects(
			f.run(`release ${ref}`, f.manager, async () => {
				await rename(path, join(f.cwd, "moved"));
				await writeFile(path, "new content", { mode: 0o600 });
				return true;
			}),
			/changed during confirmation/,
		);
		assert.equal(await readFile(path, "utf8"), "new content");
	} finally {
		await f.cleanup();
	}
}, 10000);

test("write-back binds branch, target, index and selection; stale approvals never follow a replacement", async () => {
	const f = await project(),
		peer = f.open();
	try {
		await f.dispatch();
		const ref = refOf(await f.run("save writer"));
		const preview = async () => {
			const text = await f.run(`preview ${ref}`);
			const id = text.match(/p:[a-f0-9]{24}/)?.[0];
			assert.ok(id, text);
			return id;
		};
		const never = async () => assert.fail("should not request permission");
		const original = await preview();
		const leaf = f.session.getLeafId()!;
		const second = await preview();
		assert.notEqual(second, original);
		await assert.rejects(f.run(`apply ${original}`, f.manager, never), /superseded|stale/i);
		await peer.selectBranch(f.ctx);
		assert.match(await f.run(`cancel ${second}`, peer), /cancelled/i);
		await assert.rejects(f.run(`apply ${second}`, f.manager, never), /cancelled/i);
		const declined = await preview();
		assert.match(await f.run(`apply ${declined}`, f.manager, async () => false), /declined/i);
		await assert.rejects(f.run(`apply ${declined}`, peer, never), /declined/i);
		const stale = await preview();
		await assert.rejects(
			f.run(`apply ${stale}`, f.manager, async () => {
				git(f.repo, "add", "note");
				return true;
			}),
			/stale|index|target/i,
		);
		assert.equal(git(f.repo, "show", ":note"), "keep me");
		git(f.repo, "reset", "-q", "HEAD", "--", "note");
		await assert.rejects(f.run(`apply ${stale}`, peer, never), /stale/i);
		const edited = await preview();
		await assert.rejects(
			f.run(`apply ${edited}`, f.manager, async () => {
				await writeFile(join(f.repo, "note"), "external");
				return true;
			}),
			/changed|target|base|drift|stale/i,
		);
		await assert.rejects(preview(), /changed|target|base|drift/i);
		await writeFile(join(f.repo, "note"), "keep me");
		const changed = await preview();
		await assert.rejects(
			f.run(`apply ${changed}`, f.manager, async () => {
				f.session.branch(leaf);
				await f.manager.selectBranch(f.ctx);
				return true;
			}),
		);
		await assert.rejects(f.run(`apply ${changed}`, f.manager, never), /branch|visible|available/i);
		await assert.rejects(f.run(`apply ${original}`, f.manager, never), /superseded|stale/i);
		assert.equal(await readFile(join(f.repo, "api"), "utf8"), "unstaged");
		assert.equal(await readFile(join(f.repo, "old"), "utf8"), "delete this");
	} finally {
		await peer.shutdown();
		await f.cleanup();
	}
}, 45000);

test("orphaned, altered or unreadable inputs cannot be approved, even with the original reference", async () => {
	const f = await project();
	try {
		const job = await f.dispatch(),
			ref = refOf(await f.run("save writer"));
		const preview = async () => {
			const text = await f.run(`preview ${ref}`);
			assert.match(text, /staged \+ unstaged · "api"/);
			assert.match(text, /untracked · "note"/);
			const id = text.match(/p:[a-f0-9]{24}/)?.[0];
			assert.ok(id, text);
			return id;
		};
		const selected = await preview();
		await assert.rejects(f.manager.apply(job, { paths: ["api"] }), /cancel preview/i);
		await assert.rejects(
			f.run(`apply ${selected}`, f.manager, async () => {
				await f.run(`cancel ${selected}`);
				return true;
			}),
			/cancelled/,
		);
		f.manager.setOrchestratorState(undefined, true);
		await assert.rejects(preview(), /planning/);
		f.manager.setOrchestratorState(undefined, false);
		const next = await preview();
		await assert.rejects(
			f.run(`apply ${next}`, f.manager, async () => {
				await preview();
				return true;
			}),
			/superseded/,
		);
		const ack = await preview();
		const session = f.session.getSessionFile()!;
		const snapshot = await readFile(session);
		await assert.rejects(
			f.run(`apply ${ack}`, f.manager, async () => {
				await writeFile(session, snapshot.subarray(0, snapshot.length - 8));
				return true;
			}),
			/anchor|session/,
		);
		await writeFile(session, snapshot);
		const last = await preview();
		const file = (await readdir(f.store)).find((name) => name.endsWith(".rev"))!;
		await assert.rejects(
			f.run(`apply ${last}`, f.manager, async () => {
				await writeFile(join(f.store, file), "corrupt");
				return true;
			}),
			/damaged|stale/i,
		);
		assert.equal(await readFile(join(f.repo, "api"), "utf8"), "unstaged");
	} finally {
		await f.cleanup();
	}
}, 45000);

test("reconcile an uncertain write from actual files without retry or claiming it succeeded", async () => {
	const f = await project(),
		peer = f.open();
	try {
		const job = await f.dispatch(),
			ref = refOf(await f.run("save writer"));
		const id = (await f.run(`preview ${ref}`)).match(/p:[a-f0-9]{24}/)?.[0];
		assert.ok(id);
		const ledger = new WriteJournal(join(f.cwd, f.session.getSessionId()));
		const r = ledger.read(id).request;
		assert.equal(r.kind, "revision");
		if (r.kind !== "revision") assert.fail();
		ledger.finishPreview(r, "reserved");
		ledger.settleReservation(r, "armed");
		await writeFile(join(f.repo, "api"), "v1");
		ledger.finish(r, "uncertain", "Interrupted after first file");
		await peer.selectBranch(f.ctx);
		assert.match(await peer.work("change"), /uncertain.*p:/);
		const inspect = await f.run(`reconcile ${id}`, peer);
		assert.match(inspect, /mixed/);
		assert.match(inspect, /after · "api"/);
		assert.match(inspect, /before · "bin"/);
		assert.match(await f.run(`apply ${id}`, peer, async () => assert.fail("replayed write")), /uncertain/);
		await assert.rejects(f.manager.apply(job, { paths: ["old"] }), /uncertain/);
		const accept = `reconcile ${id} --accept-current`;
		assert.match(await f.run(accept, peer, async () => false), /remains uncertain/);
		await assert.rejects(
			f.run(accept, peer, async () => {
				await writeFile(join(f.repo, "api"), "external");
				return true;
			}),
			/changed/,
		);
		assert.match(await f.run(`reconcile ${id}`, peer), /other · "api"/);
		assert.match(await f.run(accept, peer), /acknowledged/);
		assert.match(await f.run(`apply ${id}`, f.manager, async () => assert.fail("retried")), /remains unconfirmed/);
		assert.equal(await readFile(join(f.repo, "api"), "utf8"), "external");
		assert.equal(await readFile(join(f.repo, "old"), "utf8"), "delete this");
		await assert.rejects(lstat(join(f.repo, "bin")), { code: "ENOENT" });
	} finally {
		await peer.shutdown();
		await f.cleanup();
	}
}, 25000);

test("colocated jj worktrees support revision save, diff, export, and compose including jj commit", async () => {
	const jj = (cwd: string, ...args: string[]) => execFileSync("jj", args, { cwd, encoding: "utf8" }).trim();
	const f = await fixture(
		async (launch, signal, update) => {
			const root = launch.agent.cwd;
			if (launch.task === "ordinary") {
				await writeFile(join(root, "api"), "ordinary-v1");
				await writeFile(join(root, "bin"), new Uint8Array([255, 0, 1]), { mode: 0o755 });
				await rm(join(root, "old"), { force: true });
			} else if (launch.task === "committed") {
				await writeFile(join(root, "other"), "step-1");
				jj(root, "commit", "-m", "step 1");
				await writeFile(join(root, "other"), "step-2");
				await writeFile(join(root, "extra"), "after-commit");
			}
			return writeSession(launch, signal, update);
		},
		2,
		{},
		{},
		true,
	);
	const repo = join(f.cwd, "jj-project");
	const watch = new BranchWatch();
	const run = (args: string) => {
		const ctx: ExtensionContext = {
			...f.ctx,
			mode: "tui",
			ui: { ...f.ctx.ui, confirm: async () => true },
		};
		return workCommand("revision", args, ctx, f.pi, f.manager, f.cwd, watch);
	};
	try {
		await mkdir(repo);
		f.ctx.cwd = repo;
		f.config.worktree = { backend: "jj" };
		git(repo, "init", "-q");
		git(repo, "config", "user.name", "Revision test");
		git(repo, "config", "user.email", "fixture@example.invalid");
		git(repo, "config", "core.autocrlf", "false");
		await writeFile(join(repo, "api"), "HEAD");
		await writeFile(join(repo, "other"), "HEAD-other");
		await writeFile(join(repo, "old"), "delete this");
		await writeFile(join(repo, ".gitignore"), ".env\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-qm", "initial");
		jj(repo, "git", "init", "--colocate");
		jj(repo, "config", "set", "--repo", "user.name", "Revision test");
		jj(repo, "config", "set", "--repo", "user.email", "fixture@example.invalid");
		await writeFile(join(repo, "api"), "unstaged");
		await writeFile(join(repo, "other"), "base-other");
		await writeFile(join(repo, "note"), "keep me");
		await writeFile(join(repo, ".env"), "excluded");

		const batch = await f.manager.dispatch(
			[
				{ name: "left", workId: "jj-work", task: "ordinary", workspace: "worktree" },
				{ name: "right", workId: "jj-work", task: "committed", workspace: "worktree" },
			],
			false,
			f.ctx,
		);
		assert.equal(batch.tasks[0].status, "completed", batch.tasks[0].error ?? "left");
		assert.equal(batch.tasks[1].status, "completed", batch.tasks[1].error ?? "right");

		const leftJob = f.manager.lookup("left");
		const rightJob = f.manager.lookup("right");
		assert.equal(leftJob.entry.details?.worktree?.backend, "jj");
		assert.equal(rightJob.entry.details?.worktree?.backend, "jj");

		const completions = buildHeraldCompletions("revision save ", {
			mode: "auto",
			config: { profiles: {} },
			jobs: [
				{ id: leftJob.id, ready: true, entry: leftJob.entry, resumable: true },
				{ id: rightJob.id, ready: true, entry: rightJob.entry, resumable: true },
			],
			models: [],
		});
		assert.deepEqual(completions?.map((item) => item.label).sort(), ["left", "right"]);

		const pairGroup = projectWork([leftJob.entry, rightJob.entry])[0];
		assert.equal(pairGroup.state, "worktree ready");
		assert.match(pairGroup.next, /revision compose/i);

		const leftRef = refOf(await run("save left"));
		const rightRef = refOf(await run("save right"));
		assert.notEqual(leftRef, rightRef);

		const leftDiff = await run(`diff ${leftRef}`);
		assert.match(leftDiff, /-unstaged/);
		assert.match(leftDiff, /\+ordinary-v1/);
		assert.doesNotMatch(leftDiff, /keep me|excluded|-HEAD/);

		const rightDiff = await run(`diff ${rightRef}`);
		assert.match(rightDiff, /-base-other/);
		assert.match(rightDiff, /\+step-2/);
		assert.match(rightDiff, /\+after-commit/);

		const leftBase = (await run(`export ${leftRef} base`)).split("\n").at(-1)!;
		const leftResult = (await run(`export ${leftRef}`)).split("\n").at(-1)!;
		const rightBase = (await run(`export ${rightRef} base`)).split("\n").at(-1)!;
		const rightResult = (await run(`export ${rightRef}`)).split("\n").at(-1)!;

		assert.equal(await readFile(join(leftBase, "api"), "utf8"), "unstaged");
		assert.equal(await readFile(join(leftBase, "other"), "utf8"), "base-other");
		assert.equal(await readFile(join(leftBase, "old"), "utf8"), "delete this");
		assert.equal(await readFile(join(leftBase, "note"), "utf8"), "keep me");
		assert.equal(await readFile(join(rightBase, "other"), "utf8"), "base-other");
		assert.equal(await readFile(join(leftResult, "api"), "utf8"), "ordinary-v1");
		assert.deepEqual([...(await readFile(join(leftResult, "bin")))], [255, 0, 1]);
		assert.ok((await lstat(join(leftResult, "bin"))).mode & 0o100);
		assert.equal(await readFile(join(rightResult, "other"), "utf8"), "step-2");
		assert.equal(await readFile(join(rightResult, "extra"), "utf8"), "after-commit");

		const composedRef = refOf(await run(`compose ${leftRef} ${rightRef}`));
		const composedBase = (await run(`export ${composedRef} base`)).split("\n").at(-1)!;
		const composedResult = (await run(`export ${composedRef}`)).split("\n").at(-1)!;
		assert.equal(await readFile(join(composedBase, "api"), "utf8"), "unstaged");
		assert.equal(await readFile(join(composedBase, "other"), "utf8"), "base-other");
		assert.equal(await readFile(join(composedBase, "old"), "utf8"), "delete this");
		assert.equal(await readFile(join(composedResult, "api"), "utf8"), "ordinary-v1");
		assert.equal(await readFile(join(composedResult, "other"), "utf8"), "step-2");
		assert.equal(await readFile(join(composedResult, "extra"), "utf8"), "after-commit");
		assert.equal(await readFile(join(composedResult, "note"), "utf8"), "keep me");
		assert.deepEqual([...(await readFile(join(composedResult, "bin")))], [255, 0, 1]);
		assert.ok((await lstat(join(composedResult, "bin"))).mode & 0o100);
		assert.deepEqual((await readdir(composedResult)).sort(), [".gitignore", "api", "bin", "extra", "note", "other"]);
	} finally {
		await f.cleanup();
	}
}, 30000);

test("multi-reviewer panels do not mask an inconclusive, failed, or non-independent review behind a later pass", () => {
	const makeRun = (id: string, overrides: Partial<RunDetails> = {}): BatchEntry => ({
		workId: "panel",
		task: "task",
		status: "completed",
		name: id,
		runId: id,
		agentId: id,
		details: {
			task: "task",
			status: "completed",
			runId: id,
			cwd: "/repo",
			socket: "",
			attachCommand: "",
			provider: "",
			model: "",
			thinking: "",
			outcome: "done",
			...overrides,
		},
	});
	const writer: BatchEntry = {
		...makeRun("writer", {
			postEditCheck: {
				edited: true,
				verified: true,
				revision: "r1",
				results: [{ command: "test", exitCode: 0, revision: "r1" }],
			},
		}),
		checks: ["test"],
	};
	const makeReview = (
		id: string,
		verdict: Review["verdict"],
		reviewRevision = "r1",
		entryOverrides: Partial<BatchEntry> = {},
	): BatchEntry => ({
		...makeRun(id, {
			reviewRevision,
			handback: { outcome: "done", summary: "review", review: { verdict, reviewedRevision: reviewRevision } },
		}),
		purpose: "review",
		scope: { access: "read" },
		...entryOverrides,
	});

	const inconclusive = makeReview("rev-1", "inconclusive");
	const passLater = makeReview("rev-2", "pass");
	const maskedInconclusive = projectWork([writer, inconclusive, passLater])[0];
	assert.equal(maskedInconclusive.state, "review inconclusive");
	assert.equal(maskedInconclusive.focus, inconclusive);

	const failed = makeReview("rev-fail", "pass", "r1", { status: "failed" });
	const maskedFailure = projectWork([writer, failed, passLater])[0];
	assert.equal(maskedFailure.state, "failed");
	assert.equal(maskedFailure.focus, failed);

	const stale = makeReview("rev-stale", "pass", "old");
	assert.equal(projectWork([writer, stale, passLater])[0].state, "needs review");

	const selfReview = makeReview("rev-self", "pass", "r1", { agentId: "writer" });
	assert.equal(projectWork([writer, selfReview, passLater])[0].state, "needs review");

	const passFirst = makeReview("rev-1-pass", "pass");
	const unanimous = projectWork([writer, passFirst, passLater])[0];
	assert.equal(unanimous.state, "review passed");
	assert.equal(unanimous.focus, passLater);

	const quotaFailedEarlier: BatchEntry = {
		...makeReview("rev-quota", "inconclusive", "r1", { status: "failed", failureKind: "quota" }),
		details: { ...makeRun("rev-quota", { status: "failed", failureKind: "quota", finishedAt: 100 }).details! },
	};
	const sequentialRetryPass: BatchEntry = {
		...passLater,
		details: { ...passLater.details!, startedAt: 105, finishedAt: 200 },
	};
	const retried = projectWork([writer, quotaFailedEarlier, sequentialRetryPass])[0];
	assert.equal(retried.state, "review passed");
	assert.equal(retried.focus, sequentialRetryPass);
});

test("target-overlap scoping keeps disjoint blocking reviews visible and refuses to certify unreviewed disjoint writers", () => {
	const makeRun = (id: string, overrides: Partial<RunDetails> = {}): BatchEntry => ({
		workId: "scoped-work",
		task: "task",
		status: "completed",
		name: id,
		runId: id,
		agentId: id,
		details: {
			task: "task",
			status: "completed",
			runId: id,
			cwd: "/repo",
			socket: "",
			attachCommand: "",
			provider: "",
			model: "",
			thinking: "",
			outcome: "done",
			...overrides,
		},
	});
	const makeWriter = (
		id: string,
		paths?: string[],
		timing: { startedAt?: number; finishedAt?: number } = {},
	): BatchEntry => ({
		...makeRun(id, {
			...timing,
			postEditCheck: {
				edited: true,
				verified: true,
				revision: "r1",
				results: [{ command: "test", exitCode: 0, revision: "r1" }],
			},
		}),
		checks: ["test"],
		...(paths ? { scope: { access: "write" as const, paths } } : {}),
	});
	const makeReview = (
		id: string,
		verdict: Review["verdict"],
		paths?: string[],
		timing: { startedAt?: number; finishedAt?: number } = {},
	): BatchEntry => ({
		...makeRun(id, {
			...timing,
			reviewRevision: "r1",
			handback: {
				outcome: "done",
				summary: "review",
				review: {
					verdict,
					reviewedRevision: "r1",
					...(verdict === "changes-requested"
						? { findings: [{ blocking: true, description: "broken invariant" }] }
						: {}),
				},
			},
		}),
		purpose: "review",
		scope: paths ? { access: "read", paths } : { access: "read" },
	});

	const writerA = makeWriter("writer-a", ["pkg-a"], { startedAt: 10, finishedAt: 20 });
	const blockA = makeReview("rev-a-block", "changes-requested", ["pkg-a"], { startedAt: 25, finishedAt: 30 });
	const writerB = makeWriter("writer-b", ["pkg-b"], { startedAt: 35, finishedAt: 40 });
	const keptBlocking = projectWork([writerA, blockA, writerB])[0];
	assert.equal(keptBlocking.state, "changes requested");
	assert.equal(keptBlocking.focus, blockA);

	const passA = makeReview("rev-a-pass", "pass", ["pkg-a"], { startedAt: 25, finishedAt: 30 });
	const unreviewedB = projectWork([writerA, passA, writerB])[0];
	assert.equal(unreviewedB.state, "needs review");

	const passB = makeReview("rev-b-pass", "pass", ["pkg-b"], { startedAt: 45, finishedAt: 50 });
	const bothReviewed = projectWork([writerA, passA, writerB, passB])[0];
	assert.equal(bothReviewed.state, "review passed");

	const unscopedBlock = makeReview("rev-all-block", "changes-requested", undefined, { startedAt: 25, finishedAt: 30 });
	const retiredByOverlappingWrite = projectWork([writerA, unscopedBlock, writerB])[0];
	assert.equal(retiredByOverlappingWrite.state, "needs review");
});
