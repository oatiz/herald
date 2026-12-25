import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { inspectRevision } from "./checks.ts";
import { isPlainRecord } from "./io.ts";
import { type BatchEntry, entryOutcome, isTerminal, sanitizeInline, textPrefix } from "./types.ts";

export const VERIFY_ENTRY = "herald:integration-v1";
export const CANDIDATE_CHECK = "herald:revision-check-v1";

export interface VerificationPlan {
	workId: string;
	cwd: string;
	writers: string[];
	commands: string[];
	paths?: string[];
	delivery?: { id: string; ref: string };
}

export type CheckExecutor = (
	command: string,
	cwd: string,
	signal: AbortSignal,
) => Promise<{
	code: number;
	killed: boolean;
	stdout: string;
	stderr: string;
}>;

export function planChecks(
	entries: BatchEntry[],
	cwd: string,
	workId: string | undefined,
	paths?: string[],
	delivery?: { id: string; ref: string; runIds: string[]; covered: string[] },
): VerificationPlan {
	if (!workId) throw new Error("Specify a workId with declared checks.");
	const latest = new Map<string, BatchEntry>();
	for (const entry of entries) {
		if (entry.workId !== workId || !entry.agentId || entry.failureKind === "rejected") continue;
		if (!isTerminal(entry.status) || entry.failureKind === "exit-unconfirmed")
			throw new Error("Wait for work to settle and confirm worker exits first.");
		if (!entry.base && entry.purpose !== "review" && entry.scope?.access !== "read") latest.set(entry.agentId, entry);
	}
	const writers: string[] = [];
	const retained: BatchEntry[] = [];
	if (delivery) {
		for (const id of delivery.runIds) {
			const run = entries.find((entry) => entry.runId === id && entry.workId === workId);
			if (!run || entryOutcome(run) !== "done")
				throw new Error("Delivered inputs unavailable. Inspect the write-back receipt.");
			retained.push(run);
			writers.push(id);
		}
	}
	for (const entry of latest.values()) {
		if (entry.runId && delivery?.covered.includes(entry.runId)) continue;
		const state = entry.details?.worktree?.state;
		if (state === "discarded") continue;
		if (entry.workspaceMode === "worktree" && state !== "applied" && state !== "empty")
			throw new Error("Apply or discard outstanding worktrees first.");
		if (!entry.runId || entryOutcome(entry) !== "done" || entry.handoff || entry.details?.handback?.attention)
			throw new Error("Finish the writing tasks before integration verification.");
		if ((entry.originCwd ?? entry.details?.cwd) !== cwd)
			throw new Error("All writers must target the current project directory.");
		writers.push(entry.runId);
		retained.push(entry);
	}
	const commands = declaredCommands(retained);
	if (!commands.length) throw new Error("Declare 1 to 32 distinct check commands on this work.");
	if (paths && (!paths.length || paths.length > 64))
		throw new Error("Specify 1 to 64 relative paths for partial verification.");
	return {
		workId,
		cwd,
		writers,
		commands,
		paths,
		...(delivery && { delivery: { id: delivery.id, ref: delivery.ref } }),
	};
}

export function declaredCommands(entries: readonly Pick<BatchEntry, "checks">[]): string[] {
	const commands = new Set<string>();
	for (const entry of entries) {
		for (const cmd of entry.checks ?? []) {
			if (typeof cmd !== "string" || !cmd.trim() || cmd.length > 512 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(cmd))
				throw new Error("Verification requires single-line commands without control characters.");
			commands.add(cmd);
		}
	}
	if (commands.size > 32) throw new Error("Declare 1 to 32 distinct check commands on this work.");
	return [...commands];
}

export function describePlan(plan: VerificationPlan): string {
	return [
		`${plan.workId} in ${plan.cwd}`,
		...(plan.delivery
			? [`Current checkout after ${plan.delivery.ref} (${plan.delivery.id}), not the isolated result.`]
			: []),
		plan.paths ? `Partial scope: ${JSON.stringify(plan.paths)}` : "Full checkout",
		"A short failure diagnostic may be saved in this session.",
		...plan.commands.map((cmd) => `$ ${cmd}`),
	].join("\n");
}

export interface IntegrationRecord {
	plan: VerificationPlan;
	revision?: string;
	indexRevision?: string;
	codes: (number | null)[];
	stoppedAfterFailure?: true;
	failure?: { index: number; message: string };
	finishedAt: number;
}

