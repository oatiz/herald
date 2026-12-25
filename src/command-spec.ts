import type { Api, Model } from "@earendil-works/pi-ai";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type { HeraldConfig, HeraldMode } from "./config.ts";
import { DETACHED_USAGE } from "./detached.ts";
import { GRANT_USAGE } from "./grant.ts";
import type { BatchEntry } from "./types.ts";

export interface HeraldSubcommandMeta {
	readonly name: string;
	readonly usage: string;
	readonly description: string;
	readonly hasArgs?: boolean;
}

export interface CompletionJobInfo {
	readonly id: string;
	readonly ready: boolean;
	readonly entry: BatchEntry;
	readonly resumable: boolean;
}

export interface HeraldCompletionContext {
	readonly mode: HeraldMode;
	readonly config: Pick<HeraldConfig, "profiles" | "modelPresets" | "strategy" | "strategies">;
	readonly jobs: readonly CompletionJobInfo[];
	readonly models: readonly Pick<Model<Api>, "provider" | "id" | "name">[];
	readonly agentNames?: readonly string[];
}

export interface CommandCompletionInput {
	readonly argPrefix: string;
	readonly priorArgs: readonly string[];
	readonly currentToken: string;
	readonly context: HeraldCompletionContext;
	readonly agents: readonly CompletionJobInfo[];
	readonly workIds: readonly string[];
}

export type CommandCompleter = (input: CommandCompletionInput) => AutocompleteItem[] | null;

export interface HeraldCommandSpec extends HeraldSubcommandMeta {
	readonly aliases?: readonly string[];
	readonly workCommand?: boolean;
	readonly errorUsage?: string;
	readonly complete?: CommandCompleter;
}

interface StaticChoice {
	readonly name: string;
	readonly description: string;
	readonly appendSpace?: boolean;
}

function stripUsagePrefix(usage: string): string {
	return usage.replace(/^Usage:\s*/, "");
}

function uniqueLatestAgents(jobs: readonly CompletionJobInfo[]): CompletionJobInfo[] {
	const seen = new Set<string>();
	const result: CompletionJobInfo[] = [];
	for (let i = jobs.length - 1; i >= 0; i--) {
		const job = jobs[i];
		if (!job) continue;
		const key = job.entry.agentId ?? job.id;
		if (seen.has(key)) continue;
		seen.add(key);
		result.push(job);
	}
	return result;
}

function uniqueWorkIds(jobs: readonly CompletionJobInfo[]): string[] {
	return [...new Set(jobs.map((job) => job.entry.workId).filter((id): id is string => Boolean(id)))];
}

function agentCompletions(
	jobs: readonly CompletionJobInfo[],
	argPrefix: string,
	query: string,
	appendSpace = false,
): AutocompleteItem[] | null {
	const q = query.toLowerCase();
	const items: AutocompleteItem[] = [];
	for (const job of jobs) {
		const selector = job.entry.name ?? job.id;
		if (q && !selector.toLowerCase().includes(q) && !job.id.toLowerCase().startsWith(q)) continue;
		const snap = job.entry.snapId ?? job.entry.details?.snapId;
		const statusBits = [
			job.entry.status,
			job.entry.profile,
			snap ? snap.slice(0, 10) : undefined,
			job.entry.details?.worktree?.state ? `wt:${job.entry.details.worktree.state}` : undefined,
		]
			.filter(Boolean)
			.join(" · ");
		items.push({
			value: `${argPrefix}${selector}${appendSpace ? " " : ""}`,
			label: selector,
			description: statusBits || undefined,
		});
	}
	return items.length > 0 ? items : null;
}

function workIdCompletions(
	workIds: readonly string[],
	argPrefix: string,
	query: string,
	appendSpace = false,
): AutocompleteItem[] | null {
	const q = query.toLowerCase();
	const items = workIds
		.filter((id) => !q || id.toLowerCase().includes(q))
		.map((id) => ({
			value: `${argPrefix}${id}${appendSpace ? " " : ""}`,
			label: id,
			description: "work group",
		}));
	return items.length > 0 ? items : null;
}

