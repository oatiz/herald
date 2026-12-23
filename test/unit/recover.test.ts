import { test } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { recoveryReport } from "../../src/recover.ts";
import { fixture, writeSession } from "../fixtures/manager.ts";

test("recovery reads only current project heads and never starts, signals or acknowledges work", async () => {
	const f = await fixture(writeSession);
	try {
		const batch = await f.manager.dispatch([{ name: "api", task: "PRIVATE TASK" }], false, f.ctx);
		const original = batch.tasks[0];
		const parent = f.session.getSessionId();
		async function create(id: string, cwd: string, name: string) {
			const runId = randomUUID(),
				agentId = randomUUID();
			const dir = join(f.cwd, id, "runs", runId);
			const agent = join(f.cwd, id, "agents", agentId);
			await mkdir(dir, { recursive: true });
			await mkdir(join(agent, "session"), { recursive: true });
			const identity = JSON.parse(
				await readFile(join(f.cwd, parent, "agents", original.agentId!, "agent.json"), "utf8"),
			);
			await writeFile(join(agent, "agent.json"), JSON.stringify({ ...identity, id: agentId, parentId: id, cwd, name }));
			await writeFile(join(agent, "session", "head.json"), JSON.stringify({ runId }));
			await writeFile(
				join(dir, "state.json"),
				JSON.stringify({ name, agentId, runId, task: "SENSITIVE", status: "failed", failureKind: "exit-unconfirmed" }),
			);
			return dir;
		}
		const other = randomUUID();
		const dir = await create(other, f.cwd, "interrupted");
		await create(randomUUID(), join(f.cwd, "other"), "unrelated");
		await create(parent, f.cwd, "hidden");
		await symlink(join(f.cwd, other), join(f.cwd, randomUUID()));
		const before = await readFile(join(dir, "state.json"));
		const text = await recoveryReport(f.cwd, f.ctx, f.manager);
		assert.ok(text.includes(other));
		assert.match(text, /interrupted.*exit unconfirmed/i);
		assert.doesNotMatch(text, /PRIVATE|SENSITIVE|unrelated|hidden/);
		assert.deepEqual(before, await readFile(join(dir, "state.json")));
		assert.equal(f.manager.jobs().length, 1);
		await writeFile(join(dir, "exit-code"), "-1");
		assert.match(await recoveryReport(f.cwd, f.ctx, f.manager), /interrupted.*exit unconfirmed/i);
		await writeFile(join(dir, "exit-proof.json"), '"finished"');
		assert.match(await recoveryReport(f.cwd, f.ctx, f.manager), /interrupted.*exit recorded/i);
		const oldest = "00000000-0000-7000-8000-000000000000";
		const newest = "ffffffff-ffff-7fff-8fff-ffffffffffff";
		await create(newest, f.cwd, "newest");
		for (let n = 1; n <= 256; n++) await mkdir(join(f.cwd, `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`));
		await create(oldest, f.cwd, "oldest");
		const bounded = await recoveryReport(f.cwd, f.ctx, f.manager);
		assert.ok(bounded.includes(newest));
		assert.ok(!bounded.includes(oldest));
		assert.match(bounded, /Scan limit reached/);
	} finally {
		await f.cleanup();
	}
});

test("an aliased agent directory still reports current exit evidence", async () => {
	const f = await fixture(writeSession);
	try {
		await f.manager.dispatch([{ name: "api", task: "test" }], false, f.ctx);
		const job = f.manager.lookup("api");
		job.entry.status = "failed";
		await writeFile(join(job.dir, "exit-code"), "1");
		const alias = join(f.cwd, "alias");
		await symlink(f.cwd, alias);
		job.dir = join(alias, f.session.getSessionId(), "runs", job.id);
		assert.match(await recoveryReport(alias, f.ctx, f.manager), /api.*Inspect before resume/);
	} finally {
		await f.cleanup();
	}
});
