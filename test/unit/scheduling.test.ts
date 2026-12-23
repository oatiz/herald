import { test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { UnconfirmedExit } from "../../src/types.ts";
import { blocked, details, fixture, gate, writeSession } from "../fixtures/manager.ts";

test("different profile names can share a resource without reserving all slots", async () => {
	const busy = blocked();
	const unrelated = gate();
	const seen: string[] = [];
	const f = await fixture(
		async (launch, signal, update) => {
			seen.push(launch.task);
			if (launch.task === "one") return busy.run(launch, signal, update);
			if (launch.task === "parallel") unrelated.release();
			return details(launch);
		},
		3,
		{
			check: { description: "Check files", exclusiveGroup: "files" },
			format: { description: "Format files", exclusiveGroup: "files" },
			other: { description: "Use another resource", exclusiveGroup: "device" },
		},
	);
	try {
		const batch = f.manager.dispatch(
			[
				{ task: "one", profile: "check" },
				{ task: "two", profile: "format" },
				{ task: "parallel", profile: "other" },
			],
			false,
			f.ctx,
		);
		await Promise.all([busy.started, unrelated.entered]);
		assert.ok(!seen.includes("two"));
		busy.finish();
		assert.ok((await batch).tasks.every((t) => t.status === "completed"));
		assert.equal(seen.at(-1), "two");
	} finally {
		busy.finish();
		await f.cleanup();
	}
});

test("resumability is a profile property, not a reserved role name", async () => {
	const f = await fixture(writeSession, 2, {
		audit: { description: "Independent", allowResume: false },
		reviewer: { description: "Follow-up", allowResume: true },
	});
	try {
		const tasks = ["audit", "reviewer"].map((profile) => ({ name: profile, profile, task: "start" }));
		await f.manager.dispatch(tasks, false, f.ctx);
		const batch = await f.manager.dispatch(
			tasks.map(({ name }) => ({ resume: name, task: "continue" })),
			false,
			f.ctx,
		);
		assert.match(batch.tasks[0]!.error!, /does not allow resume/);
		assert.equal(batch.tasks[0]!.failureKind, "rejected");
		assert.deepEqual(batch.tasks[0]!.rejection, { code: "resume-disabled", profile: "audit" });
		assert.equal(batch.tasks[0]!.profile, "audit");
		assert.equal(batch.tasks[0]!.agentId, undefined);
		assert.equal(batch.tasks[1]!.status, "completed");
	} finally {
		await f.cleanup();
	}
});

test("an uncertain exit keeps the resource group blocked until confirmed, not the other groups", async () => {
	const seen: string[] = [];
	const f = await fixture(
		async (launch) => {
			seen.push(launch.task);
			if (launch.task === "lost") {
				// An explicit loss must block reuse even without launch records.
				throw new UnconfirmedExit("Unable to confirm worker exit.");
			}
			return details(launch);
		},
		2,
		{
			lab: { description: "Test device", exclusiveGroup: "device" },
		},
	);
	try {
		const batch = await f.manager.dispatch(
			[
				{ task: "lost", name: "lost", profile: "lab" },
				{ task: "blocked", profile: "lab" },
				{ task: "other", profile: "operator" },
			],
			false,
			f.ctx,
		);
		assert.deepEqual(
			batch.tasks.map((t) => t.status),
			["failed", "failed", "completed"],
		);
		assert.match(batch.tasks[1]!.error!, /Exclusive group "device" may still be in use/);
		assert.ok(!seen.includes("blocked"));
		await writeFile(path.join(f.manager.lookup("lost").dir, "exit-code"), "0");
		const next = await f.manager.dispatch([{ task: "retry", profile: "lab" }], false, f.ctx);
		assert.equal(next.tasks[0]!.status, "completed");
	} finally {
		await f.cleanup();
	}
});

test("resumes pick up updated profile resource groups from the loaded configuration", async () => {
	const f = await fixture(writeSession, 2, { test: { description: "Experiment", exclusiveGroup: "lab" } });
	try {
		await f.manager.dispatch([{ task: "first", name: "first", profile: "test" }], false, f.ctx);
		await writeFile(
			f.configPath,
			JSON.stringify({ profiles: { test: { description: "Experiment", exclusiveGroup: "bench" } } }),
		);
		const result = await f.manager.dispatch([{ task: "again", resume: "first" }], false, f.ctx);
		assert.equal(result.tasks[0]!.status, "completed");
	} finally {
		await f.cleanup();
	}
});

test("restored uncertain exits retain their original paths and exclusive group until exit proof", async () => {
	const launched: string[] = [];
	const f = await fixture(
		async (launch) => {
			launched.push(launch.task);
			if (launch.task === "lost") throw new UnconfirmedExit("unknown terminal state");
			return details(launch);
		},
		2,
		{
			old: { description: "Original owner", exclusiveGroup: "device" },
			another: { description: "New user", exclusiveGroup: "device" },
		},
	);
	const scope = { access: "write" as const, paths: ["src"] };
	try {
		const anchor = f.session.appendCustomEntry("before-lost", {});
		await f.manager.dispatch([{ task: "lost", name: "lost", scope, profile: "old" }], false, f.ctx);
		const lost = f.manager.lookup("lost");
		const original = f.session.getLeafId()!;
		f.session.branch(anchor);
		await f.manager.shutdown();
		const restored = f.open();
		try {
			restored.reloadConfig({ ...f.config, profiles: { another: f.config.profiles.another! } });
			await restored.selectBranch(f.ctx);
			assert.deepEqual(restored.jobs(), []);
			const hidden = await restored.dispatch([{ task: "hidden conflict", scope }], false, f.ctx);
			assert.equal(hidden.tasks[0]?.status, "failed");
			f.session.branch(original);
			await restored.selectBranch(f.ctx);
			const result = await restored.dispatch(
				[
					{ task: "overlap", scope: { access: "read", paths: ["src/file"] } },
					{ task: "shared device", profile: "another" },
					{ task: "other", scope: { access: "write", paths: ["docs"] } },
				],
				false,
				f.ctx,
			);
			assert.deepEqual(
				result.tasks.map((entry) => entry.status),
				["failed", "failed", "completed"],
			);
			assert.deepEqual(launched, ["lost", "other"]);
			await writeFile(path.join(lost.dir, "exit-code"), "0");
			const retry = await restored.dispatch([{ task: "retry", scope, profile: "another" }], false, f.ctx);
			assert.equal(retry.tasks[0]?.status, "completed");
		} finally {
			await restored.shutdown();
		}
	} finally {
		await f.cleanup();
	}
});

test("a dead parent is not proof that its hidden worker exited, even before branch selection", async () => {
	const f = await fixture(writeSession);
	try {
		const anchor = f.session.appendCustomEntry("anchor", {});
		const scope = { access: "write" as const, paths: ["src"] };
		await f.manager.dispatch([{ name: "old", task: "edit", scope }], false, f.ctx);
		const { id, dir, entry } = f.manager.lookup("old");
		await f.manager.shutdown();
		f.session.branch(anchor);
		const owner = spawnSync(process.execPath, ["-e", ""]).pid;
		const session = path.join(f.cwd, f.session.getSessionId(), "agents", entry.agentId!, "session");
		await writeFile(path.join(session, ".running"), JSON.stringify({ runId: id, owner }));
		await writeFile(path.join(dir, "state.json"), JSON.stringify({ ...entry, status: "running", details: undefined }));
		await writeFile(path.join(dir, "hc-launch.json"), "{}");
		await writeFile(path.join(dir, "worker.pid"), String(process.pid));
		for (const exited of [false, true]) {
			if (exited) await writeFile(path.join(dir, "exit-code"), "0");
			const next = f.open();
			try {
				const result = await next.dispatch([{ task: "same path", scope }], false, f.ctx);
				assert.equal(result.tasks[0]?.status, exited ? "completed" : "failed");
				if (!exited) assert.match(result.tasks[0]?.error ?? "", /scope may still be in use/i);
			} finally {
				await next.shutdown();
			}
		}
	} finally {
		await f.cleanup();
	}
});
