import { homedir } from "node:os";
import { type Api, getSupportedThinkingLevels, type Model, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	fuzzyFilter,
	isKeyRelease,
	matchesKey,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
	buildProfileTemplateAllowlist,
	type ConfigMutation,
	formatChoice,
	HERALD_MODES,
	type HeraldConfig,
	type HeraldConfigSnapshot,
	type HeraldMode,
	type ModelPresets,
	type PolicyTool,
	PROFILE_TOOL_TEMPLATES,
	type ProfileModelPatch,
	type ProfileToolTemplate,
	readHeraldConfigSnapshot,
	saveHeraldConfigSnapshot,
} from "./config.ts";
import { errorMessage } from "./io.ts";
import {
	alignRight,
	type ClickableSegment,
	createBoxFrame,
	layoutClickableSegments,
	type SegmentHit,
	sanitizeDraftInput,
} from "./tui-kit.ts";
import { type ModelChoice, sanitizeInline, WORKTREE_BACKENDS, type WorktreeBackend } from "./types.ts";

// ---------------------------------------------------------------------------
// Catalog & formatting helpers
// ---------------------------------------------------------------------------

const PROFILE_NAME_RE = /^[a-z][a-z0-9_-]*$/;
const PRESET_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;

export function listAvailableCatalogModels(ctx: Pick<ExtensionContext, "modelRegistry">): Model<Api>[] {
	try {
		return ctx.modelRegistry
			.getAvailable()
			.filter((model) => model.api !== "pi-virtual" && ctx.modelRegistry.hasConfiguredAuth?.(model) !== false);
	} catch {
		return [];
	}
}

function shortenHome(filePath: string): string {
	const home = homedir();
	if (filePath === home) return "~";
	if (filePath.startsWith(`${home}/`)) return `~${filePath.slice(home.length)}`;
	return filePath;
}

function defaultThinkingForModel(model: Model<Api>, preferred?: ModelThinkingLevel): ModelThinkingLevel {
	const levels = getSupportedThinkingLevels(model);
	if (preferred && levels.includes(preferred)) return preferred;
	if (levels.includes("medium")) return "medium";
	return levels.at(-1) ?? "off";
}

function templateLabel(template: ProfileToolTemplate): string {
	if (template === "read-only") return "read-only  (group:read + fff/skill, --no-mcp)";
	if (template === "read-shell") return "read-shell (read tools + bash/codemode, --no-mcp)";
	if (template === "coder") return "coder      (read + write + bash/codemode, --no-mcp)";
	return "unrestricted (all non-delegation tools including MCP)";
}

// ---------------------------------------------------------------------------
// Fuzzy model / preset picker (embedded inside the config overlay)
// ---------------------------------------------------------------------------

export type PickerSelection =
	| { kind: "inherit" }
	| { kind: "preset"; preset: string; model: string; thinking: ModelThinkingLevel }
	| { kind: "model"; provider: string; model: string; thinking: ModelThinkingLevel };

type PickerItem =
	| { kind: "inherit"; searchText: string }
	| { kind: "preset"; preset: string; model: string; thinking: ModelThinkingLevel; searchText: string }
	| { kind: "model"; model: Model<Api>; searchText: string };

export interface HeraldModelPickerOptions {
	title: string;
	models: readonly Model<Api>[];
	presets?: ModelPresets;
	allowInherit?: boolean;
	initial?: { preset?: string; provider?: string; model?: string; thinking?: ModelThinkingLevel };
	onConfirm: (selection: PickerSelection) => void;
	onCancel: () => void;
}

export class HeraldModelPicker {
	private query = "";
	private selectedIndex = 0;
	private readonly allItems: PickerItem[];
	private filteredItems: PickerItem[];
	private readonly thinkingByKey = new Map<string, ModelThinkingLevel>();

	constructor(private readonly options: HeraldModelPickerOptions) {
		const items: PickerItem[] = [];
		if (options.allowInherit) {
			items.push({ kind: "inherit", searchText: "inherit parent default main" });
		}
		if (options.presets) {
			for (const [name, spec] of Object.entries(options.presets)) {
				items.push({
					kind: "preset",
					preset: name,
					model: spec.model,
					thinking: spec.thinking,
					searchText: `@${name} ${name} ${spec.model} ${spec.thinking} preset`,
				});
			}
		}
		for (const model of options.models) {
			items.push({
				kind: "model",
				model,
				searchText: `${model.provider}/${model.id} ${model.id} ${model.provider} ${model.name ?? ""}`,
			});
		}
		this.allItems = items;
		this.filteredItems = items;

		if (options.initial?.preset) {
			const idx = items.findIndex((item) => item.kind === "preset" && item.preset === options.initial?.preset);
			if (idx >= 0) this.selectedIndex = idx;
		} else if (options.initial?.provider && options.initial?.model) {
			const idx = items.findIndex(
				(item) =>
					item.kind === "model" &&
					item.model.provider === options.initial?.provider &&
					item.model.id === options.initial?.model,
			);
			if (idx >= 0) {
				this.selectedIndex = idx;
				if (options.initial.thinking) {
					this.thinkingByKey.set(`${options.initial.provider}/${options.initial.model}`, options.initial.thinking);
				}
			}
		}
	}

	private thinkingFor(model: Model<Api>): ModelThinkingLevel {
		const key = `${model.provider}/${model.id}`;
		const saved = this.thinkingByKey.get(key);
		if (saved) return saved;
		return defaultThinkingForModel(model, this.options.initial?.thinking);
	}

	private cycleThinking(delta: 1 | -1): void {
		const item = this.filteredItems[this.selectedIndex];
		if (item?.kind !== "model") return;
		const levels = getSupportedThinkingLevels(item.model);
		if (levels.length <= 1) return;
		const current = this.thinkingFor(item.model);
		const idx = levels.indexOf(current);
		const nextIdx = idx < 0 ? 0 : (idx + delta + levels.length) % levels.length;
		const nextLevel = levels[nextIdx];
		if (nextLevel) this.thinkingByKey.set(`${item.model.provider}/${item.model.id}`, nextLevel);
	}

