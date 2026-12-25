import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type AgentDefinition, enforceAuthorityToolCeiling, loadAgentCatalog } from "../src/agent-catalog.ts";
import { decodeConfigFile, type RawHeraldConfig } from "../src/config.ts";
import { errorMessage, isPlainRecord } from "../src/io.ts";
import type { TaskAuthority } from "../src/types.ts";

export interface MigrationOptions {
	configPath: string;
	agentsDir?: string;
	apply: boolean;
	keepCustomPrompts: boolean;
}

export interface PlannedAgentFile {
	name: string;
	kind: "overlay" | "full";
	path: string;
	content: string;
	reason: string;
}

export interface SkippedProfile {
	name: string;
	reason: string;
}

export interface MigrationPlan {
	configPath: string;
	targetPath: string;
	agentsDir: string;
	missing: boolean;
	wiredFallbacks: Array<{ preset: string; fallback: string }>;
	removedKeys: string[];
	agentFiles: PlannedAgentFile[];
	skippedProfiles: SkippedProfile[];
	slimConfig: RawHeraldConfig;
	slimConfigText: string;
}

const USAGE = `Usage: bun scripts/migrate-config-v2.ts [options]

Migrate a Herald v1 config.json to the slim Herald v2 layout.
Runs in --dry-run mode by default without modifying files.

Options:
  --config <path>        Path to config.json (default: ~/.pi/agent/herald/config.json)
  --agents-dir <path>    Output directory for agent files (default: <config-dir>/agents)
  --dry-run              Preview changes without writing to disk (default)
  --apply                Write migrated config.json and agent files atomically
  --keep-custom-prompts  Emit full .md files for bundled agents with custom prompts
  -h, --help             Show this help text`;

function defaultConfigPath(): string {
	return join(homedir(), ".pi", "agent", "herald", "config.json");
}

function parseCliArgs(argv: readonly string[]): MigrationOptions | "help" {
	let configPath = defaultConfigPath();
	let agentsDir: string | undefined;
	let sawDryRun = false;
	let sawApply = false;
	let keepCustomPrompts = false;

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "-h" || arg === "--help") return "help";
		if (arg === "--dry-run") {
			sawDryRun = true;
			continue;
		}
		if (arg === "--apply") {
			sawApply = true;
			continue;
		}
		if (arg === "--keep-custom-prompts") {
			keepCustomPrompts = true;
			continue;
		}
		if (arg === "--config") {
			const next = argv[++i];
			if (!next) throw new Error("--config requires a file path.");
			configPath = next;
			continue;
		}
		if (arg?.startsWith("--config=")) {
			const val = arg.slice("--config=".length);
			if (!val) throw new Error("--config requires a file path.");
			configPath = val;
			continue;
		}
		if (arg === "--agents-dir") {
			const next = argv[++i];
			if (!next) throw new Error("--agents-dir requires a directory path.");
			agentsDir = next;
			continue;
		}
		if (arg?.startsWith("--agents-dir=")) {
			const val = arg.slice("--agents-dir=".length);
			if (!val) throw new Error("--agents-dir requires a directory path.");
			agentsDir = val;
			continue;
		}
		throw new Error(`Unknown option: ${arg}`);
	}

	if (sawDryRun && sawApply) {
		throw new Error("Pass either --dry-run or --apply, not both.");
	}

	return {
		configPath: resolve(configPath),
		agentsDir: agentsDir ? resolve(agentsDir) : undefined,
		apply: sawApply,
		keepCustomPrompts,
	};
}

async function resolveWritableTarget(
	filePath: string,
): Promise<{ targetPath: string; exists: boolean; mode?: number }> {
	const abs = resolve(filePath);
	try {
		await lstat(abs);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { targetPath: abs, exists: false };
		}
		throw error;
	}
	const targetPath = await realpath(abs);
	const info = await lstat(targetPath);
	if (!info.isFile()) {
		throw new Error(`Config path is not a regular file: ${abs}`);
	}
	return { targetPath, exists: true, mode: info.mode & 0o777 };
}

