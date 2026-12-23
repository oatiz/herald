import { randomUUID } from "node:crypto";
import { type FSWatcher, watch } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import * as path from "node:path";
import type { UserMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	errorMessage,
	ignoreNotFound,
	pathExists,
	readJson,
	tryRename,
	tryUnlink,
	WakeSignal,
	writeJsonAtomic,
} from "./io.ts";
import { messageText } from "./types.ts";

/**
 * File-based parent-to-child steering channel stored under `<runDir>/steering/`:
 *   1. Parent atomically writes `<id>.req.json`.
 *   2. Child atomically claims it via rename to `<id>.claimed.json` and enqueues a Pi steer message.
 *   3. Child writes `<id>.ack.json` with state `queued`, then updates it to `delivered` when the
 *      matching user message starts (or `undelivered` on error/shutdown).
 */

const REQUEST_SUFFIX = ".req.json";
const CLAIMED_SUFFIX = ".claimed.json";
const ACK_SUFFIX = ".ack.json";
const ACK_STATES = new Set<string>(["queued", "delivered", "undelivered"]);

export type SteerAckState = "queued" | "delivered" | "undelivered";

export interface SteerAck {
	version: 1;
	id: string;
	state: SteerAckState;
	updatedAt: number;
	reason?: string;
}

interface SteerRequestPayload {
	version?: number;
	id?: string;
	message?: string;
}

function steeringDir(runDir: string): string {
	return path.join(runDir, "steering");
}

function createAck(id: string, state: SteerAckState, reason?: string): SteerAck {
	return {
		version: 1,
		id,
		state,
		updatedAt: Date.now(),
		...(reason && { reason }),
	};
}

