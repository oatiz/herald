import { test } from "bun:test";
import assert from "node:assert/strict";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HeraldMode } from "../../src/config.ts";
import { registerDelivery } from "../../src/delivery.ts";
import { workerReports } from "../../src/parent.ts";
import { details, fixture, gate } from "../fixtures/manager.ts";

const content = (text: string) => [{ type: "text" as const, text }];

function harness(f: Awaited<ReturnType<typeof fixture>>) {
	const handlers = new Map<string, (event: any, ctx: ExtensionContext) => any>();
	const sent: any[] = [];
	const pi = {
		on: (name: string, handler: any) => handlers.set(name, handler),
		sendMessage: (message: any, options: any) => sent.push({ message, options }),
	} as unknown as ExtensionAPI;
	const state = { mode: "lead" as HeraldMode, idle: false };
	const ctx = { ...f.ctx, mode: "tui", isIdle: () => state.idle } as ExtensionContext;
	const delivery = registerDelivery(
		pi,
		() => f.manager,
		() => state.mode,
	);
	const emit = (type: string, event = {}) =>
		handlers.get(type)!({ type, outcome: "completed", entries: [], ...event }, ctx);
	delivery.attach(ctx);
	return { ctx, delivery, emit, sent, state };
}

test("Codemode acknowledges only complete visible nested reports, including JSON string values", async () => {
	const f = await fixture(async (launch) => details(launch));
	const { delivery, emit } = harness(f);
	try {
		await f.manager.dispatch([{ task: 'line one\n"two"\\path', name: "api" }], true, f.ctx);
		const job = f.manager.lookup("api");
		await f.manager.wait([job], "all");
		const report = workerReports([job.entry], { runDir: job.dir });
		assert.match(report.text, /\n/);
		const receipt = { via: "result", heraldReads: [job.id] };
		const run = (output: string, failed = "") => {
			emit("tool_result", {
				toolName: "herald_manage",
				parentToolCallId: "outer",
				content: content(report.text),
				details: receipt,
				isError: failed === "inner",
			});
			return emit("tool_result", {
				toolName: "codemode",
				toolCallId: "outer",
				content: content(output),
				isError: failed === "outer",
			});
		};
		const wrapped = (result: string) =>
			`Script completed\nWall time 0.1 seconds\nOutput:\n${JSON.stringify({ result })}`;
		assert.equal(run(wrapped("omitted")), undefined);
		assert.equal(run(wrapped(report.text.slice(0, -1))), undefined);
		assert.equal(run(report.text.slice(1)), undefined);
		assert.equal(run(wrapped(report.text), "inner"), undefined);
		assert.equal(run(wrapped(report.text), "outer"), undefined);
		assert.deepEqual(run(report.text).details.heraldReceipts, [receipt]);
		const output = wrapped(report.text);
		const outer = run(output);
		assert.deepEqual(outer?.details.heraldReceipts, [receipt]);
		assert.equal(job.consumed, false);
		f.session.appendMessage({
			role: "toolResult",
			toolName: "codemode",
			toolCallId: "outer",
			content: content(output),
			details: outer.details,
			timestamp: Date.now(),
			isError: false,
		});
		assert.equal(await emit("turn_end"), undefined);
		assert.equal(job.consumed, true);
	} finally {
		delivery.detach();
		await f.cleanup();
	}
});

test("a completed review delivers the verdict and blocking evidence before a long summary", async () => {
	const f = await fixture(async (launch) => ({
		...details(launch),
		handback: {
			outcome: "done",
			summary: "reviewed".repeat(300),
			review: { verdict: "changes-requested", findings: [{ blocking: true, description: "Missing transaction" }] },
		},
	}));
	const { delivery, emit } = harness(f);
	try {
		await f.manager.dispatch([{ name: "audit", purpose: "review", task: "review" }], true, f.ctx);
		await f.manager.wait([f.manager.lookup("audit")], "all");
		const alert = await emit("turn_end");
		assert.match(alert.entries[0].content, /review: changes-requested.*1 blocking.*Missing transaction/s);
	} finally {
		delivery.detach();
		await f.cleanup();
	}
});