	private applyFilter(): void {
		const trimmed = this.query.trim();
		this.filteredItems = trimmed ? fuzzyFilter([...this.allItems], trimmed, (item) => item.searchText) : this.allItems;
		this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, Math.max(0, this.filteredItems.length - 1)));
	}

	handleInput(data: string): void {
		if (isKeyRelease(data)) return;
		if (matchesKey(data, "escape")) {
			this.options.onCancel();
			return;
		}
		if (matchesKey(data, "enter")) {
			const item = this.filteredItems[this.selectedIndex];
			if (!item) return;
			if (item.kind === "inherit") {
				this.options.onConfirm({ kind: "inherit" });
			} else if (item.kind === "preset") {
				this.options.onConfirm({ kind: "preset", preset: item.preset, model: item.model, thinking: item.thinking });
			} else {
				this.options.onConfirm({
					kind: "model",
					provider: item.model.provider,
					model: item.model.id,
					thinking: this.thinkingFor(item.model),
				});
			}
			return;
		}
		if (matchesKey(data, "up")) {
			if (this.filteredItems.length > 0) {
				this.selectedIndex = (this.selectedIndex - 1 + this.filteredItems.length) % this.filteredItems.length;
			}
			return;
		}
		if (matchesKey(data, "down")) {
			if (this.filteredItems.length > 0) {
				this.selectedIndex = (this.selectedIndex + 1) % this.filteredItems.length;
			}
			return;
		}
		if (matchesKey(data, "tab")) {
			this.cycleThinking(1);
			return;
		}
		if (matchesKey(data, "shift+tab")) {
			this.cycleThinking(-1);
			return;
		}
		if (matchesKey(data, "backspace")) {
			this.query = this.query.slice(0, -1);
			this.selectedIndex = 0;
			this.applyFilter();
			return;
		}
		if (matchesKey(data, "ctrl+u")) {
			this.query = "";
			this.selectedIndex = 0;
			this.applyFilter();
			return;
		}
		const chunk = sanitizeDraftInput(data);
		if (chunk) {
			this.query += chunk;
			this.selectedIndex = 0;
			this.applyFilter();
		}
	}

	renderBody(
		theme: Theme,
		contentWidth: number,
		maxListRows: number,
	): { header: string; lines: string[]; footer: string } {
		const header = `${theme.bold(sanitizeInline(this.options.title))} ${theme.fg("dim", `· ${this.filteredItems.length} match(es)`)}`;
		const lines: string[] = [];
		const promptText = this.query
			? `${theme.fg("accent", "Search:")} ${sanitizeInline(this.query)}█`
			: `${theme.fg("accent", "Search:")} ${theme.fg("dim", "type to filter models or @presets…")}█`;
		lines.push(truncateToWidth(promptText, contentWidth));
		lines.push(theme.fg("dim", "─".repeat(Math.max(1, contentWidth))));

		const cap = Math.max(3, maxListRows - 2);
		if (this.filteredItems.length === 0) {
			lines.push(theme.fg("dim", "  No matching models found."));
		} else {
			const start = Math.max(0, Math.min(this.filteredItems.length - cap, this.selectedIndex - Math.floor(cap / 2)));
			for (let i = start; i < Math.min(this.filteredItems.length, start + cap); i++) {
				const item = this.filteredItems[i];
				if (!item) continue;
				const isSelected = i === this.selectedIndex;
				const pointer = isSelected ? theme.fg("accent", "› ") : "  ";
				let left: string;
				let right = "";
				if (item.kind === "inherit") {
					left = `${pointer}${isSelected ? theme.bold("Inherit parent model") : "Inherit parent model"}`;
					right = theme.fg("dim", "inherit");
				} else if (item.kind === "preset") {
					const label = `@${item.preset}`;
					left = `${pointer}${isSelected ? theme.bold(theme.fg("accent", label)) : theme.fg("accent", label)} ${theme.fg("muted", item.model)}`;
					right = theme.fg("dim", item.thinking);
				} else {
					const spec = `${item.model.provider}/${item.model.id}`;
					const level = this.thinkingFor(item.model);
					const levels = getSupportedThinkingLevels(item.model);
					const hint = levels.length > 1 ? `thinking:${level}` : level;
					left = `${pointer}${isSelected ? theme.bold(spec) : spec}`;
					right = isSelected ? theme.fg("accent", hint) : theme.fg("dim", hint);
				}
				lines.push(alignRight(left, right, contentWidth, 2, 1));
			}
		}

		const footer = theme.fg("dim", "↑↓ Select · Tab Thinking · Enter Confirm · Esc Cancel");
		return { header, lines, footer };
	}
}

// ---------------------------------------------------------------------------
// Interactive Herald Settings view (Session / Global tabs + Profile/Preset CRUD)
// ---------------------------------------------------------------------------

export type HeraldConfigScope = "session" | "global";

export interface HeraldConfigHost {
	configPath(): string;
	getConfig(): HeraldConfig;
	applyGlobalConfig(next: HeraldConfig): void;
	mode(): HeraldMode;
	setMode(mode: HeraldMode): void;
	hasModeOverride(): boolean;
	resetMode(): void;
	strategy?(): string | null | undefined;
	setStrategy?(value: string | null | undefined): void;
	getBranchOverride(profile?: string): ModelChoice | undefined;
	setBranchOverride(profile: string | undefined, choice: ModelChoice | null): void;
	parentChoice(): ModelChoice | undefined;
	listCatalogModels(): Model<Api>[];
	installedTools(): readonly PolicyTool[];
}

type ConfigRowAction =
	| { kind: "session-mode" }
	| { kind: "session-strategy" }
	| { kind: "session-model"; profile?: string }
	| { kind: "global-mode" }
	| { kind: "global-concurrency" }
	| { kind: "global-cross-provider" }
	| { kind: "global-worktree-backend" }
	| { kind: "global-worktree-auto-jj" }
	| { kind: "global-profile"; profile: string }
	| { kind: "global-new-profile" }
	| { kind: "global-preset"; preset: string }
	| { kind: "global-new-preset" };

interface ConfigRow {
	section: string;
	label: string;
	value: string;
	badge: string;
	details: string[];
	action: ConfigRowAction;
	canReset?: boolean;
	canToggleResume?: boolean;
	canDelete?: boolean;
}

interface InlineMenu {
	title: string;
	options: Array<{ label: string; value: string }>;
	selectedIndex: number;
	onConfirm: (value: string) => void;
}

interface ConfirmDialog {
	message: string;
	onConfirm: () => void;
}

type WizardState =
	| {
			kind: "new-profile";
			step: "name" | "description" | "template";
			name: string;
			description: string;
			templateIndex: number;
	  }
	| { kind: "new-preset"; alias: string };

export class HeraldConfigView {
	private scope: HeraldConfigScope;
	private selected = { session: 0, global: 0 };
	private snapshot?: HeraldConfigSnapshot;
	private loading = false;
	private saving = false;
	private disposed = false;
	private notice = "";
	private noticeColor: "accent" | "success" | "warning" | "error" = "accent";

	private picker?: HeraldModelPicker;
	private menu?: InlineMenu;
	private confirm?: ConfirmDialog;
	private wizard?: WizardState;

	// Mouse geometry
	private headerY = -1;
	private tabHits: SegmentHit<HeraldConfigScope>[] = [];
	private listStartY = 0;
	private listRowTargets: Array<number | undefined> = [];
	private footerY = -1;
	private footerHits: SegmentHit<() => void>[] = [];

	constructor(
		private readonly host: HeraldConfigHost,
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly onExit: () => void,
		initialScope: HeraldConfigScope = "session",
	) {
		this.scope = initialScope;
		if (initialScope === "global") void this.reloadDisk(false);
	}

	dispose(): void {
		this.disposed = true;
	}

	private setNotice(text: string, color: "accent" | "success" | "warning" | "error" = "accent"): void {
		this.notice = text;
		this.noticeColor = color;
	}

