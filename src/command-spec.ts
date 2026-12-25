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
	const out: CompletionJobInfo[] = [];
	for (let i = jobs.length - 1; i >= 0; i--) {
		const job = jobs[i];
		if (!job) continue;
		const key = job.entry.agentId ?? job.id;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(job);
	}
	return out;
}

function uniqueWorkIds(jobs: readonly CompletionJobInfo[]): string[] {
	return [...new Set(jobs.map((j) => j.entry.workId).filter((w): w is string => Boolean(w)))];
}

function agentCompletions(
	argPrefix: string,
	query: string,
	candidates: readonly CompletionJobInfo[],
	appendSpace: boolean,
): AutocompleteItem[] | null {
	const lowered = query.toLowerCase();
	const items = candidates
		.map((job) => {
			const name = job.entry.name ?? job.id;
			const wt = job.entry.details?.worktree;
			const wtSuffix = wt ? ` · wt:+${wt.additions} -${wt.deletions}` : "";
			const profileSuffix = job.entry.profile ? `[${job.entry.profile}] ` : "";
			return {
				name,
				value: `${argPrefix}${name}${appendSpace ? " " : ""}`,
				label: name,
				description: `${profileSuffix}${job.entry.status}${wtSuffix}`,
			};
		})
		.filter((item) => item.name.toLowerCase().includes(lowered));
	return items.length > 0 ? items.map(({ value, label, description }) => ({ value, label, description })) : null;
}

function workIdCompletions(
	argPrefix: string,
	query: string,
	workIds: readonly string[],
	appendSpace = false,
): AutocompleteItem[] | null {
	const lowered = query.toLowerCase();
	const matches = workIds
		.filter((w) => w.toLowerCase().includes(lowered))
		.map((w) => ({
			value: `${argPrefix}${w}${appendSpace ? " " : ""}`,
			label: w,
			description: "workId",
		}));
	return matches.length > 0 ? matches : null;
}

function completeFirstArgChoices(
	choices: readonly StaticChoice[] | ((context: HeraldCompletionContext) => readonly StaticChoice[]),
): CommandCompleter {
	return ({ argPrefix, priorArgs, currentToken, context }) => {
		if (priorArgs.length !== 0) return null;
		const lowered = currentToken.toLowerCase();
		const list = typeof choices === "function" ? choices(context) : choices;
		const opts = list.filter((o) => o.name.startsWith(lowered));
		return opts.length > 0
			? opts.map((o) => ({
					value: `${argPrefix}${o.name}${o.appendSpace ? " " : ""}`,
					label: o.name,
					description: o.description,
				}))
			: null;
	};
}

function completeFirstAgent(filter: (job: CompletionJobInfo) => boolean, appendSpace = false): CommandCompleter {
	return ({ argPrefix, priorArgs, currentToken, agents }) =>
		priorArgs.length === 0 ? agentCompletions(argPrefix, currentToken, agents.filter(filter), appendSpace) : null;
}

function completeWorktreeAgent(): CommandCompleter {
	return completeFirstAgent((j) => {
		const state = j.entry.details?.worktree?.state;
		return state === "ready" || (j.entry.handoff === true && state === "active");
	}, false);
}

function completeReplyOrDeny(appendSpace: boolean): CommandCompleter {
	return ({ argPrefix, priorArgs, currentToken, agents }) => {
		if (priorArgs.length !== 0) return null;
		const needsInput = agents.filter(
			(j) => (!j.ready && j.entry.status === "blocked") || (j.ready && Boolean(j.entry.details?.handback?.attention)),
		);
		const fallback = agents.filter((j) => j.ready && j.resumable && !needsInput.includes(j));
		return agentCompletions(argPrefix, currentToken, [...needsInput, ...fallback], appendSpace);
	};
}

function completeWorkId(options: { allowRunFlag?: boolean; allowListFlag?: boolean } = {}): CommandCompleter {
	return ({ argPrefix, priorArgs, currentToken, workIds }) => {
		const allowed = priorArgs.length === 0 || (options.allowRunFlag && priorArgs.join(" ") === "--run");
		if (!allowed) return null;
		if (options.allowListFlag && currentToken.startsWith("-") && "--list".startsWith(currentToken)) {
			return [{ value: `${argPrefix}--list`, label: "--list", description: "Print recorded work history" }];
		}
		return workIdCompletions(argPrefix, currentToken, workIds);
	};
}

