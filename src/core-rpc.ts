import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import type { Readable, Writable } from "node:stream";
import { waitMs } from "./io.ts";

// ---------------------------------------------------------------------------
// Constants & errors
// ---------------------------------------------------------------------------

export const localAddress = /^t[1-9][0-9bcdfghjkmnpqrstvwxyz]*$/;

const MAX_RPC_LINE_BYTES = 16 * 1024 * 1024;
const HELLO_TIMEOUT_MS = 6_000;
const DEFAULT_RPC_TIMEOUT_MS = 5_000;
const LONG_RPC_TIMEOUT_MS = 15_000;
const EVENT_IDLE_TIMEOUT_MS = 35_000;
const CLI_IDLE_DISCONNECT_MS = 2_000;
const SOCKET_IDLE_DISCONNECT_MS = 10_000;
const SWEEP_INTERVAL_MS = 1_000;

const PRE_SPAWN_REJECTION_KINDS = new Set([
	"invalid_params",
	"invalid_template",
	"name_taken",
	"not_found",
	"machine_unknown",
	"config",
]);

const STRIPPED_ENV_PREFIX_RE = /^(HC_(TERMINAL_|SCOPE$)|HERDR_|PI_HERALD_)/;

export class CoreError extends Error {
	constructor(
		readonly kind: string,
		readonly detail: string,
	) {
		super(`hc ${kind}: ${detail}`);
	}

	/** True only when Core definitively rejected the call before spawning a terminal. */
	get rejectedBeforeSpawn(): boolean {
		if (this.kind === "unavailable") {
			return this.detail === "the core is stopping" || this.detail.startsWith("no holder:");
		}
		if (this.kind === "spawn_failed") {
			return this.detail !== "the holder did not answer";
		}
		return PRE_SPAWN_REJECTION_KINDS.has(this.kind);
	}
}

/** Raised when `terminal.run` was sent over the wire and the connection failed before a reply. */
export class LaunchUncertain extends Error {}

export interface EventListener {
	signal: AbortSignal;
	notify(method: string, params: Record<string, unknown>): void;
}

export type RpcClient = Pick<CoreClient, "call" | "socket">;

// ---------------------------------------------------------------------------
// Transport abstraction (Unix socket or `hc connect` child process)
// ---------------------------------------------------------------------------

interface Transport {
	reader: Readable;
	writer: Writable;
	close: () => void;
	ref: () => void;
	unref: () => void;
	stderrTail: () => string;
	isCli: boolean;
}

function setStreamRef(stream: unknown, active: boolean): void {
	const handle = stream as { ref?: () => void; unref?: () => void } | null;
	if (active) handle?.ref?.();
	else handle?.unref?.();
}

function sanitizeConnectEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const cleaned: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(env)) {
		if (!STRIPPED_ENV_PREFIX_RE.test(key)) cleaned[key] = value;
	}
	return cleaned;
}

function openTransport(socketPath: string, env: NodeJS.ProcessEnv, onSpawnError: (error: Error) => void): Transport {
	if (socketPath) {
		const socket = createConnection(socketPath);
		return {
			reader: socket,
			writer: socket,
			close: () => socket.destroy(),
			ref: () => {
				socket.ref();
			},
			unref: () => {
				socket.unref();
			},
			stderrTail: () => "",
			isCli: false,
		};
	}

	const child = spawn("hc", ["connect"], { env: sanitizeConnectEnv(env), stdio: "pipe" });
	let stderrBuffer = "";
	child.stderr.on("data", (chunk) => {
		stderrBuffer = (stderrBuffer + chunk).slice(-1024);
	});
	child.once("error", (error) => {
		onSpawnError(new Error(`Cannot run hc connect: ${error.message}. Install herdr-core (hc).`));
	});

	return {
		reader: child.stdout,
		writer: child.stdin,
		close: () => {
			child.stdin.destroy();
			child.kill();
		},
		ref: () => {
			child.ref();
			setStreamRef(child.stdin, true);
			setStreamRef(child.stdout, true);
			setStreamRef(child.stderr, true);
		},
		unref: () => {
			child.unref();
			setStreamRef(child.stdin, false);
			setStreamRef(child.stdout, false);
			setStreamRef(child.stderr, false);
		},
		stderrTail: () => stderrBuffer,
		isCli: true,
	};
}