function completeFirstArgChoices(
	choices: readonly StaticChoice[] | ((context: HeraldCompletionContext) => readonly StaticChoice[]),
): CommandCompleter {
	return ({ argPrefix, priorArgs, currentToken, context }) => {
		if (priorArgs.length > 0) return null;
		const q = currentToken.toLowerCase();
		const resolved = typeof choices === "function" ? choices(context) : choices;
		const items = resolved
			.filter((choice) => !q || choice.name.toLowerCase().startsWith(q) || choice.name.toLowerCase().includes(q))
			.map((choice) => ({
				value: `${argPrefix}${choice.name}${choice.appendSpace ? " " : ""}`,
				label: choice.name,
				description: choice.description,
			}));
		return items.length > 0 ? items : null;
	};
}

function completeFirstAgent(filter: (job: CompletionJobInfo) => boolean, appendSpace = false): CommandCompleter {
	return ({ argPrefix, priorArgs, currentToken, agents }) => {
		if (priorArgs.length > 0) return null;
		return agentCompletions(agents.filter(filter), argPrefix, currentToken, appendSpace);
	};
}

function completeDeliverableTarget(): CommandCompleter {
	return ({ argPrefix, priorArgs, currentToken, agents, workIds }) => {
		if (priorArgs.length > 0) {
			const flags = [
				{ name: "--exact", description: "Require Main checkout to match baseTree exactly" },
				{ name: "--path", description: "Select specific relative file path", space: true },
				{ name: "--hunks", description: "1-based hunk indices for single path", space: true },
			].filter((f) => !currentToken || f.name.startsWith(currentToken));
			return flags.length
				? flags.map((f) => ({
						value: `${argPrefix}${f.name}${f.space ? " " : ""}`,
						label: f.name,
						description: f.description,
					}))
				: null;
		}
		const deliverable = agents.filter(
			(j) =>
				Boolean(j.entry.snapId ?? j.entry.details?.snapId) ||
				j.entry.workspaceMode === "worktree" ||
				Boolean(j.entry.details?.worktree),
		);
		const agentItems = agentCompletions(deliverable, argPrefix, currentToken, false) ?? [];
		const groupItems = workIdCompletions(workIds, argPrefix, currentToken, false) ?? [];
		const merged = [...agentItems, ...groupItems];
		return merged.length > 0 ? merged : null;
	};
}

const completeRun: CommandCompleter = ({ argPrefix, priorArgs, currentToken, context }) => {
	if (currentToken.startsWith("@") || (priorArgs.length === 0 && !currentToken.startsWith("-"))) {
		const names = [...new Set([...(context.agentNames ?? []), ...Object.keys(context.config.profiles)])].sort();
		const q = currentToken.replace(/^@/, "").toLowerCase();
		const agentItems = names
			.filter((name) => !q || name.toLowerCase().includes(q))
			.map((name) => ({
				value: `${argPrefix}@${name} `,
				label: `@${name}`,
				description: "agent",
			}));
		if (currentToken.startsWith("@")) return agentItems.length ? agentItems : null;
		if (priorArgs.length === 0 && !currentToken) {
			return [
				...agentItems,
				{ value: `${argPrefix}-w `, label: "-w", description: "Isolate edits in a worktree" },
				{ value: `${argPrefix}--base `, label: "--base", description: "Start from git ref or SnapId" },
				{ value: `${argPrefix}--fork `, label: "--fork", description: "Fork parent branch history" },
			];
		}
	}
	if (currentToken.startsWith("-")) {
		const used = new Set(priorArgs);
		const flags = [
			{ name: "-w", description: "Isolate edits in a worktree" },
			{ name: "--base", description: "Start from git ref or SnapId" },
			{ name: "--fork", description: "Fork parent branch history" },
		].filter((f) => !used.has(f.name) && f.name.startsWith(currentToken));
		return flags.length
			? flags.map((f) => ({ value: `${argPrefix}${f.name} `, label: f.name, description: f.description }))
			: null;
	}
	return null;
};