// Keep only a short diagnostic, never a whole command transcript or a multiline block.
function diagnostic(output: string) {
	for (const raw of output.slice(0, 8192).split(/\r?\n/)) {
		const line = sanitizeInline(raw).trim();
		if (!/\b(?:\w*error\b(?:\s+\[[^\]]+\])?\s*:|expected\b|missing\b|failed\b|mismatch\b)|失败|错误|缺少/i.test(line))
			continue;
		if (
			/authorization|bearer|password|passwd|api[-_ ]?key|secret|token|credential|cookie|private key|:\/\/|[\w-]{32,}|[\p{Cf}\p{Zl}\p{Zp}]/iu.test(
				line,
			)
		)
			continue;
		return textPrefix(line, 320, 1);
	}
}

function checkLines(record: IntegrationRecord) {
	return record.plan.commands.flatMap((cmd, i) => {
		const code = record.codes[i];
		const result = code !== null ? `exit ${code}` : record.stoppedAfterFailure ? "not run" : "unconfirmed";
		const lines = [`${result} · ${cmd}`];
		if (record.failure?.index === i) lines.push(`Check output: ${JSON.stringify(record.failure.message)}`);
		return lines;
	});
}

// A different path selection may provide counterevidence, never a substitute for the requested plan.
export function readVerification(value: unknown, plan: VerificationPlan): IntegrationRecord | undefined {
	if (!isPlainRecord(value) || !isPlainRecord(value.plan) || value.plan.workId !== plan.workId) return;
	const paths = value.plan.paths;
	if (
		paths !== undefined &&
		(!Array.isArray(paths) ||
			!paths.length ||
			paths.length > 64 ||
			!paths.every((path) => typeof path === "string" && path.length <= 4096))
	)
		return;
	const recorded = { ...plan, paths };
	if (
		!isDeepStrictEqual({ ...value.plan, paths }, recorded) ||
		typeof value.finishedAt !== "number" ||
		!Number.isFinite(new Date(value.finishedAt).getTime()) ||
		(value.revision !== undefined && typeof value.revision !== "string") ||
		(value.indexRevision !== undefined && typeof value.indexRevision !== "string") ||
		!Array.isArray(value.codes) ||
		value.codes.length !== plan.commands.length ||
		!value.codes.every((code) => code === null || Number.isSafeInteger(code))
	)
		return;
	const index = value.codes.findIndex((code) => code !== 0);
	const stopped =
		value.stoppedAfterFailure === true &&
		index >= 0 &&
		value.codes[index] !== null &&
		index + 1 < value.codes.length &&
		value.codes.slice(index + 1).every((code) => code === null);
	const hint = value.failure;
	const message =
		index >= 0 && isPlainRecord(hint) && hint.index === index && typeof hint.message === "string"
			? diagnostic(hint.message)
			: undefined;
	return {
		plan: recorded,
		revision: value.revision,
		indexRevision: value.indexRevision,
		codes: value.codes,
		...(stopped && { stoppedAfterFailure: true }),
		...(message && { failure: { index, message } }),
		finishedAt: value.finishedAt,
	};
}

export interface VerificationHistory {
	last?: IntegrationRecord;
	laterPartial?: IntegrationRecord;
}

export function verificationHistory(plan: VerificationPlan, newestFirst: Iterable<unknown>): VerificationHistory {
	let laterPartial: IntegrationRecord | undefined;
	for (const value of newestFirst) {
		const record = readVerification(value, plan);
		if (!record) continue;
		if (isDeepStrictEqual(record.plan.paths, plan.paths)) return { last: record, laterPartial };
		if (
			!plan.paths &&
			!laterPartial &&
			(!record.revision || !record.indexRevision || record.codes.some((code) => code !== 0))
		)
			laterPartial = record;
	}
	return { laterPartial };
}

type Observation = Awaited<ReturnType<typeof inspectRevision>>;
type Outcome = {
	state: "not run" | "unverified" | "stale" | "failed" | "partial checks passed" | "passed" | "conflicting evidence";
	reason?: string;
};

function integrationState(current: Observation, { last, laterPartial }: VerificationHistory): Outcome {
	if (!current.revision) return { state: "unverified", reason: current.reason };
	if (!last) return { state: "not run" };
	if (!last.revision) return { state: "unverified", reason: "checkout or index changed during verification" };
	if (last.revision !== current.revision) return { state: "stale", reason: "source changed" };
	if (!last.indexRevision) return { state: "unverified", reason: "no recorded Git index" };
	if (last.indexRevision !== current.indexRevision) return { state: "stale", reason: "Git index changed" };
	if (last.codes.includes(null) && !last.stoppedAfterFailure) return { state: "unverified" };
	if (last.codes.some((code) => code !== 0)) return { state: "failed" };
	if (last.plan.paths) return { state: "partial checks passed" };
	if (laterPartial) return { state: "conflicting evidence", reason: "full checks passed before a partial check" };
	return { state: "passed" };
}

