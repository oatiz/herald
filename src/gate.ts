import { spawn } from "node:child_process";
import * as path from "node:path";

export interface NormalizedCheckSpec {
	raw: string;
	resolvedCwd: string;
	env: Record<string, string>;
	coreCmd: string;
}

export interface CheckExecutionRecord {
	command: string;
	exitCode?: number;
	verifiedAtSeq?: number;
	outputTail?: string;
}

export interface GateVerificationResult {
	edited: boolean;
	mutationSeq: number;
	verified: boolean;
	pendingChecks: string[];
	failedCheck?: string;
	failedExitCode?: number;
	failedOutputTail?: string;
	results: CheckExecutionRecord[];
}

export type ShellCheckRunner = (
	command: string,
	cwd: string,
	signal?: AbortSignal,
) => Promise<{ exitCode: number; output: string }>;

const ENV_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=((?:"[^"]*"|'[^']*'|[^\s"']+))\s+/;
const LEADING_CD_RE = /^cd\s+((?:"[^"]+"|'[^']+'|[^\s;&|]+))\s*&&\s*(.+)$/s;
const FORBIDDEN_READONLY_SYNTAX_RE = /[>`]|(?:\$\()|\|\s*tee\b|\bsed\s+-i\b|\bperl\s+-i\b/;
const READONLY_CMD_RE =
	/^(?:git\s+(?:status|diff|log|show|rev-parse|branch|ls-files|check-ignore)\b|jj\s+(?:--ignore-working-copy\s+)?(?:status|diff|log|show|op\s+log|workspace\s+list)\b|pwd\b|ls\b|cat\b|head\b|tail\b|wc\b|rg\b|true\b)/;

function unquote(token: string): string {
	if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) {
		return token.slice(1, -1);
	}
	return token;
}

function tailLines(text: string, maxLines = 30, maxChars = 4000): string {
	const trimmed = text.trim();
	if (!trimmed) return "";
	const lines = trimmed.split(/\r?\n/).slice(-maxLines).join("\n");
	return lines.length > maxChars ? lines.slice(-maxChars) : lines;
}

export function normalizeCheckCommand(raw: string, baseCwd: string): NormalizedCheckSpec {
	let rest = raw.trim();
	let resolvedCwd = path.resolve(baseCwd);

	const cdMatch = LEADING_CD_RE.exec(rest);
	if (cdMatch?.[1] && cdMatch[2]) {
		const targetDir = unquote(cdMatch[1].trim());
		resolvedCwd = path.resolve(resolvedCwd, targetDir);
		rest = cdMatch[2].trim();
	}

	const env: Record<string, string> = {};
	while (true) {
		const envMatch = ENV_ASSIGN_RE.exec(rest);
		if (!envMatch?.[1] || envMatch[2] === undefined) break;
		env[envMatch[1]] = unquote(envMatch[2]);
		rest = rest.slice(envMatch[0].length).trim();
	}

	const coreCmd = rest.replace(/\s+/g, " ").trim();
	return { raw, resolvedCwd, env, coreCmd };
}

export function isReadOnlyShellCommand(command: string): boolean {
	const trimmed = command.trim();
	if (!trimmed || FORBIDDEN_READONLY_SYNTAX_RE.test(trimmed)) return false;
	const segments = trimmed.split(/\s*(?:&&|\|\||;)\s*/);
	for (const seg of segments) {
		let s = seg.trim();
		if (!s) continue;
		if (/^cd\s+(?:"[^"]+"|'[^']+'|[^\s;&|]+)$/.test(s)) continue;
		while (ENV_ASSIGN_RE.test(s)) {
			s = s.replace(ENV_ASSIGN_RE, "").trim();
		}
		if (!READONLY_CMD_RE.test(s)) return false;
	}
	return true;
}

export const defaultShellCheckRunner: ShellCheckRunner = (command, cwd, signal) =>
	new Promise((resolve) => {
		const shell = process.platform === "win32" ? "cmd" : "/bin/sh";
		const args = process.platform === "win32" ? ["/c", command] : ["-c", command];
		const child = spawn(shell, args, {
			cwd,
			env: process.env,
			signal,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let output = "";
		const append = (chunk: Buffer) => {
			output += chunk.toString("utf8");
			if (output.length > 65536) {
				output = output.slice(-32768);
			}
		};
		child.stdout.on("data", append);
		child.stderr.on("data", append);
		child.on("error", (err) => {
			resolve({ exitCode: 1, output: `${output}\n${err.message}`.trim() });
		});
		child.on("close", (code) => {
			resolve({ exitCode: code ?? 1, output });
		});
	});

export class CausalMutationGate {
	private seq = 0;
	private editedFlag = false;
	private readonly specs: NormalizedCheckSpec[];
	private readonly records = new Map<string, CheckExecutionRecord>();

	constructor(
		readonly declaredChecks: readonly string[] = [],
		private readonly baseCwd: string = process.cwd(),
	) {
		this.specs = declaredChecks.map((raw) => normalizeCheckCommand(raw, baseCwd));
		for (const raw of declaredChecks) {
			this.records.set(raw, { command: raw });
		}
	}

	get mutationSeq(): number {
		return this.seq;
	}

	get edited(): boolean {
		return this.editedFlag;
	}

	recordWriteTool(): void {
		this.editedFlag = true;
		this.seq++;
	}

	private matchDeclaredSpecs(command: string, callCwd?: string): NormalizedCheckSpec[] {
		const effectiveBase = callCwd ? path.resolve(callCwd) : this.baseCwd;
		const obs = normalizeCheckCommand(command, effectiveBase);
		const trimmed = command.trim();
		const matched: NormalizedCheckSpec[] = [];
		for (const spec of this.specs) {
			const exactMatch = trimmed === spec.raw.trim();
			const normalizedMatch =
				obs.coreCmd.length > 0 && obs.coreCmd === spec.coreCmd && obs.resolvedCwd === spec.resolvedCwd;
			if (exactMatch || normalizedMatch) {
				matched.push(spec);
			}
		}
		return matched;
	}

	observeBash(command: string, exitCode: number, output = "", callCwd?: string): boolean {
		const matched = this.matchDeclaredSpecs(command, callCwd);
		if (matched.length > 0) {
			const snippet = tailLines(output);
			for (const spec of matched) {
				this.records.set(spec.raw, {
					command: spec.raw,
					exitCode,
					verifiedAtSeq: exitCode === 0 ? this.seq : undefined,
					...(snippet ? { outputTail: snippet } : {}),
				});
			}
			return true;
		}
		if (!isReadOnlyShellCommand(command)) {
			this.editedFlag = true;
			this.seq++;
		}
		return false;
	}

	observeCodemode(code: string, _resultText?: string, _isError?: boolean): void {
		let mutated = /\btools\.(?:edit|write)\s*\(/.test(code);
		if (!mutated && /\btools\.bash\s*\(/.test(code)) {
			const cmdMatches = [...code.matchAll(/\btools\.bash\s*\(\s*\{\s*command\s*:\s*(?:"([^"\\]*)"|'([^'\\]*)')/g)];
			const bashCallCount = [...code.matchAll(/\btools\.bash\s*\(/g)].length;
			const allLiteralAndReadOnly =
				cmdMatches.length === bashCallCount &&
				cmdMatches.every((m) => isReadOnlyShellCommand((m[1] ?? m[2] ?? "").trim()));
			if (!allLiteralAndReadOnly) {
				mutated = true;
			}
		}
		if (mutated) {
			this.editedFlag = true;
			this.seq++;
		}
	}

	evaluate(): GateVerificationResult {
		const pendingChecks: string[] = [];
		const results: CheckExecutionRecord[] = [];
		let failedCheck: string | undefined;
		let failedExitCode: number | undefined;
		let failedOutputTail: string | undefined;

		for (const spec of this.specs) {
			const rec = this.records.get(spec.raw) ?? { command: spec.raw };
			results.push({ ...rec });
			const isFreshPass = rec.exitCode === 0 && rec.verifiedAtSeq === this.seq;
			if (!isFreshPass) {
				pendingChecks.push(spec.raw);
				if (failedCheck === undefined && rec.exitCode !== undefined && rec.exitCode !== 0) {
					failedCheck = spec.raw;
					failedExitCode = rec.exitCode;
					failedOutputTail = rec.outputTail;
				}
			}
		}

		return {
			edited: this.editedFlag,
			mutationSeq: this.seq,
			verified: pendingChecks.length === 0,
			pendingChecks,
			...(failedCheck !== undefined ? { failedCheck } : {}),
			...(failedExitCode !== undefined ? { failedExitCode } : {}),
			...(failedOutputTail !== undefined ? { failedOutputTail } : {}),
			results,
		};
	}

	async verifyOrRunMissing(
		runner: ShellCheckRunner = defaultShellCheckRunner,
		signal?: AbortSignal,
	): Promise<GateVerificationResult> {
		const current = this.evaluate();
		if (current.verified) return current;

		for (const rawCheck of current.pendingChecks) {
			const res = await runner(rawCheck, this.baseCwd, signal);
			const snippet = tailLines(res.output);
			this.records.set(rawCheck, {
				command: rawCheck,
				exitCode: res.exitCode,
				verifiedAtSeq: res.exitCode === 0 ? this.seq : undefined,
				...(snippet ? { outputTail: snippet } : {}),
			});
			if (res.exitCode !== 0) {
				const evaluated = this.evaluate();
				return {
					...evaluated,
					failedCheck: rawCheck,
					failedExitCode: res.exitCode,
					...(snippet ? { failedOutputTail: snippet } : {}),
				};
			}
		}

		return this.evaluate();
	}
}