const completeRace: CommandCompleter = ({ argPrefix, priorArgs, currentToken, context }) => {
	if (currentToken.startsWith("-")) {
		const flags = [
			{ name: "--verify", description: "Run read/verify adversarial panel instead of write worktrees" },
			{ name: "--fork", description: "Fork parent branch history into each seat" },
			{ name: "--check", description: 'Declare verification command (e.g. --check "bun test")' },
		].filter((f) => f.name.startsWith(currentToken));
		return flags.length
			? flags.map((f) => ({ value: `${argPrefix}${f.name} `, label: f.name, description: f.description }))
			: null;
	}
	const nonFlags = priorArgs.filter((t) => !t.startsWith("-"));
	if (nonFlags.length > 0) return null;

	const commaIdx = currentToken.lastIndexOf(",");
	const listPrefix = commaIdx >= 0 ? currentToken.slice(0, commaIdx + 1) : "";
	const seg = (commaIdx >= 0 ? currentToken.slice(commaIdx + 1) : currentToken).toLowerCase();
	const items: AutocompleteItem[] = [];
	for (const preset of Object.keys(context.config.modelPresets ?? {})) {
		if (!seg || preset.toLowerCase().includes(seg)) {
			items.push({ value: `${argPrefix}${listPrefix}${preset}`, label: preset, description: "preset" });
		}
	}
	for (const name of [...new Set([...(context.agentNames ?? []), ...Object.keys(context.config.profiles)])]) {
		if (!seg || name.toLowerCase().includes(seg)) {
			items.push({ value: `${argPrefix}${listPrefix}${name}`, label: name, description: "agent" });
		}
	}
	for (const model of context.models.slice(0, 30)) {
		const slug = `${model.provider}/${model.id}`;
		if (!seg || slug.toLowerCase().includes(seg)) {
			items.push({ value: `${argPrefix}${listPrefix}${slug}`, label: slug, description: "model" });
		}
	}
	return items.length > 0 ? items.slice(0, 30) : null;
};

const completeStage: CommandCompleter = ({ argPrefix, priorArgs, currentToken, workIds }) => {
	if (priorArgs.length === 0 && currentToken.startsWith("-")) {
		return "--main".startsWith(currentToken)
			? [{ value: `${argPrefix}--main `, label: "--main", description: "Run integration checks on Main checkout" }]
			: null;
	}
	const items = workIdCompletions(workIds, argPrefix, currentToken, false) ?? [];
	if (priorArgs.length === 0 && !currentToken) {
		items.unshift({
			value: `${argPrefix}--main `,
			label: "--main",
			description: "Run integration checks on Main checkout",
		});
	}
	return items.length > 0 ? items : null;
};

const completeHandoff: CommandCompleter = ({ argPrefix, priorArgs, currentToken }) => {
	if (!currentToken.startsWith("-") && priorArgs.some((t) => !t.startsWith("-"))) return null;
	const used = new Set(priorArgs);
	const flags = [
		{ name: "-w", description: "Isolate edits in a temporary worktree" },
		{ name: "--fresh", description: "Start a fresh session without parent history" },
		{ name: "--no-split", description: "Do not open an interactive hc-emacs split" },
	].filter((f) => !used.has(f.name) && (!currentToken || f.name.startsWith(currentToken)));
	return flags.length
		? flags.map((f) => ({ value: `${argPrefix}${f.name} `, label: f.name, description: f.description }))
		: null;
};

const completeAgents: CommandCompleter = ({ argPrefix, priorArgs, currentToken, agents, context }) => {
	if (priorArgs.length > 0) return null;
	const q = currentToken.toLowerCase();
	const staticItems: StaticChoice[] = [
		{ name: "import", description: "Preview/import external Claude or Cursor agents" },
		{ name: "reload", description: "Reload project > user > bundled agent catalog" },
	];
	const out: AutocompleteItem[] = [];
	for (const s of staticItems) {
		if (!q || s.name.startsWith(q))
			out.push({ value: `${argPrefix}${s.name}`, label: s.name, description: s.description });
	}
	for (const name of context.agentNames ?? []) {
		if (!q || name.toLowerCase().includes(q)) {
			out.push({ value: `${argPrefix}${name}`, label: name, description: "catalog agent" });
		}
	}
	const runItems = agentCompletions(agents, argPrefix, currentToken, false) ?? [];
	out.push(...runItems);
	return out.length > 0 ? out : null;
};