export async function readSteerAck(runDir: string, id: string): Promise<SteerAck | undefined> {
	const ack = await readJson<SteerAck>(path.join(steeringDir(runDir), `${id}${ACK_SUFFIX}`));
	if (ack?.version === 1 && ack.id === id && ACK_STATES.has(ack.state) && Number.isFinite(ack.updatedAt)) {
		return ack;
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Parent side: send a steer request and wait for acknowledgement
// ---------------------------------------------------------------------------

function watchForAck(dir: string, ackFileName: string, signal: WakeSignal): FSWatcher | undefined {
	try {
		const watcher = watch(dir, { persistent: false }, (_event, fileName) => {
			if (!fileName || fileName === ackFileName) signal.wake();
		});
		watcher.on("error", () => {});
		return watcher;
	} catch {
		return undefined;
	}
}

async function resolveTimedOutSteer(
	requestPath: string,
	runDir: string,
	id: string,
	latestAck: SteerAck | undefined,
	aborted: boolean,
): Promise<SteerAck> {
	if (latestAck?.state === "queued") {
		return createAck(id, "queued", aborted ? "accepted; wait aborted." : "accepted; awaiting turn delivery.");
	}

	// If the request file can no longer be unlinked, the child already claimed it via rename.
	const retracted = await tryUnlink(requestPath);
	if (!retracted) {
		const finalAck = await readSteerAck(runDir, id);
		const reason = finalAck?.reason ?? (finalAck ? undefined : "claimed; acknowledgement pending");
		return createAck(id, finalAck?.state ?? "queued", reason);
	}

	return createAck(
		id,
		"undelivered",
		aborted ? "aborted waiting for ack." : "timed out waiting for child acknowledgement.",
	);
}

export async function requestSteer(
	runDir: string,
	message: string,
	signal?: AbortSignal,
	timeoutMs = 3_000,
): Promise<SteerAck> {
	const text = message.trim();
	if (!text) throw new Error("Steering message must not be empty.");

	const id = `${Date.now()}-${randomUUID().slice(0, 8)}`;
	const resultPath = path.join(runDir, "result.json");
	if (signal?.aborted) return createAck(id, "undelivered", "aborted before sending.");
	if (!(await pathExists(runDir, { directory: true }))) {
		return createAck(id, "undelivered", "run directory does not exist.");
	}
	if (await pathExists(resultPath)) {
		return createAck(id, "undelivered", "child run already finished.");
	}

	const dir = steeringDir(runDir);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	if (signal?.aborted) return createAck(id, "undelivered", "aborted before sending.");

	const wakeSignal = new WakeSignal();
	const watcher = watchForAck(dir, `${id}${ACK_SUFFIX}`, wakeSignal);
	const requestPath = path.join(dir, `${id}${REQUEST_SUFFIX}`);
	await writeJsonAtomic(requestPath, { version: 1, id, message: text, createdAt: Date.now() });

	const deadline = Date.now() + Math.max(0, timeoutMs);
	let backoffMs = 2;

	try {
		for (;;) {
			const ack = await readSteerAck(runDir, id);
			if (ack && ack.state !== "queued") return ack;

			if (await pathExists(resultPath)) {
				const finalAck = await readSteerAck(runDir, id);
				if (finalAck && finalAck.state !== "queued") return finalAck;
				return createAck(id, "undelivered", "child exited before delivery.");
			}

			const remainingMs = deadline - Date.now();
			if (signal?.aborted || remainingMs <= 0) {
				return await resolveTimedOutSteer(requestPath, runDir, id, ack, Boolean(signal?.aborted));
			}

			await wakeSignal.wait(Math.min(backoffMs, remainingMs), signal);
			backoffMs = Math.min(50, backoffMs * 2);
		}
	} finally {
		watcher?.close();
	}
}

// ---------------------------------------------------------------------------
// Child side: claim pending requests, deliver steers & track delivery acks
// ---------------------------------------------------------------------------

export function createChildSteering(pi: ExtensionAPI, runDir: string, pollMs = 100) {
	const dir = steeringDir(runDir);
	const seenIds = new Set<string>();
	const queuedSteers: Array<{ id: string; message: string }> = [];

	let activeContext: ExtensionContext | undefined;
	let running = false;
	let closed = false;
	let pollTimer: ReturnType<typeof setInterval> | undefined;
	let dirWatcher: FSWatcher | undefined;
	let parentWatcher: FSWatcher | undefined;
	let workChain = Promise.resolve();

	const enqueueWork = (task: () => Promise<void>) => {
		workChain = workChain.then(task).catch(() => {});
		return workChain;
	};

	const canDeliver = () =>
		Boolean(activeContext) &&
		!closed &&
		running &&
		typeof pi.sendUserMessage === "function" &&
		!activeContext?.isIdle?.();

	const writeAck = (id: string, state: SteerAckState, reason?: string) =>
		mkdir(dir, { recursive: true, mode: 0o700 })
			.then(() => writeJsonAtomic(path.join(dir, `${id}${ACK_SUFFIX}`), createAck(id, state, reason)))
			.catch(() => {});

	const setPollInterval = (intervalMs: number) => {
		clearInterval(pollTimer);
		pollTimer = setInterval(() => void drain(), intervalMs);
		pollTimer.unref?.();
	};

	const listPendingIds = async (): Promise<string[]> => {
		const entries = await ignoreNotFound(readdir(dir), [] as string[]);
		return entries
			.filter((name) => name.endsWith(REQUEST_SUFFIX))
			.sort()
			.map((name) => name.slice(0, -REQUEST_SUFFIX.length))
			.filter((id) => id.length > 0 && !seenIds.has(id));
	};

	const attachWatchers = () => {
		if (closed || dirWatcher) return;
		try {
			dirWatcher = watch(dir, { persistent: false }, (_event, fileName) => {
				if (!fileName || fileName.endsWith(REQUEST_SUFFIX)) void drain();
			});
			dirWatcher.on("error", () => {
				dirWatcher?.close();
				dirWatcher = undefined;
			});
			parentWatcher?.close();
			parentWatcher = undefined;
			setPollInterval(Math.min(pollMs, 15));
		} catch {
			// The steering directory may not exist yet; watch runDir until the first steer creates it.
			if (parentWatcher) return;
			try {
				parentWatcher = watch(runDir, { persistent: false }, () => {
					attachWatchers();
					void drain();
				});
				parentWatcher.on("error", () => {});
			} catch {
				// Polling remains active as fallback when fs.watch is unavailable.
			}
		}
	};

	const claimAndDeliver = async (id: string): Promise<boolean> => {
		const requestPath = path.join(dir, `${id}${REQUEST_SUFFIX}`);
		const claimedPath = path.join(dir, `${id}${CLAIMED_SUFFIX}`);
		if (!(await tryRename(requestPath, claimedPath))) return true;

		seenIds.add(id);
		const payload = await readJson<SteerRequestPayload>(claimedPath);
		const validMessage =
			payload?.version === 1 && payload.id === id && typeof payload.message === "string" && payload.message.trim()
				? payload.message
				: undefined;

		if (!validMessage) {
			await writeAck(id, "undelivered", "invalid steer request.");
			return true;
		}
		if (!canDeliver()) {
			await writeAck(id, "undelivered", "child settled before delivery.");
			return false;
		}

		try {
			pi.sendUserMessage(validMessage, { deliverAs: "steer", expandPromptTemplates: false });
			queuedSteers.push({ id, message: validMessage });
			await writeAck(id, "queued");
		} catch (error) {
			await writeAck(id, "undelivered", errorMessage(error));
		}
		return true;
	};

	const drain = () =>
		enqueueWork(async () => {
			if (!canDeliver()) return;
			for (const id of await listPendingIds()) {
				if (!canDeliver()) break;
				const keepGoing = await claimAndDeliver(id);
				if (!keepGoing) break;
			}
		});

	return {
		start(ctx: ExtensionContext, live = false): void {
			if (closed || typeof pi.sendUserMessage !== "function") return;
			activeContext = ctx;
			if (live) running = true;
			if (!pollTimer) setPollInterval(pollMs);
			attachWatchers();
			if (live) void drain();
		},

		onUserMessage(message: UserMessage | Record<string, unknown>): Promise<void> {
			const text = messageText(message).trim();
			if (!text) return Promise.resolve();
			// Pi 1.10 does not attach steering IDs to user messages; match identical text in FIFO order.
			return enqueueWork(async () => {
				const matchIndex = queuedSteers.findIndex((entry) => entry.message.trim() === text);
				if (matchIndex < 0) return;
				const delivered = queuedSteers.splice(matchIndex, 1)[0];
				if (delivered) await writeAck(delivered.id, "delivered");
			});
		},

		stop(reason: string): Promise<void> {
			if (closed) return workChain;
			closed = true;
			running = false;
			clearInterval(pollTimer);
			pollTimer = undefined;
			dirWatcher?.close();
			dirWatcher = undefined;
			parentWatcher?.close();
			parentWatcher = undefined;

			return enqueueWork(async () => {
				for (const item of queuedSteers.splice(0)) {
					await writeAck(item.id, "undelivered", reason);
				}
				for (const id of await listPendingIds()) {
					seenIds.add(id);
					await writeAck(id, "undelivered", reason);
				}
			});
		},
	};
}
