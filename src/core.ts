import { execFile } from "node:child_process";
import { existsSync, type FSWatcher, watch } from "node:fs";
import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { gitHeadIdentity, sourceRevision } from "./checks.ts";
import { allowsMcpTools, allowsSkillTool, CHILD_EXCLUDED_TOOLS, type CodemodeOnlyMode, modelChoice } from "./config.ts";
import {
	type CoreClient,
	CoreError,
	core,
	eventsFor,
	LaunchUncertain,
	localAddress,
	type RpcClient,
} from "./core-rpc.ts";
import { DETACHED_REF, type DetachedWorkRecord } from "./detached.ts";
import { type EmacsExecRunner, splitHandoffTerminalInEmacs } from "./emacs.ts";
import { errorMessage, readJson, readOptional, WakeSignal, writeJsonAtomic } from "./io.ts";
import { buildTargetFilesOutline } from "./outline.ts";
import type { PeerChildConfig } from "./peer.ts";
import {
	applyReport,
	type ChildPreview,
	type ChildResult,
	POLL_INTERVAL_MS,
	readChildPreview,
	readChildResult,
} from "./protocol.ts";
import { validateRepairPath } from "./repair.ts";
import { resolveScope, scopeBrief } from "./scope.ts";
import {
	type HeraldLaunchConfig,
	type ModelChoice,
	measurePrefix,
	type RunDetails,
	sanitizeInline,
	type TaskAuthority,
	type TaskPurpose,
	type TaskScope,
	UnconfirmedExit,
	uuid,
	type Workspace,
} from "./types.ts";
import { childWorktreeEnv } from "./worktree.ts";

// Re-export RPC primitives to preserve the public core module facade.
export { CoreClient, CoreError, core, LaunchUncertain, localAddress, type RpcClient } from "./core-rpc.ts";

// ---------------------------------------------------------------------------
// Terminal & launch types
// ---------------------------------------------------------------------------

export interface CoreTerminal {
	address: string;
	state: "live" | "finished";
	parent: string | null;
	labels: Record<string, string>;
	created_ms: number;
	cwd: string;
	keep: boolean;
	status: { state: string; msg?: string; kind?: string | null } | null;
	exit_code: number | null;
	reason: string | null;
}

export interface CoreTarget {
	version: 2;
	backend: "hc";
	coreId: string;
	socket: string;
	parentSessionId: string;
	agentId: string;
	runId: string;
	terminalId: string;
	parentTerminalId?: string;
	createdMs: number;
	cwd: string;
}

export type CoreIntent = Omit<CoreTarget, "terminalId" | "createdMs">;

export interface CoreLaunch {
	agent: {
		id: string;
		parentId: string;
		name: string;
		cwd: string;
		trusted: boolean;
		profile?: string;
	};
	runDir: string;
	sessionDir: string;
	sessionFile?: string;
	forked?: boolean;
	handoff?: boolean;
	outliveParent?: boolean;
	split?: boolean;
	task: string;
	checks?: string[];
	purpose?: TaskPurpose;
	scope?: TaskScope;
	authority?: TaskAuthority;
	stagedOutputsDir?: string;
	contractFile?: string;
	workspace?: Workspace;
	isolated?: boolean;
	reviewTarget?: string;
	previousReviewHead?: string;
	contextFiles?: string[];
	exclusiveGroup?: string;
	repairPath?: string;
	peerConfig?: PeerChildConfig;
	selection: ModelChoice & {
		allowedTools?: string[];
		excludedTools?: string[];
		disableSkills?: boolean;
		codemodeOnly?: CodemodeOnlyMode;
		preflightChecks?: string[];
		systemPrompt?: string;
		sources: HeraldLaunchConfig["sources"];
	};
	allowCrossProviderResume?: boolean;
}

export type Executor = (
	launch: CoreLaunch,
	signal: AbortSignal,
	publish: (details: RunDetails) => void,
) => Promise<RunDetails>;

interface HostEnvironment {
	invocation: string[];
	agentDir: string;
}

export interface DetachedCoordinatorLaunchInput {
	detachedId: string;
	token: string;
	runnerParentId: string;
	runnerDir: string;
	workId: string;
	origin: string;
	task: string;
	selection: ModelChoice;
	extensionPath: string;
	configPath: string;
	client?: Pick<CoreClient, "call" | "identity" | "socket">;
	host?: HostEnvironment;
	signal?: AbortSignal;
}

export interface DetachedCoordinatorLaunchResult {
	coreId: string;
	socket: string;
	terminalId: string;
	createdMs: number;
}

export type DetachedCoordinatorLauncher = (
	input: DetachedCoordinatorLaunchInput,
) => Promise<DetachedCoordinatorLaunchResult>;

// ---------------------------------------------------------------------------
// Terminal ownership, reconciliation & crash exit recovery
// ---------------------------------------------------------------------------

const CORE_UNAVAILABLE_LIMIT_MS = 10_000;
const FINALIZING_EXIT_TIMEOUT_MS = 10_000;
const FORWARDED_ENV_VARS = ["PATH", "SHELL", "LANG", "LC_CTYPE", "PI_OFFLINE"] as const;
const INTENT_MATCH_FIELDS = ["agentId", "coreId", "socket", "parentTerminalId", "cwd"] as const;
function isAbsolutePath(value: unknown): value is string {
	return typeof value === "string" && path.isAbsolute(value);
}

function coreLabels(target: Pick<CoreTarget, "parentSessionId" | "agentId" | "runId">): Record<string, string> {
	return {
		"herald.session": target.parentSessionId,
		"herald.agent": target.agentId,
		"herald.run": target.runId,
	};
}

function isValidCoreIntent(value: unknown, runDir: string): value is CoreIntent {
	const intent = value as Partial<CoreIntent> | null;
	return Boolean(
		intent?.version === 2 &&
			intent.backend === "hc" &&
			typeof intent.coreId === "string" &&
			intent.coreId &&
			typeof intent.socket === "string" &&
			(!intent.socket || path.isAbsolute(intent.socket)) &&
			(intent.parentTerminalId === undefined || localAddress.test(String(intent.parentTerminalId))) &&
			isAbsolutePath(intent.cwd) &&
			uuid.test(String(intent.agentId)) &&
			intent.runId === path.basename(runDir) &&
			uuid.test(intent.runId) &&
			intent.parentSessionId === path.basename(path.resolve(runDir, "../..")),
	);
}

