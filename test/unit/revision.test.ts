import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HeraldManager } from "../../src/manager.ts";
import { BranchWatch, workCommand } from "../../src/operations.ts";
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
