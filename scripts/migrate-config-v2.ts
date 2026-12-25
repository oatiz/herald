import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { enforceAuthorityToolCeiling } from "../src/agent-catalog.ts";
import { decodeConfigFile, type RawHeraldConfig } from "../src/config.ts";
import { errorMessage, isPlainRecord } from "../src/io.ts";
import type { TaskAuthority } from "../src/types.ts";

export interface MigrationOptions {
	configPath: string;
	agentsDir?: string;
	apply: boolean;
}

export interface PlannedAgentFile {
	name: string;
	kind: "full";
	path: string;
	content: string;
	reason: string;
}

export interface MigrationPlan {
	configPath: string;
	targetPath: string;
	agentsDir: string;
	missing: boolean;
	removedKeys: string[];
	agentFiles: PlannedAgentFile[];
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
  -h, --help             Show this help text`;

function defaultConfigPath(): string {
	return join(homedir(), ".pi", "agent", "herald", "config.json");
}

function parseCliArgs(argv: readonly string[]): MigrationOptions | "help" {
	let configPath = defaultConfigPath();
	let agentsDir: string | undefined;
	let sawDryRun = false;
	let sawApply = false;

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

function inferAuthorityFromTools(allow: readonly string[] | undefined): TaskAuthority {
	if (!allow || allow.length === 0) return "write";
	const readCeiling = enforceAuthorityToolCeiling("read", allow);
	return readCeiling.stripped.length === 0 ? "read" : "write";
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

function buildFullAgentMarkdown(
	name: string,
	profile: NonNullable<RawHeraldConfig["profiles"]>[string],
	promptBody: string | undefined,
): string {
	const authority = inferAuthorityFromTools(profile.tools?.allow);
	const fields: Record<string, unknown> = {
		name,
		description: profile.description,
		authority,
	};

	if (profile.preset !== undefined) {
		fields.preset = profile.preset;
	} else {
		if (profile.model !== undefined) fields.model = profile.model;
		if (profile.thinking !== undefined) fields.thinking = profile.thinking;
	}

	fields.allowResume = profile.allowResume ?? true;
	if (profile.skills !== undefined) fields.skills = profile.skills;
	if (profile.codemodeOnly !== undefined) fields.codemodeOnly = profile.codemodeOnly;
	if (typeof profile.exclusiveGroup === "string") fields.exclusiveGroup = profile.exclusiveGroup;
	if (profile.preflightChecks) fields.preflightChecks = [...profile.preflightChecks];

	if (profile.tools?.allow) {
		const filtered = enforceAuthorityToolCeiling(authority, profile.tools.allow).allowedTools ?? [];
		fields.tools = { allow: filtered };
	}

	const frontmatter = renderYamlFields(fields);
	const body = promptBody ?? profile.description;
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
			removedKeys: [],
			agentFiles: [],
			slimConfig: {},
			slimConfigText: "{}\n",
		};
	}

	const rawText = await readFile(target.targetPath, "utf8");
	const realConfigDir = dirname(target.targetPath);
	await decodeConfigFile(configPath, rawText, realConfigDir);
	const raw = JSON.parse(rawText) as RawHeraldConfig;

	const removedKeys: string[] = [];
	const agentFiles: PlannedAgentFile[] = [];

	let nextPresets: NonNullable<RawHeraldConfig["modelPresets"]> | undefined;
	if (raw.modelPresets) {
		nextPresets = {};
		for (const [name, entry] of Object.entries(raw.modelPresets)) {
			nextPresets[name] = {
				model: entry.model,
				thinking: entry.thinking,
				...(entry.fallback !== undefined
					? { fallback: Array.isArray(entry.fallback) ? [...entry.fallback] : entry.fallback }
					: {}),
			};
		}
	}

	if (raw.strategy !== undefined) removedKeys.push("strategy");
	if (raw.strategies !== undefined) removedKeys.push("strategies");
	if (raw.profiles !== undefined) removedKeys.push("profiles");

	if (raw.profiles) {
		for (const [name, profile] of Object.entries(raw.profiles)) {
			const promptText = await resolveProfilePromptText(profile, realConfigDir);
			const fullMarkdown = buildFullAgentMarkdown(name, profile, promptText);
			agentFiles.push({
				name,
				kind: "full",
				path: join(agentsDir, `${name}.md`),
				content: fullMarkdown,
				reason: "Migrated v1 profile to agents/<name>.md.",
			});
		}
	}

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
	await decodeConfigFile(configPath, slimConfigText, realConfigDir);

	return {
		configPath,
		targetPath: target.targetPath,
		agentsDir,
		missing: false,
		removedKeys,
		agentFiles,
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
	await writeFileAtomic(plan.configPath, plan.slimConfigText, 0o600);
}

export function formatMigrationReport(plan: MigrationPlan, applied: boolean): string {
	if (plan.missing) {
		return [
			`No config.json found at ${plan.configPath}.`,
			"Herald v2 requires zero configuration: tasks run directly with authority, tier, diversity, review, and space primitives.",
		].join("\n");
	}

	const lines: string[] = [
		`Herald v2 config migration [${applied ? "APPLIED" : "DRY RUN (no files modified)"}]`,
		`Config path: ${plan.configPath}`,
	];
	if (plan.targetPath !== plan.configPath) {
		lines.push(`Symlink target: ${plan.targetPath} (symlink preserved)`);
	}
	lines.push(`Agents directory: ${plan.agentsDir}`);
	lines.push("");
	lines.push("Summary:");
	lines.push(`  Removed deprecated keys: ${plan.removedKeys.length ? plan.removedKeys.join(", ") : "(none)"}`);
	lines.push(`  Agent files to write: ${plan.agentFiles.length}`);
	for (const file of plan.agentFiles) {
		lines.push(`    - ${file.path} [${file.kind}] (${file.reason})`);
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