	private switchScope(next: HeraldConfigScope): void {
		if (this.scope === next) return;
		this.scope = next;
		this.notice = "";
		if (next === "global" && !this.snapshot && !this.loading) {
			void this.reloadDisk(false);
		}
		this.tui.requestRender();
	}

	private async reloadDisk(syncToRuntime: boolean): Promise<void> {
		this.loading = true;
		this.tui.requestRender();
		try {
			const snap = await readHeraldConfigSnapshot(this.host.configPath());
			if (this.disposed) return;
			this.snapshot = snap;
			if (syncToRuntime) {
				this.host.applyGlobalConfig(snap.config);
				this.setNotice("Reloaded config from disk & synced live.", "success");
			}
		} catch (error) {
			if (this.disposed) return;
			this.snapshot = undefined;
			this.setNotice(`Failed to read config: ${errorMessage(error)}`, "error");
		} finally {
			this.loading = false;
			if (!this.disposed) this.tui.requestRender();
		}
	}

	private async applyMutation(mutation: ConfigMutation, successMessage: string): Promise<void> {
		if (!this.snapshot) return;
		this.saving = true;
		this.tui.requestRender();
		try {
			const saved = await saveHeraldConfigSnapshot(this.snapshot, mutation);
			if (this.disposed) return;
			this.snapshot = saved;
			this.host.applyGlobalConfig(saved.config);
			this.setNotice(successMessage, "success");
		} catch (error) {
			if (this.disposed) return;
			this.setNotice(errorMessage(error), "error");
		} finally {
			this.saving = false;
			if (!this.disposed) this.tui.requestRender();
		}
	}

	private buildSessionRows(): ConfigRow[] {
		const cfg = this.host.getConfig();
		const mode = this.host.mode();
		const hasModeOverride = this.host.hasModeOverride();
		const parent = this.host.parentChoice();
		const rows: ConfigRow[] = [
			{
				section: "Branch Policy",
				label: "Delegation mode",
				value: mode,
				badge: hasModeOverride ? "branch" : "global",
				details: [
					hasModeOverride
						? `Branch override active (global default: ${cfg.mode}). Press R to reset.`
						: `Inheriting global default (${cfg.mode}). Press Enter to set a branch override.`,
				],
				action: { kind: "session-mode" },
				canReset: hasModeOverride,
			},
		];

		const strategies = cfg.strategies ?? {};
		const override = this.host.strategy?.();
		if (this.host.setStrategy && (Object.keys(strategies).length || override !== undefined)) {
			const name = override === undefined ? cfg.strategy : override;
			const item = name && Object.hasOwn(strategies, name) ? strategies[name] : undefined;
			const paused = item && mode !== "lead";
			rows.push({
				section: "Branch Policy",
				label: "Lead strategy",
				value: !name ? "off" : !item ? `${name} (unavailable)` : paused ? `${name} · paused (lead only)` : name,
				badge: override === undefined ? "global" : "branch",
				details: [
					...(item
						? [item.description]
						: name
							? ["Strategy unavailable. Choose another or reset to the default."]
							: []),
					...(paused ? ["Switch to lead mode to use this strategy."] : []),
					`Default: ${cfg.strategy ?? "off"}. Enter to choose${override === undefined ? "" : ", R to reset"}.`,
				],
				action: { kind: "session-strategy" },
				canReset: override !== undefined,
			});
		}

		const profileEntries: Array<{ profile?: string; label: string }> = [
			{ profile: undefined, label: "<default> (no profile)" },
			...Object.keys(cfg.profiles).map((name) => ({ profile: name, label: name })),
		];

		for (const item of profileEntries) {
			const branchOverride = this.host.getBranchOverride(item.profile);
			const profileSpec = item.profile ? cfg.profiles[item.profile] : undefined;
			const inheritedLabel = profileSpec?.preset
				? `@${profileSpec.preset} (${profileSpec.model ?? "—"} · ${profileSpec.thinking ?? "—"})`
				: profileSpec?.model
					? `${profileSpec.model} · ${profileSpec.thinking ?? parent?.thinking ?? "off"}`
					: formatChoice(parent);
			const value = branchOverride ? formatChoice(branchOverride) : inheritedLabel;
			const badge = branchOverride
				? "branch"
				: profileSpec?.preset
					? `@${profileSpec.preset}`
					: profileSpec?.model
						? "profile"
						: "parent";
			const details = [
				branchOverride
					? `Temporary branch override for fresh runs. Press R to clear back to ${inheritedLabel}.`
					: `Applies to new runs on this branch only. Press Enter to override model/thinking.`,
			];
			if (profileSpec?.description) details.push(profileSpec.description);
			rows.push({
				section: "Branch Model Overrides (new runs)",
				label: item.label,
				value,
				badge,
				details,
				action: { kind: "session-model", profile: item.profile },
				canReset: branchOverride !== undefined,
			});
		}
		return rows;
	}

