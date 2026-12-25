import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { scopeBrief, validBatchDetails } from "../../src/protocol.ts";
import { UnconfirmedExit } from "../../src/types.ts";
import { blocked, details, fixture, writeSession } from "../fixtures/manager.ts";

const read = (file: string) => ({ access: "read" as const, paths: [file] });
const write = (file: string) => ({ access: "write" as const, paths: [file] });

test("a scoped writer reports a conflict before expanding the edit boundary", () => {
	assert.match(scopeBrief(write("src")), /outside.*scope-conflict/i);
	assert.match(scopeBrief(read("src")), /do not modify files/i);
	assert.equal(scopeBrief(), "");
});

test("hidden readers block writes across cwd aliases; cancelling a waiting writer frees later readers", async () => {
	const busy = blocked();
	const seen: string[] = [];
	const f = await fixture(async (launch, signal, update) => {
		seen.push(launch.task);
		if (launch.task === "hidden") return busy.run(launch, signal, update);
		return details(launch);
	}, 4);
	const { manager: m, ctx, cwd } = f;
	try {
		await mkdir(path.join(cwd, "src"));
		await symlink("src", path.join(cwd, "alias"));
		await m.dispatch([{ task: "hidden", cwd: "src", scope: read("future/a") }], true, ctx);
		await busy.started;
		f.session.resetLeaf();
		await m.selectBranch(ctx);
		await m.dispatch(
			[
				{ task: "writer", name: "writer", scope: write("alias/future") },
				{ task: "reader", name: "reader", scope: read("src/future/a") },
			],
			true,
			ctx,
		);
		await m.dispatch([{ task: "parallel", scope: write("src/future2") }], false, ctx);
		assert.deepEqual(seen, ["hidden", "parallel"]);
		await m.stop(m.lookup("writer"));
		await m.wait([m.lookup("reader")], "all");
		assert.deepEqual(seen, ["hidden", "parallel", "reader"]);
	} finally {
		busy.finish();
		await f.cleanup();
	}
});

test("a future directory becoming a symlink while queued cannot silently redirect work", async () => {
	const busy = blocked();
	const f = await fixture(async (launch, signal, update) =>
		launch.task === "first" ? busy.run(launch, signal, update) : details(launch),
	);
	const { manager: m, ctx } = f;
	try {
		await m.dispatch(
			[
				{ task: "first", scope: write(".") },
				{ task: "next", name: "next", scope: write("future/file") },
			],
			true,
			ctx,
		);
		await busy.started;
		await symlink(".", path.join(f.cwd, "future"));
		busy.finish();
		const next = m.lookup("next");
		await m.wait([next], "all");
		assert.match(next.entry.error ?? "", /scope changed/);
	} finally {
		busy.finish();
		await f.cleanup();
	}
});

test("scope validation covers future paths and restoration; resume inherits or replaces scope", async () => {
	const f = await fixture(writeSession);
	const { manager: m, ctx, cwd } = f;
	try {
		await symlink("..", path.join(cwd, "outside"));
		await symlink("../missing", path.join(cwd, "dangling"));
		const bad = await m.dispatch(
			["..", "/tmp", " ", "outside/new", "dangling/new", "config.json/new"].map((file) => ({
				task: "invalid",
				scope: write(file),
			})),
			false,
			ctx,
		);
		assert.ok(bad.tasks.every((t) => t.failureKind === "rejected"));
		const base = { task: "old", status: "completed" };
		assert.ok(validBatchDetails({ tasks: [base] }));
		for (const scope of [null, {}, write("../escape"), { access: "read", paths: [] }, { access: "bad" }])
			assert.ok(!validBatchDetails({ tasks: [{ ...base, scope }] }));
		await m.dispatch([{ task: "start", name: "a", scope: read("config.json") }], false, ctx);
		await m.dispatch([{ task: "start-write", name: "w", scope: write("config.json") }], false, ctx);
		const next = f.open();
		try {
			await next.selectBranch(ctx);
			const inheritedRead = await next.dispatch([{ task: "again", resume: "a" }], false, ctx);
			assert.equal(inheritedRead.tasks[0]?.status, "completed");
			assert.deepEqual(inheritedRead.tasks[0]?.scope, read("config.json"));
			const escalated = await next.dispatch([{ task: "escalate", resume: "a", scope: write("future") }], false, ctx);
			assert.equal(escalated.tasks[0]?.failureKind, "rejected");
			assert.match(escalated.tasks[0]?.error ?? "", /Authority "read" cannot use scope\.access: "write"/);
			for (const scope of [undefined, write("future")]) {
				const result = await next.dispatch([{ task: "again-write", resume: "w", scope }], false, ctx);
				assert.equal(result.tasks[0]?.status, "completed");
				assert.deepEqual(result.tasks[0]?.scope, scope ?? write("config.json"));
			}
		} finally {
			await next.shutdown();
		}
	} finally {
		await f.cleanup();
	}
});

test("unconfirmed scoped exit blocks overlap until exit evidence", async () => {
	const f = await fixture(async (launch) => {
		if (launch.task === "lost") {
			await writeFile(path.join(launch.runDir, "worker.pid"), String(process.pid));
			throw new UnconfirmedExit("lost");
		}
		return details(launch);
	});
	const { manager: m, ctx } = f;
	try {
		const result = await m.dispatch(
			[
				{ task: "lost", name: "lost", scope: { access: "write" } },
				{ task: "blocked", scope: read("config.json") },
			],
			false,
			ctx,
		);
		assert.match(result.tasks[1]?.error ?? "", /scope/i);
		await writeFile(path.join(m.lookup("lost").dir, "exit-code"), "0");
		assert.equal(
			(await m.dispatch([{ task: "retry", scope: read("config.json") }], false, ctx)).tasks[0]?.status,
			"completed",
		);
	} finally {
		await f.cleanup();
	}
});