// ---------------------------------------------------------------------------
// Pure subsequence fuzzy filter (matches pi-tui fuzzyFilter semantics without
// introducing a runtime @earendil-works/pi-tui dependency outside UI modules)
// ---------------------------------------------------------------------------

function scoreMatchPositions(textLower: string, positions: readonly number[]): number {
	let score = 0;
	let lastMatchIndex = -1;
	let consecutiveMatches = 0;
	for (const i of positions) {
		if (lastMatchIndex === i - 1) {
			consecutiveMatches++;
			score -= consecutiveMatches * 5;
		} else {
			consecutiveMatches = 0;
			if (lastMatchIndex >= 0) score += (i - lastMatchIndex - 1) * 2;
		}
		if (i === 0 || /[\s\-_./:]/.test(textLower[i - 1] ?? "")) score -= 10;
		score += i * 0.1;
		lastMatchIndex = i;
	}
	return score;
}

function matchSubsequence(queryLower: string, textLower: string): { matches: boolean; score: number } {
	if (queryLower.length === 0) return { matches: true, score: 0 };
	if (queryLower.length > textLower.length) return { matches: false, score: 0 };
	const positions: number[] = [];
	let lastMatchIndex = -1;
	for (let q = 0; q < queryLower.length; q++) {
		const idx = textLower.indexOf(queryLower[q] ?? "", lastMatchIndex + 1);
		if (idx === -1) return { matches: false, score: 0 };
		positions.push(idx);
		lastMatchIndex = idx;
	}
	let score = scoreMatchPositions(textLower, positions);
	for (let start = textLower.indexOf(queryLower); start !== -1; start = textLower.indexOf(queryLower, start + 1)) {
		for (let k = 0; k < positions.length; k++) positions[k] = start + k;
		score = Math.min(score, scoreMatchPositions(textLower, positions));
	}
	if (queryLower === textLower) score -= 100;
	return { matches: true, score };
}

function fuzzyMatchToken(query: string, text: string): { matches: boolean; score: number } {
	const queryLower = query.toLowerCase();
	const textLower = text.toLowerCase();
	const primary = matchSubsequence(queryLower, textLower);
	if (primary.matches) return primary;
	const alphaNum = /^([a-z]+)([0-9]+)$/.exec(queryLower);
	const numAlpha = /^([0-9]+)([a-z]+)$/.exec(queryLower);
	const swapped = alphaNum ? `${alphaNum[2]}${alphaNum[1]}` : numAlpha ? `${numAlpha[2]}${numAlpha[1]}` : "";
	if (!swapped) return primary;
	const swappedMatch = matchSubsequence(swapped, textLower);
	return swappedMatch.matches ? { matches: true, score: swappedMatch.score + 5 } : primary;
}

function filterCandidates<T>(items: readonly T[], query: string, getText: (item: T) => string): T[] {
	if (!query.trim()) return [...items];
	const tokens = query
		.trim()
		.split(/[\s/]+/)
		.filter((t) => t.length > 0);
	if (tokens.length === 0) return [...items];
	const scored: Array<{ item: T; score: number }> = [];
	for (const item of items) {
		const text = getText(item);
		let score = 0;
		let ok = true;
		for (const token of tokens) {
			const m = fuzzyMatchToken(token, text);
			if (!m.matches) {
				ok = false;
				break;
			}
			score += m.score;
		}
		if (ok) scored.push({ item, score });
	}
	scored.sort((a, b) => a.score - b.score);
	return scored.map((entry) => entry.item);
}

function completeBestOfCandidates(
	argPrefix: string,
	currentToken: string,
	ctx: HeraldCompletionContext,
): AutocompleteItem[] | null {
	const lastComma = currentToken.lastIndexOf(",");
	const head = lastComma >= 0 ? currentToken.slice(0, lastComma + 1) : "";
	const tail = lastComma >= 0 ? currentToken.slice(lastComma + 1) : currentToken;
	const already = new Set(
		head
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
	);

	const pool: Array<{ token: string; description: string }> = [];
	for (const [name, profile] of Object.entries(ctx.config.profiles)) {
		if (!already.has(name)) pool.push({ token: name, description: `profile · ${profile.description}` });
	}
	for (const [alias, preset] of Object.entries(ctx.config.modelPresets ?? {})) {
		if (!already.has(alias)) pool.push({ token: alias, description: `preset · ${preset.model} (${preset.thinking})` });
	}
	for (const model of ctx.models) {
		const spec = `${model.provider}/${model.id}`;
		if (!already.has(spec)) pool.push({ token: spec, description: model.name ?? "model" });
	}

	const filtered = tail ? filterCandidates(pool, tail, (item) => `${item.token} ${item.description}`) : pool;
	const items = filtered.slice(0, 20).map((item) => ({
		value: `${argPrefix}${head}${item.token}`,
		label: item.token,
		description: item.description,
	}));
	return items.length > 0 ? items : null;
}