	private buildGlobalRows(): ConfigRow[] {
		if (!this.snapshot) return [];
		const { raw, config } = this.snapshot;
		const wtBackend = config.worktree?.backend ?? "auto";
		const wtAutoJj = config.worktree?.autoInitJj !== false;
		const crossProvider = config.allowCrossProviderResume === true;

		const rows: ConfigRow[] = [
			{
				section: "General (saved to config.json & applied live)",
				label: "Default mode",
				value: config.mode,
				badge: raw.mode ? "file" : "default",
				details: ["Default delegation policy for new sessions (solo, auto, or lead)."],
				action: { kind: "global-mode" },
			},
			{
				section: "General (saved to config.json & applied live)",
				label: "Max concurrent",
				value: String(config.maxConcurrent),
				badge: raw.maxConcurrent !== undefined ? "file" : "default",
				details: ["Shared foreground/background worker slots (1–16). Press Enter or +/- to adjust live."],
				action: { kind: "global-concurrency" },
			},
			{
				section: "General (saved to config.json & applied live)",
				label: "Cross-provider resume",
				value: crossProvider ? "on" : "off",
				badge: raw.allowCrossProviderResume !== undefined ? "file" : "default",
				details: ["Allow resuming or forking child history across different model providers."],
				action: { kind: "global-cross-provider" },
			},
			{
				section: "General (saved to config.json & applied live)",
				label: "Worktree backend",
				value: wtBackend,
				badge: raw.worktree?.backend ? "file" : "default",
				details: ['Preferred VCS backend for workspace: "worktree" (auto, jj, or git).'],
				action: { kind: "global-worktree-backend" },
			},
			{
				section: "General (saved to config.json & applied live)",
				label: "Auto-init colocated jj",
				value: wtAutoJj ? "on" : "off",
				badge: raw.worktree?.autoInitJj !== undefined ? "file" : "default",
				details: ["When backend is jj and .jj/ is absent, auto-initialize colocated jj unless gated off."],
				action: { kind: "global-worktree-auto-jj" },
			},
		];

		for (const [name, profile] of Object.entries(config.profiles)) {
			const rawProfile = raw.profiles?.[name];
			const modelLabel = profile.preset
				? `@${profile.preset} (${profile.model ?? "—"} · ${profile.thinking ?? "—"})`
				: profile.model
					? `${profile.model}${profile.thinking ? ` · ${profile.thinking}` : ""}`
					: "inherit parent";
			const badge =
				profile.allowResume === false ? "no-resume" : profile.preset ? "preset" : profile.model ? "pinned" : "inherit";
			const toolsText = profile.tools?.allow ? profile.tools.allow.join(", ") || "(none)" : "all non-delegation tools";
			const profileExtras = [
				...(profile.codemodeOnly ? [profile.codemodeOnly === "lookup" ? "codemodeOnly: lookup" : "codemodeOnly"] : []),
				...(profile.skills !== undefined ? [`skills: ${profile.skills ? "enabled" : "disabled"}`] : []),
				...(profile.preflightChecks?.length ? [`Preflight: ${profile.preflightChecks.join("; ")}`] : []),
			];
			const details = [
				profile.description,
				`Tools: ${toolsText}`,
				`Resume: ${profile.allowResume === false ? "disabled" : "allowed"}${profile.exclusiveGroup ? ` · Group: ${profile.exclusiveGroup}` : ""}${rawProfile?.systemPromptFile ? ` · Prompt: ${rawProfile.systemPromptFile}` : ""}`,
				...(profileExtras.length ? [profileExtras.join(" · ")] : []),
			];
			rows.push({
				section: "Profiles",
				label: name,
				value: modelLabel,
				badge,
				details,
				action: { kind: "global-profile", profile: name },
				canReset: Boolean(rawProfile?.model || rawProfile?.thinking || rawProfile?.preset),
				canToggleResume: true,
				canDelete: true,
			});
		}

		rows.push({
			section: "Profiles",
			label: "+ New profile",
			value: "Create role with tool template & model",
			badge: "add",
			details: [
				"Wizard: name -> description -> tool template (read-only / read-shell / coder / unrestricted) -> model.",
			],
			action: { kind: "global-new-profile" },
		});

		for (const [alias, preset] of Object.entries(config.modelPresets ?? {})) {
			const users = Object.entries(config.profiles)
				.filter(([, p]) => p.preset === alias)
				.map(([k]) => k);
			rows.push({
				section: "Model Presets",
				label: `@${alias}`,
				value: `${preset.model} · ${preset.thinking}`,
				badge: users.length > 0 ? `${users.length} ref` : "unused",
				details: [
					`Used by profiles: ${users.length > 0 ? users.join(", ") : "(none)"}.`,
					"Press Enter to change model/thinking, or D to delete when unused.",
				],
				action: { kind: "global-preset", preset: alias },
				canDelete: true,
			});
		}

		rows.push({
			section: "Model Presets",
			label: "+ New preset",
			value: "Create reusable @alias model + thinking pair",
			badge: "add",
			details: ["Wizard: preset alias -> fuzzy model & thinking picker."],
			action: { kind: "global-new-preset" },
		});

		return rows;
	}

	private currentRows(): ConfigRow[] {
		return this.scope === "session" ? this.buildSessionRows() : this.buildGlobalRows();
	}