export function terminalMatches(value: unknown, target: CoreTarget): value is CoreTerminal {
	const terminal = value as CoreTerminal | null;
	return Boolean(
		terminal &&
			localAddress.test(target.terminalId) &&
			terminal.address === target.terminalId &&
			!terminal.keep &&
			(terminal.state === "live" || terminal.state === "finished") &&
			terminal.created_ms === target.createdMs &&
			terminal.cwd === target.cwd &&
			terminal.parent === (target.parentTerminalId ?? null) &&
			Object.entries(coreLabels(target)).every(([key, expected]) => terminal.labels?.[key] === expected),
	);
}

export function formatAttachCommand(target: Pick<CoreTarget, "socket" | "terminalId">): string {
	if (!target.socket) return `hc attach ${target.terminalId}`;
	const escapedSocket = target.socket.replace(/'/g, `'"'"'`);
	return `env HC_SOCKET='${escapedSocket}' hc attach ${target.terminalId}`;
}

export async function readCoreTarget(runDir: string): Promise<CoreTarget | undefined> {
	const saved = await readJson<CoreTarget>(path.join(runDir, "target.json"));
	if (
		isValidCoreIntent(saved, runDir) &&
		localAddress.test(String(saved.terminalId)) &&
		Number.isSafeInteger(saved.createdMs) &&
		saved.createdMs >= 0
	) {
		return saved;
	}
	return undefined;
}

export async function readLaunchedTarget(runDir: string): Promise<CoreTarget | undefined> {
	const [intent, target] = await Promise.all([
		readJson<unknown>(path.join(runDir, "hc-launch.json")),
		readCoreTarget(runDir),
	]);
	if (!target || !isValidCoreIntent(intent, runDir)) return undefined;
	return INTENT_MATCH_FIELDS.every((key) => intent[key] === target[key]) ? target : undefined;
}

async function writeExitCode(
	runDir: string,
	code: number,
	proof: "not-launched" | "finished" | "unconfirmed",
): Promise<void> {
	await writeJsonAtomic(path.join(runDir, "exit-code"), code);
	if (code === -1 && proof !== "unconfirmed") await writeJsonAtomic(path.join(runDir, "exit-proof.json"), proof);
}

async function fetchOwnedTerminal(client: RpcClient, target: CoreTarget): Promise<CoreTerminal> {
	if (target.socket !== client.socket || !localAddress.test(target.terminalId)) {
		throw new Error("Core endpoint or terminal changed.");
	}
	const terminal = await client.call<CoreTerminal>("terminal.get", { terminal: target.terminalId }, target.coreId);
	if (!terminalMatches(terminal, target)) {
		throw new Error("hc terminal ownership changed.");
	}
	return terminal;
}

function identifyTerminal(intent: CoreIntent, record: CoreTerminal): CoreTarget {
	const target: CoreTarget = { ...intent, terminalId: record.address, createdMs: record.created_ms };
	if (!Number.isSafeInteger(target.createdMs) || !terminalMatches(record, target)) {
		throw new Error("Invalid hc terminal.run identity.");
	}
	return target;
}

async function reconcileTerminal(client: RpcClient, intent: CoreIntent): Promise<CoreTarget> {
	if (intent.socket !== client.socket) throw new Error("Core endpoint changed.");
	const { terminals } = await client.call<{ terminals: CoreTerminal[] }>(
		"terminal.list",
		{ all: true, labels: coreLabels(intent) },
		intent.coreId,
	);
	if (terminals.length !== 1 || !terminals[0]) {
		throw new Error("Missing or ambiguous hc run. No second launch attempted.");
	}
	return identifyTerminal(intent, terminals[0]);
}

async function recordTerminalExit(runDir: string, terminal: CoreTerminal): Promise<number> {
	if (terminal.state !== "finished") throw new Error("hc has not confirmed terminal exit.");
	const code =
		terminal.reason === "exited" && Number.isInteger(terminal.exit_code) ? (terminal.exit_code as number) : -1;
	await writeExitCode(runDir, code, "finished");
	return code;
}

export async function recoverCoreExit(
	runDir: string,
	client: RpcClient = core,
	options: { requireFinished?: boolean } = {},
): Promise<boolean> {
	try {
		const intent = await readJson<unknown>(path.join(runDir, "hc-launch.json"));
		if (!isValidCoreIntent(intent, runDir) || intent.socket !== client.socket) return false;

		const savedTarget = await readCoreTarget(runDir);
		if (savedTarget && INTENT_MATCH_FIELDS.some((field) => intent[field] !== savedTarget[field])) {
			return false;
		}

		const target = savedTarget ?? (await reconcileTerminal(client, intent));
		const terminal = await fetchOwnedTerminal(client, target).catch((error) => {
			if (savedTarget && error instanceof CoreError && error.kind === "not_found") return undefined;
			return Promise.reject(error);
		});

		if (!terminal) {
			if (options.requireFinished) return false;
			await writeExitCode(runDir, -1, "unconfirmed");
			return true;
		}
		if (terminal.state !== "finished") return false;
		if (!savedTarget) await writeJsonAtomic(path.join(runDir, "target.json"), target);
		await recordTerminalExit(runDir, terminal);
		return true;
	} catch {
		return false;
	}
}

export async function releaseCoreTerminal(
	runDir: string,
	options: { force?: boolean } = {},
	client: RpcClient = core,
): Promise<"removed" | "already-removed" | "skipped"> {
	const target = await readCoreTarget(runDir);
	const exitCode = await readOptional(path.join(runDir, "exit-code"));
	if (!target || exitCode === undefined) return "skipped";

	if (!options.force) {
		if (exitCode.trim() !== "0") return "skipped";
		const result = await readChildResult(path.join(runDir, "result.json")).catch(() => undefined);
		if (result?.status !== "completed") return "skipped";
	}

	let terminal: CoreTerminal;
	try {
		terminal = await fetchOwnedTerminal(client, target);
	} catch (error) {
		if (error instanceof CoreError && error.kind === "not_found") return "already-removed";
		return "skipped";
	}

	if (terminal.state !== "finished" || terminal.keep) return "skipped";
	await client.call("terminal.rm", { terminal: target.terminalId }, target.coreId);
	return "removed";
}

export async function sendCoreTerminalInput(
	runDir: string,
	input: { text?: string; keys?: string[] },
	client: RpcClient = core,
): Promise<{ terminalId: string }> {
	const target = await readCoreTarget(runDir);
	if (!target) throw new Error("No verified hc target for this run.");
	const terminal = await fetchOwnedTerminal(client, target);
	if (terminal.state !== "live") {
		throw new Error("Worker terminal is no longer live.");
	}
	if (input.keys?.length) {
		await client.call("terminal.keys", { terminal: target.terminalId, keys: input.keys }, target.coreId);
	} else if (input.text !== undefined) {
		await client.call(
			"terminal.send",
			{ terminal: target.terminalId, text: input.text, force: true, wait: false },
			target.coreId,
		);
	} else {
		throw new Error("Provide text or keys for terminal input.");
	}
	return { terminalId: target.terminalId };
}

// ---------------------------------------------------------------------------
// Core terminal executor
// ---------------------------------------------------------------------------

function defaultPiInvocation(): string[] {
	if (process.argv[1] && existsSync(process.argv[1])) {
		return [process.execPath, path.resolve(process.argv[1])];
	}
	const binaryName = path.basename(process.execPath);
	return [/^(node|bun)(\.exe)?$/.test(binaryName) ? "pi" : process.execPath];
}

function buildChildEnvironment(
	launch: CoreLaunch,
	systemPromptFile: string | undefined,
	host: HostEnvironment,
	reviewSnapshot?: { snapshotRevision: string; snapshotHead?: string },
): Record<string, string> {
	if (launch.handoff) {
		const env: Record<string, string> = {
			PI_CODING_AGENT_DIR: host.agentDir,
		};
		for (const key of FORWARDED_ENV_VARS) {
			const value = process.env[key];
			if (value && (key !== "PI_OFFLINE" || value === "1")) env[key] = value;
		}
		if (launch.isolated) {
			Object.assign(env, childWorktreeEnv());
		}
		return env;
	}

	const { runDir, sessionFile, selection } = launch;
	const childChecks =
		launch.repairPath !== undefined
			? []
			: [...new Set([...(selection.preflightChecks ?? []), ...(launch.checks ?? [])])];
	const env: Record<string, string> = {
		PI_HERALD_CHILD: "1",
		PI_HERALD_PURPOSE: launch.purpose ?? "execute",
		PI_HERALD_CHECKS: JSON.stringify(childChecks),
		PI_HERALD_OWNER_PID: String(process.pid),
		PI_CODING_AGENT_DIR: host.agentDir,
		PI_HERALD_RESULT: path.join(runDir, "result.json"),
		PI_HERALD_SYSTEM_PROMPT_FILE: systemPromptFile ?? "",
		PI_HERALD_ALLOWED_TOOLS: selection.allowedTools ? JSON.stringify(selection.allowedTools) : "",
	};
	if (launch.repairPath !== undefined) {
		env.PI_HERALD_REPAIR_PATH = launch.repairPath;
	}
	if (launch.peerConfig && launch.repairPath === undefined) {
		env.PI_HERALD_PEERS = JSON.stringify(launch.peerConfig);
	}
	if (reviewSnapshot !== undefined) {
		env.PI_HERALD_REVIEW_SNAPSHOT_REVISION = reviewSnapshot.snapshotRevision;
		if (reviewSnapshot.snapshotHead !== undefined) {
			env.PI_HERALD_REVIEW_SNAPSHOT_HEAD = reviewSnapshot.snapshotHead;
		}
	}

	const requiresStrictModelCheck =
		launch.repairPath !== undefined ||
		Boolean(sessionFile) ||
		Object.values(selection.sources).some((source) => source !== "parent");
	if (requiresStrictModelCheck) {
		env.PI_HERALD_LAUNCH_MODEL = JSON.stringify({
			target: modelChoice(selection),
			requirePhysical: Boolean(sessionFile) && !launch.allowCrossProviderResume,
		});
	}

	for (const key of FORWARDED_ENV_VARS) {
		const value = process.env[key];
		if (value && (key !== "PI_OFFLINE" || value === "1")) env[key] = value;
	}
	if (launch.isolated) {
		Object.assign(env, childWorktreeEnv());
	}
	if (launch.forked) {
		env.PI_HERALD_FORKED = "1";
	}
	if (selection.codemodeOnly) {
		env.PI_HERALD_CODEMODE_ONLY = selection.codemodeOnly === "lookup" ? "lookup" : "1";
	}
	if (launch.authority !== undefined) {
		env.PI_HERALD_AUTHORITY = launch.authority;
	}
	if (launch.stagedOutputsDir !== undefined) {
		env.PI_HERALD_STAGED_OUTPUTS_DIR = launch.stagedOutputsDir;
	}
	if (launch.contractFile !== undefined) {
		env.PI_HERALD_CONTRACT_FILE = launch.contractFile;
	}
	return env;
}

function buildTerminalRunParams(
	launch: CoreLaunch,
	intent: CoreIntent,
	extensionPath: string,
	systemPromptFile: string | undefined,
	host: HostEnvironment,
	reviewSnapshot?: { snapshotRevision: string; snapshotHead?: string },
): Record<string, unknown> {
	const { agent, runDir, sessionDir, sessionFile, selection } = launch;
	const slug =
		agent.name
			.toLowerCase()
			.replace(/[^a-z0-9_-]/g, "")
			.slice(0, 18) || "worker";

	const cliFlags = [
		["--provider", selection.provider],
		["--model", selection.model],
		["--thinking", selection.thinking],
		["--session-dir", sessionDir],
		[sessionFile ? "--session" : "--session-id", sessionFile ?? agent.id],
		["--name", launch.handoff ? `handoff-${agent.name}` : `herald-${agent.name}`],
	];
	if (launch.handoff) {
		if (systemPromptFile) cliFlags.push(["--append-system-prompt", systemPromptFile]);
	} else {
		const baseExcludes = selection.excludedTools?.length ? selection.excludedTools : CHILD_EXCLUDED_TOOLS.split(",");
		const excludeList = (
			launch.authority === "read" || launch.authority === "artifact"
				? [...new Set([...baseExcludes, "write", "edit", "bash"])]
				: baseExcludes
		).join(",");
		cliFlags.push(
			["--exclude-tools", excludeList],
			["--no-themes"],
			["--no-prompt-templates"],
			["--extension", extensionPath],
		);
		if (
			launch.repairPath !== undefined ||
			selection.disableSkills === true ||
			(selection.disableSkills === undefined && !allowsSkillTool(selection.allowedTools))
		) {
			cliFlags.push(["--no-skills"]);
		}
	}
	if (launch.repairPath !== undefined || !allowsMcpTools(selection.allowedTools)) {
		cliFlags.push(["--no-mcp"]);
	}

	return {
		argv: [
			...host.invocation,
			...cliFlags.flat(),
			agent.trusted ? "--approve" : "--no-approve",
			`@${path.join(runDir, "task.md")}`,
		],
		cwd: agent.cwd,
		env: buildChildEnvironment(launch, systemPromptFile, host, reviewSnapshot),
		name: `h-${slug}-${intent.runId.slice(0, 8)}`,
		parent: intent.parentTerminalId,
		no_parent: !intent.parentTerminalId || launch.outliveParent === true,
		wait: false,
		no_notify: true,
		rm: false,
		keep: false,
		outlive_parent: launch.handoff === true || launch.outliveParent === true,
		labels: {
			...coreLabels(intent),
			"herald.profile": agent.profile ?? "worker",
			"herald.name": agent.name,
			...(launch.handoff ? { "herald.handoff": "1" } : {}),
		},
	};
}

async function launchOrReconcileTerminal(
	client: CoreClient,
	intent: CoreIntent,
	params: Record<string, unknown>,
	runDir: string,
	signal: AbortSignal,
): Promise<CoreTarget> {
	// Persist launch intent before calling Core so crash recovery can reconcile an uncertain reply.
	signal.throwIfAborted();
	await writeJsonAtomic(path.join(runDir, "hc-launch.json"), intent);

	try {
		signal.throwIfAborted();
		const started = await client.call<CoreTerminal>("terminal.run", params, intent.coreId);
		try {
			return identifyTerminal(intent, started);
		} catch (error) {
			throw new LaunchUncertain(String(error));
		}
	} catch (error) {
		if (!(error instanceof LaunchUncertain)) {
			const rejected = error instanceof CoreError && error.rejectedBeforeSpawn;
			await writeExitCode(runDir, -1, rejected ? "not-launched" : "unconfirmed");
			throw error;
		}
		try {
			return await reconcileTerminal(client, intent);
		} catch (cause) {
			throw new UnconfirmedExit(`${error.message} ${String(cause)} Inspect ${runDir}`);
		}
	}
}

function buildProgressUpdate(
	terminal: CoreTerminal | undefined,
	report: ChildResult | undefined,
	preview: ChildPreview | undefined,
): Partial<RunDetails> {
	const terminalStatus = terminal?.status;
	const prompt =
		!report && terminalStatus?.state === "blocked"
			? {
					kind: terminalStatus.kind ?? undefined,
					message: sanitizeInline(terminalStatus.msg || "Waiting for terminal input").slice(0, 256),
				}
			: undefined;

	let status: RunDetails["status"] = "running";
	if (report) status = "finalizing";
	else if (prompt) status = "blocked";

	const metrics = report?.metrics ?? preview?.metrics;
	return {
		status,
		prompt,
		selected: report?.selected ?? preview?.selected,
		observed: report?.observed ?? preview?.observed,
		...(report?.observed ?? preview?.observed),
		pane: preview?.text,
		usage: report?.usage ?? preview?.usage,
		...(metrics && { metrics }),
		recentSteps: report?.recentSteps ?? preview?.recentSteps,
	};
}

async function monitorTerminal(
	client: CoreClient,
	target: CoreTarget,
	parentSessionId: string,
	runDir: string,
	signal: AbortSignal,
	onProgress: (patch: Partial<RunDetails>) => void,
): Promise<CoreTerminal> {
	const resultPath = path.join(runDir, "result.json");
	const previewPath = path.join(runDir, "preview.json");
	const wakeSignal = new WakeSignal();

	const stopWatching =
		typeof client.subscribe === "function"
			? eventsFor(client).watch(target.coreId, parentSessionId, target.terminalId, () => wakeSignal.wake())
			: undefined;
	let dirWatcher: FSWatcher | undefined;
	try {
		dirWatcher = watch(runDir, () => wakeSignal.wake());
		dirWatcher.on("error", () => {});
		dirWatcher.unref?.();
	} catch {
		dirWatcher = undefined;
	}

	let cachedPreview: ChildPreview | undefined;
	let cachedPreviewStat: { mtimeMs: number; size: number; ino: number } | undefined;
	const readCachedPreview = async (): Promise<ChildPreview | undefined> => {
		try {
			const info = await stat(previewPath);
			if (
				cachedPreviewStat &&
				cachedPreviewStat.mtimeMs === info.mtimeMs &&
				cachedPreviewStat.size === info.size &&
				cachedPreviewStat.ino === info.ino
			) {
				return cachedPreview;
			}
			const nextPreview = await readChildPreview(previewPath);
			cachedPreview = nextPreview;
			cachedPreviewStat = { mtimeMs: info.mtimeMs, size: info.size, ino: info.ino };
			return nextPreview;
		} catch {
			cachedPreview = undefined;
			cachedPreviewStat = undefined;
			return undefined;
		}
	};

	try {
		let report: ChildResult | undefined;
		let reportingSince = 0;
		let unavailableSince = 0;
		let previousSignature = "";

		for (;;) {
			signal.throwIfAborted();

			let terminal: CoreTerminal | undefined;
			try {
				terminal = await fetchOwnedTerminal(client, target);
				unavailableSince = 0;
			} catch (error) {
				unavailableSince ||= Date.now();
				const identityChanged = error instanceof CoreError && error.kind === "identity";
				if (identityChanged || Date.now() - unavailableSince >= CORE_UNAVAILABLE_LIMIT_MS) {
					throw error;
				}
			}

			if (terminal?.state === "finished") return terminal;

			const [nextReport, preview] = await Promise.all([
				report ? Promise.resolve(report) : readChildResult(resultPath),
				readCachedPreview(),
			]);
			report = nextReport;

			if (report) {
				reportingSince ||= Date.now();
				if (Date.now() - reportingSince > FINALIZING_EXIT_TIMEOUT_MS) {
					throw new Error("Child reported a result but did not exit within 10 seconds.");
				}
			}

			const patch = buildProgressUpdate(terminal, report, preview);
			const signature = JSON.stringify(patch);
			if (signature !== previousSignature) {
				previousSignature = signature;
				onProgress(patch);
			}

			await wakeSignal.wait(POLL_INTERVAL_MS, signal);
		}
	} finally {
		try {
			dirWatcher?.close();
		} catch {}
		stopWatching?.();
	}
}

async function terminateAndConfirmExit(
	client: CoreClient,
	target: CoreTarget,
	runDir: string,
	causeMessage: string,
): Promise<CoreTerminal> {
	try {
		const current = await fetchOwnedTerminal(client, target);
		const finished =
			current.state === "finished"
				? current
				: await client.call<CoreTerminal>("terminal.kill", { terminal: target.terminalId }, target.coreId);
		if (!terminalMatches(finished, target) || finished.state !== "finished") {
			throw new Error("Could not verify terminal exit.");
		}
		await recordTerminalExit(runDir, finished);
		return finished;
	} catch (stopError) {
		throw new UnconfirmedExit(`${causeMessage}\nCannot confirm worker exit: ${String(stopError)}. Inspect ${runDir}`);
	}
}

const execFileAsync = promisify(execFile);
const REVIEW_GIT_TIMEOUT_MS = 10_000;
const REVIEW_GIT_MAX_BUFFER = 4 * 1024 * 1024;
const REVIEW_SNAPSHOT_MAX_BYTES = 1024 * 1024;
const REVIEW_INLINE_DIFF_MAX_BYTES = 32 * 1024;
const REVIEW_SNAPSHOT_TRUNCATED_SUFFIX = "\n[Diff snapshot truncated at 1 MiB; use read on individual files.]\n";
const REVIEW_GIT_PREFIX = [
	"--no-optional-locks",
	"--no-replace-objects",
	"--literal-pathspecs",
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.hooksPath=/dev/null",
] as const;
const REVIEW_BASE_REFS = ["origin/HEAD", "refs/heads/main", "refs/heads/master"] as const;

async function runReviewGit(
	cwd: string,
	args: readonly string[],
	signal?: AbortSignal,
): Promise<{ ok: boolean; stdout: string; truncated?: boolean }> {
	signal?.throwIfAborted();
	try {
		const { stdout } = await execFileAsync("git", [...REVIEW_GIT_PREFIX, ...args], {
			cwd,
			env: {
				PATH: process.env.PATH,
				LC_ALL: "C",
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_ATTR_NOSYSTEM: "1",
				GIT_ALLOW_PROTOCOL: "",
				GIT_NO_LAZY_FETCH: "1",
			},
			encoding: "utf8",
			timeout: REVIEW_GIT_TIMEOUT_MS,
			maxBuffer: REVIEW_GIT_MAX_BUFFER,
			signal,
		});
		return { ok: true, stdout };
	} catch (error) {
		if (signal?.aborted) throw error;
		const partial =
			error && typeof error === "object" && "stdout" in error && typeof error.stdout === "string" ? error.stdout : "";
		const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
		if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && partial) {
			return { ok: true, stdout: partial, truncated: true };
		}
		return { ok: false, stdout: "" };
	}
}

