import { test } from "bun:test";
import assert from "node:assert/strict";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { modelSuggestions, validateChoice } from "../../src/config.ts";
import { fixture, writeSession } from "../fixtures/manager.ts";

function catalog() {
	const models = [
		"family/carbon",
		"family/carton",
		"family/cardon",
		"family/cargn",
		"family/caron",
		"family/carbn",
		"family/hidden",
	].map((id) => ({ provider: "demo", id }));
	models.push({ provider: "foreign", id: "family/carbon" });
	const ctx = {
		scopedModels: [],
		modelRegistry: {
			getAvailable: () => [...models, models[0]],
			find: (provider: string, id: string) => models.find((m) => m.id === id && m.provider === provider),
			hasConfiguredAuth: (item: { id: string }) => item.id !== "family/carbn",
		},
	} as unknown as ExtensionContext;
	return { ctx, models: ctx.modelRegistry.getAvailable() };
}

test("suggestions correct substitutions, deduplicate and ignore cycling limits but respect provider and auth", () => {
	const { ctx, models } = catalog();
	const all = modelSuggestions(ctx, "demo", "family/carbin");
	assert.equal(all[0], "demo/family/carbon");
	assert.equal(all.length, 3);
	assert.doesNotMatch(all.join(","), /foreign|carbn|hidden/);
	const scoped = {
		...ctx,
		scopedModels: [models[1]!, models[5]!, models[7]!].map((model) => ({ model })),
	};
	const query = { provider: "demo", model: "family/carbin", thinking: "off" as const };
	assert.deepEqual(modelSuggestions(scoped, query.provider, query.model), all);
	assert.throws(
		() => validateChoice(scoped, query),
		/Unknown Herald model: demo\/family\/carbin.*demo\/family\/carbon/,
	);
	assert.deepEqual(modelSuggestions(ctx, "demo", "unrelated"), []);
	assert.deepEqual(modelSuggestions(ctx, "demo", "x".repeat(8192)), []);
	ctx.modelRegistry.getAvailable = () => {
		throw new Error("offline");
	};
	assert.throws(() => validateChoice(ctx, query), /Unknown Herald model: demo\/family\/carbin\. Use an exact/);
});

test("a close match never launches, reserves an alias, changes preferences or falls through to the CLI", async () => {
	let attempts = 0;
	const f = await fixture(async (...args) => {
		attempts++;
		return writeSession(...args);
	});
	try {
		f.ctx.modelRegistry.getAvailable = () => [f.ctx.model!];
		const invalid = await f.manager.dispatch(
			[
				{ name: "a", task: "new", model: "offline/mick" },
				{ name: "b", task: "role", profile: "worker", model: "mick" },
			],
			false,
			f.ctx,
		);
		assert.equal(attempts, 0);
		for (const task of invalid.tasks) {
			assert.equal(task.failureKind, "rejected");
			assert.deepEqual(task.rejection, {
				code: "unknown-model",
				requested: "offline/mick",
				suggestions: ["offline/mock"],
			});
			assert.match(task.error!, /Did you mean offline\/mock/);
			assert.equal(task.agentId, undefined);
			assert.equal(task.plan, undefined);
		}
		await f.manager.dispatch([{ name: "a", task: "corrected", model: "offline/mock" }], false, f.ctx);
		const original = f.manager.lookup("a");
		const retry = await f.manager.dispatch([{ resume: "a", task: "again", model: "offline/mick" }], false, f.ctx);
		assert.match(retry.tasks[0]!.error!, /Did you mean offline\/mock/);
		assert.equal(f.manager.lookup("a"), original);
		assert.equal(attempts, 1);
	} finally {
		await f.cleanup();
	}
});
