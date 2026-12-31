import { existsSync, type FSWatcher, watch } from "node:fs";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { CHILD_EXCLUDED_TOOLS, isQuotaFailure, modelChoice } from "./config.ts";
import {
	type CoreClient,
	CoreError,
	core,
	eventsFor,
	LaunchUncertain,
	localAddress,
	type RpcClient,
} from "./core-rpc.ts";
import {
	confirmedProcessExit,
	errorMessage,
	ignoreNotFound,
	isPlainRecord,
	readJson,
	readOptional,
	WakeSignal,
	writeJsonAtomic,
} from "./io.ts";
import type { PeerChildConfig } from "./peer.ts";
import {
	type ChangedFileRecord,
	type Handback,
	type IsolationMode,
	type ModelChoice,
	type ObservedModel,
	type PostEditCheckSummary,
	type RoutedModelChoice,
	type RunDetails,
	type SessionMetrics,
	sanitizeInline,
	type TaskActivityStep,
	type TaskMode,
	type TaskOutcome,
	type TaskUsage,
	type TranscriptLine,
	UnconfirmedExit,
	uuid,
} from "./types.ts";

export const POLL_INTERVAL_MS = 350;
const CORE_UNAVAILABLE_LIMIT_MS = 10_000;
const FINALIZING_EXIT_TIMEOUT_MS = 10_000;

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
	version: 3;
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

export interface ChildPreview {
	version: 1;
	text?: string;
	paneKind?: "assistant" | "tool";
	inFlight?: TranscriptLine;
	selected?: ModelChoice;
	observed?: ObservedModel;
	usage?: TaskUsage;
	metrics?: SessionMetrics;
	recentSteps?: TaskActivityStep[];
	postEditCheck?: PostEditCheckSummary;
	updatedAt: number;
}

export interface ChildResult {
	version: 1;
	status: "completed" | "failed";
	outcome?: TaskOutcome;
	handback?: Handback;
	output?: string;
	error?: string;
	stopReason?: string;
	sessionFile?: string;
	provider?: string;
	model?: string;
	thinking?: string;
	selected?: ModelChoice;
	observed?: ObservedModel;
	usage?: TaskUsage;
	metrics?: SessionMetrics;
	recentSteps?: TaskActivityStep[];
	startedToolCalls?: number;
	touchedFiles?: string[];
	ranMutatingBash?: boolean;
	postEditCheck?: PostEditCheckSummary;
	finishedAt: number;
	reportPath?: string;
}

export interface RunnerLaunchSpec {
	parentSessionId: string;
	runId: string;
	runDir: string;
	agentId: string;
	agentSessionDir: string;
	/** A retry starts a fresh Pi session but retains Herald's logical agent ID. */
	piSessionId?: string;
	priorSessionFile?: string;
	name: string;
	mode: TaskMode;
	isolation: IsolationMode;
	workspaceDir: string;
	trusted: boolean;
	task: string;
	scope?: string[];
	checks?: string[];
	preamble?: string;
	sharedPrompt?: string;
	contractFile?: string;
	peerConfig?: PeerChildConfig;
	modelPlan: RoutedModelChoice;
	allowCrossProviderResume?: boolean;
}

export type RunExecutor = (
	spec: RunnerLaunchSpec,
	signal: AbortSignal,
	onProgress: (patch: Partial<RunDetails>) => void,
) => Promise<RunDetails>;

export async function readChildPreview(previewPath: string): Promise<ChildPreview | undefined> {
	const parsed = await readJson<ChildPreview>(previewPath);
	if (!isPlainRecord(parsed) || parsed.version !== 1) return undefined;
	return parsed as unknown as ChildPreview;
}

export async function readChildResult(resultPath: string): Promise<ChildResult | undefined> {
	const parsed = await readJson<ChildResult>(resultPath);
	if (!isPlainRecord(parsed)) return undefined;
	if (parsed.status !== "completed" && parsed.status !== "failed") return undefined;
	return parsed as unknown as ChildResult;
}