function formatYamlScalar(value: string | number | boolean | null): string {
	if (value === null) return "null";
	if (typeof value === "boolean" || typeof value === "number") return String(value);
	if (/^[a-zA-Z0-9_./@:*+-]+$/.test(value) && !["true", "false", "null", "~"].includes(value)) {
		return value;
	}
	return JSON.stringify(value);
}

function formatYamlStringArray(items: readonly string[]): string {
	return `[${items.map((item) => formatYamlScalar(item)).join(", ")}]`;
}

function renderYamlFields(fields: Record<string, unknown>): string {
	const lines: string[] = [];
	for (const [key, value] of Object.entries(fields)) {
		if (value === undefined) continue;
		if (key === "tools" && isPlainRecord(value) && Array.isArray(value.allow)) {
			lines.push(`tools: { allow: ${formatYamlStringArray(value.allow as string[])} }`);
			continue;
		}
		if (Array.isArray(value)) {
			lines.push(`${key}: ${formatYamlStringArray(value as string[])}`);
			continue;
		}
		if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
			lines.push(`${key}: ${formatYamlScalar(value)}`);
		}
	}
	return lines.join("\n");
}

function arraysEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	return a.every((val, idx) => val === b[idx]);
}

function inferAuthorityFromTools(allow: readonly string[] | undefined): TaskAuthority {
	if (!allow || allow.length === 0) return "write";
	const readCeiling = enforceAuthorityToolCeiling("read", allow);
	return readCeiling.stripped.length === 0 ? "read" : "write";
}

function hasExtraAllowedTools(
	authority: TaskAuthority,
	profileAllow: readonly string[] | undefined,
	bundledAllow: readonly string[] | undefined,
): string[] | undefined {
	if (!profileAllow) return undefined;
	const filtered = enforceAuthorityToolCeiling(authority, profileAllow).allowedTools ?? [];
	const bundledSet = new Set(bundledAllow ?? []);
	const extras = filtered.filter((entry) => !bundledSet.has(entry));
	if (extras.length === 0) return undefined;
	return [...new Set([...(bundledAllow ?? []), ...extras])];
}

async function resolveProfilePromptText(
	profile: NonNullable<RawHeraldConfig["profiles"]>[string],
	realConfigDir: string,
): Promise<string | undefined> {
	if (typeof profile.systemPrompt === "string" && /\S/.test(profile.systemPrompt)) {
		return profile.systemPrompt.trim();
	}
	if (typeof profile.systemPromptFile === "string" && /\S/.test(profile.systemPromptFile)) {
		const promptPath = resolve(realConfigDir, profile.systemPromptFile);
		const content = await readFile(promptPath, "utf8");
		if (/\S/.test(content)) return content.trim();
	}
	return undefined;
}

function buildBundledOverlayFields(
	profile: NonNullable<RawHeraldConfig["profiles"]>[string],
	bundled: AgentDefinition,
): Record<string, unknown> {
	const fields: Record<string, unknown> = {};

	if (profile.preset !== undefined) {
		fields.preset = profile.preset;
	} else {
		if (profile.model !== undefined) fields.model = profile.model;
		if (profile.thinking !== undefined) fields.thinking = profile.thinking;
	}

	if (profile.allowResume !== undefined && profile.allowResume !== bundled.allowResume) {
		fields.allowResume = profile.allowResume;
	}
	if (profile.skills !== undefined && profile.skills !== bundled.skills) {
		fields.skills = profile.skills;
	}
	if (profile.codemodeOnly !== undefined && profile.codemodeOnly !== bundled.codemodeOnly) {
		fields.codemodeOnly = profile.codemodeOnly;
	}
	if (profile.exclusiveGroup === false && bundled.exclusiveGroup !== undefined) {
		fields.exclusiveGroup = null;
	} else if (typeof profile.exclusiveGroup === "string" && profile.exclusiveGroup !== bundled.exclusiveGroup) {
		fields.exclusiveGroup = profile.exclusiveGroup;
	}
	if (profile.preflightChecks && !arraysEqual(profile.preflightChecks, bundled.preflightChecks)) {
		fields.preflightChecks = [...profile.preflightChecks];
	}

	const mergedTools = hasExtraAllowedTools(bundled.authority, profile.tools?.allow, bundled.tools?.allow);
	if (mergedTools) {
		fields.tools = { allow: mergedTools };
	}

	return fields;
}