const completeConfig: CommandCompleter = ({ argPrefix, priorArgs, currentToken, context }) => {
	if (priorArgs.length === 0) {
		return completeFirstArgChoices([
			{ name: "session", description: "Branch-scoped mode & temporary model overrides" },
			{ name: "global", description: "Edit config.json & apply live (no /reload)" },
			{ name: "mode", description: `Switch delegation mode (current: ${context.mode})`, appendSpace: true },
			{ name: "contract", description: "Mount or clear branch worker contract file", appendSpace: true },
		])({ argPrefix, priorArgs, currentToken, context, agents: [], workIds: [] });
	}
	if (priorArgs[0] === "mode" && priorArgs.length === 1) {
		return completeFirstArgChoices([
			{ name: "solo", description: "Work alone unless asked" },
			{ name: "auto", description: "Delegate when helpful" },
			{ name: "lead", description: "Coordinate parallel slices & reviews" },
			{ name: "reset", description: "Clear branch override back to global default" },
		])({ argPrefix, priorArgs: [], currentToken, context, agents: [], workIds: [] });
	}
	if (priorArgs[0] === "contract" && priorArgs.length === 1) {
		return completeFirstArgChoices([
			{ name: "clear", description: "Clear branch contract" },
			{ name: "show", description: "Show current branch contract" },
		])({ argPrefix, priorArgs: [], currentToken, context, agents: [], workIds: [] });
	}
	return null;
};

const ADMIN_SUBCOMMANDS: readonly StaticChoice[] = [
	{ name: "reply", description: "Answer an attention prompt or blocked terminal", appendSpace: true },
	{ name: "deny", description: "Dismiss blocked prompt or request changes", appendSpace: true },
	{ name: "steer", description: "Send steering instructions to a running worker", appendSpace: true },
	{ name: "resume", description: "Resume a settled worker in background", appendSpace: true },
	{ name: "stop", description: "Stop a queued or running worker", appendSpace: true },
	{ name: "grant", description: "Manage bounded autonomous check/repair/review grants", appendSpace: true },
	{ name: "detach", description: "Start, inspect, stop, or adopt detached work", appendSpace: true },
	{ name: "peers", description: "Inspect peer messages and continuation cursors", appendSpace: true },
	{ name: "recover", description: "Inspect interrupted runs and uncertain deliveries" },
	{ name: "watch", description: "Configure branch idle/repeat/USD alerts", appendSpace: true },
	{ name: "cleanup", description: "Release finished Core terminals", appendSpace: true },
	{ name: "compare", description: "Compare race or panel candidates", appendSpace: true },
	{ name: "diff", description: "View snapshot or worktree diff", appendSpace: true },
	{ name: "discard", description: "Discard an isolated snapshot or worktree", appendSpace: true },
];

