// Local, offline conformance suite. Never write to the user's repository or ledger.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { publishStagedOutputs } from "../src/artifacts.ts";
import { DeliveryJournal, executeDelivery, reconcileDelivery } from "../src/deliver.ts";
import { captureSnapFromDirectory } from "../src/snap-store.ts";

const spec = (name) => join(import.meta.dir, `${name}.tla`);
const read = (p) => readFileSync(p, "utf8");
const lines = (p) =>
	read(p)
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
function command(cmd, args, expected = 0, cwd = import.meta.dir) {
	const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 30000 });
	assert.equal(r.status, expected, `${cmd} ${args.join(" ")}: ${r.error ?? r.signal ?? ""} ${r.stdout} ${r.stderr}`);
	return r.stdout;
}
function checkModel(name, flag, root) {
	const cfg = read(join(import.meta.dir, `${name}.cfg`));
	const result = JSON.parse(command("everystate", ["-json", spec(name)]));
	assert.equal(result.status, "ok");
	assert.ok(result.distinct > 1);
	const mutation = join(root, `${name}-mutant.cfg`);
	writeFileSync(mutation, cfg.replace(`${flag} = TRUE`, `${flag} = FALSE`));
	const bad = JSON.parse(command("everystate", ["-json", "-config", mutation, spec(name)], 12));
	assert.equal(bad.name, "Exclusive");
	console.log(
		name,
		"exit 0, states",
		result.distinct,
		"mutant exit 12:",
		bad.trace
			.slice(1)
			.map((t) => t.action)
			.join(" "),
	);
}
function verify(name, path, expected, remove) {
	const events = lines(path);
	assert.deepEqual(
		events.map((e) => e.action),
		expected.split(" "),
	);
	const conform = (file, code) => command("everystate", ["conform", "-trace", file, spec(name)], code);
	conform(path, 0);
	if (remove) {
		const idx = events.findIndex((e) => e.action === remove);
		assert.ok(idx >= 0);
		events.splice(idx, 1);
		const bad = `${path}.mutant`;
		writeFileSync(bad, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
		conform(bad, 20);
	}
	console.log(path.split("/").at(-1), "exit 0", remove ? `(missing ${remove}: exit 20)` : "");
}
function child(ctx, kill = false) {
	const args = [import.meta.path, "--child", JSON.stringify(ctx)];
	if (!kill) return command(process.execPath, args);
	const result = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 30000 });
	assert.equal(result.signal, "SIGKILL", `${result.error ?? ""} ${result.stderr}`);
}
function record(ctx, action, state) {
	appendFileSync(ctx.trace, `${JSON.stringify({ action, params: [ctx.actor], state })}\n`);
	if (ctx.stop === action) process.kill(process.pid, "SIGKILL");
}
function ledger(ctx) {
	const journal = new DeliveryJournal(ctx.ledgerDir);
	try {
		const rows = journal.list();
		assert.equal(rows.length, 1);
		return rows[0];
	} finally {
		journal.close();
	}
}
function deliveryStep(ctx, action) {
	const writes = ["a", "b"].filter((f) => read(join(ctx.repo, f)) === "new").length;
	record(ctx, action, { writes: [writes, 0], phase: [ledger(ctx).phase, "ready"] });
}
function deliver(ctx, onArmed) {
	return executeDelivery({
		sessionDir: ctx.sessionDir,
		ledgerDir: ctx.ledgerDir,
		snapId: ctx.snapId,
		confirm: async () => true,
		onArmed,
		observe: (step) => deliveryStep(ctx, step),
	});
}
async function deliveries(root, out) {
	const repo = join(root, "repo"),
		workingDir = join(root, "wt"),
		sessionDir = join(root, "session");
	mkdirSync(repo);
	const git = (...args) => command("git", ["-c", "core.hooksPath=/dev/null", ...args], 0, repo);
	git("init", "-q");
	for (const f of ["a", "b"]) writeFileSync(join(repo, f), "old");
	git("add", ".");
	git(
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.invalid",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-qm",
		"base",
	);
	git("worktree", "add", "--detach", workingDir, "HEAD");
	for (const f of ["a", "b"]) writeFileSync(join(workingDir, f), "new");
	const { snapId } = await captureSnapFromDirectory({
		originRoot: repo,
		workingDir,
		sessionDir,
		parentSessionId: "s",
		runId: "r",
		agentId: "a",
	});
	for (const scenario of ["live", "crash", "interrupt"]) {
		const trace = join(out, `delivery-${scenario}.jsonl`);
		const ctx = { trace, repo, sessionDir, snapId, ledgerDir: join(root, scenario), actor: 1 };
		const recover = (acceptCurrent) =>
			reconcileDelivery(ledger(ctx).opId, {
				ledgerDir: ctx.ledgerDir,
				acceptCurrent,
				observe: (a) => deliveryStep(ctx, a),
			});
		if (scenario === "live") {
			const res = await deliver(ctx, async () => {
				const view = await recover(false);
				assert.equal(view.op.phase, "armed");
				assert.equal(view.reconciled, false);
				await assert.rejects(recover(true), /may still be writing/);
				child({ ...ctx, kind: "inspect-live" });
				await assert.rejects(deliver({ ...ctx, actor: 2 }), /unresolved/);
				deliveryStep({ ...ctx, actor: 2 }, "Blocked");
			});
			assert.equal(res.phase, "applied");
			assert.equal(ledger(ctx).phase, "applied");
			verify("Delivery", trace, "Arm View Refuse View Refuse Blocked Write Write Verified Finish", "Verified");
		} else if (scenario === "crash") {
			child({ ...ctx, kind: "delivery", stop: "Write" }, true);
			deliveryStep(ctx, "Crash");
			assert.equal(ledger(ctx).phase, "armed");
			const inspect = await recover(false);
			assert.equal(inspect.op.phase, "uncertain");
			assert.deepEqual(inspect.observed.map((o) => o.state).sort(), ["after", "before"]);
			await assert.rejects(deliver({ ...ctx, actor: 2 }), /unresolved/);
			deliveryStep({ ...ctx, actor: 2 }, "Blocked");
			assert.equal((await recover(true)).op.phase, "reconciled");
			verify("Delivery", trace, "Arm Write Crash Scan Inspect Blocked Scan Accept", "Crash");
		} else {
			await assert.rejects(
				deliver(ctx, () => writeFileSync(join(repo, "b"), "drift")),
				/drift|changed|mismatch/i,
			);
			assert.equal(ledger(ctx).phase, "uncertain");
			assert.equal((await recover(true)).reconciled, true);
			verify("Delivery", trace, "Arm Write Interrupt Scan Accept");
		}
		git("restore", ".");
	}
}
function publishStep(ctx, action) {
	const state = {};
	if (!existsSync(ctx.lock)) state.lock = 0;
	else if (action === "Acquire" || action === "Publish") {
		assert.equal(Number(read(ctx.lock).split(":")[0]), process.pid);
		state.lock = ctx.actor;
	} else if (ctx.deadPid && Number(read(ctx.lock).split(":")[0]) === ctx.deadPid) state.lock = 1;
	if (action === "Guard" || action === "Stale" || action === "Reap" || action === "Unguard")
		state.guards = existsSync(`${ctx.lock}.reclaim`) ? [ctx.actor] : [];
	if (action === "Publish") {
		assert.equal(read(ctx.target), String(ctx.actor));
		state.published = [ctx.actor];
	}
	record(ctx, action, state);
}
async function publish(ctx) {
	const stagedDir = join(ctx.dir, `stage-${ctx.actor}`);
	mkdirSync(stagedDir, { recursive: true });
	writeFileSync(join(stagedDir, "out"), String(ctx.actor));
	let error;
	const result = await publishStagedOutputs({
		stagedDir,
		declaredOutputs: ["out"],
		workspaceRoot: ctx.dir,
		isProjectTrusted: true,
		runName: `worker-${ctx.actor}`,
		observe: (action) => {
			try {
				publishStep(ctx, action);
				if (ctx.ageLive && action === "Acquire") {
					utimesSync(ctx.lock, 1, 1);
					publishStep(ctx, "Age");
					child({ ...ctx, actor: 2, ageLive: false, kind: "busy" });
					assert.equal(Number(read(ctx.lock).split(":")[0]), process.pid);
				}
				if (ctx.contend && action === "Stale") child({ ...ctx, actor: 3, contend: false, kind: "busy" });
			} catch (e) {
				error = e;
			}
		},
	});
	if (error) throw error;
	if (ctx.kind === "busy") {
		assert.equal(result.published.length, 0);
		assert.match(result.quarantined[0].reason, /lock busy/);
	} else assert.equal(result.published.length, 1, JSON.stringify(result.quarantined));
}
async function publications(root, out) {
	for (const scenario of ["normal", "recover", "guard-crash", "young", "old-live", "unknown"]) {
		const dir = join(root, `publish-${scenario}`);
		mkdirSync(dir);
		const target = join(dir, "out"),
			lock = `${target}.herald-publish.lock`,
			trace = join(out, `publish-${scenario}.jsonl`);
		const ctx = { dir, target, lock, trace, actor: 1 };
		if (scenario === "old-live") {
			await publish({ ...ctx, ageLive: true });
			verify("Publish", trace, "Acquire Age Guard Unguard Busy Publish Release");
			continue;
		}
		if (scenario === "normal") {
			await publish(ctx);
			verify("Publish", trace, "Acquire Publish Release", "Acquire");
			continue;
		}
		child({ ...ctx, kind: "publish", stop: "Acquire" }, true);
		ctx.deadPid = Number(read(lock).split(":")[0]);
		publishStep(ctx, "Crash");
		if (scenario === "young") {
			await publish({ ...ctx, actor: 2, kind: "busy" });
			assert.ok(existsSync(lock));
			verify("Publish", trace, "Acquire Crash Guard Unguard Busy");
			continue;
		}
		if (scenario === "unknown") {
			writeFileSync(lock, `${ctx.deadPid}:partial`);
			publishStep(ctx, "Unknown");
			utimesSync(lock, 1, 1);
			publishStep(ctx, "Age");
			await publish({ ...ctx, actor: 2, kind: "busy" });
			assert.equal(read(lock), `${ctx.deadPid}:partial`);
			verify("Publish", trace, "Acquire Crash Unknown Age Guard Unguard Busy");
			continue;
		}
		utimesSync(lock, 1, 1);
		publishStep(ctx, "Age");
		if (scenario === "guard-crash") {
			child({ ...ctx, actor: 2, kind: "publish", stop: "Stale" }, true);
			publishStep({ ...ctx, actor: 2 }, "Crash");
			await publish({ ...ctx, actor: 3, kind: "busy" });
			assert.ok(existsSync(lock));
			assert.ok(existsSync(`${lock}.reclaim`));
			verify("Publish", trace, "Acquire Crash Age Guard Stale Crash Busy");
		} else {
			await publish({ ...ctx, actor: 2, contend: true });
			assert.ok(!existsSync(lock));
			assert.ok(!existsSync(`${lock}.reclaim`));
			verify("Publish", trace, "Acquire Crash Age Guard Stale Busy Reap Unguard Acquire Publish Release", "Stale");
		}
	}
}
if (process.argv[2] === "--child") {
	const ctx = JSON.parse(process.argv[3]);
	if (ctx.kind === "inspect-live") {
		const op = ledger(ctx);
		assert.notEqual(op.pid, process.pid);
		const recover = (acceptCurrent) =>
			reconcileDelivery(op.opId, { ledgerDir: ctx.ledgerDir, acceptCurrent, observe: (a) => deliveryStep(ctx, a) });
		assert.equal((await recover(false)).op.phase, "armed");
		await assert.rejects(recover(true), /may still be writing/);
	} else if (ctx.kind === "delivery") await deliver(ctx);
	else await publish(ctx);
} else {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "herald-check-")));
	const out = process.argv[2] ? resolve(process.argv[2]) : join(root, "traces");
	try {
		mkdirSync(out, { mode: 0o700 });
		checkModel("Delivery", "Fence", root);
		checkModel("Publish", "Serialize", root);
		await deliveries(root, out);
		await publications(root, out);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}