function buildFullAgentMarkdown(
	name: string,
	profile: NonNullable<RawHeraldConfig["profiles"]>[string],
	bundled: AgentDefinition | undefined,
	promptBody: string | undefined,
): string {
	const authority = bundled?.authority ?? inferAuthorityFromTools(profile.tools?.allow);
	const fields: Record<string, unknown> = {
		name,
		description: profile.description,
		authority,
	};

	if (bundled?.tier && !profile.preset && !profile.model) fields.tier = bundled.tier;
	if (bundled?.diversity && !profile.preset && !profile.model) fields.diversity = bundled.diversity;

	if (profile.preset !== undefined) {
		fields.preset = profile.preset;
	} else {
		if (profile.model !== undefined) fields.model = profile.model;
		if (profile.thinking !== undefined) fields.thinking = profile.thinking;
	}

	fields.allowResume = profile.allowResume ?? bundled?.allowResume ?? true;
	if (profile.skills !== undefined) fields.skills = profile.skills;
	if (profile.codemodeOnly !== undefined) fields.codemodeOnly = profile.codemodeOnly;
	if (typeof profile.exclusiveGroup === "string") fields.exclusiveGroup = profile.exclusiveGroup;
	if (profile.preflightChecks) fields.preflightChecks = [...profile.preflightChecks];

	if (profile.tools?.allow) {
		const filtered = enforceAuthorityToolCeiling(authority, profile.tools.allow).allowedTools ?? [];
		fields.tools = { allow: filtered };
	} else if (bundled?.tools?.allow) {
		fields.tools = { allow: [...bundled.tools.allow] };
	}

	const frontmatter = renderYamlFields(fields);
	const body = promptBody ?? bundled?.systemPrompt ?? profile.description;
	return `---\n${frontmatter}\n---\n\n${body.trim()}\n`;
}

