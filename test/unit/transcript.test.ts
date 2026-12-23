import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerChildReporter } from "../../src/child.ts";
import { readTranscript } from "../../src/storage.ts";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function harness() {
	const dir = await mkdtemp(join(tmpdir(), "herald-transcript-"));
	dirs.push(dir);
	const history = [{ id: "old", type: "message", message: { role: "user", content: "old task" } }];
	const ctx = {
		sessionManager: { getBranch: () => history, getEntries: () => history, getSessionFile: () => undefined },
		getContextUsage: () => undefined,
		shutdown() {},
	};
	const handlers = new Map<string, (event: unknown, context: typeof ctx) => unknown>();
	registerChildReporter(
		{ on: handlers.set.bind(handlers), getThinkingLevel: () => "off" } as unknown as ExtensionAPI,
		join(dir, "result.json"),
	);
	const emit = async (name: string, event: unknown = {}) => {
		await handlers.get(name)!(event, ctx);
	};
	return { dir, emit, file: join(dir, "transcript.json"), read: () => readTranscript(dir) };
}

test("only current events appear, with in-place assistant and parallel tool updates", async () => {
	const { emit, read, file } = await harness();
	await emit("session_start");
	const user = { message: { role: "user", content: "new task" } };
	await emit("message_start", user);
	await emit("message_end", user);
	const assistant = (text: string) => ({
		message: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "private" },
				{ type: "image", data: "binary" },
				{ type: "text", text },
			],
		},
	});
	await emit("message_update", assistant("partial"));
	assert.deepEqual(await read(), [
		{ kind: "user", text: "new task" },
		{ kind: "assistant", text: "partial" },
	]);
	await emit("message_end", assistant("\x1b[31mfinal\x1b[0m\x00"));
	const tool = (id: string) => ({ toolCallId: id, toolName: "read", args: { path: id } });
	for (const id of ["a", "b"]) await emit("tool_execution_start", tool(id));
	assert.equal((await read())[2]?.state, "running");
	for (const id of ["b", "a"])
		await emit("tool_execution_end", { ...tool(id), isError: id === "b", result: { content: id } });
	await emit("message_update", assistant("next"));
	await emit("message_update", assistant("latest"));
	await emit("agent_settled");
	assert.deepEqual((await read()).slice(1), [
		{ kind: "assistant", text: "final" },
		{ kind: "tool", text: "read · a\na", state: "ok" },
		{ kind: "tool", text: "read · b\nb", state: "error" },
		{ kind: "assistant", text: "latest" },
	]);
	assert.equal((await stat(file)).mode & 0o077, 0);
});

test("user and tool text exclude non-text parts, and an empty assistant final clears its draft", async () => {
	const { emit, read } = await harness();
	const content = [
		{ type: "text", text: "first" },
		{ type: "image", data: "hidden" },
		null,
		{ type: "text", text: 123 },
		{ type: "thinking", text: "private" },
		{ type: "text", text: "last" },
	];
	await emit("message_end", { message: { role: "user", content } });
	await emit("message_update", { message: { role: "assistant", content: "draft" } });
	await emit("message_end", { message: { role: "assistant", content: [{ type: "toolCall" }] } });
	await emit("tool_execution_end", { toolCallId: "tool", toolName: "read", isError: false, result: { content } });
	assert.deepEqual(await read(), [
		{ kind: "user", text: "first\nlast" },
		{ kind: "tool", text: "read\nfirst\nlast", state: "ok" },
	]);
});

test("missing, malformed and redirected files are ignored", async () => {
	const { read, file } = await harness();
	assert.deepEqual(await read(), []);
	for (const raw of ["{", "{}", '[{"kind":"thinking","text":"x"}]', '[{"kind":"tool","text":"x","state":"bad"}]']) {
		await writeFile(file, raw);
		assert.deepEqual(await read(), []);
	}
	const other = await harness();
	await writeFile(other.file, '[{"kind":"user","text":"elsewhere"}]');
	await rm(file);
	await symlink(other.file, file);
	assert.deepEqual(await read(), []);
});

test("evicts oldest lines by count and total characters", async () => {
	const { read, emit } = await harness();
	const send = (content: string) => emit("message_end", { message: { role: "user", content } });
	for (let i = 0; i < 122; i++) await send(String(i));
	assert.equal((await read()).length, 120);
	assert.equal((await read())[0]?.text, "2");
	for (let i = 0; i < 5; i++) await send("x".repeat(30_000) + i);
	const lines = await read();
	assert.ok(lines.reduce((sum, line) => sum + line.text.length, 0) <= 100_000);
	assert.ok(lines.at(-1)?.text.endsWith("4"));
});
