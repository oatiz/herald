import { test } from "bun:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { loadHeraldConfig } from "../../src/config.ts";
import { fixture, writeSession } from "../fixtures/manager.ts";

const modelPresets = {
	quick: { model: "offline/mock", thinking: "off" },
	deep: { model: "offline/deep", thinking: "high" },
	other: { model: "remote/deep", thinking: "low" },
} as const;
const worker = { description: "Worker", preset: "deep", tools: { allow: [] } };

test("config rejects missing, ambiguous and malformed presets without importing role policy", async () => {
	const f = await fixture(writeSession);
	try {
		for (const data of [
			{ profiles: { worker } },
			{ modelPresets, profiles: { worker: { ...worker, preset: "constructor" } } },
			{ modelPresets, profiles: { worker: { ...worker, thinking: "low" } } },
			{ modelPresets, profiles: { worker: { ...worker, model: "offline/deep" } } },
			{ modelPresets: { deep: { model: "short", thinking: "high" } } },
			{ modelPresets: { deep: { model: "offline/deep" } } },
			{ modelPresets: { deep: { ...modelPresets.deep, tools: { allow: [] } } } },
			{ modelPresets: { "bad alias": modelPresets.deep } },
		]) {
			await writeFile(f.configPath, JSON.stringify(data));
			await assert.rejects(loadHeraldConfig(f.configPath), /Invalid Herald config/, JSON.stringify(data));
		}
	} finally {
		await f.cleanup();
	}
});

test("role presets, task overrides and branch preferences resolve to immutable model pairs", async () => {
	const f = await fixture(writeSession, 2, { worker }, { modelPresets });
	const { manager: m, ctx } = f;
	try {
		const first = await m.dispatch(
			[
				{ name: "a", task: "default", profile: "worker" },
				{ name: "b", task: "task preset", profile: "worker", preset: "quick" },
				{ name: "c", task: "manual", profile: "worker", thinking: "low" },
			],
			false,
			ctx,
		);
		const [a, b, c] = first.tasks;
		assert.equal(a?.plan?.model, "deep", String(a?.error));
		assert.equal(a?.plan?.sources.thinking, "preset");
		assert.equal(b?.baseline?.model, "mock");
		assert.equal(b?.plan?.sources.model, "preset");
		assert.equal(c?.plan?.model, "deep");
		assert.equal(c?.plan?.thinking, "low");
		assert.equal(c?.plan?.sources.thinking, "argument");
		const once = (await m.dispatch([{ resume: "a", task: "once", preset: "quick" }], false, ctx)).tasks[0]!;
		assert.equal(once.details?.model, "mock", String(once.error));
		assert.equal(once.plan?.sources.model, "preset");
		const later = (await m.dispatch([{ resume: "a", task: "again" }], false, ctx)).tasks[0]!;
		assert.equal(later.details?.model, "deep", String(later.error));
		assert.equal(later.baseline?.model, "deep");
		for (const [patch, reason] of [
			[{ preset: "other" }, /allowCrossProviderResume/],
			[{ preset: "missing" }, /Unknown Herald model preset/],
			[{ preset: "quick", thinking: "off" }, /Do not combine/],
			[{ preset: "deep", model: "inherit" }, /Do not combine/],
		] as const) {
			const res = await m.dispatch([{ resume: "a", task: "invalid", ...patch }], false, ctx);
			assert.match(res.tasks[0]!.error!, reason);
		}
	} finally {
		await f.cleanup();
	}
});

test("an opaque virtual preset cannot smuggle a new provider into protected history", async () => {
	const f = await fixture(
		writeSession,
		2,
		{},
		{ modelPresets: { opaque: { model: "offline/router", thinking: "off" } } },
	);
	try {
		const { ctx, manager: m } = f;
		const find = ctx.modelRegistry.find;
		ctx.modelRegistry.find = (provider, id) =>
			provider === "offline" && id === "router" ? { ...ctx.model!, id, api: "pi-virtual" } : find(provider, id);
		await m.dispatch([{ name: "local", task: "start" }], false, ctx);
		const resume = async () =>
			(await m.dispatch([{ resume: "local", task: "continue", preset: "opaque" }], false, ctx)).tasks[0]!;
		assert.match((await resume()).error!, /allowCrossProviderResume/);
		f.config.allowCrossProviderResume = true;
		assert.match((await resume()).error!, /allowCrossProviderResume/);
		await writeFile(f.configPath, JSON.stringify(f.config));
		assert.equal((await resume()).details?.model, "router");
	} finally {
		await f.cleanup();
	}
});