export async function buildMigrationPlan(options: MigrationOptions): Promise<MigrationPlan> {
	const configPath = resolve(options.configPath);
	const agentsDir = resolve(options.agentsDir ?? join(dirname(configPath), "agents"));
	const target = await resolveWritableTarget(configPath);

	if (!target.exists) {
		return {
			configPath,
			targetPath: target.targetPath,
			agentsDir,
			missing: true,
			wiredFallbacks: [],
			removedKeys: [],
			agentFiles: [],
			skippedProfiles: [],
			slimConfig: {},
			slimConfigText: "{}\n",
		};
	}

	const rawText = await readFile(target.targetPath, "utf8");
	const realConfigDir = dirname(target.targetPath);
	// Validate the input file with Herald's own config decoder before migrating.
	await decodeConfigFile(configPath, rawText, realConfigDir);
	const raw = JSON.parse(rawText) as RawHeraldConfig;

	const bundledCatalog = await loadAgentCatalog();
	const wiredFallbacks: Array<{ preset: string; fallback: string }> = [];
	const removedKeys: string[] = [];
	const agentFiles: PlannedAgentFile[] = [];
	const skippedProfiles: SkippedProfile[] = [];

	// 1. Auto-wire ultra-<name> fallback chains on modelPresets.
	let nextPresets: NonNullable<RawHeraldConfig["modelPresets"]> | undefined;
	if (raw.modelPresets) {
		nextPresets = {};
		for (const [name, entry] of Object.entries(raw.modelPresets)) {
			const nextEntry: NonNullable<RawHeraldConfig["modelPresets"]>[string] = {
				model: entry.model,
				thinking: entry.thinking,
				...(entry.fallback !== undefined
					? { fallback: Array.isArray(entry.fallback) ? [...entry.fallback] : entry.fallback }
					: {}),
			};
			const ultraKey = `ultra-${name}`;
			if (nextEntry.fallback === undefined && !name.startsWith("ultra-") && Object.hasOwn(raw.modelPresets, ultraKey)) {
				nextEntry.fallback = ultraKey;
				wiredFallbacks.push({ preset: name, fallback: ultraKey });
			}
			nextPresets[name] = nextEntry;
		}
	}

	// 2. Track removed deprecated blocks.
	if (raw.strategy !== undefined) removedKeys.push("strategy");
	if (raw.strategies !== undefined) removedKeys.push("strategies");
	if (raw.profiles !== undefined) removedKeys.push("profiles");

	// 3. Migrate each profile against the 7 bundled agents.
	if (raw.profiles) {
		for (const [name, profile] of Object.entries(raw.profiles)) {
			const bundled = Object.hasOwn(bundledCatalog.agents, name) ? bundledCatalog.agents[name] : undefined;
			const promptText = await resolveProfilePromptText(profile, realConfigDir);

			if (bundled && (!options.keepCustomPrompts || !promptText)) {
				const overlayFields = buildBundledOverlayFields(profile, bundled);
				const yamlBody = renderYamlFields(overlayFields);
				if (yamlBody.length === 0) {
					skippedProfiles.push({
						name,
						reason: "Matches bundled agent defaults; no overlay file needed.",
					});
				} else {
					const reason = promptText
						? "Bundled agent sparse overlay (.yml); pass --keep-custom-prompts to keep custom prompt in .md."
						: "Bundled agent sparse overlay (.yml).";
					agentFiles.push({
						name,
						kind: "overlay",
						path: join(agentsDir, `${name}.yml`),
						content: `${yamlBody}\n`,
						reason,
					});
				}
				continue;
			}

			const fullMarkdown = buildFullAgentMarkdown(name, profile, bundled, promptText);
			agentFiles.push({
				name,
				kind: "full",
				path: join(agentsDir, `${name}.md`),
				content: fullMarkdown,
				reason: bundled
					? "Full bundled agent override (.md) preserving custom prompt (--keep-custom-prompts)."
					: "Custom non-bundled agent migrated to full .md definition.",
			});
		}
	}

	// 4. Construct slim v2 config.json with canonical field ordering.
	const slimConfig: RawHeraldConfig = {};
	if (raw.mode !== undefined) slimConfig.mode = raw.mode;
	if (raw.maxConcurrent !== undefined) slimConfig.maxConcurrent = raw.maxConcurrent;
	if (raw.allowCrossProviderResume !== undefined) {
		slimConfig.allowCrossProviderResume = raw.allowCrossProviderResume;
	}
	if (raw.worktree !== undefined) slimConfig.worktree = raw.worktree;
	if (raw.sharedPromptFile !== undefined) slimConfig.sharedPromptFile = raw.sharedPromptFile;
	if (raw.leadPromptFile !== undefined) slimConfig.leadPromptFile = raw.leadPromptFile;
	if (nextPresets && Object.keys(nextPresets).length > 0) slimConfig.modelPresets = nextPresets;

	const slimConfigText = `${JSON.stringify(slimConfig, null, 2)}\n`;
	// Verify slimmed config validates cleanly before returning the plan.
	await decodeConfigFile(configPath, slimConfigText, realConfigDir);

	return {
		configPath,
		targetPath: target.targetPath,
		agentsDir,
		missing: false,
		wiredFallbacks,
		removedKeys,
		agentFiles,
		skippedProfiles,
		slimConfig,
		slimConfigText,
	};
}