function partialWarning(record: IntegrationRecord): string {
	const i = record.codes.findIndex((code) => code !== null && code !== 0);
	const result = i < 0 ? "unconfirmed" : `exit ${record.codes[i]} · ${record.plan.commands[i]}`;
	return `Later partial check · ${textPrefix(sanitizeInline(JSON.stringify(record.plan.paths)), 512, 1)} · ${result} · ${new Date(record.finishedAt).toISOString()}`;
}

export async function verifyIntegration(
	plan: VerificationPlan,
	history: (() => VerificationHistory) | undefined,
	signal: AbortSignal,
	execute?: CheckExecutor,
	stopOnFailure = false,
) {
	const inspect = () => inspectRevision(plan.cwd, plan.paths);
	const initial = await inspect();
	let current = initial;
	const unchanged = () => current.revision === initial.revision && current.indexRevision === initial.indexRevision;
	const errors: string[] = [];
	let { last: record, laterPartial } = execute ? {} : (history?.() ?? {});
	if (execute) {
		if (!initial.revision || !initial.indexRevision)
			throw new Error(current.reason ?? "Cannot establish the checkout revision.");
		const codes: (number | null)[] = plan.commands.map(() => null);
		let failure: IntegrationRecord["failure"];
		let stopped = false;
		for (const [i, cmd] of plan.commands.entries()) {
			signal.throwIfAborted();
			try {
				const result = await execute(cmd, plan.cwd, signal);
				codes[i] = result.killed ? null : result.code;
				if (codes[i] !== 0) {
					const output = result.stderr || result.stdout;
					const message = diagnostic(output);
					if (message && codes.findIndex((code) => code !== 0) === i) failure = { index: i, message };
					else errors.push(textPrefix(sanitizeInline(output), 800, 1));
				}
			} catch (error) {
				errors.push(sanitizeInline(String(error)));
			}
			current = await inspect();
			if (!unchanged() || codes[i] === null) break;
			if (stopOnFailure && codes[i] !== 0 && i + 1 < codes.length) {
				stopped = true;
				break;
			}
		}
		record = {
			plan,
			codes,
			...(failure && { failure }),
			...(stopped && { stoppedAfterFailure: true }),
			...(unchanged() && { revision: initial.revision, indexRevision: initial.indexRevision }),
			finishedAt: Date.now(),
		};
	}
	const { state, reason } = integrationState(current, { last: record, laterPartial });
	const lines = [
		`Integration: ${state}${reason ? ` (${sanitizeInline(reason)})` : ""} · ${plan.workId}${plan.delivery ? ` · Main after ${plan.delivery.ref} · ${plan.delivery.id}` : ""}`,
		`Checkout: ${sanitizeInline(plan.cwd)}`,
	];
	if (laterPartial) lines.push(partialWarning(laterPartial));
	if (plan.paths) lines.push(`Partial scope: ${sanitizeInline(JSON.stringify(plan.paths))}`);
	if (current.revision) lines.push(`Current ${plan.paths ? "partial" : "full"} revision: ${current.revision}`);
	if (record) {
		const source =
			record.revision && record.revision === current.revision
				? "same source"
				: (record.revision ?? "unstable checkout");
		lines.push(
			`Recorded ${plan.paths ? "partial" : "full"} check · ${new Date(record.finishedAt).toISOString()} · ${source}`,
		);
		lines.push(...checkLines(record));
	} else lines.push(...plan.commands.map((cmd) => `$ ${cmd}`));
	return { record, state, passed: state === "passed", errors, text: [...lines, ...errors].join("\n") };
}

export type VerificationResult = Awaited<ReturnType<typeof verifyIntegration>>;

export interface CandidatePlan extends Omit<VerificationPlan, "cwd" | "paths"> {
	ref: string;
	inputs: string[];
}

