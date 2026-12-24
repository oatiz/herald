import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type ExtensionAPI, type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { type HeraldProfiles, loadHeraldConfig, type ModelPresets } from "../../src/config.ts";
import type { CoreLaunch, Executor } from "../../src/core.ts";
import { HeraldManager } from "../../src/manager.ts";
import type { WorkStrategy } from "../../src/strategy.ts";
import type { RunDetails } from "../../src/types.ts";

export function details(launch: CoreLaunch): RunDetails {
	const { cwd } = launch.agent;
	const { provider, model, thinking } = launch.selection;
	return {
		task: launch.task,
		runId: path.basename(launch.runDir),
		cwd,
		provider,
		model,
		thinking,
		status: "completed",
		outcome: "done",
		output: launch.task,
		socket: "",
		attachCommand: "",
	};
}

export async function fixture(
	execute: Executor,
	limit = 2,
	roles: HeraldProfiles = {},
	models: { modelPresets?: ModelPresets; allowCrossProviderResume?: boolean } = {},
	persist = false,
	strategy?: () => WorkStrategy | undefined,
) {
	const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "herald-jobs-")));
	const configPath = path.join(cwd, "config.json");
	const profiles = {
		operator: { description: "Desktop", exclusiveGroup: "desktop" },
		worker: { description: "Implementation", tools: { allow: [] } },
		...roles,
	};
	await writeFile(configPath, JSON.stringify({ ...models, profiles, maxConcurrent: limit }));
	const config = await loadHeraldConfig(configPath);
	const session = persist ? SessionManager.create(cwd, path.join(cwd, "sessions")) : SessionManager.inMemory(cwd);
	if (persist) session.appendMessage({ role: "user", content: "Local delivery fixture", timestamp: Date.now() });
	const pi = {
		appendEntry: (name: string, data: unknown) => session.appendCustomEntry(name, data),
		getThinkingLevel: () => "off",
		getAllTools: () => [],
	} as unknown as ExtensionAPI;
	const model = { id: "mock", provider: "offline", reasoning: false };
	const ctx = {
		cwd,
		sessionManager: session,
		model,
		modelRegistry: {
			find: (provider: string, id: string) => {
				if (provider === model.provider && id === model.id) return model;
				if (["offline", "remote"].includes(provider) && id === "deep") return { provider, id, reasoning: true };
			},
		},
		isProjectTrusted: () => true,
		ui: {
			notify: (s: string) => {
				throw new Error(s);
			},
		},
	} as unknown as ExtensionContext;
	const open = () =>
		new HeraldManager(
			pi,
			ctx,
			cwd,
			config,
			configPath,
			execute,
			() => {},
			(context, title, body, signal) => context.ui.confirm(title, body, { signal }),
			strategy,
		);
	const manager = open();
	await manager.selectBranch(ctx);
	return {
		cwd,
		ctx,
		pi,
		session,
		manager,
		open,
		configPath,
		config,
		async cleanup() {
			await manager.shutdown();
			await rm(cwd, { recursive: true, force: true });
		},
	};
}

export function gate() {
	let release!: () => void;
	const entered = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { entered, release };
}

export function blocked() {
	const started = gate(),
		done = gate();
	const run: Executor = async (launch, signal, update) => {
		update({ ...details(launch), status: "running" });
		started.release();
		await new Promise<void>((resolve, reject) => {
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
			void done.entered.then(resolve);
		});
		return details(launch);
	};
	return { started: started.entered, finish: done.release, run };
}

export const writeSession: Executor = async (launch) => {
	if (!launch.sessionFile) {
		const { id, cwd } = launch.agent;
		const file = path.join(launch.sessionDir, `fixture_${id}.jsonl`);
		await writeFile(file, `${JSON.stringify({ type: "session", id, cwd })}\n`);
	}
	return details(launch);
};
