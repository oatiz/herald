import { test } from "bun:test";
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext, SessionManager, type Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import {
	buildProfileTemplateAllowlist,
	type HeraldConfig,
	readHeraldConfigSnapshot,
	saveHeraldConfigSnapshot,
} from "../../src/config.ts";
import {
	buildHeraldCompletions,
	formatHeraldCommandHelp,
	HeraldConfigView,
	HeraldModelPicker,
} from "../../src/config-ui.ts";
import { registerParent } from "../../src/parent.ts";
import { blocked, details, fixture } from "../fixtures/manager.ts";

const mockTheme = {
	bold: (s: string) => s,
	fg: (_c: string, s: string) => s,
	bg: (_c: string, s: string) => s,
} as unknown as Theme;

const mockTui = {
	terminal: { rows: 32, cols: 100 },
	requestRender() {},
} as unknown as TUI;

const sampleModels: Model<Api>[] = [
	{ provider: "offline", id: "mock", name: "Mock Fast", reasoning: false } as Model<Api>,
	{ provider: "offline", id: "deep", name: "Deep Thinker", reasoning: true } as Model<Api>,
	{ provider: "remote", id: "deep", name: "Remote Deep", reasoning: true } as Model<Api>,
];

test("readHeraldConfigSnapshot and saveHeraldConfigSnapshot preserve symlinks, detect external edits, and guard preset CRUD", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "herald-cfg-snap-"));
	try {
		// 1. Missing file creates cleanly on first mutation
		const missingPath = path.join(dir, "fresh", "config.json");
		let snap = await readHeraldConfigSnapshot(missingPath);
		assert.equal(snap.exists, false);
		assert.equal(snap.config.mode, "auto");

		snap = await saveHeraldConfigSnapshot(snap, { kind: "mode", mode: "solo" });
		assert.equal(snap.exists, true);
		assert.equal(snap.config.mode, "solo");

		// 2. Symlink preservation + untouched fields preserved
		const promptFile = path.join(dir, "shared.md");
		await writeFile(promptFile, "Shared instructions\n");
		const realTarget = path.join(dir, "real-config.json");
		await writeFile(
			realTarget,
			JSON.stringify(
				{
					mode: "auto",
					sharedPromptFile: "shared.md",
					worktree: { copyFiles: [".env.local"] },
				},
				null,
				2,
			),
		);
		const linkPath = path.join(dir, "config-link.json");
		await symlink(realTarget, linkPath);

		let linkSnap = await readHeraldConfigSnapshot(linkPath);
		linkSnap = await saveHeraldConfigSnapshot(linkSnap, { kind: "maxConcurrent", maxConcurrent: 6 });
		linkSnap = await saveHeraldConfigSnapshot(linkSnap, {
			kind: "upsertPreset",
			preset: "fast",
			model: "offline/mock",
			thinking: "off",
		});
		linkSnap = await saveHeraldConfigSnapshot(linkSnap, {
			kind: "upsertProfile",
			profile: "scout",
			description: "Read-only lookup",
			allowTools: ["group:read"],
			choice: { preset: "fast" },
		});
		linkSnap = await saveHeraldConfigSnapshot(linkSnap, {
			kind: "profileAllowResume",
			profile: "scout",
			allowResume: false,
		});

		assert.equal((await lstat(linkPath)).isSymbolicLink(), true);
		const diskRaw = JSON.parse(await readFile(realTarget, "utf8"));
		assert.equal(diskRaw.sharedPromptFile, "shared.md");
		assert.deepEqual(diskRaw.worktree.copyFiles, [".env.local"]);
		assert.equal(diskRaw.maxConcurrent, 6);
		assert.equal(diskRaw.profiles.scout.preset, "fast");
		assert.equal(diskRaw.profiles.scout.allowResume, false);

		// 3. Preset referenced by profile cannot be deleted until profile stops using it
		await assert.rejects(
			() => saveHeraldConfigSnapshot(linkSnap, { kind: "deletePreset", preset: "fast" }),
			/Preset @fast is used by: scout/,
		);
		linkSnap = await saveHeraldConfigSnapshot(linkSnap, { kind: "deleteProfile", profile: "scout" });
		linkSnap = await saveHeraldConfigSnapshot(linkSnap, { kind: "deletePreset", preset: "fast" });
		assert.equal(linkSnap.config.profiles.scout, undefined);
		assert.equal(linkSnap.config.modelPresets, undefined);

		// 4. External edit detection rejects stale snapshot saves
		await writeFile(realTarget, JSON.stringify({ mode: "lead" }));
		await assert.rejects(() => saveHeraldConfigSnapshot(linkSnap, { kind: "mode", mode: "solo" }), /changed on disk/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("HeraldManager reloadConfig pumps RunQueue live and branch model overrides follow branch precedence", async () => {
	const hold = blocked();
	const seen: Array<{ task: string; provider: string; model: string; thinking: string; source: string }> = [];
	const f = await fixture(
		async (launch, signal, update) => {
			seen.push({
				task: launch.task,
				provider: launch.selection.provider,
				model: launch.selection.model,
				thinking: launch.selection.thinking,
				source: launch.selection.sources.model,
			});
			if (launch.task === "first") return hold.run(launch, signal, update);
			return details(launch);
		},
		1,
		{
			coder: { description: "Coder", model: "remote/deep", thinking: "low" },
		},
	);
	try {
		// 1. Live concurrency bump unblocks queued worker without reload
		const batch = await f.manager.dispatch([{ task: "first" }, { task: "second" }], true, f.ctx);
		await hold.started;
		assert.equal(seen.length, 1);

		f.manager.reloadConfig({ ...f.manager.config, maxConcurrent: 2 });
		const secondJob = f.manager.lookup(batch.tasks[1]!.runId!);
		await f.manager.wait([secondJob], "all");
		assert.equal(seen.length, 2);
		assert.equal(seen[1]?.task, "second");

		hold.finish();
		await f.manager.wait([f.manager.lookup(batch.tasks[0]!.runId!)], "all");

		// 2. Branch model override beats profile default, explicit argument beats branch override
		f.manager.setBranchModelOverride("coder", { provider: "offline", model: "deep", thinking: "high" });
		await f.manager.dispatch(
			[
				{ task: "branch-wins", profile: "coder" },
				{ task: "arg-wins", profile: "coder", model: "offline/mock", thinking: "off" },
			],
			false,
			f.ctx,
		);
		const branchRun = seen.find((s) => s.task === "branch-wins");
		const argRun = seen.find((s) => s.task === "arg-wins");
		assert.deepEqual(branchRun, {
			task: "branch-wins",
			provider: "offline",
			model: "deep",
			thinking: "high",
			source: "branch",
		});
		assert.deepEqual(argRun, {
			task: "arg-wins",
			provider: "offline",
			model: "mock",
			thinking: "off",
			source: "argument",
		});

		// 3. Reopening manager restores branch override from session branch
		const reopened = f.open();
		await reopened.selectBranch(f.ctx);
		assert.deepEqual(reopened.getBranchModelOverride("coder"), {
			provider: "offline",
			model: "deep",
			thinking: "high",
		});
		await reopened.shutdown();
	} finally {
		hold.finish();
		await f.cleanup();
	}
});

test("HeraldModelPicker filters fuzzily and cycles thinking levels inline with Tab", () => {
	let confirmed: unknown;
	const picker = new HeraldModelPicker({
		title: "Pick model",
		models: sampleModels,
		presets: { smart: { model: "offline/deep", thinking: "high" } },
		allowInherit: true,
		onConfirm: (sel) => {
			confirmed = sel;
		},
		onCancel: () => {},
	});

	picker.handleInput("remote");
	picker.handleInput("\t"); // cycle thinking level on remote/deep
	picker.handleInput("\r");
	assert.deepEqual(confirmed, {
		kind: "model",
		provider: "remote",
		model: "deep",
		thinking: "high",
	});
});

test("HeraldConfigView edits session overrides and global config with Profile/Preset wizards and hot-reload", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "herald-cfg-ui-"));
	const configPath = path.join(dir, "config.json");
	try {
		let currentConfig = (await readHeraldConfigSnapshot(configPath)).config;
		let mode = currentConfig.mode;
		let hasOverride = false;
		const overrides = new Map<string, { provider: string; model: string; thinking: string }>();
		let exited = false;

		const view = new HeraldConfigView(
			{
				configPath: () => configPath,
				getConfig: () => currentConfig,
				applyGlobalConfig: (next) => {
					currentConfig = next;
					if (!hasOverride) mode = next.mode;
				},
				mode: () => mode,
				setMode: (m) => {
					mode = m;
					hasOverride = true;
				},
				hasModeOverride: () => hasOverride,
				resetMode: () => {
					hasOverride = false;
					mode = currentConfig.mode;
				},
				getBranchOverride: (profile) => overrides.get(profile ?? "") as never,
				setBranchOverride: (profile, choice) => {
					if (choice === null) overrides.delete(profile ?? "");
					else overrides.set(profile ?? "", choice);
				},
				parentChoice: () => ({ provider: "offline", model: "mock", thinking: "off" }),
				listCatalogModels: () => sampleModels,
				installedTools: () => [{ name: "bash" }, { name: "ffgrep" }, { name: "codemode" }] as never,
			},
			mockTui,
			mockTheme,
			() => {
				exited = true;
			},
			"session",
		);

		// Session tab: render and switch mode to lead, then reset
		const sessionLines = view.render(90).join("\n");
		assert.match(sessionLines, /\[Session\]/);
		assert.match(sessionLines, /Delegation mode/);
		view.handleInput("\r"); // open mode menu
		view.handleInput("\x1b[B"); // down to lead
		view.handleInput("\r");
		assert.equal(mode, "lead");
		assert.equal(hasOverride, true);
		view.handleInput("R");
		assert.equal(hasOverride, false);
		assert.equal(mode, "auto");

		// Switch to Global tab and wait for async load
		view.handleInput("\t");
		await Bun.sleep(30);
		const globalLines = view.render(90).join("\n");
		assert.match(globalLines, /\[Global\]/);
		assert.match(globalLines, /\+ New profile/);
		assert.match(globalLines, /\+ New preset/);

		// Bump maxConcurrent with '+'
		view.handleInput("\x1b[B"); // move to Max concurrent
		view.handleInput("+");
		await Bun.sleep(30);
		assert.equal(currentConfig.maxConcurrent, 4);

		// Create new preset via wizard (move down to '+ New preset')
		// Rows: 0=mode, 1=maxConcurrent, 2=cross-provider, 3=wt backend, 4=wt auto-jj, 5=+New profile, 6=+New preset
		for (let i = 0; i < 5; i++) view.handleInput("\x1b[B");
		view.handleInput("\r"); // start new preset wizard
		for (const ch of "fast") view.handleInput(ch);
		view.handleInput("\r"); // open model picker
		view.handleInput("\r"); // pick first model (offline/mock)
		await Bun.sleep(30);
		assert.ok(currentConfig.modelPresets?.fast);

		// Create new profile via wizard (move up to '+ New profile')
		view.handleInput("\x1b[A");
		view.handleInput("\r"); // step 1: name
		for (const ch of "scout") view.handleInput(ch);
		view.handleInput("\r"); // step 2: description
		for (const ch of "Fast local search") view.handleInput(ch);
		view.handleInput("\r"); // step 3: template (default read-only)
		view.handleInput("\r"); // step 4: model picker
		view.handleInput("\r"); // pick Inherit parent
		await Bun.sleep(30);
		assert.equal(currentConfig.profiles.scout?.description, "Fast local search");
		assert.deepEqual(buildProfileTemplateAllowlist("coder", [{ name: "bash" }, { name: "codemode" }] as never), [
			"group:read",
			"group:write",
			"bash",
			"codemode",
		]);

		view.handleInput("\x1b");
		assert.equal(exited, true);
		view.dispose();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("buildHeraldCompletions and /herald commands provide contextual completions, help, mode reset, and config access", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "herald-cmd-comp-"));
	const configPath = path.join(dir, "config.json");
	await writeFile(
		configPath,
		JSON.stringify({
			mode: "solo",
			modelPresets: { fast: { model: "offline/mock", thinking: "off" } },
			profiles: { coder: { description: "Write code" } },
		}),
	);

	// 1. Direct completion tests
	const ctx = {
		mode: "solo" as const,
		config: {
			profiles: { coder: { description: "Write code" } },
			modelPresets: { fast: { model: "offline/mock", thinking: "off" as const } },
		},
		jobs: [
			{
				id: "r1",
				ready: false,
				resumable: false,
				entry: { runId: "r1", name: "live-api", task: "t", status: "running" as const, workId: "auth" },
			},
			{
				id: "r2",
				ready: true,
				resumable: true,
				entry: {
					runId: "r2",
					name: "wt-worker",
					task: "t",
					status: "completed" as const,
					workId: "auth",
					details: {
						task: "t",
						runId: "r2",
						cwd: dir,
						provider: "offline",
						model: "mock",
						thinking: "off" as const,
						status: "completed" as const,
						output: "",
						socket: "",
						attachCommand: "",
						worktree: {
							kind: "single-repo" as const,
							backend: "git" as const,
							state: "ready" as const,
							path: dir,
							changedFiles: [],
							additions: 5,
							deletions: 1,
						},
					},
				},
			},
		],
		models: sampleModels,
	};

	const root = buildHeraldCompletions("", ctx);
	assert.ok(root?.some((item) => item.label === "config" && item.description?.includes("settings")));
	assert.ok(root?.some((item) => item.label === "steer"));

	assert.match(formatHeraldCommandHelp(), /\/herald revision /);
	assert.equal(buildHeraldCompletions("revision sa", ctx)?.[0].value, "revision save ");
	assert.equal(buildHeraldCompletions("revision co", ctx)?.[0].value, "revision compose ");
	assert.equal(buildHeraldCompletions("revision ch", ctx)?.[0].value, "revision check ");
	assert.equal(buildHeraldCompletions("revision save ", ctx)?.[0].value, "revision save wt-worker");
	assert.equal(buildHeraldCompletions("revision export v:abc b", ctx)?.[0].value, "revision export v:abc base");
	assert.equal(buildHeraldCompletions("revision diff v:abc --", ctx)?.[0].value, "revision diff v:abc --step");
	assert.equal(buildHeraldCompletions("revision preview v:abc --", ctx)?.[0].value, "revision preview v:abc --review");
	assert.equal(
		buildHeraldCompletions("revision reconcile p:abc --", ctx)?.[0].value,
		"revision reconcile p:abc --accept-current",
	);

	const cfgTabs = buildHeraldCompletions("config ", ctx);
	assert.deepEqual(
		cfgTabs?.map((i) => i.label),
		["session", "global"],
	);

	const modes = buildHeraldCompletions("mode ", ctx);
	assert.deepEqual(
		modes?.map((i) => i.label),
		["solo", "auto", "lead", "reset"],
	);

	const steerTargets = buildHeraldCompletions("steer ", ctx);
	assert.deepEqual(
		steerTargets?.map((i) => i.label),
		["live-api"],
	);

	const diffTargets = buildHeraldCompletions("diff ", ctx);
	assert.deepEqual(
		diffTargets?.map((i) => i.label),
		["wt-worker"],
	);

	const workIds = buildHeraldCompletions("work ", ctx);
	assert.deepEqual(
		workIds?.map((i) => i.label),
		["auth"],
	);

	assert.equal(buildHeraldCompletions("work --l", ctx)?.[0]?.value, "work --list");

	const bestOfSecond = buildHeraldCompletions("best-of coder,fa", ctx);
	assert.equal(bestOfSecond?.[0]?.value, "best-of coder,fast");

	assert.match(formatHeraldCommandHelp(), /\/herald config \[session\|global\]/);
	assert.match(formatHeraldCommandHelp(), /\/herald steer <agent> <message>/);

	// 2. Command registration wires getArgumentCompletions, mode reset, and config in TUI
	const session = SessionManager.inMemory(dir);
	const commands = new Map<
		string,
		{ handler: (args: string, ctx: ExtensionContext) => Promise<void>; getArgumentCompletions?: (p: string) => unknown }
	>();
	const lifecycle = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => Promise<void>>>();
	const notifications: string[] = [];
	const pi = {
		on(name: string, fn: (event: unknown, ctx: ExtensionContext) => Promise<void>) {
			const list = lifecycle.get(name) ?? [];
			list.push(fn);
			lifecycle.set(name, list);
		},
		registerTool() {},
		registerCommand(
			name: string,
			def: {
				handler: (args: string, ctx: ExtensionContext) => Promise<void>;
				getArgumentCompletions?: (p: string) => unknown;
			},
		) {
			commands.set(name, def);
		},
		registerShortcut() {},
		registerMessageRenderer() {},
		sendMessage() {},
		appendEntry: (name: string, data: unknown) => session.appendCustomEntry(name, data),
		getThinkingLevel: () => "off",
		getAllTools: () => [],
	} as unknown as ExtensionAPI;

	let openedConfigRendered = "";
	const extCtx = {
		cwd: dir,
		mode: "tui",
		sessionManager: session,
		model: sampleModels[0],
		modelRegistry: {
			getAvailable: () => sampleModels,
			find: (p: string, id: string) => sampleModels.find((m) => m.provider === p && m.id === id),
		},
		isProjectTrusted: () => true,
		isIdle: () => false,
		ui: {
			notify: (msg: string) => notifications.push(msg),
			setStatus() {},
			setWidget() {},
			onTerminalInput: () => () => {},
			custom: async (
				factory: (tui: TUI, theme: Theme, kb: unknown, done: () => void) => { render: (w: number) => string[] },
			) => {
				const comp = factory(mockTui, mockTheme, {}, () => {});
				openedConfigRendered = comp.render(90).join("\n");
			},
		},
	} as unknown as ExtensionContext;

	try {
		await registerParent(pi, configPath, dir, async (launch) => details(launch));
		for (const fn of lifecycle.get("session_start") ?? []) await fn({}, extCtx);

		const cmd = commands.get("herald");
		assert.ok(cmd?.getArgumentCompletions);
		const compItems = cmd!.getArgumentCompletions!("conf") as Array<{ label: string }>;
		assert.equal(compItems[0]?.label, "config");

		await cmd!.handler("mode lead", extCtx);
		await cmd!.handler("mode reset", extCtx);
		assert.match(notifications.at(-1) ?? "", /reset to default \(solo\)/);

		await cmd!.handler("config global", extCtx);
		assert.match(openedConfigRendered, /Herald Settings/);
		assert.match(openedConfigRendered, /\[Global\]/);
		await cmd!.handler("work", extCtx);
		assert.match(openedConfigRendered, /Herald Work history/);
		await cmd!.handler("work --list", extCtx);
		assert.match(notifications.at(-1) ?? "", /No Herald runs/);
		await cmd!.handler("work", { ...extCtx, mode: "rpc" });
		assert.match(notifications.at(-1) ?? "", /No Herald runs/);

		for (const fn of lifecycle.get("session_shutdown") ?? []) await fn({}, extCtx);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("saveHeraldConfigSnapshot serializes concurrent saves across symlink aliases and reports stale locks", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "herald-cfg-race-"));
	try {
		const realTarget = path.join(dir, "real-config.json");
		const linkAlias = path.join(dir, "alias-config.json");
		const baseJson = `${JSON.stringify({ mode: "auto", maxConcurrent: 3 }, null, 2)}\n`;
		await writeFile(realTarget, baseJson, { mode: 0o640 });
		await chmod(realTarget, 0o640);
		await symlink(realTarget, linkAlias);
		const lockPath = `${await realpath(realTarget)}.lock`;

		const snapA = await readHeraldConfigSnapshot(realTarget);
		const snapB = await readHeraldConfigSnapshot(linkAlias);
		const settled = await Promise.allSettled([
			saveHeraldConfigSnapshot(snapA, { kind: "mode", mode: "solo" }),
			saveHeraldConfigSnapshot(snapB, { kind: "maxConcurrent", maxConcurrent: 6 }),
		]);
		const won = settled.filter((r) => r.status === "fulfilled");
		const lost = settled.filter((r) => r.status === "rejected");
		assert.deepEqual([won.length, lost.length], [1, 1]);
		assert.match(String(lost[0]!.reason), /changed on disk|locked/);
		assert.deepEqual(JSON.parse(await readFile(realTarget, "utf8")), won[0]!.value.raw);
		assert.equal((await lstat(linkAlias)).isSymbolicLink(), true);
		assert.equal((await lstat(realTarget)).mode & 0o777, 0o640);
		await assert.rejects(() => lstat(lockPath), { code: "ENOENT" });

		const followUp = await saveHeraldConfigSnapshot(won[0]!.value, { kind: "allowCrossProviderResume", enabled: true });
		assert.deepEqual(
			[followUp.raw.mode, followUp.raw.maxConcurrent],
			[won[0]!.value.raw.mode, won[0]!.value.raw.maxConcurrent],
		);

		await writeFile(realTarget, baseJson);
		const script = `
			import { readHeraldConfigSnapshot, saveHeraldConfigSnapshot } from "./src/config.ts";
			const [file, mutation] = Bun.argv.slice(1);
			const snapshot = await readHeraldConfigSnapshot(file);
			console.error("ready");
			await Bun.stdin.text();
			try {
				console.log(JSON.stringify((await saveHeraldConfigSnapshot(snapshot, JSON.parse(mutation))).raw));
			} catch (error) {
				if (!/changed on disk|locked/.test(error.message)) throw error;
				console.log("null");
			}
		`;
		const start = (file: string, mutation: object) =>
			Bun.spawn([process.execPath, "-e", script, file, JSON.stringify(mutation)], {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			});
		const workers = [
			start(realTarget, { kind: "mode", mode: "solo" }),
			start(linkAlias, { kind: "maxConcurrent", maxConcurrent: 6 }),
		];
		try {
			for (const worker of workers) {
				const reader = worker.stderr.getReader();
				assert.equal(new TextDecoder().decode((await reader.read()).value).trim(), "ready");
				reader.releaseLock();
			}
		} finally {
			for (const worker of workers) worker.stdin.end();
		}
		const outcomes = await Promise.all(
			workers.map(async (worker) => {
				assert.equal(await worker.exited, 0);
				return new Response(worker.stdout).json();
			}),
		);
		const disk = JSON.parse(await readFile(realTarget, "utf8"));
		assert.deepEqual(outcomes.filter(Boolean), [disk]);

		const fresh = await readHeraldConfigSnapshot(realTarget);
		await mkdir(lockPath, { mode: 0o700 });
		await assert.rejects(
			() => saveHeraldConfigSnapshot(fresh, { kind: "mode", mode: "lead" }),
			(err: unknown) => err instanceof Error && err.message.includes(lockPath) && /remove/i.test(err.message),
		);
		assert.equal((await lstat(lockPath)).isDirectory(), true);
		assert.deepEqual(JSON.parse(await readFile(realTarget, "utf8")), disk);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("HeraldConfigView Session Lead strategy selector handles inherit, off, unavailable, non-lead preselection, hot-reload, and 80x24", () => {
	const secretPrompt = "SECRET_LEAD_STRATEGY_PROMPT_DO_NOT_LEAK";
	let currentConfig: HeraldConfig = { profiles: {}, mode: "auto", maxConcurrent: 3 };
	let mode: "solo" | "auto" | "lead" = "auto";
	let branchStrategy: string | null | undefined;
	let exited = false;

	const smallTui = {
		terminal: { rows: 24, columns: 80 },
		requestRender() {},
	} as unknown as TUI;

	const view = new HeraldConfigView(
		{
			configPath: () => "/tmp/nonexistent-herald-strategy-test.json",
			getConfig: () => currentConfig,
			applyGlobalConfig: () => assert.fail("Branch selection must not change global config"),
			mode: () => mode,
			setMode: () => assert.fail("Strategy selection must not change mode"),
			hasModeOverride: () => false,
			resetMode: () => assert.fail("Strategy reset must not reset mode"),
			strategy: () => branchStrategy,
			setStrategy: (value) => {
				if (typeof value === "string")
					assert.ok(Object.hasOwn(currentConfig.strategies ?? {}, value), "Cannot activate a missing strategy");
				branchStrategy = value;
			},
			getBranchOverride: () => undefined,
			setBranchOverride: () => {},
			parentChoice: () => ({ provider: "offline", model: "mock", thinking: "off" }),
			listCatalogModels: () => sampleModels,
			installedTools: () => [],
		},
		smallTui,
		mockTheme,
		() => {
			exited = true;
		},
		"session",
	);

	// 1. Hidden when no strategies are configured and no branch override exists
	const hiddenRender = view.render(80).join("\n");
	assert.doesNotMatch(hiddenRender, /Lead strategy/);

	// 2. Hot-reload adds strategies; row appears right after Delegation mode
	currentConfig = {
		...currentConfig,
		strategy: "careful",
		strategies: {
			careful: { description: "Prefer manual review before merge", prompt: secretPrompt },
			fast: { description: "Bias toward quick repair loops", prompt: `${secretPrompt}_FAST` },
		},
	};

	const lines80 = view.render(80);
	assert.ok(lines80.length <= 24, `expected <= 24 rows at 80x24, got ${lines80.length}`);
	for (const line of lines80) {
		assert.ok(line.length <= 80, `expected line width <= 80, got ${line.length}: ${line}`);
	}
	const nonLeadText = lines80.join("\n");
	assert.match(nonLeadText, /Lead strategy/);
	assert.match(nonLeadText, /careful/);
	assert.match(nonLeadText, /paused \(lead only\)|inactive.*lead only/i);
	assert.equal(nonLeadText.includes(secretPrompt), false);

	// Move down once from Delegation mode -> Lead strategy
	view.handleInput("\x1b[B");
	const focusedNonLead = view.render(80).join("\n");
	assert.match(focusedNonLead, /Prefer manual review before merge/);
	assert.equal(focusedNonLead.includes(secretPrompt), false);

	// Open Lead strategy menu in non-lead mode: verify options & 80x24 fit & no prompt leak
	view.handleInput("\r");
	const menuLines = view.render(80);
	assert.ok(menuLines.length <= 24, `expected menu <= 24 rows at 80x24, got ${menuLines.length}`);
	for (const line of menuLines) {
		assert.ok(line.length <= 80, `expected menu line width <= 80, got ${line.length}: ${line}`);
	}
	const menuText = menuLines.join("\n");
	assert.match(menuText, /inherit/i);
	assert.match(menuText, /off/i);
	assert.match(menuText, /careful.*Prefer manual review before merge/);
	assert.match(menuText, /fast.*Bias toward quick repair loops/);
	assert.equal(menuText.includes(secretPrompt), false);

	// Esc closes menu without exiting settings view
	view.handleInput("\x1b");
	assert.equal(exited, false);

	// Re-open menu and preselect "fast" (options: 0=inherit, 1=off, 2=careful, 3=fast)
	view.handleInput("\r");
	view.handleInput("\x1b[B");
	view.handleInput("\x1b[B");
	view.handleInput("\x1b[B");
	view.handleInput("\r");
	assert.equal(branchStrategy, "fast");
	assert.equal(mode, "auto");

	// Select explicit off (options: 0=inherit, 1=off, 2=careful, 3=fast; cursor starts at 3=fast)
	view.handleInput("\r");
	view.handleInput("\x1b[A");
	view.handleInput("\x1b[A");
	view.handleInput("\r");
	assert.equal(branchStrategy, null);
	assert.equal(mode, "auto");

	// Press R to reset back to inherit (undefined)
	view.handleInput("R");
	assert.equal(branchStrategy, undefined);

	// Switch to lead mode (directly via state) and verify unavailable override does not fall back
	mode = "lead";
	branchStrategy = "deleted-strategy";
	const unavailText = view.render(80).join("\n");
	assert.match(unavailText, /deleted-strategy/);
	assert.match(unavailText, /unavailable/i);
	assert.doesNotMatch(unavailText, /paused \(lead only\)/i);

	// Opening menu on unavailable override and pressing Enter preserves it (no fallback)
	view.handleInput("\r");
	view.handleInput("\r");
	assert.equal(branchStrategy, "deleted-strategy");

	// Hot-reload removes "fast" while branch selects "fast" -> shows unavailable
	branchStrategy = "fast";
	currentConfig = {
		...currentConfig,
		strategies: {
			careful: { description: "Prefer manual review before merge", prompt: secretPrompt },
		},
	};
	const afterReload = view.render(80).join("\n");
	assert.match(afterReload, /fast.*unavailable/i);

	// Reset back to inherit, clear strategies -> row hides cleanly
	view.handleInput("R");
	assert.equal(branchStrategy, undefined);
	currentConfig = { ...currentConfig, strategy: undefined, strategies: undefined };
	const hiddenAgain = view.render(80).join("\n");
	assert.doesNotMatch(hiddenAgain, /Lead strategy/);

	// Esc exits view, dispose ignores further input
	view.handleInput("\x1b");
	assert.equal(exited, true);
	view.dispose();
});

test("buildHeraldCompletions and formatHeraldCommandHelp cover /herald strategy without leaking prompts", () => {
	const secretPrompt = "TOP_SECRET_STRATEGY_PROMPT_BODY";
	const ctx = {
		mode: "lead" as const,
		config: {
			profiles: {},
			strategy: "careful",
			strategies: {
				careful: { description: "Prefer manual review", prompt: secretPrompt },
				rapid: { description: "Prefer fast repair", prompt: `${secretPrompt}_2` },
			},
		},
		jobs: [],
		models: sampleModels,
	};

	const help = formatHeraldCommandHelp();
	assert.match(help, /\/herald strategy \[<name>\|show <name>\|off\|reset\]/);

	const root = buildHeraldCompletions("", ctx);
	assert.ok(root?.some((item) => item.label === "strategy" && item.value === "strategy "));

	const firstLevel = buildHeraldCompletions("strategy ", ctx);
	assert.ok(firstLevel);
	assert.deepEqual(
		firstLevel.map((item) => item.label),
		["careful", "rapid", "show", "off", "reset"],
	);
	assert.equal(firstLevel.find((i) => i.label === "careful")?.description, "Prefer manual review");
	assert.equal(firstLevel.find((i) => i.label === "show")?.value, "strategy show ");
	assert.equal(firstLevel.find((i) => i.label === "off")?.value, "strategy off");
	assert.equal(firstLevel.find((i) => i.label === "reset")?.value, "strategy reset");

	const showAll = buildHeraldCompletions("strategy show ", ctx);
	assert.deepEqual(
		showAll?.map((item) => ({ value: item.value, label: item.label, description: item.description })),
		[
			{ value: "strategy show careful", label: "careful", description: "Prefer manual review" },
			{ value: "strategy show rapid", label: "rapid", description: "Prefer fast repair" },
		],
	);

	const showFiltered = buildHeraldCompletions("strategy show ra", ctx);
	assert.deepEqual(
		showFiltered?.map((item) => item.value),
		["strategy show rapid"],
	);

	const serialized = JSON.stringify({ firstLevel, showAll, showFiltered });
	assert.equal(serialized.includes(secretPrompt), false);

	// Empty strategies config
	const emptyCtx = { ...ctx, config: { profiles: {} } };
	assert.equal(buildHeraldCompletions("strategy show ", emptyCtx), null);
	assert.deepEqual(
		buildHeraldCompletions("strategy ", emptyCtx)?.map((i) => i.label),
		["show", "off", "reset"],
	);
});
