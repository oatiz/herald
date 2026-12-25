import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, realpath, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
	type AssistantMessage,
	getSupportedThinkingLevels,
	type ModelThinkingLevel,
	StringEnum,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ToolInfo } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { errorMessage, isPlainRecord } from "./io.ts";
import {
	type HeraldConfigSource,
	type HeraldLaunchConfig,
	type ModelChoice,
	type ModelPlan,
	type ModelTrace,
	RequestRejected,
	type TaskPurpose,
	type TaskScope,
	WORKTREE_BACKENDS,
	type WorktreeBackend,
	type WorktreeConfig,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Mode & thinking constants
// ---------------------------------------------------------------------------

export const HERALD_MODES = ["solo", "auto", "lead"] as const;
export type HeraldMode = (typeof HERALD_MODES)[number];

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const THINKING_LEVEL_SET = new Set<string>(THINKING_LEVELS);

export const TASK_THINKING_LEVELS = [...THINKING_LEVELS, "inherit"] as const;
export type TaskThinkingLevel = (typeof TASK_THINKING_LEVELS)[number];
export type CodemodeOnlyMode = true | "lookup";

const optional = Type.Optional;
const nonBlankString = Type.String({ pattern: "\\S" });
const strictObject = <T extends Parameters<typeof Type.Object>[0]>(properties: T) =>
	Type.Object(properties, { additionalProperties: false });
const presetAlias = Type.String({ pattern: "^[a-z][a-z0-9_-]{0,63}$" });
const exactModelId = Type.String({ pattern: "^[^/\\s]+/\\S+$" });

export const thinkingLevel = Type.Unsafe<ModelThinkingLevel>(StringEnum(THINKING_LEVELS));

// ---------------------------------------------------------------------------
// Tool allowlist selectors & rule compiler
// ---------------------------------------------------------------------------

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

const TOOL_GROUPS: Record<string, ReadonlySet<string>> = {
	read: new Set(["read", "grep", "find", "ls"]),
	write: new Set(["edit", "write"]),
};

const OPTIONAL_READONLY_TOOLS = ["fffind", "ffgrep", "load_skill"] as const;
const MCP_RESOURCE_TOOLS = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"] as const;

const EXTENSION_SOURCE_CACHE = new WeakMap<object, string | undefined>();
const GIT_URL_SCHEME_RE = /^(?:https?|ssh|git):\/\//;
const PACKAGE_SELECTOR_RE = /^(?:@[\w*][\w.*-]*\/)?[\w*][\w.*-]*$/;
const MCP_SELECTOR_RE = /^[A-Za-z0-9_*]+$/;
const MCP_NAMESPACE_RE = /^mcp__([A-Za-z0-9_-]+)$/;

export const allowedToolsSchema = Type.Array(
	Type.String({ pattern: "^(?:[^\\s,]+|extension:(?:/|~/)[^\\x00\\r\\n]*)$" }),
	{ uniqueItems: true },
);

export type PolicyTool = Pick<ToolInfo, "name" | "sourceInfo" | "namespace" | "exposure">;

type SelectorKind = "name" | "group" | "package" | "extension" | "mcp";

function normalizeExtensionSource(source: string, entryPath?: string): string | undefined {
	if (source.startsWith("npm:")) {
		// Strip trailing @version while preserving leading @ in scoped names like @scope/pkg.
		const packageSpec = source.slice(4).replace(/(?<=.)@[^/]+$/, "");
		return `npm:${packageSpec}`;
	}

	if (source.startsWith("git:") || GIT_URL_SCHEME_RE.test(source)) {
		const rawRepo = source.startsWith("git:") ? source.slice(4) : source;
		const normalized = rawRepo
			.replace(/^git@([^:]+):/, "ssh://git@$1/")
			.replace(/^[a-z]+:\/\//, "")
			.replace(/@[^/]*$/, "")
			.replace(/\.git$/, "")
			.replace(/\/$/, "");
		return `git:${normalized}`;
	}

	const candidate = entryPath ?? source;
	if (candidate.startsWith("~/")) return resolve(homedir(), candidate.slice(2));
	if (isAbsolute(candidate)) return resolve(candidate);
	return undefined;
}

function readPackageName(
	sourceInfo: Pick<ToolInfo["sourceInfo"], "source" | "origin" | "baseDir">,
	cache?: Map<string, string | undefined>,
): string | undefined {
	if (sourceInfo.origin !== "package") return undefined;
	if (!sourceInfo.baseDir) {
		return sourceInfo.source.startsWith("npm:") ? normalizeExtensionSource(sourceInfo.source)?.slice(4) : undefined;
	}
	if (cache?.has(sourceInfo.baseDir)) return cache.get(sourceInfo.baseDir);

	let name: string | undefined;
	try {
		const parsed = JSON.parse(readFileSync(join(sourceInfo.baseDir, "package.json"), "utf8")) as { name?: unknown };
		if (typeof parsed?.name === "string" && parsed.name) name = parsed.name;
	} catch {
		// Missing or unreadable package.json leaves package identity undefined.
	}
	cache?.set(sourceInfo.baseDir, name);
	return name;
}

function cachedExtensionSource(sourceInfo: ToolInfo["sourceInfo"]): string | undefined {
	if (EXTENSION_SOURCE_CACHE.has(sourceInfo)) return EXTENSION_SOURCE_CACHE.get(sourceInfo);
	const resolved = normalizeExtensionSource(sourceInfo.source, sourceInfo.path);
	EXTENSION_SOURCE_CACHE.set(sourceInfo, resolved);
	return resolved;
}

function compilePatternMatcher(pattern: string): (candidate: string | undefined) => boolean {
	if (pattern === "*") return (candidate) => candidate !== undefined;
	if (!pattern.includes("*")) return (candidate) => candidate === pattern;
	const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
	const regex = new RegExp(`^${escaped}$`);
	return (candidate) => candidate !== undefined && regex.test(candidate);
}

function parseToolSelector(entry: string): { kind: SelectorKind; pattern: string; group?: ReadonlySet<string> } {
	const colonIndex = entry.indexOf(":");
	if (colonIndex <= 0) return { kind: "name", pattern: entry };

	const prefix = entry.slice(0, colonIndex);
	const rest = entry.slice(colonIndex + 1);

	if (prefix === "group") {
		const group = TOOL_GROUPS[rest];
		if (!group) throw new Error(`Unknown Herald tool group: ${entry}.`);
		return { kind: "group", pattern: rest, group };
	}

	if (prefix === "package") {
		if (!PACKAGE_SELECTOR_RE.test(rest)) throw new Error(`Malformed package selector: ${entry}.`);
		return { kind: "package", pattern: rest };
	}

	if (prefix === "extension") {
		const normalized = rest === "*" ? "*" : normalizeExtensionSource(rest);
		if (!normalized) throw new Error(`Malformed extension selector: ${entry}.`);
		return { kind: "extension", pattern: normalized };
	}

	if (prefix === "mcp") {
		const normalized = rest.replaceAll("-", "_");
		if (!MCP_SELECTOR_RE.test(normalized)) throw new Error(`Malformed MCP selector: ${entry}.`);
		return { kind: "mcp", pattern: normalized };
	}

	return { kind: "name", pattern: entry };
}

export function toolRules(entries: readonly string[]) {
	const packageNameCache = new Map<string, string | undefined>();

	return entries.map((entry) => {
		const { kind, pattern, group } = parseToolSelector(entry);
		const matchesValue = group ? undefined : compilePatternMatcher(pattern);

		return {
			kind,
			label: kind === "name" ? pattern : `${kind}:${pattern}`,
			exact: kind === "name" && !pattern.includes("*"),
			matches(tool: PolicyTool): boolean {
				if (NESTED_DELEGATION_TOOLS.has(tool.name)) return false;
				if (group) return group.has(tool.name);
				if (!matchesValue) return false;
				if (kind === "name") return matchesValue(tool.name);
				if (kind === "package") return matchesValue(readPackageName(tool.sourceInfo, packageNameCache));
				if (kind === "extension") return matchesValue(cachedExtensionSource(tool.sourceInfo));

				const namespace = tool.namespace?.name;
				const serverName = namespace?.startsWith("mcp__") ? MCP_NAMESPACE_RE.exec(namespace)?.[1] : undefined;
				if (!serverName) return false;
				const normalizedServer = serverName.includes("-") ? serverName.replaceAll("-", "_") : serverName;
				return matchesValue(normalizedServer);
			},
		};
	});
}

export function toolOrigin(tool?: PolicyTool): string {
	if (!tool) return "unregistered";
	const packageName = readPackageName(tool.sourceInfo);
	const source = normalizeExtensionSource(tool.sourceInfo.source, tool.sourceInfo.path) ?? tool.sourceInfo.source;
	return packageName ? `${source}, package: ${packageName}` : source;
}

export function defaultReadOnlyAllowedTools(tools: readonly PolicyTool[]): string[] {
	const extras = OPTIONAL_READONLY_TOOLS.filter((name) =>
		tools.some((tool) => tool.name === name && !NESTED_DELEGATION_TOOLS.has(tool.name)),
	);
	return ["group:read", ...extras];
}

function resolveAllowedTools(allow: readonly string[] | undefined, tools: readonly PolicyTool[], readOnly: boolean) {
	if (!allow) return readOnly ? defaultReadOnlyAllowedTools(tools) : undefined;

	const rules = toolRules(allow);
	const invalidRules = rules.filter((rule) => rule.exact && !tools.some((tool) => rule.matches(tool)));
	if (invalidRules.length > 0) {
		const labels = invalidRules.map((rule) => rule.label).join(", ");
		throw new Error(`Unknown or unavailable Herald tools.allow entries: ${labels}.`);
	}
	if (!readOnly) return allow.slice();

	const readRules = toolRules(defaultReadOnlyAllowedTools(tools));
	const names = new Set<string>();
	for (const tool of tools) {
		if (readRules.some((rule) => rule.matches(tool)) && rules.some((rule) => rule.matches(tool))) {
			names.add(tool.name);
		}
	}
	return [...names];
}

export function allowsMcpTools(allowedTools?: readonly string[]): boolean {
	if (allowedTools === undefined) return true;
	for (const entry of allowedTools) {
		const { kind, pattern } = parseToolSelector(entry);
		if (kind === "mcp") return true;
		if (kind !== "name") continue;
		if (!pattern.includes("*")) {
			if (pattern.startsWith("mcp__") || (MCP_RESOURCE_TOOLS as readonly string[]).includes(pattern)) return true;
			continue;
		}
		const matcher = compilePatternMatcher(pattern);
		const prefix = pattern.slice(0, pattern.indexOf("*"));
		if (
			prefix === "" ||
			"mcp__".startsWith(prefix) ||
			prefix.startsWith("mcp__") ||
			MCP_RESOURCE_TOOLS.some((name) => matcher(name))
		) {
			return true;
		}
	}
	return false;
}

export function allowsSkillTool(allowedTools?: readonly string[]): boolean {
	if (allowedTools === undefined) return true;
	for (const entry of allowedTools) {
		const { kind, pattern } = parseToolSelector(entry);
		if (kind === "package" || kind === "extension") return true;
		if (kind !== "name") continue;
		if (!pattern.includes("*")) {
			if (pattern === "load_skill") return true;
			continue;
		}
		if (compilePatternMatcher(pattern)("load_skill")) return true;
	}
	return false;
}

export function allowsSkillsForTask(
	allowedTools: readonly string[] | undefined,
	tools: readonly PolicyTool[],
	profileSkills?: boolean,
): boolean {
	if (profileSkills !== undefined) return profileSkills;
	if (allowedTools === undefined) return true;
	const rules = toolRules(allowedTools);
	if (tools.some((tool) => tool.name === "load_skill")) {
		return tools.some((tool) => tool.name === "load_skill" && rules.some((rule) => rule.matches(tool)));
	}
	if (tools.some((tool) => tool.name === "read")) {
		return tools.some((tool) => tool.name === "read" && rules.some((rule) => rule.matches(tool)));
	}
	return allowsSkillTool(allowedTools);
}

const CORE_BUILTIN_TOOLS = new Set([
	"read",
	"bash",
	"edit",
	"write",
	"grep",
	"find",
	"ls",
	"powershell",
	"codemode",
	"tool_search",
]);

export function computeChildExcludedTools(
	allowedTools: readonly string[] | undefined,
	tools: readonly PolicyTool[],
): string[] {
	const excluded = new Set<string>(NESTED_DELEGATION_TOOLS);
	if (allowedTools === undefined) return [...excluded];
	const rules = toolRules(allowedTools);
	for (const tool of tools) {
		if (!tool.name || excluded.has(tool.name) || !CORE_BUILTIN_TOOLS.has(tool.name)) {
			continue;
		}
		if (!rules.some((rule) => rule.matches(tool))) {
			excluded.add(tool.name);
		}
	}
	return [...excluded];
}

// ---------------------------------------------------------------------------
// Configuration schema & file loading
// ---------------------------------------------------------------------------

export type ModelPresetEntry = {
	model: string;
	thinking: ModelThinkingLevel;
	fallback?: string | readonly string[];
};
export type ModelPresets = Record<string, ModelPresetEntry>;

export function expandPreset<T extends { preset?: string; model?: string; provider?: string; thinking?: unknown }>(
	config: { modelPresets?: ModelPresets },
	patch: T,
): T {
	if (patch.preset === undefined) return patch;
	if (patch.model !== undefined || patch.provider !== undefined || patch.thinking !== undefined) {
		throw new Error("A preset supplies both model and thinking. Do not combine it with manual model fields.");
	}
	const preset =
		config.modelPresets && Object.hasOwn(config.modelPresets, patch.preset)
			? config.modelPresets[patch.preset]
			: undefined;
	if (!preset) throw new Error(`Unknown Herald model preset: ${patch.preset}.`);
	return { ...patch, ...preset };
}

const profilesSchema = Type.Record(
	Type.String({ pattern: "^[a-z][a-z0-9_-]*$" }),
	strictObject({
		description: nonBlankString,
		allowResume: optional(Type.Boolean()),
		skills: optional(Type.Boolean()),
		codemodeOnly: optional(Type.Union([Type.Boolean(), Type.Literal("lookup")])),
		preflightChecks: optional(Type.Array(nonBlankString, { minItems: 1, maxItems: 8 })),
		exclusiveGroup: optional(
			Type.Union([Type.Literal(false), Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$" })]),
		),
		systemPrompt: optional(nonBlankString),
		systemPromptFile: optional(nonBlankString),
		model: optional(exactModelId),
		thinking: optional(thinkingLevel),
		preset: optional(presetAlias),
		tools: optional(strictObject({ allow: allowedToolsSchema })),
	}),
	{ additionalProperties: false },
);

const worktreeConfigSchema = strictObject({
	backend: optional(Type.Unsafe<WorktreeBackend>(StringEnum(WORKTREE_BACKENDS))),
	autoInitJj: optional(Type.Boolean()),
	copyFiles: optional(Type.Array(nonBlankString)),
	symlinkDirs: optional(Type.Array(nonBlankString)),
	setup: optional(nonBlankString),
	setupTimeoutSec: optional(Type.Integer({ minimum: 1, maximum: 3600 })),
	maxAutoRepos: optional(Type.Integer({ minimum: 1, maximum: 64 })),
});

const strategyPreferences = strictObject({
	readyPair: optional(Type.Union([Type.Literal("joint"), Type.Literal("manual")])),
	failedCheck: optional(Type.Union([Type.Literal("repair"), Type.Literal("draft")])),
	passedCheck: optional(Type.Union([Type.Literal("review"), Type.Literal("inspect")])),
});

const strategySchema = strictObject({
	description: Type.String({ pattern: "\\S", maxLength: 160 }),
	prompt: optional(nonBlankString),
	promptFile: optional(nonBlankString),
	prefer: optional(strategyPreferences),
});

export interface LeadStrategy {
	description: string;
	prompt: string;
	prefer?: Static<typeof strategyPreferences>;
}

export const configSchema = strictObject({
	profiles: optional(profilesSchema),
	sharedPromptFile: optional(nonBlankString),
	leadPromptFile: optional(nonBlankString),
	strategy: optional(presetAlias),
	strategies: optional(Type.Record(presetAlias, strategySchema, { additionalProperties: false })),
	modelPresets: optional(
		Type.Record(
			presetAlias,
			strictObject({
				model: exactModelId,
				thinking: thinkingLevel,
				fallback: optional(
					Type.Union([nonBlankString, Type.Array(nonBlankString, { minItems: 1, maxItems: 6, uniqueItems: true })]),
				),
			}),
			{
				additionalProperties: false,
			},
		),
	),
	allowCrossProviderResume: optional(Type.Boolean()),
	mode: optional(Type.Unsafe<HeraldMode>(StringEnum(HERALD_MODES))),
	maxConcurrent: optional(Type.Integer({ minimum: 1, maximum: 16 })),
	worktree: optional(worktreeConfigSchema),
});

export type HeraldProfiles = Static<typeof profilesSchema>;
export type RawHeraldConfig = Static<typeof configSchema>;

export type ProfileToolTemplate = "read-only" | "read-shell" | "coder" | "unrestricted";

export const PROFILE_TOOL_TEMPLATES: readonly ProfileToolTemplate[] = [
	"read-only",
	"read-shell",
	"coder",
	"unrestricted",
];

export function buildProfileTemplateAllowlist(
	template: ProfileToolTemplate,
	tools: readonly PolicyTool[],
): string[] | undefined {
	if (template === "unrestricted") return undefined;
	const has = (name: string) => tools.some((tool) => tool.name === name && !NESTED_DELEGATION_TOOLS.has(tool.name));
	const ro = defaultReadOnlyAllowedTools(tools);
	if (template === "read-only") return ro;
	if (template === "read-shell") {
		return [...ro, ...(has("bash") ? ["bash"] : []), ...(has("codemode") ? ["codemode"] : [])];
	}
	return [
		"group:read",
		"group:write",
		...(has("bash") ? ["bash"] : []),
		...(has("codemode") ? ["codemode"] : []),
		...ro.slice(1),
	];
}

export interface HeraldConfig {
	profiles: HeraldProfiles;
	modelPresets?: ModelPresets;
	sharedPrompt?: string;
	leadPrompt?: string;
	strategy?: string;
	strategies?: Record<string, LeadStrategy>;
	allowCrossProviderResume?: boolean;
	mode: HeraldMode;
	maxConcurrent: number;
	worktree?: WorktreeConfig;
}

const DEFAULT_CONFIG: HeraldConfig = { profiles: {}, mode: "auto", maxConcurrent: 3 };

async function readPromptFile(baseDir: string, fieldName: string, relativePath: string): Promise<string> {
	let content: string;
	try {
		content = await readFile(resolve(baseDir, relativePath), "utf8");
	} catch (error) {
		throw new Error(`${fieldName}: ${errorMessage(error)}`);
	}
	if (!/\S/.test(content)) throw new Error(`${fieldName} ${relativePath} is empty`);
	return content;
}

async function loadStrategies(baseDir: string, raw: NonNullable<RawHeraldConfig["strategies"]>) {
	const result: Record<string, LeadStrategy> = {};
	for (const [name, { description, prompt, promptFile, prefer }] of Object.entries(raw)) {
		const field = `/strategies/${name}`;
		if (["show", "off", "reset", "constructor"].includes(name)) throw new Error(`${field}: reserved strategy name`);
		if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(description)) throw new Error(`${field}: description must be a single line`);
		if (prompt !== undefined && promptFile !== undefined)
			throw new Error(`${field}: specify exactly one of prompt or promptFile`);
		const body = promptFile === undefined ? prompt : await readPromptFile(baseDir, `${field}/promptFile`, promptFile);
		if (body === undefined) throw new Error(`${field}: missing prompt or promptFile`);
		result[name] = { description, prompt: body, ...(prefer && { prefer }) };
	}
	return result;
}

function validateRelativeWorktreePaths(fieldName: string, paths: readonly string[] | undefined): void {
	if (!paths) return;
	for (const entry of paths) {
		if (entry.includes("\0")) {
			throw new Error(`${fieldName}: path must not contain null bytes`);
		}
		if (isAbsolute(entry) || entry.startsWith("/") || entry.startsWith("\\") || /^[a-zA-Z]:/.test(entry)) {
			throw new Error(`${fieldName}: "${entry}" must be a relative path`);
		}
		const segments = entry.split(/[/\\]/);
		if (segments.includes("..")) {
			throw new Error(`${fieldName}: "${entry}" must not contain ".." segments`);
		}
	}
}

export async function decodeConfigFile(filePath: string, text: string, configDir?: string): Promise<HeraldConfig> {
	try {
		const rawValue: unknown = JSON.parse(text);
		if (!Value.Check(configSchema, rawValue)) {
			const issues = Value.Errors(configSchema, rawValue)
				.map((issue) => `${issue.instancePath}: ${issue.message}`)
				.join("; ");
			throw new Error(issues);
		}

		const { sharedPromptFile, leadPromptFile, strategies, profiles = {}, ...rest } = rawValue;
		if (rest.strategy && (!strategies || !Object.hasOwn(strategies, rest.strategy)))
			throw new Error(`/strategy: unknown strategy ${rest.strategy}`);
		validateRelativeWorktreePaths("/worktree/copyFiles", rawValue.worktree?.copyFiles);
		validateRelativeWorktreePaths("/worktree/symlinkDirs", rawValue.worktree?.symlinkDirs);
		const resolvedDir = configDir ?? dirname(await realpath(filePath));
		const profilePromptReads: Array<Promise<void>> = [];

		for (const [name, rawProfile] of Object.entries(profiles)) {
			toolRules(rawProfile.tools?.allow ?? []);
			const profile = expandPreset(rawValue, rawProfile);
			if (profile.systemPromptFile !== undefined) {
				if (profile.systemPrompt !== undefined) {
					throw new Error(`/profiles/${name}: set systemPrompt or systemPromptFile, not both`);
				}
				const promptPath = profile.systemPromptFile;
				delete profile.systemPromptFile;
				profilePromptReads.push(
					readPromptFile(resolvedDir, `/profiles/${name}: systemPromptFile`, promptPath).then((promptText) => {
						profile.systemPrompt = promptText;
					}),
				);
			}
			profiles[name] = profile;
		}

		const [sharedPrompt, leadPrompt, resolvedStrategies] = await Promise.all([
			sharedPromptFile ? readPromptFile(resolvedDir, "/sharedPromptFile", sharedPromptFile) : undefined,
			leadPromptFile ? readPromptFile(resolvedDir, "/leadPromptFile", leadPromptFile) : undefined,
			strategies ? loadStrategies(resolvedDir, strategies) : undefined,
			...profilePromptReads,
		]);

		return {
			...rest,
			profiles,
			mode: rawValue.mode ?? DEFAULT_CONFIG.mode,
			maxConcurrent: rawValue.maxConcurrent ?? DEFAULT_CONFIG.maxConcurrent,
			...(sharedPrompt !== undefined && { sharedPrompt }),
			...(leadPrompt !== undefined && { leadPrompt }),
			...(resolvedStrategies && { strategies: resolvedStrategies }),
		};
	} catch (error) {
		throw new Error(`Invalid Herald config in ${filePath}: ${errorMessage(error)}`);
	}
}

export async function loadHeraldConfig(filePath: string): Promise<HeraldConfig> {
	try {
		return await decodeConfigFile(filePath, await readFile(filePath, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { ...DEFAULT_CONFIG, profiles: {} };
		}
		throw error;
	}
}

// ---------------------------------------------------------------------------
// Safe config snapshot reading & atomic symlink-preserving mutation
// ---------------------------------------------------------------------------

export type ProfileModelPatch = { preset: string } | { model?: string; thinking?: ModelThinkingLevel };

export type ConfigMutation =
	| { kind: "mode"; mode: HeraldMode }
	| { kind: "maxConcurrent"; maxConcurrent: number }
	| { kind: "allowCrossProviderResume"; enabled: boolean }
	| { kind: "worktreeBackend"; backend: WorktreeBackend }
	| { kind: "worktreeAutoInitJj"; enabled: boolean }
	| { kind: "profileChoice"; profile: string; choice: ProfileModelPatch }
	| { kind: "profileAllowResume"; profile: string; allowResume: boolean }
	| {
			kind: "upsertProfile";
			profile: string;
			description: string;
			allowTools?: string[];
			allowResume?: boolean;
			choice?: ProfileModelPatch;
	  }
	| { kind: "deleteProfile"; profile: string }
	| { kind: "upsertPreset"; preset: string; model: string; thinking: ModelThinkingLevel }
	| { kind: "deletePreset"; preset: string };

export interface HeraldConfigSnapshot {
	readonly path: string;
	readonly targetPath: string;
	readonly exists: boolean;
	readonly raw: RawHeraldConfig;
	readonly config: HeraldConfig;
}

interface ConfigFileRevision {
	path: string;
	targetPath: string;
	exists: boolean;
	text?: string;
	mode?: number;
}

const CONFIG_REVISIONS = new WeakMap<HeraldConfigSnapshot, ConfigFileRevision>();
const PROFILE_NAME_RE = /^[a-z][a-z0-9_-]*$/;
const PRESET_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const CONFIG_CHANGED_MESSAGE = "Herald config changed on disk. Press r to reload before saving.";

async function resolveWritableConfigTarget(filePath: string): Promise<string> {
	const abs = resolve(filePath);
	try {
		await lstat(abs);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(abs) === abs) throw error;
		return join(await resolveWritableConfigTarget(dirname(abs)), basename(abs));
	}
	return realpath(abs);
}

async function readDiskRevision(filePath: string): Promise<ConfigFileRevision> {
	const abs = resolve(filePath);
	const targetPath = await resolveWritableConfigTarget(abs);
	try {
		const info = await lstat(targetPath);
		if (!info.isFile()) throw new Error(`Not a regular config file: ${abs}`);
		const text = await readFile(targetPath, "utf8");
		return {
			path: abs,
			targetPath,
			exists: true,
			text,
			mode: info.mode & 0o777,
		};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { path: abs, targetPath, exists: false };
		}
		throw error;
	}
}

export async function readHeraldConfigSnapshot(filePath: string): Promise<HeraldConfigSnapshot> {
	const rev = await readDiskRevision(filePath);
	const rawText = rev.text ?? "{}";
	const config = await decodeConfigFile(rev.path, rawText, dirname(rev.targetPath));
	const raw = JSON.parse(rawText) as RawHeraldConfig;
	const snapshot: HeraldConfigSnapshot = {
		path: rev.path,
		targetPath: rev.targetPath,
		exists: rev.exists,
		raw,
		config,
	};
	CONFIG_REVISIONS.set(snapshot, rev);
	return snapshot;
}

function applyProfileChoice(target: Record<string, unknown>, choice: ProfileModelPatch): void {
	delete target.model;
	delete target.thinking;
	delete target.preset;
	if ("preset" in choice) {
		target.preset = choice.preset;
	} else {
		if (choice.model !== undefined) target.model = choice.model;
		if (choice.thinking !== undefined) target.thinking = choice.thinking;
	}
}

function applyConfigMutation(raw: RawHeraldConfig, mutation: ConfigMutation): RawHeraldConfig {
	const next = structuredClone(raw) as RawHeraldConfig;
	switch (mutation.kind) {
		case "mode":
			next.mode = mutation.mode;
			return next;
		case "maxConcurrent":
			next.maxConcurrent = mutation.maxConcurrent;
			return next;
		case "allowCrossProviderResume":
			if (mutation.enabled) next.allowCrossProviderResume = true;
			else delete next.allowCrossProviderResume;
			return next;
		case "worktreeBackend": {
			const wt = { ...(next.worktree ?? {}) };
			if (mutation.backend === "auto") delete wt.backend;
			else wt.backend = mutation.backend;
			if (Object.keys(wt).length === 0) delete next.worktree;
			else next.worktree = wt;
			return next;
		}
		case "worktreeAutoInitJj": {
			const wt = { ...(next.worktree ?? {}) };
			if (mutation.enabled) delete wt.autoInitJj;
			else wt.autoInitJj = false;
			if (Object.keys(wt).length === 0) delete next.worktree;
			else next.worktree = wt;
			return next;
		}
		case "profileChoice": {
			if (!next.profiles || !Object.hasOwn(next.profiles, mutation.profile)) {
				throw new Error(`Unknown Herald profile: ${mutation.profile}`);
			}
			applyProfileChoice(next.profiles[mutation.profile] as Record<string, unknown>, mutation.choice);
			return next;
		}
		case "profileAllowResume": {
			if (!next.profiles || !Object.hasOwn(next.profiles, mutation.profile)) {
				throw new Error(`Unknown Herald profile: ${mutation.profile}`);
			}
			const profile = next.profiles[mutation.profile] as Record<string, unknown>;
			if (mutation.allowResume) delete profile.allowResume;
			else profile.allowResume = false;
			return next;
		}
		case "upsertProfile": {
			const name = mutation.profile.trim();
			if (!PROFILE_NAME_RE.test(name)) {
				throw new Error("Profile name must match ^[a-z][a-z0-9_-]*$.");
			}
			const description = mutation.description.trim();
			if (!description) throw new Error("Profile description must not be empty.");
			const profiles = { ...(next.profiles ?? {}) };
			const existing = Object.hasOwn(profiles, name) ? { ...profiles[name] } : undefined;
			const entry: Record<string, unknown> = existing ? { ...existing, description } : { description };
			if (mutation.allowTools !== undefined) {
				entry.tools = { allow: [...mutation.allowTools] };
			} else if (!existing) {
				delete entry.tools;
			}
			if (mutation.allowResume === false) entry.allowResume = false;
			else if (mutation.allowResume === true) delete entry.allowResume;
			if (mutation.choice) applyProfileChoice(entry, mutation.choice);
			profiles[name] = entry as HeraldProfiles[string];
			next.profiles = profiles;
			return next;
		}
		case "deleteProfile": {
			if (!next.profiles || !Object.hasOwn(next.profiles, mutation.profile)) {
				throw new Error(`Unknown Herald profile: ${mutation.profile}`);
			}
			delete next.profiles[mutation.profile];
			if (Object.keys(next.profiles).length === 0) delete next.profiles;
			return next;
		}
		case "upsertPreset": {
			const alias = mutation.preset.trim();
			if (!PRESET_NAME_RE.test(alias)) {
				throw new Error("Preset alias must match ^[a-z][a-z0-9_-]{0,63}$.");
			}
			const presets = { ...(next.modelPresets ?? {}) };
			presets[alias] = { model: mutation.model, thinking: mutation.thinking };
			next.modelPresets = presets;
			return next;
		}
		case "deletePreset": {
			if (!next.modelPresets || !Object.hasOwn(next.modelPresets, mutation.preset)) {
				throw new Error(`Unknown Herald model preset: ${mutation.preset}`);
			}
			const users = Object.entries(next.profiles ?? {})
				.filter(([, profile]) => profile.preset === mutation.preset)
				.map(([name]) => name);
			if (users.length > 0) {
				throw new Error(`Preset @${mutation.preset} is used by: ${users.join(", ")}. Update those profiles first.`);
			}
			delete next.modelPresets[mutation.preset];
			if (Object.keys(next.modelPresets).length === 0) delete next.modelPresets;
			return next;
		}
	}
}

export async function saveHeraldConfigSnapshot(
	snapshot: HeraldConfigSnapshot,
	mutation: ConfigMutation,
): Promise<HeraldConfigSnapshot> {
	const expected = CONFIG_REVISIONS.get(snapshot);
	if (!expected) throw new Error("Unknown Herald config snapshot.");

	const nextRaw = applyConfigMutation(snapshot.raw, mutation);
	const nextText = `${JSON.stringify(nextRaw, null, 2)}\n`;
	const nextConfig = await decodeConfigFile(expected.path, nextText, dirname(expected.targetPath));

	const currentTargetPath = await resolveWritableConfigTarget(expected.path);
	if (currentTargetPath !== expected.targetPath) {
		throw new Error(CONFIG_CHANGED_MESSAGE);
	}

	const lock = `${expected.targetPath}.lock`;
	await mkdir(dirname(expected.targetPath), { recursive: true, mode: 0o700 });
	try {
		await mkdir(lock, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		throw new Error(
			`Herald config is locked. Press r to reload after the other save. Remove ${lock} only if no save is running.`,
		);
	}
	try {
		const current = await readDiskRevision(expected.path);
		if (
			current.exists !== expected.exists ||
			current.targetPath !== expected.targetPath ||
			current.text !== expected.text
		) {
			throw new Error(CONFIG_CHANGED_MESSAGE);
		}

		const targetMode = current.mode ?? expected.mode ?? 0o600;
		const staging = `${expected.targetPath}.${randomUUID()}.tmp`;
		let renamed = false;
		try {
			await writeFile(staging, nextText, { encoding: "utf8", mode: targetMode, flag: "wx" });
			await chmod(staging, targetMode);
			await rename(staging, expected.targetPath);
			renamed = true;
		} finally {
			if (!renamed) await unlink(staging).catch(() => {});
		}

		const updated = { ...snapshot, exists: true, raw: nextRaw, config: nextConfig };
		CONFIG_REVISIONS.set(updated, { ...current, exists: true, text: nextText, mode: targetMode });
		return updated;
	} finally {
		await rmdir(lock);
	}
}

// ---------------------------------------------------------------------------
// Model choice helpers, suggestions & validation
// ---------------------------------------------------------------------------

type ModelCatalog = Pick<ExtensionContext, "modelRegistry" | "model">;

export interface ModelPatch {
	preset?: string;
	provider?: string;
	model?: string;
	thinking?: TaskThinkingLevel;
}

export function isChoice(value: unknown): value is ModelChoice {
	const candidate = value as Partial<ModelChoice> | null;
	return Boolean(
		candidate &&
			typeof candidate.provider === "string" &&
			candidate.provider &&
			typeof candidate.model === "string" &&
			candidate.model &&
			typeof candidate.thinking === "string" &&
			THINKING_LEVEL_SET.has(candidate.thinking),
	);
}

export interface OrchestratorPairHint {
	planner: ModelChoice;
	executor: ModelChoice;
}

export function orchestratorPlanning(payload: unknown): boolean {
	return isPlainRecord(payload) && payload.enabled === true && payload.phase === "planning";
}

export function parseOrchestratorStatePair(payload: unknown): OrchestratorPairHint | undefined {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
	const state = payload as { enabled?: unknown; pair?: unknown };
	if (state.enabled !== true || !state.pair || typeof state.pair !== "object" || Array.isArray(state.pair)) {
		return undefined;
	}
	const pair = state.pair as { planner?: unknown; executor?: unknown };
	if (!isChoice(pair.planner) || !isChoice(pair.executor)) return undefined;
	return {
		planner: modelChoice(pair.planner),
		executor: modelChoice(pair.executor),
	};
}

export function modelChoice({ provider, model, thinking }: ModelChoice): ModelChoice {
	return { provider, model, thinking };
}

export function modelPlan(selection: ModelChoice & Pick<ModelPlan, "sources">): ModelPlan {
	return {
		...modelChoice(selection),
		sources: { ...selection.sources },
	};
}

export function formatChoice(choice?: ModelChoice): string {
	return choice ? `${choice.provider}/${choice.model} · ${choice.thinking}` : "—";
}

export function validTrace(trace: ModelTrace): boolean {
	return (
		(trace.selected === undefined || isChoice(trace.selected)) &&
		(trace.observed === undefined || isChoice(trace.observed))
	);
}

export function currentChoice(entry: { plan?: ModelChoice; details?: ModelTrace }): ModelChoice | undefined {
	return entry.details?.observed ?? entry.details?.selected ?? entry.plan;
}

export function selectedChoice(pi: ExtensionAPI, ctx: ExtensionContext): ModelChoice | undefined {
	if (!ctx.model) return undefined;
	return { provider: ctx.model.provider, model: ctx.model.id, thinking: pi.getThinkingLevel() };
}

export function observedChoice(message?: AssistantMessage): ModelChoice | undefined {
	if (!message?.thinkingLevel || !message.provider || !message.model || message.api === "pi-virtual") {
		return undefined;
	}
	return { provider: message.provider, model: message.model, thinking: message.thinkingLevel };
}

let editDistanceRow = new Int16Array(136);

/**
 * Banded Levenshtein distance with early exit once every cell in a row exceeds `maxDistance`.
 * Reuses a single Int16Array across calls to avoid per-candidate allocations.
 */
function bandedEditDistance(source: string, target: string, maxDistance: number): number {
	const sourceLen = source.length;
	const targetLen = target.length;
	const overflow = maxDistance + 1;
	if (Math.abs(sourceLen - targetLen) > maxDistance) return overflow;
	if (targetLen + 1 > editDistanceRow.length) editDistanceRow = new Int16Array(targetLen + 1);

	for (let col = 0; col <= targetLen; col++) editDistanceRow[col] = col;

	for (let row = 1; row <= sourceLen; row++) {
		const bandStart = Math.max(1, row - maxDistance);
		const bandEnd = Math.min(targetLen, row + maxDistance);

		let diagonal = bandStart === 1 ? row - 1 : (editDistanceRow[bandStart - 1] ?? overflow);
		editDistanceRow[bandStart - 1] = bandStart === 1 ? row : overflow;

		const sourceChar = source.charCodeAt(row - 1);
		let rowMin = overflow;

		for (let col = bandStart; col <= bandEnd; col++) {
			const above = editDistanceRow[col] ?? overflow;
			const left = editDistanceRow[col - 1] ?? overflow;
			let cost = sourceChar === target.charCodeAt(col - 1) ? diagonal : diagonal + 1;
			if (above + 1 < cost) cost = above + 1;
			if (left + 1 < cost) cost = left + 1;

			editDistanceRow[col] = cost;
			if (cost < rowMin) rowMin = cost;
			diagonal = above;
		}

		if (bandEnd < targetLen) editDistanceRow[bandEnd + 1] = overflow;
		if (rowMin > maxDistance) return overflow;
	}

	return editDistanceRow[targetLen] ?? overflow;
}

export function modelSuggestions(
	ctx: Pick<ExtensionContext, "modelRegistry">,
	provider: string,
	model: string,
): string[] {
	if (!model || model.length > 128 || provider.length > 64) return [];

	const query = model.toLowerCase();
	const maxDistance = Math.max(1, Math.min(3, Math.floor(model.length / 4)));
	const matches: Array<[id: string, distance: number]> = [];

	try {
		for (const candidate of ctx.modelRegistry.getAvailable()) {
			if (candidate.provider !== provider || !candidate.id || candidate.id === model) continue;
			if (Math.abs(candidate.id.length - query.length) > maxDistance) continue;

			const distance = bandedEditDistance(query, candidate.id.toLowerCase(), maxDistance);
			if (distance <= maxDistance && ctx.modelRegistry.hasConfiguredAuth?.(candidate) !== false) {
				matches.push([candidate.id, distance]);
			}
		}
	} catch {
		return [];
	}

	return matches
		.sort(([idA, distA], [idB, distB]) => distA - distB || idA.localeCompare(idB))
		.slice(0, 3)
		.map(([id]) => `${provider}/${id}`);
}

export function validateChoice(
	ctx: ModelCatalog,
	{ provider, model, thinking }: ModelChoice,
	options: { inherited?: boolean } = {},
) {
	const inherited = options.inherited === true;
	const catalogMatch = ctx.modelRegistry.find(provider, model);
	const inheritedMatch =
		inherited && ctx.model?.provider === provider && ctx.model.id === model ? ctx.model : undefined;
	const selected = catalogMatch ?? inheritedMatch;

	if (!selected || selected.provider !== provider || selected.id !== model) {
		throw new RequestRejected({
			code: "unknown-model",
			requested: `${provider}/${model}`,
			suggestions: modelSuggestions(ctx, provider, model),
		});
	}

	const supportedLevels = getSupportedThinkingLevels(selected);
	if (!supportedLevels.includes(thinking)) {
		throw new Error(
			`Thinking level ${thinking} is not supported by ${provider}/${model}. Supported: ${supportedLevels.join(", ")}.`,
		);
	}

	if (!inherited && ctx.modelRegistry.hasConfiguredAuth?.(selected) === false) {
		throw new Error(`No authentication configured for ${provider}/${model}.`);
	}

	return selected;
}

export function protectHistory(ctx: ModelCatalog, choice: ModelChoice, expectedProvider: string): void {
	const isVirtual = ctx.modelRegistry.find(choice.provider, choice.model)?.api === "pi-virtual";
	if (choice.provider !== expectedProvider || isVirtual) {
		throw new Error(
			"A different provider or external virtual model may share child history. Start fresh or explicitly enable allowCrossProviderResume.",
		);
	}
}

// ---------------------------------------------------------------------------
// Task model & tool resolution
// ---------------------------------------------------------------------------

function splitModelSpec(spec: string): { provider: string; model: string } | undefined {
	const slashIndex = spec.indexOf("/");
	if (slashIndex <= 0) return undefined;
	return { provider: spec.slice(0, slashIndex), model: spec.slice(slashIndex + 1) };
}

function resolveBaseSelection(
	profile: HeraldProfiles[string] | undefined,
	ctx: ModelCatalog,
	parentThinking: ModelThinkingLevel,
	resume?: { base: ModelChoice; source: HeraldConfigSource },
	fallbackParent?: ModelChoice,
	branchOverride?: ModelChoice,
): { base: ModelChoice; sources: HeraldLaunchConfig["sources"]; usedFallbackParent: boolean } {
	if (resume) {
		return {
			base: resume.base,
			sources: { provider: resume.source, model: resume.source, thinking: resume.source },
			usedFallbackParent: false,
		};
	}

	if (branchOverride) {
		return {
			base: modelChoice(branchOverride),
			sources: { provider: "branch", model: "branch", thinking: "branch" },
			usedFallbackParent: false,
		};
	}

	const profileModel = profile?.model ? splitModelSpec(profile.model) : undefined;
	const roleSource: HeraldConfigSource = profile?.preset ? "preset" : "profile";
	const usedFallbackParent = !profileModel && fallbackParent !== undefined;
	const base: ModelChoice = {
		provider: profileModel?.provider ?? fallbackParent?.provider ?? ctx.model?.provider ?? "",
		model: profileModel?.model ?? fallbackParent?.model ?? ctx.model?.id ?? "",
		thinking: profile?.thinking ?? (usedFallbackParent ? fallbackParent.thinking : parentThinking),
	};
	const sources: HeraldLaunchConfig["sources"] = {
		provider: profileModel ? roleSource : "parent",
		model: profileModel ? roleSource : "parent",
		thinking: profile?.thinking ? roleSource : "parent",
	};
	return { base, sources, usedFallbackParent };
}

export function resolveHeraldTask(
	params: ModelPatch & { profile?: string; purpose?: TaskPurpose; scope?: TaskScope },
	profiles: HeraldProfiles,
	ctx: ModelCatalog,
	parentThinking: ModelThinkingLevel,
	tools: readonly PolicyTool[],
	resume?: { base: ModelChoice; source: HeraldConfigSource },
	fallbackParent?: ModelChoice,
	branchOverride?: ModelChoice,
) {
	if (params.profile !== undefined && !Object.hasOwn(profiles, params.profile)) {
		const available = Object.keys(profiles).join(", ") || "(none)";
		throw new Error(`Unknown Herald profile: ${params.profile}. Available: ${available}.`);
	}
	if (params.preset !== undefined && (!params.model || !params.thinking)) {
		throw new Error("Resolve the model preset before selection.");
	}

	const profile = params.profile !== undefined ? profiles[params.profile] : undefined;
	const { base, sources, usedFallbackParent } = resolveBaseSelection(
		profile,
		ctx,
		parentThinking,
		resume,
		fallbackParent,
		branchOverride,
	);

	const explicitProvider = params.provider?.trim();
	const explicitModel = params.model?.trim();
	if (explicitModel === "" || explicitProvider === "") {
		throw new Error("Model and provider must not be empty.");
	}

	const inheritModel = explicitModel === "inherit";
	if (inheritModel && explicitProvider) {
		throw new Error('Cannot combine provider override with model: "inherit".');
	}

	let provider = inheritModel ? (ctx.model?.provider ?? "") : base.provider;
	let model = inheritModel ? (ctx.model?.id ?? "") : base.model;

	if (inheritModel) {
		sources.provider = "parent";
		sources.model = "parent";
	}
	if (explicitProvider) {
		provider = explicitProvider;
		sources.provider = "argument";
	}
	if (explicitModel && !inheritModel) {
		model = explicitModel;
		sources.model = "argument";
		const qualified = splitModelSpec(explicitModel);
		if (qualified) {
			if (!explicitProvider) {
				provider = qualified.provider;
				sources.provider = "argument";
				model = qualified.model;
			} else if (explicitProvider === qualified.provider) {
				model = qualified.model;
			}
		}
	}

	if (!provider || !model) {
		throw new Error("No model is active. Pass both provider and model to the herald tool.");
	}

	const inheritThinking = params.thinking === "inherit" || (inheritModel && params.thinking === undefined);
	let thinking: ModelThinkingLevel;
	if (params.thinking && params.thinking !== "inherit") {
		thinking = params.thinking;
		sources.thinking = "argument";
	} else if (inheritThinking) {
		thinking = parentThinking;
		sources.thinking = "parent";
	} else {
		thinking = base.thinking;
	}

	if (params.preset) {
		sources.provider = "preset";
		sources.model = "preset";
		sources.thinking = "preset";
	}

	const pinnedModel = sources.model !== "parent" || sources.provider !== "parent";
	const usedDiffFallback =
		usedFallbackParent &&
		!inheritModel &&
		!pinnedModel &&
		(provider !== ctx.model?.provider || model !== ctx.model?.id || thinking !== parentThinking);
	if (resume || profile || pinnedModel || sources.thinking !== "parent" || usedDiffFallback) {
		validateChoice(ctx, { provider, model, thinking }, { inherited: !resume && !pinnedModel && !usedDiffFallback });
	}

	const isReadOnly = params.purpose === "review" || params.scope?.access === "read";
	const allowedTools = resolveAllowedTools(profile?.tools?.allow, tools, isReadOnly);
	const excludedTools = computeChildExcludedTools(allowedTools, tools);
	const extraExcluded = excludedTools.length > NESTED_DELEGATION_TOOLS.size;
	const disableSkills = !allowsSkillsForTask(allowedTools, tools, profile?.skills);
	const hasCodemode =
		allowedTools === undefined ||
		toolRules(allowedTools).some((rule) => tools.some((tool) => tool.name === "codemode" && rule.matches(tool)));
	const codemodeOnly: CodemodeOnlyMode | undefined =
		hasCodemode && (profile?.codemodeOnly === true || profile?.codemodeOnly === "lookup")
			? profile.codemodeOnly
			: undefined;

	return {
		provider,
		model,
		thinking,
		sources,
		allowedTools,
		...(extraExcluded && { excludedTools }),
		disableSkills,
		...(codemodeOnly && { codemodeOnly }),
		...(!isReadOnly && profile?.preflightChecks?.length && { preflightChecks: [...profile.preflightChecks] }),
		systemPrompt: profile?.systemPrompt,
	};
}
