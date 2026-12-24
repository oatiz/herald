import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { receipt } from "../../src/writeback.ts";
import { canReconcile, operationId, type RevisionWrite, WriteJournal } from "../../src/writeback-store.ts";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function setup() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "herald-journal-")));
	roots.push(root);
	const digest = "1".repeat(64);
	const preview = (parent: string): RevisionWrite => {
		const id = randomUUID();
		return {
			kind: "revision",
			parent,
			id: operationId(),
			session: digest,
			presentation: digest,
			origin: join(root, "project"),
			runIds: [id],
			covered: [id],
			ref: `v:${digest.slice(0, 24)}`,
			review: false,
			target: { head: "HEAD", branch: "main", identity: "root", source: digest, index: digest },
			expected: digest,
			diff: digest,
			evidence: digest,
			changes: [{ path: "a", before: null, after: digest }],
		};
	};
	const open = (parent: string) => new WriteJournal(join(root, parent));
	return { root, open, preview };
}

test("only one independent process can consume a preview and occupy a physical target", async () => {
	const { root, open, preview } = await setup();
	const a = preview("a"),
		b = preview("b");
	const ledger = open("a");
	ledger.start(a);
	open("b").start(b);
	const consume = async (r: RevisionWrite) => {
		const script = `import {WriteJournal} from ${JSON.stringify(new URL("../../src/writeback-store.ts", import.meta.url).href)};
 const ledger=new WriteJournal(${JSON.stringify(join(root, r.parent))});const r=${JSON.stringify(r)};
 try{const other=ledger.finishPreview(r,"reserved");if(!other){ledger.settleReservation(r,"armed");console.log("issued");}else console.log("already consumed");}catch(e){if(!e.message.includes("Another write"))throw e;console.log("blocked");}`;
		return (await promisify(execFile)(process.execPath, ["-e", script])).stdout.trim();
	};
	const results = await Promise.all([a, b, a, b].map(consume));
	assert.equal(results.filter((value) => value === "issued").length, 1, results.join(","));
	const winner = ledger.read(a.id).phase === "armed" ? a : b;
	const uncertain = ledger.read(winner.id);
	assert.ok(canReconcile(uncertain));
	assert.match(receipt(uncertain), /uncertain/);
	assert.equal(await consume(winner), "already consumed");
	assert.throws(() => ledger.start({ ...preview("c"), origin: join(a.origin, "sub") }), /uncertain/);
	assert.throws(() => ledger.start({ ...preview("d"), origin: root }), /uncertain/);
	assert.equal(ledger.acknowledge(uncertain, "accepted").phase, "acknowledged");
	assert.equal(ledger.finishPreview(winner, "reserved")?.phase, "acknowledged");
	assert.throws(() => ledger.acknowledge(uncertain, "twice"));
	assert.equal(ledger.start(preview("c")).phase, "preview");
}, 15000);

test("stop before dispatch prevents arming; stop after dispatch preserves the uncertain operation", async () => {
	const { open, preview } = await setup();
	const ledger = open("session"),
		peer = open("session");
	const a = preview("session");
	ledger.start(a);
	assert.throws(() => peer.finishPreview({ ...a, review: true }, "reserved"));
	assert.equal(ledger.finishPreview(a, "reserved"), undefined);
	assert.equal(peer.stop(a).phase, "cancelled");
	assert.throws(() => ledger.settleReservation(a, "armed"), /lost/);
	const b = preview("session");
	ledger.start(b);
	ledger.finishPreview(b, "reserved");
	ledger.settleReservation(b, "armed");
	assert.equal(canReconcile(peer.read(b.id)), false);
	assert.throws(() => peer.acknowledge(peer.read(b.id), "premature"));
	ledger.guard(b.id);
	assert.equal(peer.stop(b).stopped, true);
	assert.throws(() => ledger.guard(b.id));
	assert.equal(ledger.finish(b, "uncertain").phase, "uncertain");
	assert.throws(() => peer.start(preview("session")), /uncertain/);
	assert.throws(() => ledger.finish(b, "applied"));
});

test("history does not initialize storage and a missing or damaged journal never grants another attempt", async () => {
	const { open, preview, root } = await setup();
	const op = preview("session"),
		journal = open("session");
	const file = join(root, ".writebacks", "ledger.sqlite");
	assert.deepEqual(journal.list("session"), []);
	await assert.rejects(readFile(file), { code: "ENOENT" });
	journal.start(op);
	await rm(file);
	assert.throws(() => journal.read(op.id));
	assert.throws(() => open("new").start(preview("new")), /missing/);
	await writeFile(file, "not a ledger", { mode: 0o600 });
	assert.throws(() => journal.finishPreview(op, "reserved"));
	assert.throws(() => journal.start(preview("session")));
	assert.equal(await readFile(file, "utf8"), "not a ledger");
});