const completeAdmin: CommandCompleter = ({ argPrefix, priorArgs, currentToken, context, agents, workIds }) => {
	if (priorArgs.length === 0) {
		return completeFirstArgChoices(ADMIN_SUBCOMMANDS)({
			argPrefix,
			priorArgs,
			currentToken,
			context,
			agents,
			workIds,
		});
	}
	const action = priorArgs[0];
	const subPrior = priorArgs.slice(1);
	if (action === "reply" || action === "deny") {
		if (subPrior.length > 0) return null;
		const actionable = agents.filter(
			(j) => (!j.ready && j.entry.status === "blocked") || Boolean(j.entry.details?.handback?.attention),
		);
		return agentCompletions(actionable.length ? actionable : agents, argPrefix, currentToken, action === "reply");
	}
	if (action === "steer" || action === "stop") {
		if (subPrior.length > 0) return null;
		return agentCompletions(
			agents.filter((j) => !j.ready),
			argPrefix,
			currentToken,
			action === "steer",
		);
	}
	if (action === "resume") {
		if (subPrior.length > 0) return null;
		return agentCompletions(
			agents.filter((j) => j.ready && j.resumable),
			argPrefix,
			currentToken,
			true,
		);
	}
	if (action === "grant") {
		if (subPrior.length > 0) return null;
		return [
			...(workIdCompletions(workIds, argPrefix, currentToken, true) ?? []),
			{ value: `${argPrefix}list`, label: "list", description: "List active grants" },
			{ value: `${argPrefix}revoke `, label: "revoke", description: "Revoke a grant" },
		];
	}
	if (action === "detach") {
		if (subPrior.length > 0) return null;
		return [
			{ value: `${argPrefix}start `, label: "start", description: "Start detached background coordinator" },
			{ value: `${argPrefix}list`, label: "list", description: "List detached work" },
			{ value: `${argPrefix}status `, label: "status", description: "Inspect detached work status" },
			{ value: `${argPrefix}stop `, label: "stop", description: "Stop detached coordinator" },
			{ value: `${argPrefix}adopt `, label: "adopt", description: "Adopt finished detached SnapIds & reports" },
		];
	}
	if (action === "peers") {
		if (subPrior.length > 0) return null;
		return workIdCompletions(workIds, argPrefix, currentToken, false);
	}
	if (action === "cleanup") {
		const flags = [
			{ name: "--keep", description: "Keep N most recent finished terminals", space: true },
			{ name: "--older-than", description: "Release older than duration (e.g. 24h)", space: true },
			{ name: "--dry-run", description: "Preview cleanup without releasing" },
			{ name: "--force", description: "Include runs with ready worktrees" },
		].filter((f) => !currentToken || f.name.startsWith(currentToken));
		return flags.length
			? flags.map((f) => ({
					value: `${argPrefix}${f.name}${f.space ? " " : ""}`,
					label: f.name,
					description: f.description,
				}))
			: null;
	}
	return null;
};

// ---------------------------------------------------------------------------
// Primary 8 + 1 /herald command specs
// ---------------------------------------------------------------------------

export const HERALD_COMMAND_SPECS: readonly HeraldCommandSpec[] = [
	{
		name: "run",
		usage: "/herald run [@agent] [-w] [--base REF] [--fork] <task>",
		description: "Dispatch a background worker task",
		hasArgs: true,
		complete: completeRun,
	},
	{
		name: "race",
		aliases: ["best-of", "compete"],
		usage: '/herald race [--verify] [--fork] [--check "CMD"]... <s1,s2,...> <task>',
		errorUsage: '/herald race [--verify] [--fork] [--check "CMD"]... <seat1,seat2[,...]> <task>',
		description: "Run 2-6 isolated code race or cross-family adversarial verify panel",
		hasArgs: true,
		complete: completeRace,
	},
	{
		name: "stage",
		usage: "/herald stage [--main] [group]",
		description: "Combine ready group SnapIds & run isolated checks (--main checks Main)",
		hasArgs: true,
		workCommand: true,
		complete: completeStage,
	},
	{
		name: "deliver",
		aliases: ["apply"],
		usage: "/herald deliver <target> [--exact] [--path FILE]... [--hunks 1,3]",
		description: "Review net diff and confirm write-back to Main",
		hasArgs: true,
		workCommand: true,
		complete: completeDeliverableTarget(),
	},
	{
		name: "handoff",
		usage: "/herald handoff [-w] [--fresh] [--no-split] <task>",
		errorUsage: "/herald handoff [--worktree|-w] [--fresh|--no-fork] [--no-split] <task>",
		description: "Launch detached interactive Pi session",
		hasArgs: true,
		complete: completeHandoff,
	},
	{
		name: "agents",
		aliases: ["details"],
		usage: "/herald agents [import | reload | <name>]",
		description: "Open inbox/group desk, or inspect/import/reload the 3-layer agent catalog",
		hasArgs: true,
		complete: completeAgents,
	},
	{
		name: "config",
		usage: "/herald config [session | global | mode | contract]",
		description: "Open settings, switch delegation mode, or mount branch contract",
		hasArgs: true,
		complete: completeConfig,
	},
	{
		name: "admin",
		usage: "/herald admin <reply|deny|grant|detach|peers|recover|watch|cleanup>",
		description: "Control workers, autonomy grants, detached runs, and recovery",
		hasArgs: true,
		complete: completeAdmin,
	},
	{
		name: "help",
		aliases: ["--help"],
		usage: "/herald help",
		description: "Show /herald commands and usage",
	},
];

