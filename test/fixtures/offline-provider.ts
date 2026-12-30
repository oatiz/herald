import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	getCurrentTools,
	type ToolCall,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function offlineProvider(pi: ExtensionAPI) {
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	let turn = 0;

	pi.registerProvider("fixture", {
		baseUrl: "https://example.invalid",
		apiKey: "offline",
		api: "fixture-api",
		models: [
			{ id: "deep", name: "Deep", reasoning: true, input: ["text"], cost, contextWindow: 128000, maxTokens: 8000 },
			{
				id: "fixture",
				name: "Fixture",
				reasoning: false,
				input: ["text"],
				cost,
				contextWindow: 128000,
				maxTokens: 8000,
			},
		],
		streamSimple(model, context, options) {
			const stream = createAssistantMessageEventStream();
			const call = (name: string, args: ToolCall["arguments"]): ToolCall => ({
				type: "toolCall",
				id: `call-${process.pid}-${turn}`,
				name,
				arguments: args,
			});

			const history = JSON.stringify(context.messages.filter((m) => m.role !== "system"));
			const tools = getCurrentTools(context.messages).map((t) => t.name);
			const isChild = process.env.PI_HERALD_CHILD === "1";

			if (isChild && process.env.PI_HERALD_RESULT) {
				const runDir = dirname(process.env.PI_HERALD_RESULT);
				appendFileSync(join(runDir, "provider-called"), `${model.id}:${options?.reasoning ?? "off"}\n`);
				appendFileSync(join(runDir, "provider-tools.jsonl"), `${JSON.stringify(tools)}\n`);
			}

			turn++;
			let content: AssistantMessage["content"];

			// Scenario 1: Parent background read -> wait -> explicit resume
			if (!isChild && history.includes("e2e-read-and-resume")) {
				if (turn === 1) {
					content = [
						call("herald", {
							background: true,
							tasks: [{ name: "scout", mode: "read", task: "child-read-probe: inspect hello.txt" }],
						}),
					];
				} else if (turn === 2) {
					content = [call("herald_ctl", { action: "wait", target: "scout" })];
				} else if (turn === 3) {
					content = [
						call("herald", {
							tasks: [{ resume: "scout", task: "child-resume-probe: confirm prior context" }],
						}),
					];
				} else {
					content = [{ type: "text", text: "e2e-read-and-resume-done" }];
				}
			} else if (isChild && history.includes("child-resume-probe:")) {
				const remembered = history.includes("hello-world-v3");
				content = [
					call("herald_report", {
						outcome: "done",
						summary: remembered ? "resumed-with-memory" : "missing-memory",
					}),
				];
			} else if (isChild && history.includes("child-read-probe:")) {
				if (turn === 1) {
					content = [call("read", { path: "hello.txt" })];
				} else {
					const hasWriteTool = tools.includes("write") || tools.includes("bash") || tools.includes("herald");
					content = [
						call("herald_report", {
							outcome: "done",
							summary: `read-ok:${history.includes("hello-world-v3")}:isolated-tools:${!hasWriteTool}`,
						}),
					];
				}
			}
			// Scenario 2: Clone write with checks -> apply -> revert + exec disposable probe
			else if (!isChild && history.includes("e2e-clone-apply-revert")) {
				if (turn === 1) {
					content = [
						call("herald", {
							tasks: [
								{
									name: "builder",
									mode: "write",
									isolation: "clone",
									checks: ["test -f feature.txt"],
									task: "child-clone-write: create feature.txt",
								},
								{
									name: "verifier",
									mode: "exec",
									task: "child-exec-probe: create ephemeral-only.txt via bash",
								},
							],
						}),
					];
				} else if (turn === 2) {
					content = [call("herald_ctl", { action: "inspect", target: "builder", includeDiff: true })];
				} else if (turn === 3) {
					content = [call("herald_ctl", { action: "apply", target: "builder" })];
				} else {
					content = [{ type: "text", text: "e2e-clone-applied" }];
				}
			} else if (isChild && history.includes("child-clone-write:")) {
				if (turn === 1) {
					content = [call("write", { path: "feature.txt", content: "new-feature-v3\n" })];
				} else {
					// Note: child intentionally omits running `test -f feature.txt` in bash so CausalMutationGate's active runner inside `herald_report` verifies it!
					content = [call("herald_report", { outcome: "done", summary: "built feature.txt" })];
				}
			} else if (isChild && history.includes("child-exec-probe:")) {
				if (turn === 1) {
					content = [
						call("bash", { command: "printf 'ephemeral\\n' > ephemeral-only.txt && test -f ephemeral-only.txt" }),
					];
				} else {
					content = [call("herald_report", { outcome: "done", summary: "exec probe green" })];
				}
			} else {
				content = [{ type: "text", text: "fallback-complete" }];
			}

			const message: AssistantMessage = {
				role: "assistant",
				content,
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { ...cost, total: 0 } },
				stopReason: content.some((c) => c.type === "toolCall") ? "toolUse" : "stop",
				timestamp: Date.now(),
			};

			queueMicrotask(() => {
				stream.push({ type: "start", partial: message });
				stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
			});
			return stream;
		},
	});
}