// ---------------------------------------------------------------------------
// Shared JSON-RPC 2.0 line framing & handshake validation
// ---------------------------------------------------------------------------

interface JsonRpcMessage {
	jsonrpc?: unknown;
	id?: unknown;
	method?: unknown;
	params?: unknown;
	result?: unknown;
	error?: { message?: unknown; data?: { kind?: string } };
}

function writeRpcRequest(writer: Writable, id: number, method: string, params: object): void {
	writer.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
}

function toRpcError(errorPayload: NonNullable<JsonRpcMessage["error"]>): CoreError {
	return new CoreError(errorPayload.data?.kind ?? "rpc", String(errorPayload.message));
}

function validateHelloResult(message: JsonRpcMessage): string {
	if (message.error) throw toRpcError(message.error);
	if (!message.result || typeof message.result !== "object") {
		throw new Error("Invalid hc response.");
	}
	const result = message.result as { generation?: unknown; core?: { id?: unknown } };
	const coreId = result.core?.id;
	if (result.generation !== 1 || typeof coreId !== "string" || !coreId) {
		throw new CoreError("protocol", "Expected herdr-core generation 1.");
	}
	return coreId;
}

function attachJsonLineReader(
	reader: Readable,
	isClosed: () => boolean,
	onLine: (line: string) => void,
	onError: (error: unknown) => void,
): void {
	let buffer = "";
	reader.setEncoding("utf8");
	reader.on("data", (chunk: string) => {
		try {
			buffer += chunk;
			if (buffer.length > MAX_RPC_LINE_BYTES) throw new Error("Oversized hc response.");

			for (
				let newlineIndex = buffer.indexOf("\n");
				!isClosed() && newlineIndex >= 0;
				newlineIndex = buffer.indexOf("\n")
			) {
				const line = buffer.slice(0, newlineIndex);
				buffer = buffer.slice(newlineIndex + 1);
				onLine(line);
			}
		} catch (error) {
			onError(error);
		}
	});
}

// ---------------------------------------------------------------------------
// Multiplexed persistent RPC connection
// ---------------------------------------------------------------------------

interface PendingRequest {
	method: string;
	sent: boolean;
	deadline: number;
	resolve: (value: unknown) => void;
	reject: (error: unknown) => void;
}

function isUncertainTerminalLaunch(request: PendingRequest, error: unknown): boolean {
	return (
		request.method === "terminal.run" && request.sent && !(error instanceof CoreError && error.rejectedBeforeSpawn)
	);
}

class RpcConnection {
	readonly ready: Promise<string>;
	coreId?: string;
	established = false;
	closed = false;

	private nextId = 2;
	private readonly pending = new Map<number, PendingRequest>();
	private sweepTimer?: ReturnType<typeof setInterval>;
	private helloTimer?: ReturnType<typeof setTimeout>;
	private refed = true;
	private unrefScheduled = false;
	private idleSince = 0;
	private readonly transport: Transport;
	private rejectReady: (error: unknown) => void = () => {};

	constructor(
		socketPath: string,
		env: NodeJS.ProcessEnv,
		private readonly onDispose: (connection: RpcConnection) => void,
	) {
		let resolveReady: (coreId: string) => void = () => {};
		this.ready = new Promise<string>((resolve, reject) => {
			resolveReady = resolve;
			this.rejectReady = reject;
		});
		// Prevent unhandled rejection when callers race or fail before awaiting `ready`.
		this.ready.catch(() => {});

		this.transport = openTransport(socketPath, env, (error) => this.failAll(error));
		const { reader, writer } = this.transport;

		reader.on("error", (error) => this.failAll(error));
		if (this.transport.isCli) writer.on("error", (error) => this.failAll(error));
		reader.once("close", () => {
			const detail = this.transport.stderrTail().trim() || "hc connection closed";
			this.failAll(new CoreError("disconnected", detail));
		});

		attachJsonLineReader(
			reader,
			() => this.closed,
			(line) => this.handleLine(line, resolveReady),
			(error) => this.failAll(error),
		);

		this.helloTimer = setTimeout(() => this.failAll(new CoreError("timeout", "hello")), HELLO_TIMEOUT_MS);
		writeRpcRequest(writer, 1, "hello", { generation: 1 });
	}