// Secondary/compatibility command specs routed cleanly by parseHeraldCommand & heraldUsage
const COMPAT_COMMAND_SPECS: readonly HeraldCommandSpec[] = [
	{
		name: "mode",
		usage: "/herald config mode [solo|auto|lead|reset]",
		description: "Inspect or switch branch delegation mode",
		hasArgs: true,
	},
	{
		name: "contract",
		usage: "/herald config contract [<file>|clear|show]",
		description: "Mount or clear branch worker contract",
		hasArgs: true,
	},
	{
		name: "fork",
		usage: "/herald run --fork <task>",
		description: "Fork current conversation into a background worker",
		hasArgs: true,
	},
	{
		name: "reply",
		usage: "/herald admin reply <agent> <message>",
		description: "Answer an attention prompt or blocked terminal",
		hasArgs: true,
		complete: completeFirstAgent(() => true, true),
	},
	{
		name: "deny",
		usage: "/herald admin deny <agent> [reason]",
		description: "Dismiss blocked prompt or request changes",
		hasArgs: true,
		complete: completeFirstAgent(() => true, false),
	},
	{
		name: "steer",
		usage: "/herald admin steer <agent> <message>",
		description: "Send instructions to a running worker",
		hasArgs: true,
	},
	{
		name: "resume",
		usage: "/herald admin resume <agent> <message>",
		description: "Resume a settled worker in background",
		hasArgs: true,
	},
	{
		name: "stop",
		usage: "/herald admin stop <agent>",
		description: "Stop a queued or running worker",
		hasArgs: true,
	},
	{
		name: "diff",
		usage: "/herald admin diff <target>",
		description: "View snapshot or worktree diff",
		hasArgs: true,
	},
	{
		name: "discard",
		usage: "/herald admin discard <target>",
		description: "Discard an isolated snapshot or worktree",
		hasArgs: true,
	},
	{
		name: "list",
		usage: "/herald list",
		description: "List runs on the active branch",
	},
	{
		name: "work",
		usage: "/herald work [groupId | --list]",
		description: "Open GroupDesk or inspect group summary",
		hasArgs: true,
	},
	{
		name: "compare",
		usage: "/herald admin compare <target> [--blind] [--diff] [--review]",
		description: "Compare race or panel candidates",
		hasArgs: true,
		workCommand: true,
	},
	{
		name: "verify",
		usage: "/herald stage --main [groupId] [--path FILE]...",
		description: "Inspect or run integrated checks on Main",
		hasArgs: true,
		workCommand: true,
	},
	{
		name: "report",
		usage: "/herald report <groupId>",
		description: "Print group verification summary",
		hasArgs: true,
		workCommand: true,
	},
	{
		name: "preview",
		usage: "/herald deliver <target> [--path FILE]... [--hunks 1,3]",
		description: "Preview a merge without applying changes",
		hasArgs: true,
		workCommand: true,
	},
	{
		name: "grant",
		usage: stripUsagePrefix(GRANT_USAGE),
		description: "Pre-authorize bounded isolated checks, fix dispatches, reviews, and staging",
		hasArgs: true,
		workCommand: true,
	},
	{
		name: "detach",
		usage: stripUsagePrefix(DETACHED_USAGE),
		description: "Run granted work in background via herdr-core and adopt SnapIds",
		hasArgs: true,
		workCommand: true,
	},
	{
		name: "peers",
		usage: "/herald admin peers [groupId]",
		description: "Inspect peer messages and continuation cursors",
		hasArgs: true,
		workCommand: true,
	},
	{
		name: "watch",
		usage: "/herald admin watch [off | idle=10 repeat=4 agent=1 work=3 session=5]",
		description: "Set branch alerts in minutes, repetitions and USD",
		hasArgs: true,
		workCommand: true,
	},
	{
		name: "recover",
		usage: "/herald admin recover",
		description: "Inspect interrupted work and uncertain deliveries",
		hasArgs: false,
		workCommand: true,
	},
	{
		name: "cleanup",
		usage: "/herald admin cleanup [--keep N] [--older-than 24h] [--dry-run] [--force]",
		description: "Release finished Core terminals",
		hasArgs: true,
	},
];