const REVISION_ACTIONS = [
	"list",
	"save",
	"compose",
	"diff",
	"verify",
	"check",
	"export",
	"release",
	"preview",
	"apply",
	"cancel",
	"status",
	"reconcile",
] as const;

const REVISION_THIRD_ARG_OPTIONS: Record<string, readonly string[]> = {
	preview: ["--review"],
	reconcile: ["--accept-current"],
	diff: ["--step"],
	export: ["base", "result"],
};

const GRANT_ACTIONS: readonly StaticChoice[] = [
	{ name: "list", description: "List grants on this branch" },
	{ name: "status", description: "Inspect grants for this branch or one workId", appendSpace: true },
	{ name: "revoke", description: "Revoke the active grant for a workId", appendSpace: true },
];

const GRANT_OPTION_FLAGS = [
	{ label: "--check", suffix: " ", description: "Allow exact isolated check command", repeatable: true },
	{ label: "checks=", suffix: "", description: "Max isolated checks (0..32)", repeatable: false },
	{ label: "repairs=", suffix: "", description: "Max base repair writers (0..16)", repeatable: false },
	{ label: "reviews=", suffix: "", description: "Max base read-only reviews (0..16)", repeatable: false },
	{ label: "usd=", suffix: "", description: "Stop auto-approval once work USD reaches limit", repeatable: false },
] as const;

const DETACH_ACTIONS: readonly StaticChoice[] = [
	{ name: "list", description: "List detached background works for this project" },
	{ name: "status", description: "Inspect one detached work by workId or d:...", appendSpace: true },
	{ name: "stop", description: "Stop a running detached coordinator and its workers", appendSpace: true },
	{ name: "adopt", description: "Adopt verified revisions and evidence into this session", appendSpace: true },
];

const HANDOFF_FLAGS = [
	{ name: "--worktree", description: "Isolate edits in a temporary worktree" },
	{ name: "--no-fork", description: "Start a fresh session without parent history" },
	{ name: "--no-split", description: "Skip opening an hc-emacs split window" },
] as const;

const CLEANUP_FLAGS = [
	{ name: "--keep", description: "Keep newest N completed terminals", needsVal: true },
	{ name: "--older-than", description: "Only sweep runs older than e.g. 24h", needsVal: true },
	{ name: "--dry-run", description: "Preview cleanup without removing terminals", needsVal: false },
	{ name: "--force", description: "Include unsuccessful finished runs", needsVal: false },
] as const;

const completeRevision: CommandCompleter = ({ argPrefix, priorArgs, currentToken, agents }) => {
	if (priorArgs.length === 1 && priorArgs[0] === "save") {
		return agentCompletions(
			argPrefix,
			currentToken,
			agents.filter(({ entry, ready }) => {
				const tree = entry.details?.worktree;
				return (
					ready &&
					tree?.state === "ready" &&
					(tree.backend === "git" || tree.backend === "jj") &&
					tree.kind === "single-repo"
				);
			}),
			false,
		);
	}
	const actions: readonly string[] =
		priorArgs.length === 0
			? REVISION_ACTIONS
			: priorArgs.length === 2
				? (REVISION_THIRD_ARG_OPTIONS[priorArgs[0] ?? ""] ?? [])
				: [];
	const matches = actions
		.filter((action) => action.startsWith(currentToken))
		.map((label) => ({
			label,
			value: argPrefix + label + (["list", "base", "result"].includes(label) || label.startsWith("--") ? "" : " "),
		}));
	return matches.length ? matches : null;
};