async function writeFileAtomic(targetPath: string, content: string, mode = 0o600): Promise<void> {
	let resolvedPath = targetPath;
	let effectiveMode = mode;
	try {
		const info = await lstat(targetPath);
		if (info.isSymbolicLink()) {
			resolvedPath = await realpath(targetPath);
			const realInfo = await lstat(resolvedPath);
			if (realInfo.isFile()) effectiveMode = realInfo.mode & 0o777;
		} else if (info.isFile()) {
			effectiveMode = info.mode & 0o777;
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}

	await mkdir(dirname(resolvedPath), { recursive: true, mode: 0o700 });
	const tempPath = `${resolvedPath}.${randomUUID()}.tmp`;
	let renamed = false;
	try {
		await writeFile(tempPath, content, { encoding: "utf8", mode: effectiveMode, flag: "wx" });
		await chmod(tempPath, effectiveMode);
		await rename(tempPath, resolvedPath);
		renamed = true;
	} finally {
		if (!renamed) await unlink(tempPath).catch(() => {});
	}
}

export async function applyMigrationPlan(plan: MigrationPlan): Promise<void> {
	if (plan.missing) return;
	if (plan.agentFiles.length > 0) {
		await mkdir(plan.agentsDir, { recursive: true, mode: 0o700 });
		for (const file of plan.agentFiles) {
			await writeFileAtomic(file.path, file.content, 0o600);
		}
	}
	// Write directly to targetPath so any symlink at configPath is preserved intact.
	await writeFileAtomic(plan.targetPath, plan.slimConfigText, 0o600);
}

export function formatMigrationReport(plan: MigrationPlan, applied: boolean): string {
	if (plan.missing) {
		return [
			`No config file found at ${plan.configPath}.`,
			"Herald v2 requires zero configuration: 7 bundled agents (coder, coder-fast, reviewer, verifier, scout, researcher, operator) are active out of the box.",
		].join("\n");
	}

	const lines: string[] = [];
	const modeLabel = applied ? "APPLIED" : "DRY RUN (no files modified)";
	lines.push(`Herald v2 config migration [${modeLabel}]`);
	lines.push(`Config path: ${plan.configPath}`);
	if (plan.targetPath !== plan.configPath) {
		lines.push(`Symlink target: ${plan.targetPath} (symlink preserved)`);
	}
	lines.push(`Agents directory: ${plan.agentsDir}`);
	lines.push("");

	lines.push("Summary:");
	lines.push(
		plan.wiredFallbacks.length > 0
			? `  Auto-wired fallbacks (${plan.wiredFallbacks.length}): ${plan.wiredFallbacks.map((f) => `${f.preset} -> ${f.fallback}`).join(", ")}`
			: "  Auto-wired fallbacks: none",
	);
	lines.push(
		plan.removedKeys.length > 0
			? `  Removed deprecated keys: ${plan.removedKeys.join(", ")}`
			: "  Removed deprecated keys: none",
	);
	lines.push(`  Agent files to write: ${plan.agentFiles.length}`);
	for (const file of plan.agentFiles) {
		lines.push(`    - ${file.path} [${file.kind}] (${file.reason})`);
	}
	for (const skipped of plan.skippedProfiles) {
		lines.push(`    - ${skipped.name} [skipped] (${skipped.reason})`);
	}

	if (!applied) {
		lines.push("");
		lines.push(`--- Proposed ${plan.targetPath} ---`);
		lines.push(plan.slimConfigText.trimEnd());
		for (const file of plan.agentFiles) {
			lines.push("");
			lines.push(`--- Proposed ${file.path} ---`);
			lines.push(file.content.trimEnd());
		}
		lines.push("");
		lines.push("Dry run complete. Re-run with --apply to write these files.");
	} else {
		lines.push("");
		lines.push(`Wrote ${plan.targetPath} and ${plan.agentFiles.length} agent file(s).`);
	}

	return lines.join("\n");
}

async function main(): Promise<void> {
	const parsed = parseCliArgs(process.argv.slice(2));
	if (parsed === "help") {
		console.log(USAGE);
		return;
	}
	const plan = await buildMigrationPlan(parsed);
	if (parsed.apply && !plan.missing) {
		await applyMigrationPlan(plan);
	}
	console.log(formatMigrationReport(plan, parsed.apply));
}

if (import.meta.main) {
	main().catch((error) => {
		console.error(`Migration failed: ${errorMessage(error)}`);
		process.exitCode = 1;
	});
}