function snapshotCandidate(diffHeading: string, diffText: string): string | undefined {
	const trimmed = diffText.trim();
	if (!trimmed || trimmed === "(no diff)" || trimmed.startsWith("(unavailable:")) return undefined;
	return `Diff (${diffHeading}):\n\`\`\`diff\n${trimmed}\n\`\`\``;
}

export async function captureReviewSnapshotInfo(
	cwd: string,
	runDir: string,
	scopePaths?: readonly string[],
	signal?: AbortSignal,
	previousReviewHead?: string,
): Promise<{ diffPath: string; snapshotRevision: string; snapshotHead?: string; inlineDiff?: string } | undefined> {
	const inside = await runReviewGit(cwd, ["rev-parse", "--is-inside-work-tree"], signal);
	if (!inside.ok || inside.stdout.trim() !== "true") return undefined;

	const realCwd = await realpath(cwd).catch(() => cwd);
	let effectivePaths: string[] = ["."];
	let scopeFailed = false;
	if (scopePaths?.length) {
		const resolved = await resolveScope(realCwd, { access: "read", paths: [...scopePaths] }).catch(() => undefined);
		if (resolved) {
			effectivePaths = resolved.roots.map((root) => path.relative(realCwd, root) || ".");
		} else {
			effectivePaths = [...scopePaths];
			scopeFailed = true;
		}
	}

	const [revBefore, headBefore] = await Promise.all([sourceRevision(realCwd), gitHeadIdentity(realCwd)]);
	signal?.throwIfAborted();

	const pathArgs = ["--", ...effectivePaths];
	const headRes = await runReviewGit(cwd, ["rev-parse", "--verify", "HEAD"], signal);
	const headOid = headRes.ok ? headRes.stdout.trim() : "";
	const headRef = headOid ? (await runReviewGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], signal)).stdout.trim() : "";

	const statusRes = await runReviewGit(cwd, ["status", "--short", "--untracked-files=all", ...pathArgs], signal);
	let statusText: string;
	if (!statusRes.ok) {
		statusText = "(unavailable: git status failed)";
	} else if (statusRes.truncated) {
		const trimmed = statusRes.stdout.trimEnd();
		statusText = trimmed ? `${trimmed}\n[status output truncated]` : "[status output truncated]";
	} else {
		statusText = statusRes.stdout.trimEnd() || "(clean)";
	}

	let logText = "(no commits)";
	if (headOid) {
		const logRes = await runReviewGit(cwd, ["log", "-n", "10", "--oneline", "--no-decorate", ...pathArgs], signal);
		if (!logRes.ok) {
			logText = "(unavailable: git log failed)";
		} else if (logRes.truncated) {
			const trimmed = logRes.stdout.trimEnd();
			logText = trimmed ? `${trimmed}\n[log output truncated]` : "[log output truncated]";
		} else {
			logText = logRes.stdout.trimEnd() || "(no commits)";
		}
	}

	let diffHeading = "working tree";
	let diffText = "";
	if (headOid) {
		const working = await runReviewGit(
			cwd,
			["diff", "--no-ext-diff", "--no-textconv", "--no-color", "HEAD", ...pathArgs],
			signal,
		);
		if (!working.ok) {
			diffText = "(unavailable: git diff failed)";
		} else if (working.truncated) {
			diffText = `${working.stdout.trimEnd()}\n[working diff truncated]`;
		} else if (working.stdout.trim()) {
			diffText = working.stdout.trimEnd();
		} else {
			let capturedBranchDiff = false;
			for (const baseRef of REVIEW_BASE_REFS) {
				const resolved = await runReviewGit(cwd, ["rev-parse", "--verify", `${baseRef}^{commit}`], signal);
				if (!resolved.ok) continue;
				const mergeBaseRes = await runReviewGit(cwd, ["merge-base", resolved.stdout.trim(), "HEAD"], signal);
				const mergeBase = mergeBaseRes.ok ? mergeBaseRes.stdout.trim() : "";
				if (mergeBase && mergeBase !== headOid) {
					diffHeading = `${mergeBase}..HEAD`;
					const branchDiff = await runReviewGit(
						cwd,
						["diff", "--no-ext-diff", "--no-textconv", "--no-color", `${mergeBase}..HEAD`, ...pathArgs],
						signal,
					);
					if (!branchDiff.ok) {
						diffText = "(unavailable: git diff failed)";
					} else if (branchDiff.truncated) {
						diffText = `${branchDiff.stdout.trimEnd()}\n[diff output truncated]`;
					} else {
						diffText = branchDiff.stdout.trimEnd();
					}
					capturedBranchDiff = true;
					break;
				}
			}
			if (!capturedBranchDiff) {
				diffHeading = "HEAD";
				const showHead = await runReviewGit(
					cwd,
					["show", "--stat", "--patch", "--no-ext-diff", "--no-textconv", "--no-color", "HEAD", ...pathArgs],
					signal,
				);
				if (!showHead.ok) {
					diffText = "(unavailable: git diff failed)";
				} else if (showHead.truncated) {
					diffText = `${showHead.stdout.trimEnd()}\n[diff output truncated]`;
				} else {
					diffText = showHead.stdout.trimEnd();
				}
			}
		}
	} else {
		diffHeading = "staged + unstaged";
		const staged = await runReviewGit(
			cwd,
			["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--cached", ...pathArgs],
			signal,
		);
		const unstaged = await runReviewGit(
			cwd,
			["diff", "--no-ext-diff", "--no-textconv", "--no-color", ...pathArgs],
			signal,
		);
		if (!staged.ok || !unstaged.ok) {
			diffText = "(unavailable: git diff failed)";
		} else {
			diffText = [
				staged.truncated ? `${staged.stdout.trimEnd()}\n[diff output truncated]` : staged.stdout.trimEnd(),
				unstaged.truncated ? `${unstaged.stdout.trimEnd()}\n[diff output truncated]` : unstaged.stdout.trimEnd(),
			]
				.filter(Boolean)
				.join("\n");
		}
	}

	let incrementalSection: string[] = [];
	let inlineSource = snapshotCandidate(diffHeading, diffText);
	if (
		headOid &&
		previousReviewHead &&
		/^[0-9a-f]{40,64}$/i.test(previousReviewHead) &&
		previousReviewHead !== headOid
	) {
		const validPrev = await runReviewGit(cwd, ["rev-parse", "--verify", `${previousReviewHead}^{commit}`], signal);
		if (validPrev.ok) {
			const inc = await runReviewGit(
				cwd,
				["diff", "--no-ext-diff", "--no-textconv", "--no-color", previousReviewHead, ...pathArgs],
				signal,
			);
			if (inc.ok && !inc.truncated && inc.stdout.trim()) {
				const incTrimmed = inc.stdout.trimEnd();
				incrementalSection = [
					"",
					`## Incremental Diff Since Last Review (${previousReviewHead.slice(0, 12)})`,
					incTrimmed,
				];
				inlineSource = `Incremental diff since last reviewed commit ${previousReviewHead.slice(0, 12)}:\n\`\`\`diff\n${incTrimmed}\n\`\`\``;
			}
		}
	}

	const sections = [
		"# Git Review Snapshot",
		headOid ? `HEAD: ${headOid}${headRef ? ` (${headRef})` : ""}` : "HEAD: (unborn)",
		...(scopePaths?.length ? [`Scope: ${scopePaths.join(", ")}`] : []),
		"",
		"## Status",
		statusText,
		"",
		"## Recent Commits",
		logText,
		...incrementalSection,
		"",
		`## Diff (${diffHeading})`,
		diffText || "(no diff)",
		"",
	];

	let snapshot = sections.join("\n");
	if (Buffer.byteLength(snapshot, "utf8") > REVIEW_SNAPSHOT_MAX_BYTES) {
		const suffixBytes = Buffer.byteLength(REVIEW_SNAPSHOT_TRUNCATED_SUFFIX, "utf8");
		const prefix = measurePrefix(snapshot, REVIEW_SNAPSHOT_MAX_BYTES - suffixBytes, Number.MAX_SAFE_INTEGER).text;
		snapshot = prefix + REVIEW_SNAPSHOT_TRUNCATED_SUFFIX;
	}

	const diffPath = path.resolve(runDir, "changes.diff");
	await writeFile(diffPath, snapshot, { mode: 0o600 });
	const [revAfter, headAfter] = await Promise.all([sourceRevision(realCwd), gitHeadIdentity(realCwd)]);
	const stable =
		!scopeFailed &&
		revBefore !== undefined &&
		headBefore !== undefined &&
		revBefore === revAfter &&
		headBefore === headAfter;
	const snapshotRevision = stable ? revBefore : "drifted";
	const inlineDiff =
		inlineSource && Buffer.byteLength(inlineSource, "utf8") <= REVIEW_INLINE_DIFF_MAX_BYTES ? inlineSource : undefined;
	return {
		diffPath,
		snapshotRevision,
		...(stable && { snapshotHead: headBefore }),
		...(inlineDiff && { inlineDiff }),
	};
}