const completeGrant: CommandCompleter = ({ argPrefix, priorArgs, currentToken, workIds }) => {
	const lowered = currentToken.toLowerCase();
	if (priorArgs.length === 0) {
		const actions = GRANT_ACTIONS.filter((item) => item.name.startsWith(lowered)).map((item) => ({
			label: item.name,
			value: `${argPrefix}${item.name}${item.appendSpace ? " " : ""}`,
			description: item.description,
		}));
		const workMatches = workIdCompletions(argPrefix, currentToken, workIds, true) ?? [];
		const matches = [...actions, ...workMatches];
		return matches.length > 0 ? matches : null;
	}
	if (priorArgs.length === 1 && (priorArgs[0] === "status" || priorArgs[0] === "revoke")) {
		return workIdCompletions(argPrefix, currentToken, workIds);
	}
	if (priorArgs[0] && !["list", "status", "revoke"].includes(priorArgs[0])) {
		const usedKeys = new Set(priorArgs.slice(1).map((t) => t.split("=", 1)[0]));
		const opts = GRANT_OPTION_FLAGS.filter(
			(opt) => (opt.repeatable || !usedKeys.has(opt.label.slice(0, -1))) && opt.label.startsWith(lowered),
		).map((opt) => ({
			label: opt.label,
			value: `${argPrefix}${opt.label}${opt.suffix}`,
			description: opt.description,
		}));
		return opts.length > 0 ? opts : null;
	}
	return null;
};

const completeDetach: CommandCompleter = ({ argPrefix, priorArgs, currentToken, workIds }) => {
	const lowered = currentToken.toLowerCase();
	if (priorArgs.length === 0) {
		const actions = DETACH_ACTIONS.filter((item) => item.name.startsWith(lowered)).map((item) => ({
			label: item.name,
			value: `${argPrefix}${item.name}${item.appendSpace ? " " : ""}`,
			description: item.description,
		}));
		const workMatches = workIdCompletions(argPrefix, currentToken, workIds, true) ?? [];
		const matches = [...actions, ...workMatches];
		return matches.length > 0 ? matches : null;
	}
	if (priorArgs.length === 1 && ["status", "stop", "adopt"].includes(priorArgs[0] ?? "")) {
		return workIdCompletions(argPrefix, currentToken, workIds);
	}
	return null;
};

const completeStrategy: CommandCompleter = ({ argPrefix, priorArgs, currentToken, context }) => {
	if (priorArgs.length && !(priorArgs.length === 1 && priorArgs[0] === "show")) return null;
	const options = Object.entries(context.config.strategies ?? {}).map(([label, spec]) => ({
		label,
		value: argPrefix + label,
		description: spec.description,
	}));
	if (!priorArgs.length) {
		options.push(
			{ label: "show", value: `${argPrefix}show `, description: "Read a strategy without selecting it" },
			{ label: "off", value: `${argPrefix}off`, description: "Disable strategy on this branch" },
			{ label: "reset", value: `${argPrefix}reset`, description: "Use the global default" },
		);
	}
	const matches = options.filter((item) => item.label.startsWith(currentToken.toLowerCase()));
	return matches.length ? matches : null;
};

const completeHandoff: CommandCompleter = ({ argPrefix, priorArgs, currentToken }) => {
	if (!currentToken.startsWith("-") && !priorArgs.every((a) => a.startsWith("-"))) return null;
	const flags = HANDOFF_FLAGS.filter((f) => !priorArgs.includes(f.name) && f.name.startsWith(currentToken));
	if (flags.length > 0 && (currentToken.startsWith("-") || priorArgs.length === 0)) {
		return flags.map((f) => ({ value: `${argPrefix}${f.name} `, label: f.name, description: f.description }));
	}
	return null;
};

const completeBestOf: CommandCompleter = ({ argPrefix, priorArgs, currentToken, context }) => {
	const hasFork = priorArgs.includes("--fork");
	const nonFlags = priorArgs.filter((t) => t !== "--fork");
	if (nonFlags.length !== 0) return null;
	const forkItem = {
		value: `${argPrefix}--fork `,
		label: "--fork",
		description: "Fork parent conversation into candidates",
	};
	if (!hasFork && currentToken.startsWith("-")) {
		return "--fork".startsWith(currentToken) ? [forkItem] : null;
	}
	const candItems = completeBestOfCandidates(argPrefix, currentToken, context) ?? [];
	if (!hasFork && currentToken === "") return [forkItem, ...candItems];
	return candItems.length > 0 ? candItems : null;
};

const completeCleanup: CommandCompleter = ({ argPrefix, priorArgs, currentToken }) => {
	const flags = CLEANUP_FLAGS.filter((f) => !priorArgs.includes(f.name) && f.name.startsWith(currentToken));
	return flags.length > 0
		? flags.map((f) => ({
				value: `${argPrefix}${f.name}${f.needsVal ? " " : ""}`,
				label: f.name,
				description: f.description,
			}))
		: null;
};

