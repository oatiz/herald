import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { HeraldConfig, HeraldMode, LeadStrategy } from "./config.ts";
import { isPlainRecord } from "./io.ts";
import { displayText } from "./types.ts";

export type WorkStrategy = { name: string; prefer?: LeadStrategy["prefer"] };
const ENTRY = "herald:strategy-v1";
const USAGE = "/herald strategy [<name>|show <name>|off|reset]";

function guidance(name: string, { prompt, prefer }: LeadStrategy) {
	return [
		`Lead strategy: ${name}. Guidance only. Follow the user's delegation limits and require separate approvals.`,
		prompt,
		...(prefer ? [`Work suggestions: ${JSON.stringify(prefer)}. These do not start operations.`] : []),
	].join("\n");
}

export function branchStrategy(
	pi: ExtensionAPI,
	mode: () => HeraldMode,
	config: () => Pick<HeraldConfig, "strategies" | "strategy">,
) {
	let parentId: string | undefined;
	// undefined inherits the current default. null is an explicit opt-out, including after reload.
	let override: string | null | undefined;
	const selected = () => (override === undefined ? config().strategy : override);
	const lookup = (name: string) => {
		const items = config().strategies;
		return items && Object.hasOwn(items, name) ? items[name] : undefined;
	};
	const active = () => {
		const name = selected();
		if (mode() !== "lead" || !name) return;
		const definition = lookup(name);
		if (definition) return { name, definition };
	};
	const status = () => {
		const name = selected();
		const source = override === undefined ? "default" : "branch";
		const state = !name
			? "off"
			: !lookup(name)
				? `${name} unavailable`
				: mode() !== "lead"
					? `${name} paused (lead only)`
					: name;
		return `Lead strategy: ${state} · ${source}.`;
	};
	const setStrategy = (value: string | null | undefined) => {
		if (typeof value === "string" && !lookup(value))
			throw new Error("Unknown Lead strategy. Use /herald strategy to list names.");
		if (value === override) return;
		pi.appendEntry(ENTRY, { parentId, selection: value === undefined ? "reset" : (value ?? "off") });
		override = value;
	};
	return {
		strategy: () => override,
		setStrategy,
		restore(branch: SessionEntry[], id: string | undefined) {
			parentId = id;
			override = undefined;
			for (const entry of branch) {
				if (
					entry.type !== "custom" ||
					entry.customType !== ENTRY ||
					!isPlainRecord(entry.data) ||
					entry.data.parentId !== id
				)
					continue;
				const name = entry.data.selection;
				if (typeof name !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(name)) continue;
				override = name === "reset" ? undefined : name === "off" ? null : name;
			}
		},
		prompt() {
			const choice = active();
			return choice && guidance(choice.name, choice.definition);
		},
		workStrategy(): WorkStrategy | undefined {
			const choice = active();
			if (choice) return { name: choice.name, prefer: choice.definition.prefer };
		},
		handleStrategy(args: string, ctx: ExtensionContext) {
			const input = args.trim();
			if (!input) {
				const list = Object.entries(config().strategies ?? {}).map(([name, item]) => `${name} · ${item.description}`);
				if (!list.length) list.push("No strategies configured. Add strategies to herald/config.json.");
				ctx.ui.notify([status(), ...list, USAGE].join("\n"), "info");
				return;
			}
			const [verb, name, extra] = input.split(/\s+/);
			if (verb === "show" && name && !extra) {
				const item = lookup(name);
				if (item) {
					ctx.ui.notify(displayText(guidance(name, item)), "info");
					return;
				}
			}
			if (name || verb === "show" || (!lookup(verb) && verb !== "off" && verb !== "reset")) {
				ctx.ui.notify(`Unknown strategy or arguments. ${USAGE}`, "warning");
				return;
			}
			setStrategy(verb === "off" ? null : verb === "reset" ? undefined : verb);
			ctx.ui.notify(status(), "info");
		},
	};
}