	request<T>(method: string, params: Record<string, unknown>): Promise<T> {
		if (this.closed) {
			return Promise.reject(new CoreError("disconnected", `${method} connection closed`));
		}

		return new Promise<T>((resolve, reject) => {
			this.idleSince = 0;
			if (!this.refed) {
				this.refed = true;
				this.transport.ref();
			}
			this.ensureSweepTimer();

			const id = this.nextId++;
			const timeoutMs =
				method === "terminal.run" || method === "terminal.kill" ? LONG_RPC_TIMEOUT_MS : DEFAULT_RPC_TIMEOUT_MS;
			const entry: PendingRequest = {
				method,
				sent: false,
				deadline: Date.now() + timeoutMs,
				resolve: resolve as (value: unknown) => void,
				reject,
			};
			this.pending.set(id, entry);

			try {
				writeRpcRequest(this.transport.writer, id, method, params);
				entry.sent = true;
			} catch (error) {
				this.failAll(error);
			}
		});
	}

	failAll(error: unknown): void {
		if (this.closed) return;
		this.closed = true;
		clearTimeout(this.helloTimer);
		clearInterval(this.sweepTimer);
		this.onDispose(this);
		this.transport.close();

		if (!this.established) this.rejectReady(error);
		for (const entry of this.pending.values()) {
			const rejection = isUncertainTerminalLaunch(entry, error)
				? new LaunchUncertain(`Uncertain terminal.run: ${String(error)}`)
				: error;
			entry.reject(rejection);
		}
		this.pending.clear();
	}

	close(): void {
		this.failAll(new CoreError("disconnected", "hc connection closed"));
	}

	private ensureSweepTimer(): void {
		if (this.sweepTimer || this.closed) return;
		const idleLimitMs = this.transport.isCli ? CLI_IDLE_DISCONNECT_MS : SOCKET_IDLE_DISCONNECT_MS;

		this.sweepTimer = setInterval(() => {
			if (this.closed) return;
			const now = Date.now();
			for (const entry of this.pending.values()) {
				if (now >= entry.deadline) {
					this.failAll(new CoreError("timeout", entry.method));
					return;
				}
			}
			if (this.pending.size === 0 && this.idleSince > 0 && now - this.idleSince >= idleLimitMs) {
				this.close();
			}
		}, SWEEP_INTERVAL_MS);
		this.sweepTimer.unref?.();
	}

	/**
	 * Defer `unref()` to a microtask so synchronous follow-up requests queued in the same turn
	 * keep the transport referenced without toggling ref/unref on every reply.
	 */
	private scheduleIdleUnref(): void {
		if (this.closed || this.pending.size > 0) return;
		this.idleSince = Date.now();
		this.ensureSweepTimer();
		if (this.unrefScheduled || !this.refed) return;

		this.unrefScheduled = true;
		queueMicrotask(() => {
			this.unrefScheduled = false;
			if (!this.closed && this.pending.size === 0 && this.refed) {
				this.refed = false;
				this.transport.unref();
			}
		});
	}

	private handleLine(line: string, resolveReady: (coreId: string) => void): void {
		const message = JSON.parse(line) as JsonRpcMessage;
		if (message?.jsonrpc !== "2.0" || typeof message.id !== "number") {
			throw new Error("Invalid hc JSON-RPC message.");
		}

		if (message.id === 1 && !this.established) {
			clearTimeout(this.helloTimer);
			const coreId = validateHelloResult(message);
			this.coreId = coreId;
			this.established = true;
			resolveReady(coreId);
			this.scheduleIdleUnref();
			return;
		}

		const pending = this.pending.get(message.id);
		if (!pending) throw new Error("Invalid hc JSON-RPC message.");
		this.pending.delete(message.id);

		if (message.error) {
			pending.reject(toRpcError(message.error));
		} else if (!message.result || typeof message.result !== "object") {
			throw new Error("Invalid hc response.");
		} else {
			pending.resolve(message.result);
		}
		this.scheduleIdleUnref();
	}
}