export const HERALD_COMMAND_SPECS: readonly HeraldCommandSpec[] = [
	{
		name: "verify",
		usage: "/herald verify [--run] [workId] [--path FILE]...",
		description: "Inspect integrated checks or confirm a rerun",
		hasArgs: true,
		workCommand: true,
		complete: completeWorkId({ allowRunFlag: true }),
	},
	{
		name: "report",
		usage: "/herald report <workId>",
		description: "Save a Markdown report in this session",
		hasArgs: true,
		workCommand: true,
		complete: completeWorkId(),
	},
	{
		name: "preview",
		usage: "/herald preview <agent> [--path FILE]... [--hunks 1,3]",
		description: "Check a merge without applying changes",
		hasArgs: true,
		workCommand: true,
		complete: completeWorktreeAgent(),
	},
	{
		name: "compare",
		usage: "/herald compare <agent> [--blind] [--diff] [--review]",
		description: "Compare candidates in one competition",
		hasArgs: true,
		workCommand: true,
		complete: completeFirstAgent((j) => Boolean(j.entry.candidateGroupId), false),
	},
	{
		name: "checkpoint",
		usage: "/herald checkpoint <agent> [list | save|diff|restore|fork <name>]",
		description: "Manage snapshots of an idle isolated checkout",
		hasArgs: true,
		workCommand: true,
		complete: completeWorktreeAgent(),
	},
	{
		name: "revision",
		usage:
			"/herald revision [list | save <agent> | compose <ref> <ref>... | diff <ref> [--step] | verify|check|release <ref> | export <ref> [base|result] | preview <ref> [--review] | apply|cancel <preview> | status [preview] | reconcile <preview> [--accept-current]]",
		description: "Save, check, review and deliver a complete Git revision with confirmation",
		hasArgs: true,
		workCommand: true,
		complete: completeRevision,
	},
	{
		name: "grant",
		usage: stripUsagePrefix(GRANT_USAGE),
		description: "Pre-authorize bounded isolated checks, base repairs, reviews and preview staging for one workId",
		hasArgs: true,
		workCommand: true,
		complete: completeGrant,
	},
	{
		name: "detach",
		usage: stripUsagePrefix(DETACHED_USAGE),
		description: "Run granted work in background via herdr-core and adopt revisions across sessions",
		hasArgs: true,
		workCommand: true,
		complete: completeDetach,
	},
	{
		name: "peers",
		usage: "/herald peers [workId]",
		description: "Inspect peer messages and continuation cursors",
		hasArgs: true,
		workCommand: true,
		complete: completeWorkId(),
	},
	{
		name: "watch",
		usage: "/herald watch [off | idle=10 repeat=4 agent=1 work=3 session=5]",
		description: "Set branch alerts in minutes, repetitions and USD",
		hasArgs: true,
		workCommand: true,
	},
	{
		name: "recover",
		usage: "/herald recover",
		description: "Inspect interrupted work in this project",
		hasArgs: false,
		workCommand: true,
	},
	{
		name: "agents",
		aliases: ["details"],
		usage: "/herald agents [agent]",
		description: "Open subagent manager or live chat",
		hasArgs: true,
		complete: completeFirstAgent(() => true, false),
	},
	{
		name: "config",
		usage: "/herald config [session|global]",
		description: "Open interactive Herald settings panel",
		hasArgs: true,
		complete: completeFirstArgChoices([
			{ name: "session", description: "Branch-scoped mode & temporary model overrides" },
			{ name: "global", description: "Edit config.json & apply live (no /reload)" },
		]),
	},
	{
		name: "mode",
		usage: "/herald mode [solo|auto|lead|reset]",
		description: "Inspect or switch branch delegation mode",
		hasArgs: true,
		complete: completeFirstArgChoices((context) => [
			{ name: "solo", description: `Work alone unless asked${context.mode === "solo" ? " (current)" : ""}` },
			{ name: "auto", description: `Delegate when helpful${context.mode === "auto" ? " (current)" : ""}` },
			{
				name: "lead",
				description: `Coordinate parallel slices & reviews${context.mode === "lead" ? " (current)" : ""}`,
			},
			{ name: "reset", description: "Clear branch override back to global default" },
		]),
	},
	{
		name: "strategy",
		usage: "/herald strategy [<name>|show <name>|off|reset]",
		description: "Inspect or switch advisory lead strategy on this branch",
		hasArgs: true,
		complete: completeStrategy,
	},
	{
		name: "fork",
		usage: "/herald fork <task>",
		description: "Fork current conversation into a background worker",
		hasArgs: true,
	},
	{
		name: "handoff",
		usage: "/herald handoff [-w] [--no-fork] [--no-split] <task>",
		errorUsage: "/herald handoff [--worktree|-w] [--no-fork|--fresh] [--no-split] <task>",
		description: "Launch detached interactive Pi session",
		hasArgs: true,
		complete: completeHandoff,
	},
	{
		name: "best-of",
		aliases: ["compete"],
		usage: '/herald best-of [--fork] [--check "COMMAND"]... <c1,c2,...> <task>',
		errorUsage: '/herald best-of [--fork] [--check "COMMAND"]... <cand1,cand2[,...]> <task>',
		description: "Compete 2-6 models/profiles in worktrees",
		hasArgs: true,
		complete: completeBestOf,
	},
	{
		name: "reply",
		usage: "/herald reply <agent> <message>",
		description: "Answer an attention prompt or blocked terminal",
		hasArgs: true,
		complete: completeReplyOrDeny(true),
	},
	{
		name: "deny",
		usage: "/herald deny <agent> [reason]",
		description: "Dismiss blocked prompt or request changes",
		hasArgs: true,
		complete: completeReplyOrDeny(false),
	},
	{
		name: "steer",
		usage: "/herald steer <agent> <message>",
		description: "Send instructions to a running worker",
		hasArgs: true,
		complete: completeFirstAgent((j) => !j.ready, true),
	},
	{
		name: "resume",
		usage: "/herald resume <agent> <message>",
		description: "Resume a settled worker in the background",
		hasArgs: true,
		complete: completeFirstAgent((j) => j.ready && j.resumable, true),
	},
	{
		name: "stop",
		usage: "/herald stop <agent>",
		description: "Stop a queued or running worker",
		hasArgs: true,
		complete: completeFirstAgent((j) => !j.ready, false),
	},
	{
		name: "diff",
		usage: "/herald diff <agent>",
		description: "View worktree diff in Emacs or inline preview",
		hasArgs: true,
		complete: completeWorktreeAgent(),
	},
	{
		name: "apply",
		usage: "/herald apply <agent> [--path FILE]... [--hunks 1,3]",
		description: "3-way merge worktree changes into main checkout",
		hasArgs: true,
		workCommand: true,
		complete: completeWorktreeAgent(),
	},
	{
		name: "discard",
		usage: "/herald discard <agent>",
		description: "Discard a temporary worktree checkout",
		hasArgs: true,
		complete: completeWorktreeAgent(),
	},
	{
		name: "list",
		usage: "/herald list",
		description: "List runs on the active branch",
	},
	{
		name: "work",
		usage: "/herald work [workId | --list]",
		description: "Open Work, inspect a goal by ID, or print recorded history",
		hasArgs: true,
		complete: completeWorkId({ allowListFlag: true }),
	},
	{
		name: "cleanup",
		usage: "/herald cleanup [--keep N] [--older-than 24h] [--dry-run] [--force]",
		description: "Release finished Core terminals",
		hasArgs: true,
		complete: completeCleanup,
	},
	{
		name: "help",
		aliases: ["--help"],
		usage: "/herald help",
		description: "Show all /herald commands and usage",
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
	HERALD_COMMAND_SPECS.filter((spec) => spec.workCommand).map((spec) => spec.name),
);

const COMMAND_BY_TOKEN = new Map<string, HeraldCommandSpec>();
for (const spec of HERALD_COMMAND_SPECS) {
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
	const spec = resolveHeraldSubcommand(raw);
	return { raw, canonical: spec?.name ?? raw, spec, rest };
}

export function formatHeraldCommandHelp(): string {
	return ["Herald commands:", ...HERALD_COMMAND_SPECS.map((cmd) => `  ${cmd.usage}  — ${cmd.description}`)].join("\n");
}

export function buildHeraldCompletions(prefix: string, context: HeraldCompletionContext): AutocompleteItem[] | null {
	const leadingTrimmed = prefix.replace(/^\s+/, "");
	const hasTrailingSpace = /\s$/.test(prefix);
	const rawTokens = leadingTrimmed.length > 0 ? leadingTrimmed.trimEnd().split(/\s+/) : [];

	if (rawTokens.length === 0 || (rawTokens.length === 1 && !hasTrailingSpace)) {
		const query = (rawTokens[0] ?? "").toLowerCase();
		const filtered = query
			? HERALD_COMMAND_SPECS.filter((cmd) => cmd.name.startsWith(query) || cmd.name.includes(query))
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
