// Deterministic provider for the real Pi CLI + herdr-core integration test. No network.

import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	getCurrentSystemMessage,
	getCurrentTools,
	type ToolCall,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function offline(pi: ExtensionAPI) {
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
				// Tests can give Main a capability that the child registry lacks.
				reasoning: process.env.HERALD_TEST_PARENT_REASONING === "1" && process.env.PI_HERALD_CHILD !== "1",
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
			const child = process.env.PI_HERALD_CHILD === "1";
			if (child && process.env.PI_HERALD_RESULT) {
				const runDir = dirname(process.env.PI_HERALD_RESULT);
				appendFileSync(join(runDir, "provider-called"), `${model.id}:${options?.reasoning ?? "off"}\n`);
				appendFileSync(join(runDir, "provider-tools.jsonl"), `${JSON.stringify(tools)}\n`);
			}
			turn++;
			let content: AssistantMessage["content"];
			if (!child && history.includes("exercise-consult-template")) {
				// A serialized batch must survive the first member's exit in print/JSON hosts.
				const settled =
					history.includes("Consult · complete · 2/2") &&
					history.includes("Use cursor pagination") &&
					history.includes("Stage the rollout");
				if (turn === 1)
					content = [
						call("herald", {
							background: true,
							tasks: [
								{
									purpose: "consult",
									task: "design-question: compare pagination alternatives (preserve legacy clients)",
								},
							],
						}),
					];
				else if (settled && !context.messages.some((m) => m.role === "toolResult" && m.toolName === "herald_manage"))
					content = [call("herald_manage", { action: "list" })];
				else content = [{ type: "text", text: settled ? "synthesized" : "waiting for the consultation" }];
			} else if (!child && history.includes("exercise-consult-pair")) {
				const shared = {
					purpose: "consult",
					task: "design-question: choose a pagination strategy (preserve legacy clients)",
					scope: { access: "read", paths: ["example.txt"] },
				};
				content =
					turn === 1
						? [
								call("herald", {
									tasks: [
										{ ...shared, name: "a", focus: "Architecture", model: "fixture/fixture", thinking: "off" },
										{
											...shared,
											name: "b",
											profile: "reviewer",
											focus: "Risks",
											model: "fixture/deep",
											thinking: "high",
										},
									],
								}),
							]
						: [{ type: "text", text: "complete" }];
			} else if (child && history.includes("design-question:")) {
				if (turn === 1) content = [call("write", { path: "example.txt", content: "changed" })];
				else if (turn === 2) content = [call("read", { path: "example.txt" })];
				else if (turn > 3) content = [{ type: "text", text: "consultation rejected" }];
				else {
					const deep = model.id === "deep";
					const ready =
						history.includes("preserve legacy clients") &&
						history.includes("immutable fixture") &&
						(history.includes("compare pagination alternatives")
							? !/Focus:|Free analysis|自由分析/.test(history)
							: history.includes(deep ? "Focus: Risks" : "Focus: Architecture") &&
								!history.includes(deep ? "Focus: Architecture" : "Focus: Risks")) &&
						context.messages.some((m) => m.role === "toolResult" && m.toolName === "write" && m.isError);
					content = [
						call("herald_report", {
							outcome: "done",
							summary: ready ? "independent answer" : "missing consultation context",
							verification: tools,
							consultation: {
								recommendation: deep ? "Stage the rollout" : "Use cursor pagination",
								rationale: [deep ? "Limit migration failures" : "Keep pages stable"],
								risks: ["Client compatibility"],
							},
						}),
					];
				}
			} else if (!child && history.includes("exercise-prompt-layers")) {
				const sections = getCurrentSystemMessage(context.messages)?.sections;
				const ready =
					sections?.herald_policy?.includes("Mode: lead.") &&
					sections.herald_shared?.includes("fixture-shared") &&
					sections.herald_lead?.includes("fixture-lead") &&
					!sections.herald_strategy &&
					!sections.herald_role;
				const batches: ToolCall["arguments"][][] = [
					[
						{ name: "named", profile: "worker", task: "layer-probe" },
						{ name: "plain", task: "layer-probe" },
					],
					[
						{ resume: "named", task: "layer-probe again" },
						{ name: "branched", fork: true, task: "layer-probe fork" },
					],
				];
				const tasks = batches[turn - 1];
				content = ready && tasks ? [call("herald", { tasks })] : [{ type: "text", text: "complete" }];
			} else if (child && history.includes("layer-probe")) {
				const sections = getCurrentSystemMessage(context.messages)?.sections;
				const summary = JSON.stringify({
					parentHistory: context.messages.some(
						(m) => m.role === "system" && !!(m.sections?.herald_strategy || m.sections?.herald_lead),
					),
					markers: sections?.herald_role?.match(/fixture-\w+/g),
					protocol: sections?.herald_handback?.includes("herald_report"),
					extra: Object.keys(sections ?? {}).filter((key) =>
						["herald_shared", "herald_lead", "herald_policy", "herald_strategy"].includes(key),
					),
				});
				content = [call("herald_report", { outcome: "done", summary })];
			} else if (!child && history.includes("exercise-declared-checks")) {
				content =
					turn === 1
						? [
								call("herald", {
									tasks: [
										{ name: "checked", workId: "proof", task: "verify-the-fixture", checks: ["test -f sample.txt"] },
									],
								}),
							]
						: turn === 2
							? [call("herald", { tasks: [{ purpose: "review", workId: "proof", task: "review-the-fixture" }] })]
							: [{ type: "text", text: "complete" }];
			} else if (child && history.includes("review-saved-change")) {
				const path = ["../changes.diff", "../base/sample.txt", "sample.txt"][turn - 1];
				if (path) content = [call("read", { path })];
				else {
					const reads = context.messages.flatMap((m) =>
						m.role === "toolResult" && m.toolName === "read" && !m.isError ? [JSON.stringify(m.content)] : [],
					);
					const ready =
						reads.length === 3 &&
						reads[0].includes("-original") &&
						reads[0].includes("+revised") &&
						reads[1].includes("original") &&
						reads[2].includes("revised") &&
						!tools.some((t) => ["bash", "edit", "write"].includes(t)) &&
						!history.includes("edit files and run tests");
					content = [
						call("herald_report", {
							outcome: "done",
							summary: ready ? "reviewed original to revised" : `missing inputs: ${JSON.stringify(reads)}`,
							review: { verdict: ready ? "pass" : "inconclusive" },
						}),
					];
				}
			} else if (child && history.includes("revise-the-fixture")) {
				if (turn === 1)
					content = [call("bash", { command: 'test "$(cat sample.txt)" = fixture && printf revised > sample.txt' })];
				else if (turn === 2) content = [call("bash", { command: "test -f sample.txt" })];
				else content = [call("herald_report", { outcome: "done", summary: "edited saved input" })];
			} else if (child && history.includes("verify-the-fixture")) {
				if (turn === 1) content = [call("write", { path: "sample.txt", content: "fixture" })];
				else if (turn === 2) content = [call("bash", { command: "test -f sample.txt" })];
				else if (turn === 3) content = [call("bash", { command: "git status --short" })];
				else
					content = [
						call("herald_report", {
							outcome: "done",
							summary: history.includes("Declared checks") ? "received checks" : "missing checks",
						}),
					];
			} else if (child && history.includes("review-the-fixture")) {
				content = [
					call("herald_report", { outcome: "done", summary: "reviewed fixture", review: { verdict: "pass" } }),
				];
			} else if (!child && history.includes("exercise-report-integrity")) {
				content =
					turn === 1
						? [
								call("herald", {
									tasks: ["cut", "conflict", "verified", "question"].map((name) => ({
										...(name === "question" ? { scope: { access: "read", paths: ["fixtures/contract"] } } : {}),
										name,
										profile: "worker",
										task: `report-case:${name}`,
									})),
								}),
							]
						: [{ type: "text", text: "complete" }];
			} else if (child && history.includes("report-case:question")) {
				content = [
					call("herald_report", {
						outcome: "blocked",
						summary: "The existing project has two fixture formats.",
						attention: {
							kind: "missing-context",
							question: history.includes("fixtures/contract") ? "Which fixture version?" : "Scope missing",
							canContinue: false,
							evidence: ["v1 and v2"],
						},
					}),
				];
			} else if (child && history.includes("report-case:cut")) {
				content = [{ type: "text", text: "Status: done\nThe last assertion was" }];
			} else if (child && history.includes("report-case:conflict")) {
				content = [
					call("herald_report", { outcome: "done", summary: "Code ready", blockers: ["Missing test fixture"] }),
				];
			} else if (!child && history.includes("exercise-lead-contract")) {
				const workId = "pagination";
				const check = context.messages.some(
					(m) => m.role === "system" && m.sections?.herald_policy?.includes("Mode: lead."),
				);
				if (turn === 1 && check) {
					content = [
						call("herald", {
							tasks: [
								{
									name: "writer",
									workId,
									profile: "worker",
									task: "contract:implement preserve cursor local only pagination tests",
									scope: { access: "write", paths: ["orders.ts"] },
								},
							],
						}),
					];
				} else if (turn === 2 && history.includes("task delivered")) {
					content = [
						call("herald", {
							tasks: [
								{
									name: "inspect",
									purpose: "review",
									profile: "worker",
									task: "contract:review",
									workId,
								},
							],
						}),
					];
				} else if (turn === 3) {
					content = [call("herald_ctl", { action: "query", view: "group", target: workId })];
				} else content = [{ type: "text", text: "complete" }];
			} else if (child && history.includes("contract:implement")) {
				const received = ["preserve cursor", "local only", "pagination tests", "orders.ts"].every((value) =>
					history.includes(value),
				);
				content = [
					call("herald_report", {
						outcome: "done",
						summary: received ? "task delivered" : "missing context",
						verification: ["fixture passed"],
					}),
				];
			} else if (child && history.includes("contract:review")) {
				content = [
					call("herald_report", {
						outcome: "done",
						summary: "checked the current change",
						review: {
							verdict: "changes-requested",
							reviewedRevision: "fixture-v1",
							findings: [{ blocking: true, description: "Missing edge case" }],
						},
					}),
				];
			} else if (!child && history.includes("exercise-thinking-only")) {
				content =
					turn === 1
						? [call("herald", { tasks: [{ task: "check launch effort", thinking: "high" }] })]
						: [{ type: "text", text: "complete" }];
			} else if (!child && history.includes("exercise-close-model")) {
				content =
					turn === 1
						? [call("herald", { tasks: [{ name: "mistyped", model: "fixture/fixtur", task: "do not launch" }] })]
						: [{ type: "text", text: "complete" }];
			} else if (!child && history.includes("exercise-late-steer")) {
				content =
					turn === 1
						? [
								call("herald", {
									tasks: ["plain", "explicit", "tool"].map((name) => ({
										name,
										task: `late-steer-${name}`,
										profile: "worker",
									})),
								}),
							]
						: [{ type: "text", text: "complete" }];
			} else if (child && history.includes("late-steer-")) {
				const reminder = context.messages.some(
					(m) => m.role === "system" && m.sections?.herald_handback?.includes("fresh outcome"),
				);
				if (turn === 1)
					content = [call("herald_report", { outcome: "done", summary: "before steer", verification: ["first"] })];
				else if (!reminder || !history.includes("please revise"))
					content = [{ type: "text", text: "missing reminder or steer" }];
				else if (history.includes("late-steer-tool"))
					content = [call("herald_report", { outcome: "partial", summary: "revised" })];
				else
					content = [
						{ type: "text", text: history.includes("late-steer-explicit") ? "Status: blocked\nrevised" : "revised" },
					];
			} else if (!child && history.includes("exercise-delivery")) {
				const workId = "delivery";
				if (turn === 1)
					content = [
						call("herald", {
							tasks: [
								{
									name: "look",
									task: "Find constraints",
									workId,
									scope: { access: "read" },
									context: { decisions: ["keep-previous-api"] },
								},
								{
									name: "build",
									task: "Prepare change",
									workId,
									workGoal: "Prepare the checkout change",
									after: ["look"],
									checks: ["touch MUST_NOT_RUN"],
								},
							],
						}),
					];
				else if (turn <= 4)
					content = [
						turn === 2
							? call("herald_ctl", { action: "query", view: "group", target: workId })
							: turn === 3
								? call("herald_ctl", { action: "query", view: "status", target: `group:${workId}` })
								: call("herald_space", { action: "status", group: workId }),
					];
				else if (turn === 5) content = [call("herald_ctl", { action: "stop" })];
				else content = [{ type: "text", text: "complete" }];
			} else if (child && turn === 1 && history.includes("keep-previous-api")) {
				content = [call("herald_report", { outcome: "done", summary: "received decision" })];
			} else if (child && history.includes("v2-verify-ephemeral")) {
				const hasContract = Boolean(
					getCurrentSystemMessage(context.messages)?.sections?.herald_contract?.includes("CONTRACT_SENTINEL_V2"),
				);
				if (turn === 1) {
					content = [call("write", { path: "ephemeral-scratch.txt", content: "disposable\n" })];
				} else {
					content = [
						call("herald_report", {
							outcome: "done",
							summary: hasContract ? "verify-ok-with-contract" : "missing-contract",
							verification: tools,
						}),
					];
				}
			} else if (child && history.includes("v2-artifact-scalar")) {
				const hasContract = Boolean(
					getCurrentSystemMessage(context.messages)?.sections?.herald_contract?.includes("CONTRACT_SENTINEL_V2"),
				);
				if (turn === 1) {
					content = [
						call("herald_artifact", {
							path: "summary.md",
							mode: "overwrite",
							content: "# V2 Artifact\nContract verified.\n",
						}),
					];
				} else {
					content = [
						call("herald_report", {
							outcome: "done",
							summary: hasContract ? "artifact-ok-with-contract" : "missing-contract",
							verification: tools,
						}),
					];
				}
			} else if (child && history.includes("v2-write-a")) {
				if (turn === 1) {
					content = [call("write", { path: "a.txt", content: "v2-from-writer-a\n" })];
				} else {
					content = [call("herald_report", { outcome: "done", summary: "wrote-a" })];
				}
			} else if (child && history.includes("v2-write-b")) {
				if (turn === 1) {
					content = [call("write", { path: "b.txt", content: "v2-from-writer-b\n" })];
				} else {
					content = [call("herald_report", { outcome: "done", summary: "wrote-b" })];
				}
			} else if (child && turn === 1 && history.includes("large-handback")) {
				content = [
					call("herald_report", {
						outcome: "partial",
						summary: "Long evidence",
						blockers: ["Pending decision"],
						verification: ["check result ".repeat(2100), "end-of-evidence"],
					}),
				];
			} else if (child && turn === 1) {
				const summary =
					history.includes("second-brief") && history.includes("first-brief") ? "restored-session" : "fresh-session";
				content = [call("herald_report", { outcome: "done", summary, verification: tools })];
			} else if (!child && history.includes("exercise-v2-codemode-combine")) {
				if (turn === 1) {
					content = [
						call("codemode", {
							code: [
								"const out = await tools.herald({",
								"  background: true,",
								"  tasks: [",
								'    { name: "wa", group: "v2-cm", authority: "write", space: "worktree", task: "v2-write-a" },',
								'    { name: "wb", group: "v2-cm", authority: "write", space: "worktree", task: "v2-write-b" },',
								"  ],",
								"});",
								"return { ok: out.ok, background: out.background, names: out.runs.map((r) => r.name) };",
							].join("\n"),
						}),
					];
				} else if (turn === 2) {
					content = [call("herald_ctl", { action: "wait" })];
				} else if (turn === 3) {
					content = [
						call("codemode", {
							code: [
								'const q = await tools.herald_ctl({ action: "query", view: "status", target: ["wa", "wb"] });',
								"const snaps = q.runs.map((r) => r.snapId);",
								'const comb = await tools.herald_space({ action: "combine", target: snaps, group: "v2-cm" });',
								'const staged = await tools.herald_space({ action: "stage", target: comb.snapId, group: "v2-cm" });',
								"return { ok: comb.ok, snapId: comb.snapId, stagedSnapId: staged.snapId, inputSnaps: snaps };",
							].join("\n"),
						}),
					];
				} else {
					content = [{ type: "text", text: "codemode-combine-complete" }];
				}
			} else if (!child && history.includes("exercise-solo")) {
				const declared = tools.filter((name) => name.startsWith("herald"));
				if (turn === 1 && declared.length === 1 && declared[0] === "herald") {
					const tasks = ["large-handback", "large-handback-2", "last"].map((task) => ({
						task,
						name: task,
						profile: "worker",
					}));
					content = [
						call("codemode", { code: `return await tools.herald(${JSON.stringify({ background: true, tasks })})` }),
					];
				} else if (turn === 2 && declared.includes("herald_ctl")) {
					content = [call("herald_ctl", { action: "wait", target: ["large-handback", "large-handback-2", "last"] })];
				} else if (turn === 3 && declared.includes("herald_ctl")) {
					content = [call("herald_ctl", { action: "query", view: "result", target: "large-handback" })];
				} else {
					content = [{ type: "text", text: `fixture turn ${turn}, declared: ${declared}` }];
				}
			} else if (!child && turn === 1) {
				const request = { name: "api", task: "first-brief" };
				const profile = history.includes("exercise-template") ? "coder" : "worker";
				const task = history.includes("exercise-default") ? request : { ...request, profile };
				content = [call("herald", { background: true, tasks: [task] })];
			} else if (!child && turn === 2) {
				content = [call("herald_ctl", { action: "wait", target: "api", until: "any" })];
			} else if (!child && turn === 3 && history.includes("fresh-session")) {
				const followup = { resume: "api", task: "second-brief" };
				const request = history.includes("exercise-model")
					? { ...followup, model: "fixture/deep", thinking: "high" }
					: followup;
				content = [call("herald", { background: true, tasks: [request] })];
			} else {
				content = [{ type: "text", text: `fixture turn ${turn}` }];
			}
			const stopReason =
				content[0]?.type === "toolCall" ? "toolUse" : child && history.includes("report-case:cut") ? "length" : "stop";
			const message: AssistantMessage = {
				role: "assistant",
				content,
				provider: model.provider,
				model: model.id,
				api: model.api,
				timestamp: Date.now(),
				stopReason,
				usage: { ...cost, input: 10, output: 5, totalTokens: 15, cost: { ...cost, total: 0 } },
			};
			stream.push({ type: "start", partial: message });
			stream.push({ type: "done", reason: stopReason, message });
			stream.end(message);
			return stream;
		},
	});
}