export async function captureReviewGitSnapshot(
	cwd: string,
	runDir: string,
	scopePaths?: readonly string[],
	signal?: AbortSignal,
): Promise<string | undefined> {
	return (await captureReviewSnapshotInfo(cwd, runDir, scopePaths, signal))?.diffPath;
}

export function coreExecutor(
	extensionPath: string,
	configPath: string,
	client = core,
	host: HostEnvironment = { invocation: defaultPiInvocation(), agentDir: getAgentDir() },
	emacsOpts?: { env?: NodeJS.ProcessEnv; exec?: EmacsExecRunner },
): Executor {
	return async (launch, signal, publish) => {
		const { agent, task, runDir, selection } = launch;
		const { provider, model, thinking, allowedTools, sources, systemPrompt } = selection;
		signal.throwIfAborted();
		if (launch.repairPath !== undefined && launch.handoff) {
			throw new Error("Cannot combine repairPath with handoff.");
		}

		const systemPromptFile = systemPrompt !== undefined ? path.join(runDir, "system-prompt.md") : undefined;
		const header = launch.handoff ? "# Handed-off task" : "# Delegated task";
		const effectiveChecks =
			launch.repairPath === undefined
				? [...new Set([...(selection.preflightChecks ?? []), ...(launch.checks ?? [])])]
				: [];
		const checks = effectiveChecks.length
			? `\n## Declared checks\n\nAfter edits, run declared checks verbatim with foreground bash (individually or chained with &&). Report any missing evidence.\n${JSON.stringify(effectiveChecks)}\n`
			: "";
		const reviewSnapshot =
			launch.purpose === "review" && !launch.reviewTarget
				? await captureReviewSnapshotInfo(agent.cwd, runDir, launch.scope?.paths, signal, launch.previousReviewHead)
				: undefined;
		const reviewDiffPath = reviewSnapshot?.diffPath;
		const inlineReviewBlock = reviewSnapshot?.inlineDiff
			? `\n## Pre-captured review diff (full snapshot also at ${reviewDiffPath})\n\n${reviewSnapshot.inlineDiff}\n`
			: "";
		const outlineTargets =
			!launch.handoff && launch.purpose !== "review" && launch.repairPath === undefined
				? [...(launch.contextFiles ?? []), ...(launch.scope?.paths ?? [])]
				: undefined;
		const outlineBlock = outlineTargets?.length
			? ((await buildTargetFilesOutline(agent.cwd, outlineTargets)) ?? "")
			: "";
		const taskDocument = `${header}\n\n${task}\n${scopeBrief(launch.scope, launch.isolated === true, launch.reviewTarget, reviewDiffPath)}${inlineReviewBlock}${outlineBlock}${checks}`;

		const taskWrite = writeFile(path.join(runDir, "task.md"), taskDocument, { mode: 0o600 });
		const promptWrite =
			systemPromptFile && systemPrompt !== undefined
				? writeFile(systemPromptFile, systemPrompt, { mode: 0o600 })
				: undefined;
		const [realCwd, coreId] = await Promise.all([realpath(agent.cwd), client.identity(), taskWrite, promptWrite]);

		if (realCwd !== agent.cwd) throw new Error(`Working directory changed: ${agent.cwd}`);
		if (launch.repairPath !== undefined) {
			await validateRepairPath(realCwd, launch.repairPath);
		}
		signal.throwIfAborted();

		const parentTerminalId = launch.outliveParent ? undefined : client.parent;
		if (parentTerminalId) {
			const parentTerminal = await client.call<CoreTerminal>("terminal.get", { terminal: parentTerminalId }, coreId);
			if (parentTerminal.address !== parentTerminalId || parentTerminal.state !== "live") {
				throw new Error("Current hc parent is no longer live.");
			}
		}

		const runId = path.basename(runDir);
		const intent: CoreIntent = {
			version: 2,
			backend: "hc",
			coreId,
			socket: client.socket,
			parentSessionId: agent.parentId,
			agentId: agent.id,
			runId,
			parentTerminalId,
			cwd: agent.cwd,
		};

		let details: RunDetails = {
			status: "queued",
			runId,
			coreId,
			parentTerminalId,
			task,
			cwd: agent.cwd,
			profile: agent.profile,
			provider,
			model,
			thinking,
			socket: client.socket,
			attachCommand: "",
			startedAt: Date.now(),
			launchConfig: { configPath, provider, model, thinking, sources, allowedTools, systemPromptFile },
		};
		const updateDetails = (patch: Partial<RunDetails>) => {
			details = { ...details, ...patch };
			publish(details);
		};

		const runParams = buildTerminalRunParams(launch, intent, extensionPath, systemPromptFile, host, reviewSnapshot);
		const target = await launchOrReconcileTerminal(client, intent, runParams, runDir, signal);

		const resultPath = path.join(runDir, "result.json");
		let finishedTerminal: CoreTerminal | undefined;

		try {
			await writeJsonAtomic(path.join(runDir, "target.json"), target);
			const attachCommand = formatAttachCommand(target);
			if (launch.handoff) {
				const splitResult =
					launch.split !== false
						? await splitHandoffTerminalInEmacs(target.terminalId, { signal, ...emacsOpts }).catch(() => ({
								opened: false as const,
								reason: "failed",
							}))
						: { opened: false as const, reason: "disabled" };
				const outputLines = [
					`Handed off to detached terminal ${target.terminalId}.`,
					`Attach: ${attachCommand}`,
					`Working directory: ${agent.cwd}`,
				];
				if (splitResult.opened) {
					outputLines.push(
						splitResult.queued
							? "Emacs split queued (switch back to your Emacs terminal window to view)."
							: "Opened interactive split beside your Emacs terminal.",
					);
				}
				updateDetails({
					status: "completed",
					outcome: "done",
					terminalId: target.terminalId,
					attachCommand,
					finishedAt: Date.now(),
					output: outputLines.join("\n"),
				});
				return details;
			}

			updateDetails({
				status: "running",
				terminalId: target.terminalId,
				attachCommand,
			});

			finishedTerminal = await monitorTerminal(client, target, agent.parentId, runDir, signal, updateDetails);

			const [exitCode, result] = await Promise.all([
				recordTerminalExit(runDir, finishedTerminal),
				readChildResult(resultPath),
			]);
			const finalDetails = result ? applyReport(details, result, exitCode) : undefined;
			if (finalDetails?.status !== "completed") {
				const reason =
					result?.error ||
					`hc ${target.terminalId}: ${finishedTerminal.reason}, code ${exitCode}, ${result?.status ?? "no child report"}.`;
				throw new Error(reason);
			}

			updateDetails(finalDetails);
			return details;
		} catch (error) {
			const message = errorMessage(error);
			if (launch.handoff) {
				throw new UnconfirmedExit(`${message}\nCheck the detached handoff terminal ${target.terminalId}.`);
			}
			if (!finishedTerminal) {
				finishedTerminal = await terminateAndConfirmExit(client, target, runDir, message);
			}

			const partialResult = await readChildResult(resultPath).catch(() => undefined);
			updateDetails({
				...(partialResult ? applyReport(details, partialResult, undefined) : {}),
				status: "failed",
				prompt: undefined,
				finishedAt: Date.now(),
			});
			throw new Error(`${message}\nRun files: ${runDir}`);
		}
	};
}

