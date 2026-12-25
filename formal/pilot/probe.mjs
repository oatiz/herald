// Run with Bun from the repository root. Instrument temporary copies only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const base = import.meta.dir;
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "herald-pilot-")));
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const read = (p) => readFileSync(p, "utf8");
function run(cmd, args, code = 0, cwd = tmp) {
	const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
	assert.equal(r.status, code, `${cmd} ${args}: ${r.stdout} ${r.stderr}`);
	return r.stdout;
}
function sweep(name, n, files, broken) {
	const cfg = read(join(base, `${name}.cfg`))
		.replace(/N = \d+/, `N = ${n}`)
		.replace("Files = 2", `Files = ${files}`)
		.replace("TRUE", broken ? "FALSE" : "TRUE");
	writeFileSync(join(tmp, "probe.cfg"), cfg);
	const times = [];
	let result;
	for (let k = 0; k < 5; k++) {
		const start = performance.now();
		result = JSON.parse(
			run("everystate", ["-json", "-config", "probe.cfg", join(base, `${name}.tla`)], broken ? 12 : 0),
		);
		times.push(performance.now() - start);
	}
	console.log(
		name,
		n,
		files,
		result.status,
		result.distinct,
		`${times.sort((a, b) => a - b)[2].toFixed(2)}ms`,
		result.trace?.map((t) => t.action).join(" ") ?? "",
	);
}
function patch(s, anchor, replacement) {
	assert.equal(s.split(anchor).length, 2, anchor);
	return s.replace(anchor, () => replacement);
}
function instrument(mode) {
	let src = run("git", ["show", "43d8a41:src/deliver.ts"], 0, process.cwd());
	if (mode === "hooks") return src;
	const sink = mode === "observer" ? "options.observe" : "pilotSink";
	if (mode === "observer") {
		for (const t of ["ExecuteDeliveryOptions", "ReconcileDeliveryOptions"]) {
			const a = `export interface ${t} {`;
			src = patch(src, a, `${a}\n observe?: (event:string, phase?:string)=>void;`);
		}
	} else src += `\nconst pilotSink = process.env.HERALD_PILOT === '1' ? globalThis.__pilot : undefined;\n`;
	for (const [anchor, event] of [
		["journal.arm(storedPayload);", '"Arm", journal.get(plan.opId)?.phase'],
		["await applyFileUpdate(update);", '"Write"'],
		[
			'journal.transition(plan.opId, ["armed"], "applied", `Applied ${plan.updates.length} file(s).`);',
			'"Finish", journal.get(plan.opId)?.phase',
		],
		["const op = journal.get(opId);", '"Scan", op?.phase'],
		["return { op: updated, observed, reconciled: true };", '"Accept", updated.phase'],
		["return { op: updated, observed, reconciled: false };", '"Inspect", updated.phase'],
	]) {
		const call = `${sink}?.(${event});`;
		src = patch(src, anchor, anchor.startsWith("return") ? `${call}\n${anchor}` : `${anchor}\n${call}`);
	}
	return src;
}
async function races(dir, sessionDir, snapId) {
	// Pause both stage calls after the actual read. No fake storage or service methods.
	const service = join(dir, "src/space-service.ts");
	const anchor = "const record: StagedGroupRecord = {";
	const both = Promise.withResolvers();
	let reads = 0;
	globalThis.__afterRead = () => {
		if (++reads === 2) both.resolve();
		return both.promise;
	};
	writeFileSync(service, patch(read(service), anchor, `await globalThis.__afterRead();\n${anchor}`));
	const { SpaceService } = await import(service);
	const space = new SpaceService({ sessionDir });
	const records = await Promise.all(
		["one", "two"].map((groupId) => space.stage({ target: snapId, entries: [], groupId })),
	);
	const groups = await space.readStagedGroups();
	console.log("stage returned", records.length, "persisted", Object.keys(groups).length);
	assert.equal(Object.keys(groups).length, 1);
	// Two stale observations, then let the first reaper enter before the second unlinks.
	const file = join(dir, "src/artifacts.ts");
	const stale = "if (!alive) {";
	writeFileSync(
		file,
		patch(read(file), stale, `${stale} await globalThis.__stale();`) + "\nexport {withPublishTargetLock};\n",
	);
	const { withPublishTargetLock } = await import(file);
	const target = join(dir, "out"),
		lock = `${target}.herald-publish.lock`;
	const pid = run("bun", ["-e", "console.log(process.pid)"]).trim();
	writeFileSync(lock, `${pid}:0\n`);
	utimesSync(lock, 1, 1);
	const seen = Promise.withResolvers(),
		entered = Promise.withResolvers(),
		release = Promise.withResolvers();
	let n = 0,
		inside = 0,
		peak = 0;
	globalThis.__stale = () => {
		if (++n === 1) return seen.promise;
		seen.resolve();
		return entered.promise;
	};
	const publish = () =>
		withPublishTargetLock(target, async () => {
			peak = Math.max(peak, ++inside);
			if (inside === 1) {
				entered.resolve();
				await release.promise;
			} else release.resolve();
			inside--;
		});
	await Promise.all([publish(), publish()]);
	assert.equal(peak, 2);
	console.log("publish simultaneous owners", peak);
}
async function exercise(mode) {
	const dir = join(tmp, mode);
	mkdirSync(dir);
	for (const path of ["src", "index.ts", "scripts/check-boundaries.ts"])
		cpSync(path, join(dir, path), { recursive: true });
	symlinkSync(resolve("node_modules"), join(dir, "node_modules"), "dir");
	writeFileSync(join(dir, "src/deliver.ts"), instrument(mode));
	for (const file of ["artifacts.ts", "space-service.ts"]) {
		writeFileSync(join(dir, "src", file), run("git", ["show", `43d8a41:src/${file}`], 0, process.cwd()));
	}
	console.log(mode, run("bun", ["run", "scripts/check-boundaries.ts"], 0, dir).trim());
	let emit;
	if (mode === "env") {
		process.env.HERALD_PILOT = "1";
		globalThis.__pilot = (...args) => emit(...args);
	}
	const { executeDelivery, reconcileDelivery, listDeliveryOperations } = await import(join(dir, "src/deliver.ts"));
	const { captureSnapFromDirectory } = await import(join(dir, "src/snap-store.ts"));
	const repo = join(dir, "repo"),
		wt = join(dir, "wt"),
		sessionDir = join(dir, "session");
	mkdirSync(repo);
	const git = (...a) => run("git", a, 0, repo);
	git("init", "-q");
	for (const file of ["a", "b"]) writeFileSync(join(repo, file), "old");
	git("add", ".");
	git(
		"-c",
		"user.name=Pilot",
		"-c",
		"user.email=pilot@example.invalid",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-qm",
		"init",
	);
	git("worktree", "add", "--detach", wt, "HEAD");
	for (const file of ["a", "b"]) writeFileSync(join(wt, file), "new");
	const { snapId } = await captureSnapFromDirectory({
		sessionDir,
		parentSessionId: "s",
		originRoot: repo,
		workingDir: wt,
		runId: "r",
		agentId: "a",
	});
	if (mode === "hooks") await races(dir, sessionDir, snapId);
	for (const scenario of ["ok", "crash", "race"]) {
		const ledgerDir = join(dir, scenario),
			trace = join(tmp, `${mode}-${scenario}.jsonl`);
		const count = () => ["a", "b"].filter((f) => read(join(repo, f)) === "new").length;
		emit = (action, phase) => {
			const state = { writes: [count(), 0] };
			if (phase) state.phase = [phase, "ready"];
			appendFileSync(trace, `${JSON.stringify({ action, params: [1], state })}\n`);
		};
		const opts = { ledgerDir, ...(mode === "observer" ? { observe: emit } : {}) };
		let id;
		const recover = async (acceptCurrent) => {
			const r = await reconcileDelivery(id, { ...opts, acceptCurrent });
			if (mode === "hooks") emit(acceptCurrent ? "Accept" : "Inspect", r.op.phase);
			if (scenario === "race")
				assert.deepEqual(
					r.observed.map((o) => o.state),
					["before", "before"],
				);
		};
		const delivery = executeDelivery({
			...opts,
			sessionDir,
			snapId,
			confirm: async () => true,
			onArmed: async (op) => {
				id = op;
				if (mode === "hooks") emit("Arm", (await listDeliveryOperations({ ledgerDir }))[0].phase);
				if (scenario === "crash") throw new Error("injected");
				if (scenario === "race") await recover(true);
			},
		});
		if (scenario === "ok") {
			const result = await delivery;
			if (mode === "hooks") emit("Finish", result.phase);
			assert.equal(count(), 2);
		} else if (scenario === "crash") {
			await assert.rejects(delivery, /injected/);
			emit("Crash", (await listDeliveryOperations({ ledgerDir }))[0].phase);
			await recover(false);
			await recover(true);
		} else {
			await assert.rejects(delivery, /from reconciled to applied/);
			assert.equal(count(), 2);
			assert.equal((await listDeliveryOperations({ ledgerDir }))[0].phase, "reconciled");
		}
		if (out) cpSync(trace, join(out, `${mode}-${scenario}.jsonl`));
		const hidden = mode === "hooks" ? (scenario === "ok" ? 2 : 1) : 0;
		const conform = (h, code) =>
			run("everystate", ["conform", "-hidden", String(h), "-trace", trace, join(base, "Delivery.tla")], code);
		if (hidden && scenario !== "race") conform(hidden - 1, 20);
		conform(hidden, scenario === "race" ? 20 : 0);
		if (mode === "hooks" && scenario === "race") conform(2, 0); // Inferred Crash + Scan hides the race.
		if (mode === "observer" && scenario === "ok") {
			const events = read(trace)
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			assert.deepEqual(
				events.map((e) => e.action),
				["Arm", "Write", "Write", "Finish"],
			);
			events.splice(1, 1);
			writeFileSync(trace, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
			conform(0, 20);
			console.log("missing first Write: exit 20");
		}
		console.log(mode, scenario, "hidden", hidden, "exit", scenario === "race" ? 20 : 0);
		git("restore", ".");
	}
}
try {
	for (const [name, min] of [
		["Delivery", 2],
		["Publish", 3],
		["Stage", 2],
	]) {
		for (const n of [1, 2, 3, 4]) sweep(name, n, 2, false);
		sweep(name, min, 2, true);
	}
	for (const files of [1, 3, 5]) sweep("Delivery", 2, files, false);
	for (const mode of ["observer", "env", "hooks"]) await exercise(mode);
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
