import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { MAX_PEER_CONTINUATIONS, PeerMailbox, parsePeerChildConfig } from "../../src/peer.ts";

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("PeerMailbox (src/peer.ts)", () => {
	test("posts, reads unread cursors, and bounds turn continuations without SQLite", () => {
		const sessionDir = mkdtempSync(path.join(tmpdir(), "herald-peer-v3-"));
		tempDirs.push(sessionDir);

		const mailbox = new PeerMailbox(sessionDir);
		const m1 = mailbox.post({
			peerGroup: "batch-1",
			fromAgentId: "a1",
			fromName: "architect",
			fromRunId: "r1",
			toName: "pragmatist",
			body: "Proposal v1",
		});
		expect(m1.id.startsWith("m:")).toBe(true);
		expect(mailbox.unreadCount("batch-1", "pragmatist")).toBe(1);
		expect(mailbox.unreadCount("batch-1", "architect")).toBe(0);

		const inbox1 = mailbox.readInbox("batch-1", "pragmatist");
		expect(inbox1.messages.length).toBe(1);
		expect(inbox1.messages[0]!.body).toBe("Proposal v1");
		expect(mailbox.unreadCount("batch-1", "pragmatist")).toBe(0);

		// Bounded continuations
		for (let i = 0; i < MAX_PEER_CONTINUATIONS; i++) {
			mailbox.post({
				peerGroup: "batch-1",
				fromAgentId: "a1",
				fromName: "architect",
				fromRunId: "r1",
				toName: "pragmatist",
				body: `Follow-up ${i}`,
			});
			expect(mailbox.claimTurnContinuation("batch-1", "pragmatist")).toBe(true);
		}
		expect(mailbox.claimTurnContinuation("batch-1", "pragmatist")).toBe(false);

		const cfg = parsePeerChildConfig(
			JSON.stringify({
				sessionDir,
				peerGroup: "batch-1",
				agentId: "a1",
				agentName: "architect",
				runId: "r1",
				allowedTargets: ["pragmatist"],
			}),
		);
		expect(cfg?.allowedTargets).toEqual(["pragmatist"]);
	});
});