	private openRowAction(row: ConfigRow): void {
		const { action } = row;
		const cfg = this.snapshot?.config ?? this.host.getConfig();

		if (action.kind === "session-mode") {
			const current = this.host.mode();
			this.menu = {
				title: "Branch Delegation Mode",
				options: [
					{ value: "solo", label: "solo  — Work alone unless explicitly asked" },
					{ value: "auto", label: "auto  — Delegate for parallel/isolated benefit" },
					{ value: "lead", label: "lead  — Coordinate slices & independent reviews" },
				],
				selectedIndex: Math.max(0, HERALD_MODES.indexOf(current)),
				onConfirm: (val) => {
					this.host.setMode(val as HeraldMode);
					this.setNotice(`Branch mode set to ${val}.`, "success");
				},
			};
			return;
		}

		if (action.kind === "session-strategy") {
			const { strategy, strategies = {} } = this.host.getConfig();
			const current = this.host.strategy?.();
			const options = [
				{ value: "reset", label: `inherit · Use global default (${strategy ?? "off"})` },
				{ value: "off", label: "off · Disable on this branch" },
				...Object.entries(strategies).map(([value, spec]) => ({ value, label: `${value} · ${spec.description}` })),
			];
			if (current && !Object.hasOwn(strategies, current)) {
				options.push({ value: current, label: `${current} · unavailable` });
			}
			this.menu = {
				title: this.host.mode() === "lead" ? "Lead strategy" : "Lead strategy · paused until lead mode",
				options,
				selectedIndex: options.findIndex((o) => o.value === (current === undefined ? "reset" : (current ?? "off"))),
				onConfirm: (value) => {
					if (value !== "reset" && value !== "off" && !Object.hasOwn(this.host.getConfig().strategies ?? {}, value)) {
						this.setNotice("Strategy unavailable. Choose another or reset.", "warning");
						return;
					}
					this.host.setStrategy?.(value === "reset" ? undefined : value === "off" ? null : value);
					this.setNotice(value === "reset" ? "Using the default strategy." : `Branch strategy: ${value}.`, "success");
				},
			};
			return;
		}

		if (action.kind === "session-model") {
			const existing = this.host.getBranchOverride(action.profile);
			const profileSpec = action.profile ? cfg.profiles[action.profile] : undefined;
			const slash = profileSpec?.model?.indexOf("/") ?? -1;
			const initial = existing
				? { provider: existing.provider, model: existing.model, thinking: existing.thinking }
				: profileSpec?.preset
					? { preset: profileSpec.preset }
					: slash > 0 && profileSpec?.model
						? {
								provider: profileSpec.model.slice(0, slash),
								model: profileSpec.model.slice(slash + 1),
								thinking: profileSpec.thinking,
							}
						: undefined;
			this.picker = new HeraldModelPicker({
				title: `Branch override · ${action.profile ?? "<default>"}`,
				models: this.host.listCatalogModels(),
				presets: cfg.modelPresets,
				allowInherit: true,
				initial,
				onCancel: () => {
					this.picker = undefined;
				},
				onConfirm: (picked) => {
					this.picker = undefined;
					if (picked.kind === "inherit") {
						this.host.setBranchOverride(action.profile, null);
						this.setNotice(`Cleared branch override for ${action.profile ?? "<default>"}.`, "success");
						return;
					}
					if (picked.kind === "preset") {
						const idx = picked.model.indexOf("/");
						if (idx > 0) {
							this.host.setBranchOverride(action.profile, {
								provider: picked.model.slice(0, idx),
								model: picked.model.slice(idx + 1),
								thinking: picked.thinking,
							});
							this.setNotice(
								`Branch override for ${action.profile ?? "<default>"} set from @${picked.preset}.`,
								"success",
							);
						}
						return;
					}
					this.host.setBranchOverride(action.profile, {
						provider: picked.provider,
						model: picked.model,
						thinking: picked.thinking,
					});
					this.setNotice(`Branch override set: ${picked.provider}/${picked.model} · ${picked.thinking}.`, "success");
				},
			});
			return;
		}

		if (!this.snapshot) return;

		if (action.kind === "global-mode") {
			this.menu = {
				title: "Global Default Mode",
				options: [
					{ value: "solo", label: "solo  — Work alone unless explicitly asked" },
					{ value: "auto", label: "auto  — Delegate for parallel/isolated benefit" },
					{ value: "lead", label: "lead  — Coordinate slices & independent reviews" },
				],
				selectedIndex: Math.max(0, HERALD_MODES.indexOf(this.snapshot.config.mode)),
				onConfirm: (val) => {
					void this.applyMutation({ kind: "mode", mode: val as HeraldMode }, `Default mode saved: ${val}.`);
				},
			};
			return;
		}

		if (action.kind === "global-concurrency") {
			const options = Array.from({ length: 16 }, (_, i) => ({
				value: String(i + 1),
				label: `${i + 1} concurrent worker${i === 0 ? "" : "s"}`,
			}));
			this.menu = {
				title: "Max Concurrent Workers",
				options,
				selectedIndex: Math.max(0, Math.min(15, this.snapshot.config.maxConcurrent - 1)),
				onConfirm: (val) => {
					const maxConcurrent = Number.parseInt(val, 10);
					void this.applyMutation(
						{ kind: "maxConcurrent", maxConcurrent },
						`Max concurrent saved & applied: ${maxConcurrent}.`,
					);
				},
			};
			return;
		}

		if (action.kind === "global-cross-provider") {
			const next = !(this.snapshot.config.allowCrossProviderResume === true);
			void this.applyMutation(
				{ kind: "allowCrossProviderResume", enabled: next },
				`Cross-provider resume ${next ? "enabled" : "disabled"}.`,
			);
			return;
		}

		if (action.kind === "global-worktree-backend") {
			const current = this.snapshot.config.worktree?.backend ?? "auto";
			this.menu = {
				title: "Worktree Backend",
				options: [
					{ value: "auto", label: "auto — Use jj when .jj/ exists, else git" },
					{ value: "jj", label: "jj   — Prefer Jujutsu workspaces" },
					{ value: "git", label: "git  — Always use Git worktrees" },
				],
				selectedIndex: Math.max(0, WORKTREE_BACKENDS.indexOf(current)),
				onConfirm: (val) => {
					void this.applyMutation(
						{ kind: "worktreeBackend", backend: val as WorktreeBackend },
						`Worktree backend saved: ${val}.`,
					);
				},
			};
			return;
		}

		if (action.kind === "global-worktree-auto-jj") {
			const next = this.snapshot.config.worktree?.autoInitJj === false;
			void this.applyMutation(
				{ kind: "worktreeAutoInitJj", enabled: next },
				`Auto-init colocated jj ${next ? "enabled" : "disabled"}.`,
			);
			return;
		}

		if (action.kind === "global-profile") {
			const profile = this.snapshot.config.profiles[action.profile];
			const slash = profile?.model?.indexOf("/") ?? -1;
			const initial = profile?.preset
				? { preset: profile.preset }
				: slash > 0 && profile?.model
					? {
							provider: profile.model.slice(0, slash),
							model: profile.model.slice(slash + 1),
							thinking: profile.thinking,
						}
					: undefined;
			this.picker = new HeraldModelPicker({
				title: `Profile model · ${action.profile}`,
				models: this.host.listCatalogModels(),
				presets: this.snapshot.config.modelPresets,
				allowInherit: true,
				initial,
				onCancel: () => {
					this.picker = undefined;
				},
				onConfirm: (picked) => {
					this.picker = undefined;
					const choice: ProfileModelPatch =
						picked.kind === "inherit"
							? {}
							: picked.kind === "preset"
								? { preset: picked.preset }
								: { model: `${picked.provider}/${picked.model}`, thinking: picked.thinking };
					void this.applyMutation(
						{ kind: "profileChoice", profile: action.profile, choice },
						`Profile ${action.profile} updated & applied live.`,
					);
				},
			});
			return;
		}

		if (action.kind === "global-new-profile") {
			this.wizard = { kind: "new-profile", step: "name", name: "", description: "", templateIndex: 0 };
			return;
		}

		if (action.kind === "global-preset") {
			const preset = this.snapshot.config.modelPresets?.[action.preset];
			const slash = preset?.model.indexOf("/") ?? -1;
			const initial =
				slash > 0 && preset
					? { provider: preset.model.slice(0, slash), model: preset.model.slice(slash + 1), thinking: preset.thinking }
					: undefined;
			this.picker = new HeraldModelPicker({
				title: `Preset · @${action.preset}`,
				models: this.host.listCatalogModels(),
				allowInherit: false,
				initial,
				onCancel: () => {
					this.picker = undefined;
				},
				onConfirm: (picked) => {
					this.picker = undefined;
					if (picked.kind !== "model") return;
					void this.applyMutation(
						{
							kind: "upsertPreset",
							preset: action.preset,
							model: `${picked.provider}/${picked.model}`,
							thinking: picked.thinking,
						},
						`Preset @${action.preset} updated & applied live.`,
					);
				},
			});
			return;
		}

		if (action.kind === "global-new-preset") {
			this.wizard = { kind: "new-preset", alias: "" };
		}
	}

	private handleResetRow(row: ConfigRow): void {
		if (!row.canReset) return;
		if (row.action.kind === "session-mode") {
			this.host.resetMode();
			this.setNotice(`Branch mode reset to global default (${this.host.mode()}).`, "success");
			return;
		}
		if (row.action.kind === "session-strategy") {
			this.host.setStrategy?.(undefined);
			this.setNotice("Using the default strategy.", "success");
			return;
		}
		if (row.action.kind === "session-model") {
			this.host.setBranchOverride(row.action.profile, null);
			this.setNotice(`Cleared branch override for ${row.action.profile ?? "<default>"}.`, "success");
			return;
		}
		if (row.action.kind === "global-profile") {
			void this.applyMutation(
				{ kind: "profileChoice", profile: row.action.profile, choice: {} },
				`Profile ${row.action.profile} reset to inherit parent.`,
			);
		}
	}

	private handleDeleteRow(row: ConfigRow): void {
		if (!row.canDelete || !this.snapshot) return;
		if (row.action.kind === "global-profile") {
			const name = row.action.profile;
			this.confirm = {
				message: `Delete profile "${name}" from config.json?`,
				onConfirm: () => {
					void this.applyMutation({ kind: "deleteProfile", profile: name }, `Deleted profile "${name}".`);
				},
			};
		} else if (row.action.kind === "global-preset") {
			const alias = row.action.preset;
			this.confirm = {
				message: `Delete preset "@${alias}" from config.json?`,
				onConfirm: () => {
					void this.applyMutation({ kind: "deletePreset", preset: alias }, `Deleted preset "@${alias}".`);
				},
			};
		}
	}