export async function launchDetachedCoordinator(
	input: DetachedCoordinatorLaunchInput,
): Promise<DetachedCoordinatorLaunchResult> {
	const { detachedId, token, runnerParentId, runnerDir, workId, origin, task, selection, extensionPath, signal } =
		input;
	if (!DETACHED_REF.test(detachedId) || !token || !uuid.test(runnerParentId)) {
		throw new Error("Invalid detached coordinator launch parameters.");
	}
	signal?.throwIfAborted();
	const sessionDir = path.join(runnerDir, "coordinator-session");
	const taskFile = path.join(runnerDir, "detached-task.md");
	await mkdir(sessionDir, { recursive: true, mode: 0o700 });
	await writeFile(
		taskFile,
		`# Detached background work\n\nWork ID: ${workId}\nDetached ID: ${detachedId}\n\n${task}\n`,
		{ mode: 0o600 },
	);

	const rpcClient = input.client ?? core;
	const hostEnv = input.host ?? { invocation: defaultPiInvocation(), agentDir: getAgentDir() };
	const coreId = await rpcClient.identity();
	signal?.throwIfAborted();

	const forwardedEnv: Record<string, string> = {};
	for (const key of FORWARDED_ENV_VARS) {
		const value = process.env[key];
		if (value && (key !== "PI_OFFLINE" || value === "1")) forwardedEnv[key] = value;
	}
	const slug =
		workId
			.toLowerCase()
			.replace(/[^a-z0-9_-]/g, "")
			.slice(0, 18) || "work";

	const started = await rpcClient.call<CoreTerminal>(
		"terminal.run",
		{
			argv: [
				...hostEnv.invocation,
				"--provider",
				selection.provider,
				"--model",
				selection.model,
				"--thinking",
				selection.thinking,
				"--session-dir",
				sessionDir,
				"--session-id",
				runnerParentId,
				"--name",
				`detached-${workId}`,
				"--extension",
				extensionPath,
				"--approve",
				"-p",
				`@${taskFile}`,
			],
			cwd: origin,
			env: {
				...forwardedEnv,
				PI_CODING_AGENT_DIR: hostEnv.agentDir,
				PI_HERALD_DETACHED_ID: detachedId,
				PI_HERALD_DETACHED_TOKEN: token,
			},
			name: `hd-${slug}-${detachedId.slice(2, 10)}`,
			no_parent: true,
			outlive_parent: true,
			wait: false,
			no_notify: true,
			rm: false,
			keep: false,
			labels: {
				"herald.detached": detachedId,
				"herald.work": workId,
				"herald.session": runnerParentId,
			},
		},
		coreId,
	);

	if (!localAddress.test(started.address) || !Number.isSafeInteger(started.created_ms)) {
		throw new Error("Invalid hc terminal.run identity for detached coordinator.");
	}
	return {
		coreId,
		socket: rpcClient.socket,
		terminalId: started.address,
		createdMs: started.created_ms,
	};
}

