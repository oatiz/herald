import { admitted, type BatchEntry, type RunDetails, sanitizeInline, type TaskActivityStep } from "./types.ts";

export interface WatchLimits {
	idleMinutes?: number;
	repeat?: number;
	agentUsd?: number;
	workUsd?: number;
	sessionUsd?: number;
}

interface Budget {
	label: string;
	limit: number;
	known?: number;
	partial: boolean;
}

function budgetAlerts(entries: readonly BatchEntry[], limits: WatchLimits): Map<string, string> {
	const budgets = new Map<string, Budget>();
	function add(key: string, label: string, limit: number | undefined, usd: number | null | undefined) {
		if (limit === undefined) return;
		const budget: Budget = budgets.get(key) ?? { label, limit, partial: false };
		if (usd == null) budget.partial = true;
		else budget.known = (budget.known ?? 0) + usd;
		budgets.set(key, budget);
	}

	for (const entry of entries) {
		if (!admitted(entry) || entry.status === "queued") continue;
		const usd = entry.details?.usage?.estimatedCostUsd;
		add(`agent:${entry.agentId}`, `Agent ${entry.name ?? entry.agentId}`, limits.agentUsd, usd);
		if (entry.workId) add(`work:${entry.workId}`, `Work ${entry.workId}`, limits.workUsd, usd);
		add("session", "Session", limits.sessionUsd, usd);
	}

	const alerts = new Map<string, string>();
	for (const [key, { label, limit, known, partial }] of budgets) {
		if (known === undefined || known < limit) continue;
		const cost = `${partial ? "at least " : ""}$${Number(known.toPrecision(12))}`;
		alerts.set(key, `${sanitizeInline(label)} reached its $${limit} budget. Estimated cost: ${cost}.`);
	}
	return alerts;
}

interface Progress {
	at: number;
	turns: number;
	toolCalls: number;
	output: number;
}

function progress(details: RunDetails, now: number, sample: Progress | "paused" | undefined): Progress {
	const previous = sample === "paused" ? undefined : sample;
	const turns = details.metrics?.turns ?? previous?.turns ?? 0;
	const toolCalls = details.metrics?.toolCalls ?? previous?.toolCalls ?? 0;
	const output = details.usage?.output ?? previous?.output ?? 0;
	let at = previous?.at ?? details.startedAt;
	for (const step of details.recentSteps ?? []) {
		at = Math.max(at ?? 0, step.startedAt + (step.durationMs ?? 0));
	}
	if (
		sample === "paused" ||
		(previous && (turns > previous.turns || toolCalls > previous.toolCalls || output > previous.output))
	) {
		at = now;
	}
	return { at: at ?? now, turns, toolCalls, output };
}

function repetition(steps: readonly TaskActivityStep[], limit: number) {
	const last = steps.findLast((step) => step.status !== "running");
	if (!last?.target || (last.status !== "error" && last.tool !== "read")) return;
	let count = 0;
	for (let i = steps.length - 1; i >= 0; i--) {
		const step = steps[i];
		if (step.tool !== last.tool || step.target !== last.target) break;
		if (step.status === "running") continue;
		if (step.status !== last.status) break;
		count++;
	}
	if (count >= limit) return { ...last, count };
}

export class WorkWatch {
	private active = new Set<string>();
	private samples = new Map<string, Progress | "paused">();

	inspect(entries: readonly BatchEntry[], now: number, limits: WatchLimits): string[] {
		return [...this.scan(entries, now, limits).alerts.values()];
	}

	update(entries: readonly BatchEntry[], now: number, limits: WatchLimits): string[] {
		const { alerts, samples } = this.scan(entries, now, limits);
		const fresh = [...alerts].filter(([key]) => !this.active.has(key));
		this.active = new Set(alerts.keys());
		this.samples = samples;
		return fresh.map(([, message]) => message);
	}

	private scan(entries: readonly BatchEntry[], now: number, limits: WatchLimits) {
		const alerts = budgetAlerts(entries, limits);
		const samples = new Map<string, Progress | "paused">();
		for (const entry of entries) {
			if (!admitted(entry) || !entry.details || entry.details.finishedAt !== undefined) continue;
			const { runId, details, status } = entry;
			if (status === "blocked" || (status === "running" && details.prompt)) {
				samples.set(runId, "paused");
				continue;
			}
			if (status !== "running") continue;
			const label = `Agent ${sanitizeInline(entry.name ?? entry.agentId)}`;
			if (limits.idleMinutes !== undefined) {
				const sample = progress(details, now, this.samples.get(runId));
				samples.set(runId, sample);
				if (now - sample.at >= limits.idleMinutes * 60_000) {
					alerts.set(`idle:${runId}`, `${label} made no progress for at least ${limits.idleMinutes} min.`);
				}
			}
			if (limits.repeat !== undefined) {
				const repeat = repetition(details.recentSteps ?? [], limits.repeat);
				if (!repeat) continue;
				const key = JSON.stringify([runId, repeat.status, repeat.tool, repeat.target]);
				const action = repeat.status === "error" ? `${sanitizeInline(repeat.tool)} failed` : "read";
				alerts.set(key, `${label}: ${action} ${repeat.count} times on the same target.`);
			}
		}
		return { alerts, samples };
	}
}