// A candidate receipt describes an isolated checkout that no longer exists. It can never verify Main.
export function candidateEvidence(plan: CandidatePlan, newestFirst: readonly unknown[]) {
	const { ref, inputs, workId, writers, commands } = plan;
	let record: IntegrationRecord | undefined;
	for (const data of newestFirst) {
		if (!isPlainRecord(data) || data.ref !== ref || !isPlainRecord(data.plan) || typeof data.plan.cwd !== "string")
			continue;
		if (
			typeof data.startedAt === "number" &&
			isDeepStrictEqual(data.plan, { workId, writers, commands, cwd: data.plan.cwd })
		) {
			return {
				ref,
				writers,
				state: "unconfirmed",
				text: `Isolated candidate ${ref} · checks unconfirmed · ${inputs.join(" + ")}\nThe latest check started without a completion receipt. Inspect before retrying.`,
			};
		}
		const match = readVerification(data, { workId, writers, commands, cwd: data.plan.cwd });
		if (match && !match.plan.paths) {
			record = match;
			break;
		}
	}
	const state = !record
		? "not run"
		: !record.revision || !record.indexRevision || (record.codes.includes(null) && !record.stoppedAfterFailure)
			? "unverified"
			: record.codes.some((code) => code !== 0)
				? "failed"
				: "passed";
	const lines = [`Isolated candidate ${ref} · checks ${state} · ${inputs.join(" + ")}`];
	if (record) {
		lines.push(
			`Recorded ${new Date(record.finishedAt).toISOString()} in a temporary checkout (removed): ${sanitizeInline(record.plan.cwd)}`,
		);
		lines.push(...checkLines(record));
	} else if (!commands.length) lines.push("No checks declared on these inputs.");
	else lines.push(...commands.map((cmd) => `$ ${cmd}`));
	return { ref, writers, state, record, text: lines.join("\n") };
}

export type CandidateEvidence = ReturnType<typeof candidateEvidence>;

export function selectionArgs(args: string[]): { paths?: string[]; hunks?: number[] } {
	const paths: string[] = [];
	let hunks: number[] | undefined;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--path" && args[i + 1] && !args[i + 1].startsWith("--")) paths.push(args[++i]);
		else if (args[i] === "--hunks" && !hunks && /^[1-9]\d*(,[1-9]\d*)*$/.test(args[i + 1] ?? ""))
			hunks = args[++i].split(",").map(Number);
		else throw new Error("Usage: <target> [--path FILE]... [--hunks 1,3]");
	}
	if (hunks && paths.length !== 1) throw new Error("Select a single --path for hunks.");
	return { paths: paths.length ? paths : undefined, hunks };
}

export function parseCompetition(input: string): {
	remaining: string;
	options: { fork?: boolean; verify?: boolean; checks?: string[] };
} {
	const checks: string[] = [];
	let fork = false;
	let verify = false;
	let remaining = input.trim();
	while (remaining.startsWith("--")) {
		if (/^--fork(?:\s|$)/.test(remaining)) {
			fork = true;
			remaining = remaining.slice(6).trim();
			continue;
		}
		if (/^--verify(?:\s|$)/.test(remaining)) {
			verify = true;
			remaining = remaining.slice(8).trim();
			continue;
		}
		const match = /^--check\s+("(?:[^"\\]|\\.)*"|'[^']*')\s+/.exec(remaining);
		if (!match) throw new Error('Use --check "COMMAND", --verify or --fork before the candidates.');
		const cmd = match[1].startsWith('"') ? (JSON.parse(match[1]) as string) : match[1].slice(1, -1);
		if (!cmd.trim() || cmd.length > 512 || checks.length >= 12 || checks.includes(cmd)) {
			throw new Error("Use up to 12 different non-empty commands of at most 512 characters.");
		}
		checks.push(cmd);
		remaining = remaining.slice(match[0].length).trimStart();
	}
	return {
		remaining,
		options: {
			...(fork && { fork }),
			...(verify && { verify }),
			...(checks.length && { checks }),
		},
	};
}

export function checkExecutor(pi: ExtensionAPI): CheckExecutor {
	return (cmd, cwd, signal) =>
		pi.exec("bash", ["-c", cmd], { cwd, signal, timeout: 600000, maxBuffer: 8 * 1024 * 1024 });
}

export interface MainChecksHost {
	verificationPlan(workId?: string, paths?: string[]): VerificationPlan;
	verify(plan: VerificationPlan, execute?: CheckExecutor): Promise<string>;
}

export async function runMainChecks(
	manager: MainChecksHost,
	ctx: ExtensionContext,
	execute: CheckExecutor,
	workId: string | undefined,
	paths?: string[],
	ask = (title: string, body: string) => ctx.ui.confirm(title, body),
): Promise<string> {
	if (ctx.mode !== "tui" || !ctx.isProjectTrusted()) throw new Error("Run checks only from the trusted project TUI.");
	const plan = manager.verificationPlan(workId, paths);
	if (!(await ask("Run these Bash commands in your checkout?", describePlan(plan)))) {
		return "Cancelled. No commands ran.";
	}
	return manager.verify(plan, execute);
}