export const HERALD_SUBCOMMANDS: readonly HeraldSubcommandMeta[] = HERALD_COMMAND_SPECS.map(
	({ name, usage, description, hasArgs }) => ({
		name,
		usage,
		description,
		...(hasArgs !== undefined ? { hasArgs } : {}),
	}),
);

export const WORK_SUBCOMMANDS: ReadonlySet<string> = new Set(
	[...HERALD_COMMAND_SPECS, ...COMPAT_COMMAND_SPECS].filter((spec) => spec.workCommand).map((spec) => spec.name),
);

const COMMAND_BY_TOKEN = new Map<string, HeraldCommandSpec>();
for (const spec of [...COMPAT_COMMAND_SPECS, ...HERALD_COMMAND_SPECS]) {
	COMMAND_BY_TOKEN.set(spec.name, spec);
	for (const alias of spec.aliases ?? []) COMMAND_BY_TOKEN.set(alias, spec);
}

export function resolveHeraldSubcommand(token: string): HeraldCommandSpec | undefined {
	return COMMAND_BY_TOKEN.get(token);
}

export function heraldUsage(name: string): string {
	const spec = COMMAND_BY_TOKEN.get(name);
	if (!spec) throw new Error(`Unknown Herald subcommand spec: ${name}`);
	return `Usage: ${spec.errorUsage ?? spec.usage}`;
}

export function parseHeraldCommand(
	args: string,
	defaultSubcommand: string,
): { raw: string; canonical: string; spec?: HeraldCommandSpec; rest: string } {
	const match = /^(\S+)?(?:\s+([\s\S]*))?$/.exec(args.trim());
	const raw = match?.[1] ?? defaultSubcommand;
	const rest = match?.[2] ?? "";
	const spec = resolveHeraldSubcommand(raw.toLowerCase());
	return { raw, canonical: spec?.name ?? raw, spec, rest };
}

export function formatHeraldCommandHelp(): string {
	return [
		"Herald commands (8 + 1):",
		...HERALD_COMMAND_SPECS.map((cmd) => `  ${cmd.usage}  — ${cmd.description}`),
	].join("\n");
}

export function buildHeraldCompletions(prefix: string, context: HeraldCompletionContext): AutocompleteItem[] | null {
	const leadingTrimmed = prefix.replace(/^\s+/, "");
	const hasTrailingSpace = /\s$/.test(prefix);
	const rawTokens = leadingTrimmed.length > 0 ? leadingTrimmed.trimEnd().split(/\s+/) : [];

	if (rawTokens.length === 0 || (rawTokens.length === 1 && !hasTrailingSpace)) {
		const query = (rawTokens[0] ?? "").toLowerCase();
		const filtered = query
			? HERALD_COMMAND_SPECS.filter(
					(cmd) =>
						cmd.name.startsWith(query) ||
						cmd.name.includes(query) ||
						(cmd.aliases ?? []).some((a) => a.startsWith(query)),
				)
			: HERALD_COMMAND_SPECS;
		const items = filtered.map((cmd) => ({
			value: cmd.hasArgs ? `${cmd.name} ` : cmd.name,
			label: cmd.name,
			description: cmd.description,
		}));
		return items.length > 0 ? items : null;
	}

	const firstToken = rawTokens[0] ?? "";
	const spec = resolveHeraldSubcommand(firstToken.toLowerCase());
	if (!spec?.complete) return null;

	const priorArgs = hasTrailingSpace ? rawTokens.slice(1) : rawTokens.slice(1, -1);
	const currentToken = hasTrailingSpace ? "" : (rawTokens.at(-1) ?? "");
	const argPrefix = priorArgs.length > 0 ? `${firstToken} ${priorArgs.join(" ")} ` : `${firstToken} `;

	return spec.complete({
		argPrefix,
		priorArgs,
		currentToken,
		context,
		agents: uniqueLatestAgents(context.jobs),
		workIds: uniqueWorkIds(context.jobs),
	});
}
