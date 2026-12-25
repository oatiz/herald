import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DetachedJournal, formatDetachedRecord } from "./detached.ts";
import { isRegularFileWithinSize, readJson } from "./io.ts";
import type { HeraldManager } from "./manager.ts";
import { validBatchEntry } from "./protocol.ts";
import { readAgent } from "./storage.ts";
import { type BatchEntry, entryOutcome, isTerminal, sanitizeInline, uuid } from "./types.ts";

async function verifiedFile(file: string, limit: number) {
	return (await isRegularFileWithinSize(file, limit)) && (await realpath(file).catch(() => undefined)) === file;
}

async function record<T>(file: string, limit = 4096) {
	return (await verifiedFile(file, limit)) ? readJson<T>(file) : undefined;
}

async function exitEvidence(dir: string) {
	const code = await record<number>(join(dir, "exit-code"));
	if (code !== undefined && Number.isSafeInteger(code) && code >= 0) return true;
	if (code !== -1) return false;
	const proof = await record<string>(join(dir, "exit-proof.json"));
	return proof === "finished" || proof === "not-launched";
}

function reason(entry: BatchEntry) {
	if (entry.handoff && !["applied", "discarded"].includes(entry.details?.worktree?.state ?? ""))
		return "detached handoff";
	if (entry.status === "blocked") return "live prompt";
	if (!isTerminal(entry.status)) return `last recorded ${entry.status}`;
	if (entry.details?.handback?.attention) return "needs a decision";
	if (entry.details?.worktree?.state === "ready") return "unapplied patch";
	const snapId = entry.snapId ?? entry.details?.snapId;
	if (snapId && !["applied", "discarded", "empty"].includes(entry.details?.worktree?.state ?? ""))
		return `unapplied snap ${snapId}`;
	if (entry.status !== "completed") return entry.status;
	if (entryOutcome(entry) !== "done") return "incomplete";
}

export async function recoveryReport(root: string, ctx: ExtensionContext, manager: HeraldManager): Promise<string> {
	const rows: string[] = manager.writeInventory();
	const current = ctx.sessionManager.getSessionId();
	const base = await realpath(root).catch(() => undefined);
	for (const job of manager.jobs()) {
		if (!manager.isLatestRunForAgent(job) || !job.entry.agentId) continue;
		const issue = reason(job.entry);
		if (!issue) continue;
		const exited = base && uuid.test(job.id) && (await exitEvidence(join(base, current, "runs", job.id)));
		const next = !job.ready
			? "Inspect the live worker."
			: !exited
				? "Confirm terminal exit first."
				: issue === "unapplied patch" || issue.startsWith("unapplied snap ")
					? "Inspect diff or deliver the snapshot."
					: manager.canResumeJob(job)
						? "Inspect before resume."
						: "Inspect the run.";
		rows.push(`Current · ${sanitizeInline(job.entry.name ?? job.id)} · ${issue} · ${next}`);
	}
	if (ctx.isProjectTrusted()) {
		const cwd = await realpath(ctx.cwd);
		if (base) {
			try {
				const probeJournal = new DetachedJournal(join(base, "probe"));
				const detached = probeJournal.list(cwd);
				probeJournal.close();
				for (const item of detached) {
					if (item.status === "running" || !item.adoptedBy.includes(current)) {
						rows.push(formatDetachedRecord(item));
					}
				}
			} catch {}
			const parents = (await readdir(base, { withFileTypes: true })).filter(
				(p) => p.isDirectory() && uuid.test(p.name) && p.name !== current,
			);
			let left = 2048;
			parents.sort((a, b) => b.name.localeCompare(a.name));
			outer: for (const parent of parents.slice(0, 256)) {
				const session = join(base, parent.name);
				const agents = join(session, "agents");
				if ((await realpath(agents).catch(() => undefined)) !== agents) continue;
				for (const dir of await readdir(agents, { withFileTypes: true }).catch(() => [])) {
					if (!dir.isDirectory() || !uuid.test(dir.name)) continue;
					if (--left < 0) break outer;
					const agentDir = join(agents, dir.name);
					if (!(await verifiedFile(join(agentDir, "agent.json"), 65536))) continue;
					const agent = await readAgent(agentDir, dir.name, parent.name).catch(() => undefined);
					if (!agent?.trusted || (agent.originCwd ?? agent.cwd) !== cwd) continue;
					const head = await record<{ runId?: string }>(join(agentDir, "session", "head.json"));
					if (typeof head?.runId !== "string" || !uuid.test(head.runId)) continue;
					const run = join(session, "runs", head.runId);
					const entry = await record<BatchEntry>(join(run, "state.json"), 4 * 1024 * 1024);
					if (!entry || !validBatchEntry(entry) || entry.runId !== head.runId || entry.agentId !== agent.id) continue;
					const issue = reason(entry);
					if (!issue) continue;
					const exited = await exitEvidence(run);
					if (entry.handoff && exited && !entry.details?.worktree) continue;
					const leased = await lstat(join(agentDir, "session", ".running")).then(
						() => true,
						(e) => e.code !== "ENOENT",
					);
					rows.push(
						`${parent.name} · ${sanitizeInline(agent.name)} · ${issue} · ${exited ? "exit recorded" : "exit unconfirmed"}${leased ? " · lease present" : ""} · ${head.runId}`,
					);
				}
			}
			if (parents.length > 256 || left < 0)
				rows.push("Scan limit reached. Some sessions or agents were not inspected.");
		}
	} else rows.push("Other sessions require a trusted project.");
	if (!rows.length) return "No interrupted work found in this project.";
	return [
		"Recovery inventory only. Reopen the original Pi session and inspect its branch. Confirm exit before retrying.",
		...rows,
	].join("\n");
}