	private handleWizardInput(data: string): void {
		const wiz = this.wizard;
		if (!wiz || isKeyRelease(data)) return;
		if (matchesKey(data, "escape")) {
			this.wizard = undefined;
			this.tui.requestRender();
			return;
		}

		if (wiz.kind === "new-preset") {
			if (matchesKey(data, "enter")) {
				const alias = wiz.alias.trim();
				if (!PRESET_NAME_RE.test(alias)) {
					this.setNotice("Alias must start with a-z and use only a-z, 0-9, _, - (max 64 chars).", "warning");
					this.tui.requestRender();
					return;
				}
				this.wizard = undefined;
				this.picker = new HeraldModelPicker({
					title: `New preset · @${alias}`,
					models: this.host.listCatalogModels(),
					allowInherit: false,
					onCancel: () => {
						this.picker = undefined;
					},
					onConfirm: (picked) => {
						this.picker = undefined;
						if (picked.kind !== "model") return;
						void this.applyMutation(
							{
								kind: "upsertPreset",
								preset: alias,
								model: `${picked.provider}/${picked.model}`,
								thinking: picked.thinking,
							},
							`Created preset @${alias} & applied live.`,
						);
					},
				});
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "backspace")) {
				wiz.alias = wiz.alias.slice(0, -1);
			} else {
				const chunk = sanitizeDraftInput(data);
				if (chunk) wiz.alias += chunk;
			}
			this.tui.requestRender();
			return;
		}

