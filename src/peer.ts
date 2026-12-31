import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { isNonBlankString, isPlainRecord } from "./io.ts";
import { AGENT_NAME_RE } from "./types.ts";

export const PEER_SEND_TOOL_NAME = "herald_send";
export const PEER_INBOX_TOOL_NAME = "herald_inbox";
export const MAX_PEER_MESSAGE_CHARS = 8192;
export const MAX_PEER_CONTINUATIONS = 4;

export interface PeerChildConfig {
	sessionDir: string;
	peerGroup: string;
	agentId: string;
	agentName: string;
	runId: string;
	allowedTargets: string[];
}

export interface PeerMessage {
	seq: number;
	id: string;
	peerGroup: string;
	fromAgentId: string;
	fromName: string;
	fromRunId: string;
	toName: string;
	body: string;
	workspaceDir?: string;
	createdAt: number;
}

interface StoredPeerMessage {
	id: string;
	peerGroup: string;
	fromAgentId: string;
	fromName: string;
	fromRunId: string;
	toName: string;
	body: string;
	workspaceDir?: string;
	createdAt: number;
}

interface PeerCursorFile {
	readIds: string[];
	lastReadSeq: number;
	continuations: number;
}

function writeAtomicSync(filePath: string, data: unknown): void {
	mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
	const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(data)}\n`, { encoding: "utf8", mode: 0o600 });
	renameSync(tmp, filePath);
}

export function parsePeerChildConfig(raw: string | undefined): PeerChildConfig | undefined {
	if (!raw) return undefined;
	const parsed: unknown = JSON.parse(raw);
	if (
		!isPlainRecord(parsed) ||
		!isNonBlankString(parsed.sessionDir) ||
		!isNonBlankString(parsed.peerGroup) ||
		!isNonBlankString(parsed.agentId) ||
		!isNonBlankString(parsed.agentName) ||
		!AGENT_NAME_RE.test(parsed.agentName) ||
		!isNonBlankString(parsed.runId) ||
		!Array.isArray(parsed.allowedTargets)
	) {
		throw new Error("Invalid PI_HERALD_PEERS configuration.");
	}
	const allowedTargets = parsed.allowedTargets.filter(
		(x): x is string => typeof x === "string" && AGENT_NAME_RE.test(x) && x !== parsed.agentName,
	);
	return {
		sessionDir: parsed.sessionDir,
		peerGroup: parsed.peerGroup,
		agentId: parsed.agentId,
		agentName: parsed.agentName,
		runId: parsed.runId,
		allowedTargets,
	};
}

export class PeerMailbox {
	constructor(private readonly sessionDir: string) {}

	private groupDir(peerGroup: string): string {
		const safe = peerGroup.replace(/[^a-zA-Z0-9._-]/g, "_");
		return path.join(this.sessionDir, "peers", safe);
	}

	private messagesDir(peerGroup: string): string {
		return path.join(this.groupDir(peerGroup), "messages");
	}

	private cursorPath(peerGroup: string, agentName: string): string {
		const safeAgent = agentName.replace(/[^a-zA-Z0-9._#-]/g, "_");
		return path.join(this.groupDir(peerGroup), "cursors", `${safeAgent}.json`);
	}

	private listAll(peerGroup: string): PeerMessage[] {
		const dir = this.messagesDir(peerGroup);
		if (!existsSync(dir)) return [];
		const files = readdirSync(dir)
			.filter((f) => f.endsWith(".json"))
			.sort();
		const out: PeerMessage[] = [];
		for (const fn of files) {
			try {
				const rec = JSON.parse(readFileSync(path.join(dir, fn), "utf8")) as StoredPeerMessage;
				if (rec && typeof rec.id === "string") {
					out.push({ ...rec, seq: out.length + 1 });
				}
			} catch {}
		}
		return out;
	}

	private readCursor(peerGroup: string, agentName: string): PeerCursorFile {
		const p = this.cursorPath(peerGroup, agentName);
		if (!existsSync(p)) return { readIds: [], lastReadSeq: 0, continuations: 0 };
		try {
			const c = JSON.parse(readFileSync(p, "utf8")) as Partial<PeerCursorFile>;
			const readIds = Array.isArray(c.readIds) ? c.readIds.filter((id): id is string => typeof id === "string") : [];
			return {
				readIds,
				lastReadSeq: typeof c.lastReadSeq === "number" ? c.lastReadSeq : 0,
				continuations: typeof c.continuations === "number" ? c.continuations : 0,
			};
		} catch {
			return { readIds: [], lastReadSeq: 0, continuations: 0 };
		}
	}

	post(input: {
		peerGroup: string;
		fromAgentId: string;
		fromName: string;
		fromRunId: string;
		toName: string;
		body: string;
		workspaceDir?: string;
	}): PeerMessage {
		const now = Date.now();
		const id = `m:${randomBytes(12).toString("hex")}`;
		const paddedTs = String(now).padStart(15, "0");
		const fileName = `${paddedTs}-${id.slice(2, 14)}.json`;
		const stored: StoredPeerMessage = {
			id,
			peerGroup: input.peerGroup,
			fromAgentId: input.fromAgentId,
			fromName: input.fromName,
			fromRunId: input.fromRunId,
			toName: input.toName,
			body: input.body.slice(0, MAX_PEER_MESSAGE_CHARS),
			...(input.workspaceDir ? { workspaceDir: input.workspaceDir } : {}),
			createdAt: now,
		};
		writeAtomicSync(path.join(this.messagesDir(input.peerGroup), fileName), stored);
		const all = this.listAll(input.peerGroup);
		return all.find((m) => m.id === id) ?? { ...stored, seq: all.length };
	}

	unreadCount(peerGroup: string, agentName: string): number {
		const cursor = this.readCursor(peerGroup, agentName);
		const readSet = new Set(cursor.readIds);
		return this.listAll(peerGroup).filter((m) => m.toName === agentName && !readSet.has(m.id)).length;
	}

	summary(peerGroup: string, agentName: string): { total: number; unread: number } {
		const all = this.listAll(peerGroup);
		const cursor = this.readCursor(peerGroup, agentName);
		const readSet = new Set(cursor.readIds);
		const unread = all.filter((m) => m.toName === agentName && !readSet.has(m.id)).length;
		return { total: all.length, unread };
	}

	readInbox(peerGroup: string, agentName: string, sinceSeq?: number): { messages: PeerMessage[]; lastReadSeq: number } {
		const cursor = this.readCursor(peerGroup, agentName);
		const allForTarget = this.listAll(peerGroup).filter((m) => m.toName === agentName);
		if (sinceSeq !== undefined) {
			const replayed = allForTarget.filter((m) => m.seq > sinceSeq);
			const maxReplaySeq = replayed.reduce((acc, m) => Math.max(acc, m.seq), cursor.lastReadSeq);
			return { messages: replayed, lastReadSeq: maxReplaySeq };
		}
		const readSet = new Set(cursor.readIds);
		const matched = allForTarget.filter((m) => !readSet.has(m.id));
		const maxSeq = allForTarget.reduce((acc, m) => Math.max(acc, m.seq), cursor.lastReadSeq);
		if (matched.length > 0) {
			for (const m of matched) readSet.add(m.id);
			writeAtomicSync(this.cursorPath(peerGroup, agentName), {
				readIds: [...readSet],
				lastReadSeq: maxSeq,
				continuations: cursor.continuations,
			});
		}
		return { messages: matched, lastReadSeq: maxSeq };
	}

	claimTurnContinuation(peerGroup: string, agentName: string): boolean {
		const cursor = this.readCursor(peerGroup, agentName);
		if (this.unreadCount(peerGroup, agentName) === 0) return false;
		if (cursor.continuations >= MAX_PEER_CONTINUATIONS) return false;
		writeAtomicSync(this.cursorPath(peerGroup, agentName), {
			readIds: cursor.readIds,
			lastReadSeq: cursor.lastReadSeq,
			continuations: cursor.continuations + 1,
		});
		return true;
	}

	formatTranscript(peerGroup?: string): string {
		const peersRoot = path.join(this.sessionDir, "peers");
		if (!existsSync(peersRoot)) return "No peer messages recorded.";
		const groups = peerGroup ? [peerGroup] : readdirSync(peersRoot);
		const lines: string[] = [];
		for (const g of groups) {
			const msgs = this.listAll(g);
			for (const m of msgs) {
				lines.push(`[${m.peerGroup}] #${m.seq} ${m.fromName} -> ${m.toName}: ${m.body}`);
			}
		}
		return lines.length > 0 ? lines.join("\n\n") : "No peer messages recorded.";
	}
}
