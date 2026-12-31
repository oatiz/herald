import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import * as path from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { ignoreNotFound, isPlainRecord, isWithinDirectory } from "./io.ts";
import type { JjWorkspaceConfig } from "./jj.ts";
import type { ModelChoice } from "./types.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const THINKING_LEVEL_SET = new Set<string>(THINKING_LEVELS);

export const NESTED_DELEGATION_TOOLS = new Set([
	"subagent",
	"subagent_herdr",
	"herald",
	"herald_manage",
	"herald_wait",
	"herald_ctl",
	"herald_space",
]);

export const CHILD_EXCLUDED_TOOLS = [...NESTED_DELEGATION_TOOLS].join(",");

export const READ_MODE_FORBIDDEN_TOOLS = new Set([...NESTED_DELEGATION_TOOLS, "bash", "powershell", "edit", "write"]);

export interface ModelPresetEntry {
	model: string;
	thinking?: ModelThinkingLevel;
	fallback?: string[];
}

export interface HeraldConfig {
	maxConcurrent: number;
	allowCrossProviderResume: boolean;
	sharedPrompt?: string;
	modelPresets: Record<string, ModelPresetEntry>;
	worktree: JjWorkspaceConfig;
}

export const DEFAULT_CONFIG: HeraldConfig = {
	maxConcurrent: 5,
	allowCrossProviderResume: false,
	modelPresets: {},
	worktree: {},
};

function expandHome(raw: string): string {
	if (raw === "~") return homedir();
	if (raw.startsWith("~/")) return path.join(homedir(), raw.slice(2));
	return raw;
}

function safeRealpathSync(targetPath: string): string {
	try {
		return realpathSync(targetPath);
	} catch {
		return path.resolve(targetPath);
	}
}

function parseThinking(raw: unknown): ModelThinkingLevel | undefined {
	return typeof raw === "string" && THINKING_LEVEL_SET.has(raw) ? (raw as ModelThinkingLevel) : undefined;
}

export function splitProviderModel(
	spec: string,
	fallbackProvider = "antigravity",
): { provider: string; model: string } {
	const slash = spec.indexOf("/");
	if (slash > 0 && slash < spec.length - 1) {
		return { provider: spec.slice(0, slash), model: spec.slice(slash + 1) };
	}
	return { provider: fallbackProvider, model: spec };
}