// ---------------------------------------------------------------------------
// CoreClient & shared push event hub
// ---------------------------------------------------------------------------

export class CoreClient {
	readonly socket: string;
	readonly parent?: string;
	private connection?: RpcConnection;

	constructor(private readonly env: NodeJS.ProcessEnv = process.env) {
		this.socket = env.HC_SOCKET || env.HC_TERMINAL_SOCKET || "";
		if (
			env.HC_TERMINAL_SOCKET &&
			this.socket === env.HC_TERMINAL_SOCKET &&
			localAddress.test(env.HC_TERMINAL_ID ?? "")
		) {
			this.parent = env.HC_TERMINAL_ID;
		}
	}

	identity = (): Promise<string> => this.call<string>("hello", {});

	call<T>(method: string, params: Record<string, unknown>, expectedCoreId?: string): Promise<T> {
		const existing = this.connection;
		if (existing?.established && !existing.closed && (!expectedCoreId || expectedCoreId === existing.coreId)) {
			return method === "hello" ? Promise.resolve(existing.coreId as T) : existing.request<T>(method, params);
		}
		return this.callWithReconnect<T>(method, params, expectedCoreId);
	}

	subscribe(parentSessionId: string, expectedCoreId: string, listener: EventListener): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			if (listener.signal.aborted) return resolve();

			let phase: "hello" | "request" | "events" = "hello";
			let closed = false;
			let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

			const transport = openTransport(this.socket, this.env, (error) => finish(false, error));

			const finish = (ok: boolean, error?: unknown) => {
				if (closed) return;
				closed = true;
				clearTimeout(timeoutTimer);
				listener.signal.removeEventListener("abort", onAbort);
				transport.close();
				if (ok) resolve();
				else reject(error);
			};
			const onAbort = () => finish(true);
			const fail = (error: unknown) => finish(false, error);

			const resetDeadline = (ms: number) => {
				clearTimeout(timeoutTimer);
				timeoutTimer = setTimeout(() => fail(new CoreError("timeout", "events.subscribe")), ms);
				timeoutTimer.unref?.();
			};

			const handleLine = (line: string) => {
				const message = JSON.parse(line) as JsonRpcMessage;
				if (message?.jsonrpc !== "2.0") throw new Error("Invalid hc JSON-RPC message.");

				if (phase === "events") {
					if (typeof message.method !== "string" || !message.params) throw new Error("Invalid hc event.");
					resetDeadline(EVENT_IDLE_TIMEOUT_MS);
					listener.notify(message.method, message.params as Record<string, unknown>);
					return;
				}

				const expectedId = phase === "hello" ? 1 : 2;
				if (message.id !== expectedId) throw new Error("Invalid hc JSON-RPC message.");

				if (phase === "hello") {
					const coreId = validateHelloResult(message);
					if (expectedCoreId !== coreId) throw new CoreError("identity", "Core registry changed.");
					phase = "request";
					resetDeadline(DEFAULT_RPC_TIMEOUT_MS);
					writeRpcRequest(transport.writer, 2, "events.subscribe", {
						labels: { "herald.session": parentSessionId },
					});
					return;
				}

				if (message.error) throw toRpcError(message.error);
				if (!message.result || typeof message.result !== "object") throw new Error("Invalid hc response.");
				phase = "events";
				transport.unref();
				resetDeadline(EVENT_IDLE_TIMEOUT_MS);
				listener.notify("snapshot", message.result as Record<string, unknown>);
			};

			listener.signal.addEventListener("abort", onAbort, { once: true });
			transport.reader.on("error", fail);
			if (transport.isCli) transport.writer.on("error", fail);
			transport.reader.once("close", () => {
				const detail = transport.stderrTail().trim() || "events.subscribe connection closed";
				fail(new CoreError("disconnected", detail));
			});
			attachJsonLineReader(transport.reader, () => closed, handleLine, fail);

