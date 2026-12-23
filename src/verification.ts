import { inspectRevision } from "./checks.ts";
import { isPlainRecord } from "./io.ts";
import { type BatchEntry, entryOutcome, isTerminal, sanitizeInline, textPrefix } from "./types.ts";

export const VERIFY_ENTRY = "herald:integration-v1";

export interface VerificationPlan {
	workId: string;
	cwd: string;
	writers: string[];
	commands: string[];
	paths?: string[];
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

export function planChecks(entries: BatchEntry[], cwd: string, workId?: string, paths?: string[]): VerificationPlan {
	const work = workId ?? entries.findLast((e) => e.workId && e.failureKind !== "rejected")?.workId;
	if (!work) throw new Error("Specify a workId with declared checks.");
	const latest = new Map<string, BatchEntry>();
	for (const entry of entries) {
		if (entry.workId !== work || !entry.agentId || entry.failureKind === "rejected") continue;
		if (!isTerminal(entry.status) || entry.failureKind === "exit-unconfirmed")
			throw new Error("Wait for work to settle and confirm worker exits first.");
		if (entry.purpose !== "review" && entry.scope?.access !== "read") latest.set(entry.agentId, entry);
	}
	const writers: string[] = [];
	const commands = new Set<string>();
	for (const entry of latest.values()) {
		const state = entry.details?.worktree?.state;
		if (state === "discarded") continue;
		if (entry.workspaceMode === "worktree" && state !== "applied" && state !== "empty")
			throw new Error("Apply or discard outstanding worktrees first.");
		if (!entry.runId || entryOutcome(entry) !== "done" || entry.handoff || entry.details?.handback?.attention)
			throw new Error("Finish the writing tasks before integration verification.");
		if ((entry.originCwd ?? entry.details?.cwd) !== cwd)
			throw new Error("All writers must target the current project directory.");
		writers.push(entry.runId);
		for (const cmd of entry.checks ?? []) {
			if (typeof cmd !== "string" || !cmd.trim() || cmd.length > 512 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(cmd))
				throw new Error("Verification requires single-line commands without control characters.");
			commands.add(cmd);
		}
	}
	if (!commands.size || commands.size > 32) throw new Error("Declare 1 to 32 distinct check commands on this work.");
	if (paths && (!paths.length || paths.length > 64))
		throw new Error("Specify 1 to 64 relative paths for partial verification.");
	return { workId: work, cwd, writers, commands: [...commands], paths };
}

export function describePlan(plan: VerificationPlan): string {
	return [
		`${plan.workId} in ${plan.cwd}`,
		plan.paths ? `Partial scope: ${JSON.stringify(plan.paths)}` : "Full checkout",
		...plan.commands.map((cmd) => `$ ${cmd}`),
	].join("\n");
}

export interface IntegrationRecord {
	plan: VerificationPlan;
	revision?: string;
	codes: (number | null)[];
	finishedAt: number;
}

export function readVerification(value: unknown, plan: VerificationPlan): IntegrationRecord | undefined {
	if (
		!isPlainRecord(value) ||
		JSON.stringify(value.plan) !== JSON.stringify(plan) ||
		typeof value.finishedAt !== "number" ||
		!Number.isFinite(new Date(value.finishedAt).getTime()) ||
		(value.revision !== undefined && typeof value.revision !== "string") ||
		!Array.isArray(value.codes) ||
		value.codes.length !== plan.commands.length ||
		!value.codes.every((code) => code === null || Number.isSafeInteger(code))
	)
		return;
	return { plan, revision: value.revision, codes: value.codes, finishedAt: value.finishedAt };
}

function integrationState(current: string | undefined, record?: IntegrationRecord) {
	if (!current) return "unverified";
	if (!record) return "not run";
	if (!record.revision) return "unverified (checkout changed during verification)";
	if (record.revision !== current) return "stale";
	if (record.codes.includes(null)) return "unverified";
	if (record.codes.some((code) => code !== 0)) return "failed";
	return record.plan.paths ? "partial checks passed" : "passed";
}

export async function verifyIntegration(
	plan: VerificationPlan,
	last: IntegrationRecord | undefined,
	signal: AbortSignal,
	execute?: CheckExecutor,
) {
	const inspect = () => inspectRevision(plan.cwd, plan.paths);
	let current = await inspect();
	const initial = current.revision;
	const errors: string[] = [];
	let record = last;
	if (execute) {
		if (!initial) throw new Error(current.reason ?? "Cannot establish the checkout revision.");
		const codes: (number | null)[] = plan.commands.map(() => null);
		for (const [i, cmd] of plan.commands.entries()) {
			signal.throwIfAborted();
			try {
				const result = await execute(cmd, plan.cwd, signal);
				codes[i] = result.killed ? null : result.code;
				if (codes[i] !== 0) errors.push(textPrefix(sanitizeInline(result.stderr || result.stdout), 800, 1));
			} catch (error) {
				errors.push(sanitizeInline(String(error)));
			}
			current = await inspect();
			if (current.revision !== initial || codes[i] === null) break;
		}
		record = { plan, codes, revision: current.revision === initial ? initial : undefined, finishedAt: Date.now() };
	}
	const state = integrationState(current.revision, record);
	const lines = [
		`Integration: ${state} · ${plan.workId}`,
		current.reason || `Current ${plan.paths ? "partial" : "full"} revision: ${current.revision ?? "unknown"}`,
	];
	if (record) {
		lines.push(`Recorded ${new Date(record.finishedAt).toISOString()} · ${record.revision ?? "unstable revision"}`);
		for (const [i, cmd] of plan.commands.entries())
			lines.push(`${record.codes[i] === null ? "unconfirmed" : `exit ${record.codes[i]}`} · ${cmd}`);
	} else lines.push(describePlan(plan));
	return { record, passed: state === "passed", text: [...lines, ...errors].join("\n") };
}