export async function inspectDetachedTerminal(
	record: Pick<DetachedWorkRecord, "id" | "coreId" | "socket" | "terminalId">,
	client: RpcClient = core,
): Promise<CoreTerminal | undefined> {
	if (!record.terminalId || record.socket !== client.socket || !localAddress.test(record.terminalId)) {
		return undefined;
	}
	const terminal = await client
		.call<CoreTerminal>("terminal.get", { terminal: record.terminalId }, record.coreId || undefined)
		.catch((error) => {
			if (error instanceof CoreError && error.kind === "not_found") return undefined;
			return Promise.reject(error);
		});
	if (!terminal || terminal.labels?.["herald.detached"] !== record.id) return undefined;
	return terminal;
}

export async function stopDetachedCoordinator(
	record: Pick<DetachedWorkRecord, "id" | "coreId" | "socket" | "terminalId" | "runnerParentId">,
	client: RpcClient = core,
): Promise<{ coordinatorStopped: boolean; childrenKilled: number }> {
	let coordinatorStopped = false;
	let childrenKilled = 0;

	if (record.socket !== client.socket) {
		return { coordinatorStopped, childrenKilled };
	}

	if (record.terminalId && localAddress.test(record.terminalId)) {
		try {
			const terminal = await client.call<CoreTerminal>(
				"terminal.get",
				{ terminal: record.terminalId },
				record.coreId || undefined,
			);
			if (terminal.labels?.["herald.detached"] === record.id) {
				if (terminal.state === "finished") {
					coordinatorStopped = true;
				} else if (terminal.state === "live") {
					const killed = await client.call<CoreTerminal>(
						"terminal.kill",
						{ terminal: record.terminalId },
						record.coreId || undefined,
					);
					if (killed.state === "finished") {
						coordinatorStopped = true;
					}
				}
			}
		} catch (error) {
			if (error instanceof CoreError && error.kind === "not_found") {
				coordinatorStopped = true;
			}
		}
	}

	const listed = await client
		.call<{ terminals: CoreTerminal[] }>(
			"terminal.list",
			{ all: false, labels: { "herald.session": record.runnerParentId } },
			record.coreId || undefined,
		)
		.catch(() => ({ terminals: [] as CoreTerminal[] }));
	for (const terminal of listed.terminals) {
		if (terminal.state !== "live" || !localAddress.test(terminal.address) || terminal.address === record.terminalId) {
			continue;
		}
		const killed = await client
			.call<CoreTerminal>("terminal.kill", { terminal: terminal.address }, record.coreId || undefined)
			.catch(() => undefined);
		if (killed?.state === "finished") {
			childrenKilled++;
		}
	}

	return { coordinatorStopped, childrenKilled };
}