			transport.unref();
			resetDeadline(HELLO_TIMEOUT_MS);
			writeRpcRequest(transport.writer, 1, "hello", { generation: 1 });
		});
	}

	private getOrOpenConnection(): RpcConnection {
		if (this.connection && !this.connection.closed) return this.connection;
		const created = new RpcConnection(this.socket, this.env, (disposed) => {
			if (this.connection === disposed) this.connection = undefined;
		});
		this.connection = created;
		return created;
	}

	private async callWithReconnect<T>(
		method: string,
		params: Record<string, unknown>,
		expectedCoreId?: string,
	): Promise<T> {
		for (let attempt = 0; attempt < 2; attempt++) {
			const reusedConnection = Boolean(this.connection?.established && !this.connection.closed);
			const connection = this.getOrOpenConnection();
			const coreId = await connection.ready;

			if (expectedCoreId && expectedCoreId !== coreId) {
				connection.close();
				if (reusedConnection) continue;
				throw new CoreError("identity", "Core registry changed.");
			}
			if (method === "hello") return coreId as T;
			if (connection.closed) {
				if (reusedConnection) continue;
				throw new CoreError("disconnected", `${method} connection closed`);
			}
			return connection.request<T>(method, params);
		}
		throw new CoreError("disconnected", `${method} connection closed`);
	}
}

const IGNORED_EVENT_TYPES = new Set(["foreground", "title", "size"]);

/** Shares one `events.subscribe` stream per (coreId, parentSessionId) across active workers. */
class CoreEvents {
	private readonly sessions = new Map<string, { controller: AbortController; watchers: Map<string, () => void> }>();

	constructor(private readonly client: Pick<CoreClient, "subscribe">) {}

	watch(coreId: string, parentSessionId: string, terminalAddress: string, onChange: () => void): () => void {
		const sessionKey = `${coreId}\0${parentSessionId}`;
		let subscription = this.sessions.get(sessionKey);
		if (!subscription) {
			const controller = new AbortController();
			const watchers = new Map<string, () => void>();
			subscription = { controller, watchers };
			this.sessions.set(sessionKey, subscription);
			void this.followEvents(coreId, parentSessionId, controller.signal, watchers);
		}

		subscription.watchers.set(terminalAddress, onChange);
		return () => {
			if (subscription.watchers.get(terminalAddress) !== onChange) return;
			subscription.watchers.delete(terminalAddress);
			if (subscription.watchers.size === 0) {
				this.sessions.delete(sessionKey);
				subscription.controller.abort();
			}
		};
	}

	private async followEvents(
		coreId: string,
		parentSessionId: string,
		signal: AbortSignal,
		watchers: Map<string, () => void>,
	): Promise<void> {
		const wakeAll = () => {
			for (const notify of watchers.values()) notify();
		};

		let backoffMs = 200;
		while (!signal.aborted) {
			try {
				await this.client.subscribe(parentSessionId, coreId, {
					signal,
					notify(method, data) {
						if (method === "snapshot" || method === "missed") {
							backoffMs = 200;
							wakeAll();
							return;
						}
						if (method !== "event" || typeof data.terminal !== "string") return;
						if (typeof data.type === "string" && IGNORED_EVENT_TYPES.has(data.type)) return;
						watchers.get(data.terminal)?.();
					},
				});
			} catch {
				if (!signal.aborted) wakeAll();
			}

			if (signal.aborted) return;
			await waitMs(backoffMs, signal);
			backoffMs = Math.min(backoffMs * 2, 3_000);
		}
	}
}

const EVENT_HUBS = new WeakMap<object, CoreEvents>();

export function eventsFor(client: Pick<CoreClient, "subscribe">): CoreEvents {
	let hub = EVENT_HUBS.get(client);
	if (!hub) {
		hub = new CoreEvents(client);
		EVENT_HUBS.set(client, hub);
	}
	return hub;
}

export const core = new CoreClient();