async function liveWorker() {
	const started = gate(),
		finish = gate();
	let update!: (message?: string) => void;
	const f = await fixture(async (launch, _signal, publish) => {
		update = (message) =>
			publish({
				...details(launch),
				status: message ? "blocked" : "running",
				prompt: message ? { message } : undefined,
			});
		update();
		started.release();
		await finish.entered;
		return details(launch);
	});
	const h = harness(f);
	const before = f.session.appendCustomEntry("anchor", {});
	await f.manager.dispatch([{ name: "api", task: "work" }], true, h.ctx);
	await started.entered;
	return {
		...f,
		...h,
		before,
		job: f.manager.lookup("api"),
		finish: finish.release,
		prompt(message?: string) {
			update(message);
			h.delivery.changed();
		},
		async cleanup() {
			h.delivery.detach();
			finish.release();
			await f.cleanup();
		},
	};
}

test("Lead wakes once per live prompt, respects visible waits and abort, then delivers the result separately", async () => {
	const f = await liveWorker();
	const turn = (text = "", toolName = "herald_wait") =>
		f.emit("turn_end", { toolResults: [{ toolName, content: content(text) }] });
	try {
		f.state.mode = "auto";
		f.prompt("First?");
		assert.equal(await turn(), undefined);
		f.state.mode = "lead";
		const alert = await turn("discarded", "codemode");
		assert.equal(alert?.continue, true);
		assert.equal(alert.entries[0].customType, "herald:live-prompt");
		assert.match(alert.entries[0].content, /First\?/);
		assert.equal(alert.entries[0].details.heraldReads, undefined);
		f.emit("agent_settled", { aborted: false });
		f.prompt("First?");
		assert.equal(await turn(), undefined);
		assert.equal(f.sent.length, 0);
		f.prompt("Second?");
		const seen = f.delivery.livePrompt([f.job]);
		assert.equal(await turn(seen), undefined);
		f.prompt("Third?");
		assert.match((await turn(seen)).entries[0].content, /Third\?/);
		f.prompt();
		f.prompt("Second?");
		assert.match((await turn(seen)).entries[0].content, /Second\?/);
		f.emit("agent_settled", { aborted: true });
		f.prompt("Fourth?");
		assert.equal(await turn(), undefined);
		f.emit("before_agent_start", { messageType: "user" });
		assert.match((await turn()).entries[0].content, /Fourth\?/);
		f.prompt('Choose "workspace"?');
		assert.equal(await turn(JSON.stringify({ result: f.delivery.livePrompt([f.job]) }), "codemode"), undefined);
		assert.equal(f.job.consumed, false);
		f.finish();
		await f.manager.wait([f.job], "all");
		assert.deepEqual((await turn()).entries[0].details.heraldReads, [f.job.id]);
	} finally {
		await f.cleanup();
	}
});

test("idle Lead wakes only on the branch with the blocked job", async () => {
	const f = await liveWorker();
	try {
		const after = f.session.getLeafId()!;
		f.state.idle = true;
		f.prompt("Choose workspace");
		f.delivery.detach();
		f.session.branch(f.before);
		await f.manager.selectBranch(f.ctx);
		f.delivery.attach(f.ctx);
		assert.equal(await f.emit("turn_end"), undefined);
		f.delivery.detach();
		f.session.branch(after);
		await f.manager.selectBranch(f.ctx);
		f.delivery.attach(f.ctx);
		await Bun.sleep(150);
		assert.equal(f.sent.length, 1);
		assert.match(f.sent[0].message.content, /Choose workspace/);
		assert.deepEqual(f.sent[0].options, { triggerTurn: true, deliverAs: "followUp" });
		assert.equal(await f.emit("turn_end"), undefined);
	} finally {
		await f.cleanup();
	}
});

for (const mode of ["print", "json"] as const) {
	test(`${mode} interrupts settlement on new prompts and still waits for completion`, async () => {
		const f = await liveWorker();
		try {
			Object.assign(f.ctx, { mode });
			for (const prompt of ["First?", "Second?"]) {
				const settling = f.emit("agent_before_settle");
				f.prompt(prompt);
				assert.ok((await settling).entries[0].content.includes(prompt));
			}
			const settling = f.emit("agent_before_settle");
			f.prompt("Transient?");
			f.prompt();
			await Promise.resolve();
			f.finish();
			assert.deepEqual((await settling).entries[0].details.heraldReads, [f.job.id]);
		} finally {
			await f.cleanup();
		}
	});
}