export function loadHeraldConfigSync(configPath: string): HeraldConfig {
	if (!existsSync(configPath)) {
		return { ...DEFAULT_CONFIG, modelPresets: {}, worktree: {} };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(configPath, "utf8"));
	} catch (err) {
		throw new Error(`Invalid JSON in Herald config ${configPath}: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (!isPlainRecord(parsed)) {
		return { ...DEFAULT_CONFIG, modelPresets: {}, worktree: {} };
	}

	const realCfgDir = path.dirname(safeRealpathSync(configPath));
	const rawMax = Number(parsed.maxConcurrent);
	const maxConcurrent = Number.isInteger(rawMax) && rawMax >= 1 && rawMax <= 16 ? rawMax : 5;
	const allowCrossProviderResume = parsed.allowCrossProviderResume === true;

	const readOptionalPrompt = (relField: unknown): string | undefined => {
		if (typeof relField !== "string" || !relField.trim()) return undefined;
		const resolved = path.isAbsolute(relField) ? relField : path.resolve(realCfgDir, expandHome(relField.trim()));
		if (!existsSync(resolved)) return undefined;
		try {
			const txt = readFileSync(resolved, "utf8").trim();
			return txt.length > 0 ? txt : undefined;
		} catch {
			return undefined;
		}
	};

	const modelPresets: Record<string, ModelPresetEntry> = {};
	if (isPlainRecord(parsed.modelPresets)) {
		for (const [alias, rawEntry] of Object.entries(parsed.modelPresets)) {
			if (!isPlainRecord(rawEntry) || typeof rawEntry.model !== "string" || !rawEntry.model.trim()) continue;
			const thinking = parseThinking(rawEntry.thinking);
			let fallback: string[] | undefined;
			if (typeof rawEntry.fallback === "string" && rawEntry.fallback.trim()) {
				fallback = [rawEntry.fallback.trim()];
			} else if (Array.isArray(rawEntry.fallback)) {
				const list = rawEntry.fallback.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
				if (list.length > 0) fallback = list;
			}
			modelPresets[alias] = {
				model: rawEntry.model.trim(),
				...(thinking ? { thinking } : {}),
				...(fallback ? { fallback } : {}),
			};
		}
	}

	const worktree: JjWorkspaceConfig = {};
	if (isPlainRecord(parsed.worktree)) {
		const wt = parsed.worktree;
		if (Array.isArray(wt.symlinkDirs)) {
			worktree.symlinkDirs = wt.symlinkDirs.filter((s): s is string => typeof s === "string" && !s.includes(".."));
		}
		if (Array.isArray(wt.copyFiles)) {
			worktree.copyFiles = wt.copyFiles.filter((s): s is string => typeof s === "string" && !s.includes(".."));
		}
		if (typeof wt.setup === "string" && wt.setup.trim()) {
			worktree.setup = wt.setup.trim();
		}
		if (typeof wt.setupTimeoutSec === "number" && wt.setupTimeoutSec >= 1 && wt.setupTimeoutSec <= 3600) {
			worktree.setupTimeoutSec = Math.floor(wt.setupTimeoutSec);
		}
		if (typeof wt.maxAutoRepos === "number" && wt.maxAutoRepos >= 1 && wt.maxAutoRepos <= 64) {
			worktree.maxAutoRepos = Math.floor(wt.maxAutoRepos);
		}
		if (typeof wt.maxNewFileMiB === "number" && wt.maxNewFileMiB >= 1 && wt.maxNewFileMiB <= 512) {
			worktree.maxNewFileMiB = Math.floor(wt.maxNewFileMiB);
		}
		if (typeof wt.ttlHours === "number" && wt.ttlHours >= 1 && wt.ttlHours <= 720) {
			worktree.ttlHours = wt.ttlHours;
		}
	}

	return {
		maxConcurrent,
		allowCrossProviderResume,
		sharedPrompt: readOptionalPrompt(parsed.sharedPromptFile),
		modelPresets,
		worktree,
	};
}

export function loadTrustedRootsSync(agentDir: string, parentCwd: string, isParentProjectTrusted: boolean): string[] {
	const roots = new Set<string>();
	for (const sysTmp of [tmpdir(), "/tmp", "/private/tmp", "/var/tmp"]) {
		if (sysTmp) roots.add(safeRealpathSync(sysTmp));
	}
	roots.add(safeRealpathSync(path.join(agentDir, "herald-runs")));
	if (isParentProjectTrusted && parentCwd) {
		roots.add(safeRealpathSync(parentCwd));
	}
	const trustFile = path.join(agentDir, "trust.json");
	if (existsSync(trustFile)) {
		try {
			const raw = JSON.parse(readFileSync(trustFile, "utf8"));
			if (isPlainRecord(raw)) {
				for (const [dir, allowed] of Object.entries(raw)) {
					if (allowed === true && dir.trim()) {
						roots.add(safeRealpathSync(expandHome(dir.trim())));
					}
				}
			}
		} catch {}
	}
	return [...roots];
}

export function isTrustedDirectory(candidateDir: string, trustedRoots: readonly string[]): boolean {
	const resolved = safeRealpathSync(candidateDir);
	return trustedRoots.some((root) => isWithinDirectory(root, resolved));
}

export function modelChoice(value: Pick<ModelChoice, "provider" | "model" | "thinking">): ModelChoice {
	return { provider: value.provider, model: value.model, thinking: value.thinking };
}

export const PARENT_POLICY_PROMPT =
	"Work directly by default; delegate parallel work, isolated repros, or cross-family reviews. Call foreground `herald` and `herald_ctl` `wait` at top level, never in `codemode`.";

export const QUOTA_ERROR_RE =
	/\b(?:429|rate[_ -]?limit(?:ed)?|quota[_ -](?:exceeded|exhausted)|exceeded (?:your )?(?:current )?quota|resource[_ -]?exhausted|too\s+many\s+requests|insufficient_quota|usage\s+limit)\b/i;

export function isQuotaFailure(text?: string): boolean {
	return Boolean(text && QUOTA_ERROR_RE.test(text));
}

export async function ignoreFsError<T>(p: Promise<T>, fallback: T): Promise<T> {
	return ignoreNotFound(p, fallback).catch(() => fallback);
}