function coreLabels(target: Pick<CoreTarget, "parentSessionId" | "agentId" | "runId">): Record<string, string> {
	return {
		"herald.session": target.parentSessionId,
		"herald.agent": target.agentId,
		"herald.run": target.runId,
	};
}

function escapeShellSingleQuote(s: string): string {
	return s.replace(/'/g, `'"'"'`);
}

export function formatTerminalCommands(target: Pick<CoreTarget, "socket" | "terminalId">): {
	attachCommand: string;
	captureCommand: string;
	killCommand: string;
} {
	const prefix = target.socket ? `env HC_SOCKET='${escapeShellSingleQuote(target.socket)}' ` : "";
	return {
		attachCommand: `${prefix}hc attach ${target.terminalId}`,
		captureCommand: `${prefix}hc capture ${target.terminalId}`,
		killCommand: `${prefix}hc kill ${target.terminalId}`,
	};
}

export async function readCoreTarget(runDir: string): Promise<CoreTarget | undefined> {
	const saved = await readJson<CoreTarget>(path.join(runDir, "target.json"));
	if (
		isPlainRecord(saved) &&
		(saved.version === 3 || (saved as { version?: number }).version === 2) &&
		saved.backend === "hc" &&
		typeof saved.coreId === "string" &&
		typeof saved.socket === "string" &&
		localAddress.test(String(saved.terminalId)) &&
		uuid.test(String(saved.runId))
	) {
		return saved as unknown as CoreTarget;
	}
	return undefined;
}

function terminalMatches(value: unknown, target: CoreTarget): value is CoreTerminal {
	const t = value as CoreTerminal | null;
	return Boolean(
		t &&
			t.address === target.terminalId &&
			(t.state === "live" || t.state === "finished") &&
			t.created_ms === target.createdMs &&
			Object.entries(coreLabels(target)).every(([k, v]) => t.labels?.[k] === v),
	);
}

async function fetchOwnedTerminal(client: RpcClient, target: CoreTarget): Promise<CoreTerminal> {
	const terminal = await client.call<CoreTerminal>("terminal.get", { terminal: target.terminalId }, target.coreId);
	if (!terminalMatches(terminal, target)) {
		throw new Error("hc terminal ownership changed.");
	}
	return terminal;
}

async function reconcileTerminal(client: RpcClient, intent: CoreIntent): Promise<CoreTarget> {
	const { terminals } = await client.call<{ terminals: CoreTerminal[] }>(
		"terminal.list",
		{ all: true, labels: coreLabels(intent) },
		intent.coreId,
	);
	if (terminals.length !== 1 || !terminals[0]) {
		throw new Error("Missing or ambiguous hc terminal run.");
	}
	const rec = terminals[0];
	return { ...intent, terminalId: rec.address, createdMs: rec.created_ms };
}

function defaultPiInvocation(): string[] {
	if (process.argv[1] && existsSync(process.argv[1])) {
		return [process.execPath, path.resolve(process.argv[1])];
	}
	const bin = path.basename(process.execPath);
	return [/^(node|bun)(\.exe)?$/.test(bin) ? "pi" : process.execPath];
}

function killWorkerPidBestEffort(pid: number): void {
	if (!Number.isInteger(pid) || pid <= 1) return;
	try {
		process.kill(-pid, "SIGTERM");
	} catch {}
	try {
		process.kill(pid, "SIGTERM");
	} catch {}
}

export async function writeRunReportMarkdown(
	runDir: string,
	meta: {
		runId: string;
		name: string;
		mode: TaskMode;
		isolation: IsolationMode;
		workspaceDir: string;
		status: string;
		outcome?: TaskOutcome;
		summary: string;
		changedFiles?: ChangedFileRecord[];
		postEditCheck?: PostEditCheckSummary;
		error?: string;
	},
): Promise<string> {
	const reportPath = path.join(runDir, "report.md");
	const lines = [
		`# Run Report: ${meta.name}`,
		"",
		`- Run ID: \`${meta.runId}\``,
		`- Mode: \`${meta.mode}\` (\`${meta.isolation}\`)`,
		`- Workspace: \`${meta.workspaceDir}\``,
		`- Status: \`${meta.status}\``,
		...(meta.outcome ? [`- Outcome: \`${meta.outcome}\``] : []),
		...(meta.postEditCheck
			? [`- Checks Verified: \`${String(meta.postEditCheck.verified)}\` (seq ${meta.postEditCheck.mutationSeq})`]
			: []),
	];
	if (meta.changedFiles && meta.changedFiles.length > 0) {
		lines.push("", "## Changed Files", "");
		for (const f of meta.changedFiles) {
			lines.push(`- \`${f.status}\`: \`${f.path}\``);
		}
	}
	if (meta.error) {
		lines.push("", "## Error", "", meta.error);
	}
	lines.push("", "## Summary", "", meta.summary.trim() || "(no summary)");
	await writeFile(reportPath, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
	return reportPath;
}

/** Called only after the first terminal has exited. Keep the active run paths stable for steering and recovery. */
export async function archiveQuotaAttempt(runDir: string): Promise<void> {
	const archive = path.join(runDir, "attempt-1");
	await mkdir(archive, { mode: 0o700 });
	for (const file of [
		"hc-launch.json",
		"target.json",
		"worker.pid",
		"exit-code",
		"preview.json",
		"transcript.json",
		"report.md",
		"steering",
		"result.json",
	]) {
		await ignoreNotFound(rename(path.join(runDir, file), path.join(archive, file)), undefined);
	}
}

export function createCoreExecutor(extensionPath: string, client: CoreClient = core): RunExecutor {
	return async (spec, signal, onProgress) => {
		const startedAt = Date.now();
		const agentDir = getAgentDir();
		await mkdir(spec.runDir, { recursive: true, mode: 0o700 });
		await mkdir(spec.agentSessionDir, { recursive: true, mode: 0o700 });

		const taskFile = path.join(spec.runDir, "task.md");
		await writeFile(taskFile, `# Delegated task\n\n${spec.task}\n`, { encoding: "utf8", mode: 0o600 });

		let systemPromptFile = "";
		const promptParts: string[] = [];
		if (spec.sharedPrompt?.trim()) promptParts.push(`<herald_shared>\n${spec.sharedPrompt.trim()}\n</herald_shared>`);
		if (!spec.contractFile && spec.preamble?.trim()) promptParts.push(spec.preamble.trim());
		if (promptParts.length > 0) {
			systemPromptFile = path.join(spec.runDir, "system-prompt.md");
			await writeFile(systemPromptFile, `${promptParts.join("\n\n")}\n`, { encoding: "utf8", mode: 0o600 });
		}

		const coreId = await client.call<string>("hello", {});
		const socket = client.socket;
		const rawParentTerm = process.env.HC_TERMINAL_ID?.trim();
		const parentTerminalId = rawParentTerm && localAddress.test(rawParentTerm) ? rawParentTerm : undefined;

		const intent: CoreIntent = {
			version: 3,
			backend: "hc",
			coreId,
			socket,
			parentSessionId: spec.parentSessionId,
			agentId: spec.agentId,
			runId: spec.runId,
			...(parentTerminalId ? { parentTerminalId } : {}),
			cwd: spec.workspaceDir,
		};

		const baseExcludes = CHILD_EXCLUDED_TOOLS.split(",");
		const excludeTools = (
			spec.mode === "read" ? [...new Set([...baseExcludes, "write", "edit", "bash", "powershell"])] : baseExcludes
		).join(",");

		const cliFlags: string[][] = [
			["--provider", spec.modelPlan.provider],
			["--model", spec.modelPlan.model],
			["--thinking", spec.modelPlan.thinking],
			["--session-dir", spec.agentSessionDir],
			[spec.priorSessionFile ? "--session" : "--session-id", spec.priorSessionFile ?? spec.piSessionId ?? spec.agentId],
			["--name", `herald-${spec.name}`],
			["--exclude-tools", excludeTools],
			["--no-themes"],
			["--no-prompt-templates"],
			["--extension", extensionPath],
		];

		const childEnv: Record<string, string> = {};
		for (const [k, v] of Object.entries(process.env)) {
			if (typeof v === "string" && !k.startsWith("PI_HERALD_") && k !== "HC_TERMINAL_ID") {
				childEnv[k] = v;
			}
		}
		Object.assign(childEnv, {
			PI_CODING_AGENT_DIR: agentDir,
			PI_HERALD_CHILD: "1",
			PI_HERALD_RUN_DIR: spec.runDir,
			PI_HERALD_RESULT: path.join(spec.runDir, "result.json"),
			PI_HERALD_PREVIEW: path.join(spec.runDir, "preview.json"),
			PI_HERALD_MODE: spec.mode,
			PI_HERALD_ISOLATION: spec.isolation,
			PI_HERALD_WORKSPACE_DIR: spec.workspaceDir,
			PI_HERALD_CHECKS: JSON.stringify(spec.checks ?? []),
			PI_HERALD_SCOPE: JSON.stringify(spec.scope ?? []),
			PI_HERALD_OWNER_PID: String(process.pid),
			...(systemPromptFile ? { PI_HERALD_SYSTEM_PROMPT_FILE: systemPromptFile } : {}),
			...(spec.contractFile ? { PI_HERALD_CONTRACT_FILE: spec.contractFile } : {}),
			...(spec.peerConfig ? { PI_HERALD_PEERS: JSON.stringify(spec.peerConfig) } : {}),
		});

		const slug =
			spec.name
				.toLowerCase()
				.replace(/[^a-z0-9_-]/g, "")
				.slice(0, 18) || "worker";
		const runParams: Record<string, unknown> = {
			argv: [...defaultPiInvocation(), ...cliFlags.flat(), spec.trusted ? "--approve" : "--no-approve", `@${taskFile}`],
			cwd: spec.workspaceDir,
			env: childEnv,
			name: `h-${slug}-${spec.runId.slice(0, 8)}`,
			parent: parentTerminalId,
			no_parent: !parentTerminalId,
			wait: false,
			no_notify: true,
			rm: false,
			keep: false,
			outlive_parent: false,
			labels: {
				...coreLabels(intent),
				"herald.name": spec.name,
				"herald.mode": spec.mode,
			},
		};

		await writeJsonAtomic(path.join(spec.runDir, "hc-launch.json"), intent);
		let target: CoreTarget;
		try {
			signal.throwIfAborted();
			const started = await client.call<CoreTerminal>("terminal.run", runParams, coreId);
			target = { ...intent, terminalId: started.address, createdMs: started.created_ms };
			if (!terminalMatches(started, target)) {
				throw new LaunchUncertain("Mismatched terminal identity on launch.");
			}
		} catch (err) {
			if (err instanceof LaunchUncertain) {
				target = await reconcileTerminal(client, intent);
			} else {
				throw err;
			}
		}

		await writeJsonAtomic(path.join(spec.runDir, "target.json"), target);
		const cmds = formatTerminalCommands(target);

		onProgress({
			status: "running",
			coreId: target.coreId,
			terminalId: target.terminalId,
			parentTerminalId: target.parentTerminalId,
			socket: target.socket,
			...cmds,
			startedAt,
		});

		let finishedTerminal: CoreTerminal;
		try {
			finishedTerminal = await monitorChildTerminal(client, target, spec.runDir, signal, onProgress);
		} catch (err) {
			const pidRaw = await ignoreNotFound(readFile(path.join(spec.runDir, "worker.pid"), "utf8"), "");
			const workerPid = Number(pidRaw.trim());
			try {
				const current = await fetchOwnedTerminal(client, target);
				if (current.state !== "finished") {
					await client.call("terminal.kill", { terminal: target.terminalId }, target.coreId);
				}
			} catch (killErr) {
				if (!workerPid || !confirmedProcessExit(workerPid)) {
					killWorkerPidBestEffort(workerPid);
					throw new UnconfirmedExit(`${errorMessage(err)}\nCannot confirm worker exit: ${errorMessage(killErr)}`);
				}
			}
			killWorkerPidBestEffort(workerPid);
			throw err;
		}

		const exitCode =
			finishedTerminal.reason === "exited" && Number.isInteger(finishedTerminal.exit_code)
				? (finishedTerminal.exit_code as number)
				: -1;
		await writeJsonAtomic(path.join(spec.runDir, "exit-code"), exitCode);

		const childRes = await readChildResult(path.join(spec.runDir, "result.json"));
		const finishedAt = childRes?.finishedAt ?? Date.now();

		// Release finished terminal cleanly in herdr-core if completed
		if (exitCode === 0 && childRes?.status === "completed") {
			await client.call("terminal.rm", { terminal: target.terminalId }, target.coreId).catch(() => {});
		}

		let terminalTail = "";
		if (!childRes || childRes.status === "failed" || exitCode !== 0) {
			try {
				const captured = await client.call<{ text?: string }>(
					"terminal.capture",
					{ terminal: target.terminalId, lines: 60 },
					target.coreId,
				);
				terminalTail = captured?.text?.trim() ?? "";
			} catch {}
		}

		const succeeded = childRes?.status === "completed" && exitCode === 0;
		const errText = !succeeded
			? (childRes?.error || terminalTail || `Worker exited with code ${exitCode}.`).trim()
			: undefined;
		const failureKind = errText && isQuotaFailure(errText) ? "quota" : errText ? "runtime" : undefined;

		const details: RunDetails = {
			status: succeeded ? "completed" : "failed",
			task: spec.task,
			cwd: spec.workspaceDir,
			runId: spec.runId,
			socket: target.socket,
			...cmds,
			provider: childRes?.observed?.provider ?? spec.modelPlan.provider,
			model: childRes?.observed?.model ?? spec.modelPlan.model,
			thinking: childRes?.observed?.thinking ?? spec.modelPlan.thinking,
			coreId: target.coreId,
			terminalId: target.terminalId,
			...(target.parentTerminalId ? { parentTerminalId: target.parentTerminalId } : {}),
			...(succeeded ? { outcome: childRes?.outcome ?? childRes?.handback?.outcome ?? "done" } : {}),
			...(childRes?.handback ? { handback: childRes.handback } : {}),
			selected: modelChoice(spec.modelPlan),
			...(childRes?.observed ? { observed: childRes.observed } : {}),
			...(childRes?.usage ? { usage: childRes.usage } : {}),
			...(childRes?.metrics ? { metrics: childRes.metrics } : {}),
			...(childRes?.recentSteps ? { recentSteps: childRes.recentSteps } : {}),
			...(errText || childRes?.output ? { output: errText ?? childRes?.output } : {}),
			...(childRes?.sessionFile ? { sessionFile: childRes.sessionFile } : {}),
			...(childRes?.postEditCheck ? { postEditCheck: childRes.postEditCheck } : {}),
			...(childRes?.touchedFiles ? { touchedFiles: childRes.touchedFiles } : {}),
			...(childRes?.ranMutatingBash !== undefined ? { ranMutatingBash: childRes.ranMutatingBash } : {}),
			...(childRes?.startedToolCalls !== undefined ? { startedToolCalls: childRes.startedToolCalls } : {}),
			...(failureKind ? { failureKind } : {}),
			...(childRes?.stopReason ? { stopReason: childRes.stopReason } : {}),
			startedAt,
			finishedAt,
		};

		return details;
	};
}

async function monitorChildTerminal(
	client: CoreClient,
	target: CoreTarget,
	runDir: string,
	signal: AbortSignal,
	onProgress: (patch: Partial<RunDetails>) => void,
): Promise<CoreTerminal> {
	const resultPath = path.join(runDir, "result.json");
	const previewPath = path.join(runDir, "preview.json");
	const wake = new WakeSignal();

	const stopCoreEvents =
		typeof client.subscribe === "function"
			? eventsFor(client).watch(target.coreId, target.parentSessionId, target.terminalId, () => wake.wake())
			: undefined;

	let dirWatcher: FSWatcher | undefined;
	try {
		dirWatcher = watch(runDir, () => wake.wake());
		dirWatcher.on("error", () => {});
		dirWatcher.unref?.();
	} catch {
		// Graceful fallback when Linux inotify hits ENOSPC
		dirWatcher = undefined;
	}

	let cachedPreview: ChildPreview | undefined;
	let cachedStat: { mtimeMs: number; size: number; ino: number } | undefined;
	const readPreviewGated = async (): Promise<ChildPreview | undefined> => {
		try {
			const info = await stat(previewPath);
			if (
				cachedStat &&
				cachedStat.mtimeMs === info.mtimeMs &&
				cachedStat.size === info.size &&
				cachedStat.ino === info.ino
			) {
				return cachedPreview;
			}
			const p = await readChildPreview(previewPath);
			cachedPreview = p;
			cachedStat = { mtimeMs: info.mtimeMs, size: info.size, ino: info.ino };
			return p;
		} catch {
			return undefined;
		}
	};

	try {
		let report: ChildResult | undefined;
		let reportingSince = 0;
		let unavailableSince = 0;
		let prevSig = "";

		for (;;) {
			signal.throwIfAborted();

			let terminal: CoreTerminal | undefined;
			try {
				terminal = await fetchOwnedTerminal(client, target);
				unavailableSince = 0;
			} catch (err) {
				unavailableSince ||= Date.now();
				const fatal = err instanceof CoreError && err.kind === "identity";
				if (fatal || Date.now() - unavailableSince >= CORE_UNAVAILABLE_LIMIT_MS) {
					throw err;
				}
			}

			if (terminal?.state === "finished") return terminal;

			const [nextReport, preview] = await Promise.all([
				report ? Promise.resolve(report) : readChildResult(resultPath),
				readPreviewGated(),
			]);
			report = nextReport;

			if (report) {
				reportingSince ||= Date.now();
				if (Date.now() - reportingSince > FINALIZING_EXIT_TIMEOUT_MS) {
					throw new Error("Child wrote result.json but did not exit within 10 seconds.");
				}
			}

			const prompt =
				!report && terminal?.status?.state === "blocked"
					? {
							kind: terminal.status.kind ?? undefined,
							message: sanitizeInline(terminal.status.msg || "Waiting for terminal input").slice(0, 256),
						}
					: undefined;

			const status: RunDetails["status"] = report ? "finalizing" : prompt ? "blocked" : "running";
			const patch: Partial<RunDetails> = {
				status,
				prompt,
				...(preview?.text ? { pane: preview.text, paneKind: preview.paneKind } : {}),
				inFlight: report ? undefined : preview?.inFlight,
				...((report?.observed ?? preview?.observed) ? { observed: report?.observed ?? preview?.observed } : {}),
				...((report?.usage ?? preview?.usage) ? { usage: report?.usage ?? preview?.usage } : {}),
				...((report?.metrics ?? preview?.metrics) ? { metrics: report?.metrics ?? preview?.metrics } : {}),
				...((report?.recentSteps ?? preview?.recentSteps)
					? { recentSteps: report?.recentSteps ?? preview?.recentSteps }
					: {}),
				...((report?.postEditCheck ?? preview?.postEditCheck)
					? { postEditCheck: report?.postEditCheck ?? preview?.postEditCheck }
					: {}),
			};
			const sig = JSON.stringify(patch);
			if (sig !== prevSig) {
				prevSig = sig;
				onProgress(patch);
			}

			await wake.wait(POLL_INTERVAL_MS, signal);
		}
	} finally {
		try {
			dirWatcher?.close();
		} catch {}
		stopCoreEvents?.();
	}
}

export async function recoverCoreExit(runDir: string, client: RpcClient = core): Promise<boolean> {
	const exitFile = await readOptional(path.join(runDir, "exit-code"));
	if (exitFile !== undefined) return true;
	const target = await readCoreTarget(runDir);
	if (!target || target.socket !== client.socket) return false;
	try {
		const terminal = await fetchOwnedTerminal(client, target);
		if (terminal.state !== "finished") return false;
		const code =
			terminal.reason === "exited" && Number.isInteger(terminal.exit_code) ? (terminal.exit_code as number) : -1;
		await writeJsonAtomic(path.join(runDir, "exit-code"), code);
		return true;
	} catch {
		return false;
	}
}