		// new-profile wizard
		if (wiz.step === "name") {
			if (matchesKey(data, "enter")) {
				const name = wiz.name.trim();
				if (!PROFILE_NAME_RE.test(name)) {
					this.setNotice("Profile name must match ^[a-z][a-z0-9_-]*$ (lowercase kebab/snake).", "warning");
					this.tui.requestRender();
					return;
				}
				this.notice = "";
				wiz.name = name;
				wiz.step = "description";
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "backspace")) wiz.name = wiz.name.slice(0, -1);
			else {
				const chunk = sanitizeDraftInput(data);
				if (chunk) wiz.name += chunk;
			}
			this.tui.requestRender();
			return;
		}

		if (wiz.step === "description") {
			if (matchesKey(data, "enter")) {
				const desc = wiz.description.trim();
				if (!desc) {
					this.setNotice("Description must not be empty.", "warning");
					this.tui.requestRender();
					return;
				}
				this.notice = "";
				wiz.description = desc;
				wiz.step = "template";
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "backspace")) wiz.description = wiz.description.slice(0, -1);
			else {
				const chunk = sanitizeDraftInput(data);
				if (chunk) wiz.description += chunk;
			}
			this.tui.requestRender();
			return;
		}

		// template selection step
		if (matchesKey(data, "up")) {
			wiz.templateIndex = (wiz.templateIndex - 1 + PROFILE_TOOL_TEMPLATES.length) % PROFILE_TOOL_TEMPLATES.length;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "down")) {
			wiz.templateIndex = (wiz.templateIndex + 1) % PROFILE_TOOL_TEMPLATES.length;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "enter")) {
			const template = PROFILE_TOOL_TEMPLATES[wiz.templateIndex] ?? "read-only";
			const allowTools = buildProfileTemplateAllowlist(template, this.host.installedTools());
			const profileName = wiz.name;
			const description = wiz.description;
			this.wizard = undefined;
			this.picker = new HeraldModelPicker({
				title: `Model for new profile · ${profileName}`,
				models: this.host.listCatalogModels(),
				presets: this.snapshot?.config.modelPresets,
				allowInherit: true,
				onCancel: () => {
					this.picker = undefined;
				},
				onConfirm: (picked) => {
					this.picker = undefined;
					const choice: ProfileModelPatch | undefined =
						picked.kind === "inherit"
							? undefined
							: picked.kind === "preset"
								? { preset: picked.preset }
								: { model: `${picked.provider}/${picked.model}`, thinking: picked.thinking };
					void this.applyMutation(
						{
							kind: "upsertProfile",
							profile: profileName,
							description,
							allowTools,
							choice,
						},
						`Created profile "${profileName}" & applied live.`,
					);
				},
			});
			this.tui.requestRender();
		}
	}

	handleInput(data: string): void {
		if (this.disposed || isKeyRelease(data)) return;

		if (this.picker) {
			this.picker.handleInput(data);
			this.tui.requestRender();
			return;
		}
		if (this.wizard) {
			this.handleWizardInput(data);
			return;
		}
		if (this.confirm) {
			const active = this.confirm;
			if (matchesKey(data, "escape") || data === "n" || data === "N") {
				this.confirm = undefined;
			} else if (matchesKey(data, "enter") || data === "y" || data === "Y") {
				this.confirm = undefined;
				active.onConfirm();
			}
			this.tui.requestRender();
			return;
		}
		if (this.menu) {
			const active = this.menu;
			if (matchesKey(data, "escape")) {
				this.menu = undefined;
			} else if (matchesKey(data, "up") || data === "k") {
				active.selectedIndex = (active.selectedIndex - 1 + active.options.length) % active.options.length;
			} else if (matchesKey(data, "down") || data === "j") {
				active.selectedIndex = (active.selectedIndex + 1) % active.options.length;
			} else if (matchesKey(data, "enter")) {
				const chosen = active.options[active.selectedIndex];
				this.menu = undefined;
				if (chosen) active.onConfirm(chosen.value);
			}
			this.tui.requestRender();
			return;
		}

		if (matchesKey(data, "escape") || data === "q") {
			this.onExit();
			return;
		}
		if (this.loading || this.saving) return;

		if (matchesKey(data, "tab") || matchesKey(data, "left") || matchesKey(data, "right")) {
			this.switchScope(this.scope === "session" ? "global" : "session");
			return;
		}
		if (this.scope === "global" && data === "r") {
			void this.reloadDisk(true);
			return;
		}

		const rows = this.currentRows();
		if (rows.length === 0) return;
		const curIdx = Math.max(0, Math.min(this.selected[this.scope], rows.length - 1));
		this.selected[this.scope] = curIdx;
		const row = rows[curIdx];
		if (!row) return;

		if (matchesKey(data, "up") || data === "k") {
			this.selected[this.scope] = Math.max(0, curIdx - 1);
			this.notice = "";
		} else if (matchesKey(data, "down") || data === "j") {
			this.selected[this.scope] = Math.min(rows.length - 1, curIdx + 1);
			this.notice = "";
		} else if (matchesKey(data, "enter")) {
			this.notice = "";
			this.openRowAction(row);
		} else if (data === "R" || matchesKey(data, "backspace")) {
			this.handleResetRow(row);
		} else if (data === "D") {
			this.handleDeleteRow(row);
		} else if (data === "a" && row.canToggleResume && row.action.kind === "global-profile" && this.snapshot) {
			const currentAllow = this.snapshot.config.profiles[row.action.profile]?.allowResume !== false;
			void this.applyMutation(
				{ kind: "profileAllowResume", profile: row.action.profile, allowResume: !currentAllow },
				`Profile ${row.action.profile} allowResume=${!currentAllow}.`,
			);
		} else if ((data === "+" || data === "-") && row.action.kind === "global-concurrency" && this.snapshot) {
			const delta = data === "+" ? 1 : -1;
			const nextVal = Math.max(1, Math.min(16, this.snapshot.config.maxConcurrent + delta));
			if (nextVal !== this.snapshot.config.maxConcurrent) {
				void this.applyMutation({ kind: "maxConcurrent", maxConcurrent: nextVal }, `Max concurrent saved: ${nextVal}.`);
			}
		}

		this.tui.requestRender();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.picker || this.menu || this.wizard || this.confirm) return { handled: true, focus: true };
		if (event.type === "wheel") {
			const delta = event.wheelDelta ?? 0;
			if (delta !== 0) {
				const rows = this.currentRows();
				if (rows.length > 0) {
					this.selected[this.scope] = Math.max(
						0,
						Math.min(rows.length - 1, this.selected[this.scope] + Math.sign(delta)),
					);
					this.tui.requestRender();
				}
			}
			return { handled: true, focus: true };
		}
		if (event.type === "press" && event.button === "left") return { handled: true, focus: true };
		if (event.type === "click" && event.button === "left") {
			if (event.y === this.headerY) {
				const hit = this.tabHits.find((item) => event.x >= item.startX && event.x < item.endX);
				if (hit) {
					this.switchScope(hit.value);
					return { handled: true, focus: true };
				}
			}
			if (event.y >= this.listStartY) {
				const idx = this.listRowTargets[event.y - this.listStartY];
				if (idx !== undefined) {
					const rows = this.currentRows();
					if (idx === this.selected[this.scope] && rows[idx]) {
						this.openRowAction(rows[idx]);
					} else {
						this.selected[this.scope] = idx;
					}
					this.tui.requestRender();
					return { handled: true, focus: true };
				}
			}
			if (event.y === this.footerY) {
				const hit = this.footerHits.find((item) => event.x >= item.startX && event.x < item.endX);
				if (hit) {
					hit.value();
					this.tui.requestRender();
					return { handled: true, focus: true };
				}
			}
			return { handled: true, focus: true };
		}
		return undefined;
	}

	render(width: number): string[] {
		const { contentWidth, borderLine, frameRow } = createBoxFrame(this.theme, width);
		const maxRows = Math.max(12, Math.floor((this.tui.terminal.rows || 28) * 0.78));

		this.tabHits = [];
		this.footerHits = [];
		this.listRowTargets = [];

		if (this.picker) {
			const { header, lines, footer } = this.picker.renderBody(this.theme, contentWidth, Math.max(6, maxRows - 6));
			return [
				borderLine("╭", "╮"),
				frameRow(header),
				borderLine("├", "┤"),
				...lines.map(frameRow),
				borderLine("├", "┤"),
				frameRow(footer),
				borderLine("╰", "╯"),
			];
		}

		if (this.menu) {
			const out = [
				borderLine("╭", "╮"),
				frameRow(this.theme.bold(sanitizeInline(this.menu.title))),
				borderLine("├", "┤"),
			];
			const cap = Math.max(4, maxRows - 6);
			const start = Math.max(
				0,
				Math.min(this.menu.options.length - cap, this.menu.selectedIndex - Math.floor(cap / 2)),
			);
			for (let i = start; i < Math.min(this.menu.options.length, start + cap); i++) {
				const opt = this.menu.options[i];
				if (!opt) continue;
				const isSel = i === this.menu.selectedIndex;
				const pointer = isSel ? this.theme.fg("accent", "› ") : "  ";
				out.push(frameRow(`${pointer}${isSel ? this.theme.bold(opt.label) : opt.label}`));
			}
			out.push(borderLine("├", "┤"));
			out.push(frameRow(this.theme.fg("dim", "↑↓ Select · Enter Confirm · Esc Cancel")));
			out.push(borderLine("╰", "╯"));
			return out;
		}

		if (this.wizard) {
			return this.renderWizard(borderLine, frameRow, contentWidth);
		}

		if (this.confirm) {
			return [
				borderLine("╭", "╮"),
				frameRow(this.theme.bold("Confirm Delete")),
				borderLine("├", "┤"),
				frameRow(this.theme.fg("warning", sanitizeInline(this.confirm.message))),
				borderLine("├", "┤"),
				frameRow(this.theme.fg("dim", "y/Enter Confirm · n/Esc Cancel")),
				borderLine("╰", "╯"),
			];
		}

		const out: string[] = [borderLine("╭", "╮")];
		const titlePart = `${this.theme.bold("Herald Settings")}  `;
		const sessionLabel = this.scope === "session" ? "[Session]" : "Session";
		const globalLabel = this.scope === "global" ? "[Global]" : "Global";
		const sessionStyled =
			this.scope === "session"
				? this.theme.fg("accent", this.theme.bold(sessionLabel))
				: this.theme.fg("muted", sessionLabel);
		const globalStyled =
			this.scope === "global"
				? this.theme.fg("accent", this.theme.bold(globalLabel))
				: this.theme.fg("muted", globalLabel);

		this.headerY = out.length;
		const tabs = layoutClickableSegments<HeraldConfigScope>(
			[
				{ label: sessionLabel, styled: sessionStyled, value: "session" },
				{ label: globalLabel, styled: globalStyled, value: "global" },
			],
			contentWidth,
			{ separator: "  ", startX: 2 + visibleWidth(titlePart) },
		);
		this.tabHits = tabs.hits;

		const headerLeft = `${titlePart}${tabs.text}`;
		const headerRight = this.theme.fg("dim", "Tab switch");
		out.push(frameRow(alignRight(headerLeft, headerRight, contentWidth, 2, 1)));

		if (this.scope === "global") {
			const pathText = shortenHome(this.snapshot?.path ?? this.host.configPath());
			const statusText = this.loading
				? "loading…"
				: this.saving
					? "saving…"
					: this.snapshot
						? this.snapshot.exists
							? "live & synced"
							: "new file on first edit"
						: "read error";
			out.push(frameRow(this.theme.fg("dim", `${pathText} · ${statusText}`)));
		} else {
			out.push(frameRow(this.theme.fg("dim", "Branch-scoped overrides (no disk edits)")));
		}

		out.push(borderLine("├", "┤"));

		const rows = this.currentRows();
		const selectedIdx = rows.length > 0 ? Math.max(0, Math.min(this.selected[this.scope], rows.length - 1)) : -1;
		if (selectedIdx >= 0) this.selected[this.scope] = selectedIdx;
		const focus = selectedIdx >= 0 ? rows[selectedIdx] : undefined;

		this.listStartY = out.length;
		if (this.loading) {
			out.push(frameRow(this.theme.fg("dim", "Loading configuration…")));
		} else if (rows.length === 0) {
			out.push(frameRow(this.theme.fg("warning", this.notice || "No configuration entries available.")));
		} else {
			const flat: Array<{ kind: "section"; text: string } | { kind: "row"; row: ConfigRow; index: number }> = [];
			let lastSection = "";
			for (let i = 0; i < rows.length; i++) {
				const r = rows[i];
				if (!r) continue;
				if (r.section !== lastSection) {
					lastSection = r.section;
					flat.push({ kind: "section", text: r.section });
				}
				flat.push({ kind: "row", row: r, index: i });
			}

			const listCap = Math.max(5, maxRows - 11);
			const focusFlatIdx = flat.findIndex((item) => item.kind === "row" && item.index === selectedIdx);
			const start = Math.max(0, Math.min(flat.length - listCap, focusFlatIdx - Math.floor(listCap / 2)));
			const colW = Math.min(24, Math.max(14, Math.floor(contentWidth * 0.34)));

			for (const entry of flat.slice(start, start + listCap)) {
				if (entry.kind === "section") {
					out.push(frameRow(this.theme.fg("accent", `── ${entry.text}`)));
					this.listRowTargets.push(undefined);
					continue;
				}
				const isSel = entry.index === selectedIdx;
				const pointer = isSel ? this.theme.fg("accent", "› ") : "  ";
				const labelPart = truncateToWidth(entry.row.label, colW, "…", true);
				const labelStyled = isSel ? this.theme.bold(labelPart) : labelPart;
				const pad = " ".repeat(Math.max(1, colW - visibleWidth(labelPart) + 2));
				const left = `${pointer}${labelStyled}${pad}${this.theme.fg(isSel ? "text" : "muted", sanitizeInline(entry.row.value))}`;
				const right = entry.row.badge ? this.theme.fg("dim", entry.row.badge) : "";
				out.push(frameRow(alignRight(left, right, contentWidth, 2, 1)));
				this.listRowTargets.push(entry.index);
			}
		}

		out.push(borderLine("├", "┤"));
		if (focus) {
			const detailLines = focus.details
				.flatMap((line) => wrapTextWithAnsi(this.theme.fg("muted", sanitizeInline(line)), contentWidth))
				.slice(0, 3);
			for (const dl of detailLines) out.push(frameRow(dl));
		}
		if (this.notice) {
			out.push(frameRow(this.theme.fg(this.noticeColor, sanitizeInline(this.notice))));
		}

		out.push(borderLine("├", "┤"));
		this.footerY = out.length;
		const segments: Array<ClickableSegment<() => void>> = [
			{ label: "↑↓ Select" },
			{ label: "Enter Edit", value: focus ? () => this.openRowAction(focus) : undefined },
			{ label: "Tab Scope", value: () => this.switchScope(this.scope === "session" ? "global" : "session") },
		];
		if (focus?.canToggleResume && focus.action.kind === "global-profile") {
			const targetProfile = focus.action.profile;
			segments.push({
				label: "a Resume",
				value: () => {
					if (!this.snapshot) return;
					const cur = this.snapshot.config.profiles[targetProfile]?.allowResume !== false;
					void this.applyMutation(
						{ kind: "profileAllowResume", profile: targetProfile, allowResume: !cur },
						`Profile ${targetProfile} allowResume=${!cur}.`,
					);
				},
			});
		}
		if (focus?.canReset) {
			segments.push({ label: "R Reset", value: () => this.handleResetRow(focus) });
		}
		if (focus?.canDelete) {
			segments.push({ label: "D Delete", value: () => this.handleDeleteRow(focus) });
		}
		if (this.scope === "global") {
			segments.push({ label: "r Reload", value: () => void this.reloadDisk(true) });
		}
		segments.push({ label: "Esc Back", value: () => this.onExit() });

		const footer = layoutClickableSegments(segments, contentWidth, {
			styleText: (joined) => this.theme.fg("dim", joined),
		});
		this.footerHits = footer.hits;
		out.push(frameRow(footer.text));
		out.push(borderLine("╰", "╯"));
		return out;
	}

	private renderWizard(
		borderLine: (left: string, right: string) => string,
		frameRow: (content: string) => string,
		contentWidth: number,
	): string[] {
		const wiz = this.wizard;
		if (!wiz) return [];
		const out = [borderLine("╭", "╮")];
		if (wiz.kind === "new-preset") {
			out.push(frameRow(this.theme.bold("New Model Preset (1/2)")));
			out.push(borderLine("├", "┤"));
			out.push(frameRow(this.theme.fg("muted", "Enter preset alias (lowercase letters, digits, _, -):")));
			out.push(frameRow(`${this.theme.fg("accent", "@")}${sanitizeInline(wiz.alias)}█`));
			if (this.notice) out.push(frameRow(this.theme.fg(this.noticeColor, sanitizeInline(this.notice))));
			out.push(borderLine("├", "┤"));
			out.push(frameRow(this.theme.fg("dim", "Enter Next (pick model) · Esc Cancel")));
			out.push(borderLine("╰", "╯"));
			return out;
		}

		const stepNum = wiz.step === "name" ? "1/4" : wiz.step === "description" ? "2/4" : "3/4";
		out.push(frameRow(this.theme.bold(`New Profile (${stepNum})`)));
		out.push(borderLine("├", "┤"));
		if (wiz.step === "name") {
			out.push(frameRow(this.theme.fg("muted", "Profile name (e.g. reviewer, backend, scout):")));
			out.push(frameRow(`${this.theme.fg("accent", "> ")}${sanitizeInline(wiz.name)}█`));
		} else if (wiz.step === "description") {
			out.push(frameRow(this.theme.fg("muted", `Description for "${wiz.name}" (shown to parent model):`)));
			out.push(frameRow(`${this.theme.fg("accent", "> ")}${sanitizeInline(wiz.description)}█`));
		} else {
			out.push(frameRow(this.theme.fg("muted", `Tool template for "${wiz.name}":`)));
			for (let i = 0; i < PROFILE_TOOL_TEMPLATES.length; i++) {
				const tpl = PROFILE_TOOL_TEMPLATES[i];
				if (!tpl) continue;
				const isSel = i === wiz.templateIndex;
				const pointer = isSel ? this.theme.fg("accent", "› ") : "  ";
				const label = templateLabel(tpl);
				out.push(frameRow(`${pointer}${isSel ? this.theme.bold(label) : label}`));
			}
		}
		if (this.notice) {
			out.push(frameRow(truncateToWidth(this.theme.fg(this.noticeColor, sanitizeInline(this.notice)), contentWidth)));
		}
		out.push(borderLine("├", "┤"));
		out.push(
			frameRow(
				this.theme.fg(
					"dim",
					wiz.step === "template" ? "↑↓ Select · Enter Pick model · Esc Cancel" : "Enter Next · Esc Cancel",
				),
			),
		);
		out.push(borderLine("╰", "╯"));
		return out;
	}
}

export {
	buildHeraldCompletions,
	type CompletionJobInfo,
	formatHeraldCommandHelp,
	HERALD_SUBCOMMANDS,
	type HeraldCompletionContext,
	type HeraldSubcommandMeta,
} from "./command-spec.ts";
