import { execFile } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";

export interface EmacsExecResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

export type EmacsExecRunner = (
	command: string,
	args: readonly string[],
	options: { env?: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal },
) => Promise<EmacsExecResult>;

export function resolveHcEmacsExecutable(env: NodeJS.ProcessEnv = process.env): string {
	const configured = env.HC_EMACS_BIN?.trim();
	if (configured) return configured;
	return path.join(homedir(), ".agents", "skills", "hc-emacs", "bin", "hc-emacs");
}

function defaultExec(
	command: string,
	args: readonly string[],
	options: { env?: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal },
): Promise<EmacsExecResult> {
	return new Promise((resolve) => {
		execFile(
			command,
			[...args],
			{
				env: options.env ?? process.env,
				timeout: options.timeoutMs ?? 5000,
				signal: options.signal,
				encoding: "utf8",
				maxBuffer: 1024 * 1024,
			},
			(error, stdout, stderr) => {
				if (!error) {
					resolve({ exitCode: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
					return;
				}
				const err = error as NodeJS.ErrnoException & { code?: string | number };
				const exitCode = typeof err.code === "number" ? err.code : 1;
				resolve({
					exitCode,
					stdout: stdout ?? "",
					stderr: stderr || err.message || "",
				});
			},
		);
	});
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
	const trimmed = text.trim();
	if (!trimmed) return undefined;
	try {
		const parsed = JSON.parse(trimmed);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

async function probeHcEmacs(
	bin: string,
	env: NodeJS.ProcessEnv,
	exec: EmacsExecRunner,
	signal?: AbortSignal,
): Promise<boolean> {
	const status = await exec(bin, ["status"], { env, timeoutMs: 1500, signal });
	return status.exitCode === 0;
}

export async function splitHandoffTerminalInEmacs(
	terminalId: string,
	options: { env?: NodeJS.ProcessEnv; exec?: EmacsExecRunner; signal?: AbortSignal } = {},
): Promise<{ opened: boolean; queued?: boolean; reason?: string }> {
	const env = options.env ?? process.env;
	if (!env.HC_TERMINAL_ID?.trim()) {
		return { opened: false, reason: "no-hc-terminal" };
	}
	const bin = resolveHcEmacsExecutable(env);
	const exec = options.exec ?? defaultExec;
	if (!(await probeHcEmacs(bin, env, exec, options.signal))) {
		return { opened: false, reason: "unreachable" };
	}
	const result = await exec(bin, ["--json", "split-run", "--target", terminalId, "--direction", "right"], {
		env,
		timeoutMs: 5000,
		signal: options.signal,
	});
	if (result.exitCode !== 0) {
		return { opened: false, reason: result.stderr.trim() || "failed" };
	}
	const parsed = parseJsonObject(result.stdout);
	const queued = typeof parsed?.queued === "boolean" ? parsed.queued : undefined;
	return { opened: true, ...(queued !== undefined ? { queued } : {}) };
}

export async function openDiffInEmacs(
	target: { dir?: string; rev?: string; patchPath?: string },
	options: { env?: NodeJS.ProcessEnv; exec?: EmacsExecRunner; signal?: AbortSignal } = {},
): Promise<{ opened: boolean; mode?: "vcs-diff" | "patch-file"; reason?: string }> {
	const env = options.env ?? process.env;
	if (!env.HC_TERMINAL_ID?.trim()) {
		return { opened: false, reason: "no-hc-terminal" };
	}
	const bin = resolveHcEmacsExecutable(env);
	const exec = options.exec ?? defaultExec;
	if (!(await probeHcEmacs(bin, env, exec, options.signal))) {
		return { opened: false, reason: "unreachable" };
	}
	if (target.dir && target.rev) {
		const diffRes = await exec(bin, ["--json", "diff", "--dir", target.dir, "--rev", target.rev], {
			env,
			timeoutMs: 5000,
			signal: options.signal,
		});
		if (diffRes.exitCode === 0) {
			return { opened: true, mode: "vcs-diff" };
		}
	}
	if (target.patchPath) {
		const openRes = await exec(bin, ["--json", "open", target.patchPath], {
			env,
			timeoutMs: 5000,
			signal: options.signal,
		});
		if (openRes.exitCode === 0) {
			return { opened: true, mode: "patch-file" };
		}
	}
	return { opened: false, reason: "failed" };
}
