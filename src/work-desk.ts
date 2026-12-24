import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { errorMessage } from "./io.ts";
import type { HeraldManager } from "./manager.ts";
import { checkExecutor, runMainChecks } from "./operations.ts";
import type { RepairOptions } from "./repair.ts";
import { textPrefix } from "./types.ts";
import { evaluateVersionCapabilities, pendingPreviewId, workDeskStepAdvice, workDeskTone } from "./work.ts";
import { WorkScreen, type WorkScreenPage } from "./work-screen.ts";
import { confirmWriteback } from "./writeback-ui.ts";

type Detail = Awaited<ReturnType<HeraldManager["workDetail"]>>;
type Version = Detail["versions"][number];
type Action = WorkScreenPage["actions"][number];

function source(version: Version) {
	return version.kind === "combined" ? "Combined" : version.kind === "derived" ? "Derived" : "Saved";
}

function versionSummary(v: Version) {
	return `${source(v)} · checks: ${v.hasChecks ? v.check.state : "none"} · review: ${v.review.state}`;
}

function versionTone(v: Version) {
	return v.check.state === "failed" || v.review.state === "changes-requested" ? "error" : "text";
}

function versionIntro(v: Version) {
	const failure = v.check.record?.failure;
	return [`${v.ref} · ${v.names}`, failure && `Check output: ${JSON.stringify(failure.message)}`]
		.filter(Boolean)
		.join("\n");
}

function partners(left: Version, versions: Version[]) {
	return versions.filter(
		(right) => right.kind === "saved" && left.author !== right.author && (!left.group || left.group !== right.group),
	);
}

function viewText(text: string) {
	const prefix = textPrefix(text, 64 * 1024, 2000);
	return prefix === text ? text : `${prefix}\n[Display clipped. Use revision export for complete files.]`;
}

export class WorkDesk {
	readonly screen: WorkScreen;
	private readonly lifetime = new AbortController();
	private back: () => void;
	private busy = false;

	constructor(
		tui: TUI,
		theme: Theme,
		private readonly workId: string,
		private readonly manager: HeraldManager,
		private readonly ctx: ExtensionContext,
		private readonly pi: ExtensionAPI,
		private readonly leave: () => void,
		private readonly agent: (id?: string) => void,
		private readonly close: () => void,
	) {
		this.back = leave;
		this.screen = new WorkScreen(tui, theme, this.loading("Inspecting work"), () => this.back());
		this.refresh();
	}

	dispose() {
		this.lifetime.abort();
	}

	private loading(summary: string): WorkScreenPage {
		return { title: `Work · ${this.workId}`, summary: `${summary}…`, tone: "text", body: "", actions: [], busy: true };
	}

	private show(page: WorkScreenPage, back = this.leave) {
		if (this.lifetime.signal.aborted) return;
		this.back = back;
		this.screen.setPage(page);
	}

	refresh() {
		void this.perform("Inspecting work", async () => this.goal(await this.manager.workDetail(this.workId)));
	}

	private async perform(label: string, run: () => Promise<void>) {
		if (this.busy || this.lifetime.signal.aborted) return;
		this.busy = true;
		this.show(this.loading(label));
		try {
			await run();
		} catch (error) {
			this.show({
				title: `Work · ${this.workId}`,
				summary: `${label} unavailable`,
				tone: "error",
				body: viewText(errorMessage(error)),
				actions: [{ label: "Refresh work", run: () => this.refresh() }],
			});
		} finally {
			this.busy = false;
		}
	}

	private readonly ask = (title: string, body: string, signal?: AbortSignal) =>
		confirmWriteback(
			this.ctx,
			title,
			body,
			signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal,
		);

	private command(label: string, run: () => Promise<string>, back = () => this.refresh()): Action {
		return {
			label,
			run: () =>
				void this.perform(label, async () => {
					const body = await run();
					this.show(
						{
							title: `Work · ${this.workId}`,
							summary: label,
							tone: "text",
							body: viewText(body),
							actions: [{ label: "Back", run: back }],
						},
						back,
					);
				}),
		};
	}

	private combine(a: Version, b: Version) {
		return this.command(`Combine ${a.names} + ${b.names}`, () =>
			this.manager.revision({ action: "compose", refs: [a.ref, b.ref] }, this.ask),
		);
	}

	private goal(detail: Detail) {
		const { guide, shortcuts, integration, ready, versions, writes } = detail;
		const { next } = guide;
		const actions: Action[] = [];
		const add = (action: Action, primary = false) => {
			if (primary) actions.unshift({ ...action, recommended: true });
			else actions.push(action);
		};
		const selected = "ref" in next ? versions.find((v) => v.ref === next.ref) : undefined;
		if (selected && "ref" in next) {
			const options = this.versionOptions(detail, selected);
			const action = next.kind !== "version" ? options[next.kind] : undefined;
			if (action) add(action, true);
			if (next.kind !== "fix" && options.fix) add(options.fix);
			if (next.kind !== "review" && shortcuts.review === selected.ref && options.review) add(options.review);
			if (next.kind === "fix") add(this.draft(selected.ref, "repair"));
			if ("parentRef" in selected.item)
				add(
					this.command("Inspect repair diff", () =>
						this.manager.revision({ action: "diff", ref: selected.ref, step: true }, this.ask),
					),
				);
		}
		if (next.kind === "reconcile") {
			add(
				this.command("Inspect uncertain write", () =>
					this.manager.writeback({ action: "reconcile", preview: next.preview }, this.ctx),
				),
				true,
			);
		}
		const preview = pendingPreviewId(writes);
		if (preview) {
			if (next.kind === "apply")
				add(
					this.command(`Review & apply · ${preview}`, () =>
						this.manager.writeback({ action: "apply", preview }, this.ctx, { dialog: this.lifetime.signal }),
					),
					true,
				);
			add(
				this.command(`Cancel preview · ${preview}`, () =>
					this.manager.writeback({ action: "cancel", preview }, this.ctx),
				),
				next.kind === "cancel",
			);
		}
		const { joint } = shortcuts;
		if (joint) {
			add(
				{
					label: "Start joint check",
					run: () =>
						void this.perform("Preparing joint check", async () => {
							const result = await this.manager.jointCheck(
								joint,
								this.ctx,
								checkExecutor(this.pi),
								this.lifetime.signal,
								(message) =>
									this.show({
										...this.loading(message),
										body: "Esc leaves this view. It does not stop the approved check.",
									}),
							);
							if (this.lifetime.signal.aborted) return;
							if (result.kind === "checked") {
								this.goal(await this.manager.workDetail(this.workId));
								return;
							}
							const body =
								result.kind === "declined"
									? "Nothing saved. No commands ran."
									: [
											result.kind === "conflict"
												? "The changes conflict. Inspect these paths:"
												: "The inputs cancel each other out.",
											...(result.kind === "conflict" ? result.paths.map((p) => JSON.stringify(p)) : []),
											"Both inputs are saved. No combined version was published. No commands ran.",
										].join("\n");
							const back = () => this.refresh();
							this.show(
								{
									title: `Work · ${this.workId}`,
									summary: result.kind === "declined" ? "Joint check cancelled" : "Joint check stopped",
									tone: result.kind === "conflict" ? "warning" : "text",
									body: viewText(body),
									actions: [{ label: "Back to work", run: back }],
								},
								back,
							);
						}),
				},
				next.kind === "joint",
			);
			const [left, right] = joint.inputs.map((input) => versions.find((v) => v.ref === input.ref));
			if (left && right && next.kind !== "compose") add(this.combine(left, right));
		}
		if (next.kind === "compose") {
			const left = versions.find((v) => v.ref === next.left),
				right = versions.find((v) => v.ref === next.right);
			if (left && right) add(this.combine(left, right), true);
		}
		if (this.ctx.isProjectTrusted() && integration.state !== "unavailable") {
			add(
				this.command("Run Main checks", () =>
					runMainChecks(this.manager, this.ctx, checkExecutor(this.pi), this.workId, undefined, this.ask),
				),
				next.kind === "main",
			);
		}
		for (const run of ready)
			add(
				this.command(
					`Save result · ${run.name} · ${run.files} ${run.files === 1 ? "file" : "files"} (+${run.additions} -${run.deletions})`,
					() => this.manager.revision({ action: "save", agent: run.id }, this.ask),
				),
				next.kind === "save" && next.runId === run.id,
			);
		const ordered = versions.toSorted(
			(a, b) =>
				Number(b === selected) - Number(a === selected) || Number(a.kind === "saved") - Number(b.kind === "saved"),
		);
		for (const v of ordered) {
			const status = v.hasChecks ? v.check.state : "no checks";
			add(
				{ label: `${source(v)} · ${status} · ${v.names} · ${v.ref}`, run: () => this.version(detail, v) },
				next.kind === "version" && selected === v,
			);
		}
		const title = `Work · ${this.workId} · snapshot`;
		const back = () => this.goal(detail);
		add({ label: "Open focused agent", run: () => this.agent(detail.focus) }, next.kind === "agent");
		add(
			{
				label: "Inspect all evidence",
				run: () =>
					this.show(
						{
							title,
							summary: "Full assessment",
							tone: "text",
							body: viewText(detail.text),
							actions: [{ label: "Back", run: back }],
						},
						back,
					),
			},
			next.kind === "evidence",
		);
		add(this.command("Save Markdown report", () => this.manager.report(this.workId, true)));
		const tone = workDeskTone(next, integration.state);
		const body: string[] = [];
		if (detail.goal) body.push(`Goal: ${detail.goal}`);
		if (detail.strategy) body.push(`Strategy: ${detail.strategy}`);
		if (selected) {
			if ("parentRef" in selected.item) {
				const parent = selected.item.parentRef;
				const previous = versions.find((v) => v.ref === parent);
				body.push(`Before: ${parent} · ${previous?.check.state ?? "unavailable"}`);
				if (previous?.check.record?.failure)
					body.push(`Previous output: ${JSON.stringify(previous.check.record.failure.message)}`);
				body.push(`After: ${versionIntro(selected)}`);
			} else body.push(versionIntro(selected));
			if (selected.review.blocking) body.push(`Blocking: ${JSON.stringify(selected.review.blocking)}`);
		}
		if (integration.state === "failed" && integration.record?.failure)
			body.push(`Check output: ${JSON.stringify(integration.record.failure.message)}`);
		body.push(...workDeskStepAdvice(guide, { ready, versions }));
		if (
			detail.latest?.request.kind === "revision" &&
			["applied", "preview", "uncertain", "armed"].includes(detail.latest.phase)
		) {
			const { ref, id } = detail.latest.request;
			body.push(`${detail.latest.phase} · ${ref} · ${id}`);
			if (detail.latest.phase === "applied" && detail.observed?.matches === false)
				body.push("Target changed since write-back.");
		}
		if (detail.origin) body.push(`Project: ${detail.origin}`);
		this.show({ title, summary: guide.summary, tone, body: viewText(body.join("\n")), actions });
	}

	private fix(ref: string): Action {
		return {
			label: "Repair one file & recheck",
			run: () =>
				void this.perform("Finding eligible files", async () => {
					const options = await this.manager.repairOptions(this.workId, ref);
					this.show(
						{
							title: `Work · ${this.workId}`,
							summary: "Choose one file to repair",
							tone: "text",
							body: viewText(
								[
									`Failed version: ${ref}`,
									...(options.record.failure
										? [`Check output: ${JSON.stringify(options.record.failure.message)}`]
										: []),
									"Choose a file changed by the original writers. Review the model, task and checks before starting.",
								].join("\n"),
							),
							actions: options.paths.map((file) => ({
								label: `Review plan · ${file}`,
								run: () => void this.perform("Preparing repair", () => this.runRepair(options, file)),
							})),
						},
						() => this.refresh(),
					);
				}),
		};
	}

	private async runRepair(options: RepairOptions, file: string) {
		const result = await this.manager.repairOnce(
			options,
			file,
			this.ctx,
			checkExecutor(this.pi),
			this.lifetime.signal,
			(message) =>
				this.show({
					...this.loading(message),
					body: "Esc leaves this view. Open Agents to inspect or stop the worker.",
				}),
		);
		if (this.lifetime.signal.aborted) return;
		if (result.kind === "checked") {
			this.goal(await this.manager.workDetail(this.workId));
			return;
		}
		const back = () => this.refresh();
		this.show(
			{
				title: `Work · ${this.workId}`,
				summary: result.kind === "declined" ? "Repair cancelled" : "Repair stopped",
				tone: result.kind === "declined" ? "text" : "warning",
				body: viewText(result.kind === "declined" ? "No worker started. No checks ran." : result.message),
				actions: [{ label: "Back to work", run: back }],
			},
			back,
		);
	}

	private versionOptions(detail: Detail, v: Version) {
		const { ref, check, review } = v;
		const caps = evaluateVersionCapabilities(
			{ ref, hasChecks: v.hasChecks, checkState: check.state, reviewState: review.state },
			detail.writes,
			detail.shortcuts.repair,
		);
		return {
			check: caps.canCheck
				? this.command("Run isolated checks", () =>
						this.manager.revision({ action: "check", ref, execute: checkExecutor(this.pi) }, this.ask),
					)
				: undefined,
			fix: caps.canFix ? this.fix(ref) : undefined,
			repair: caps.canRepair ? this.draft(ref, "repair") : undefined,
			review: caps.canReview ? this.draft(ref, "review") : undefined,
			changes: caps.canRequestChanges ? this.draft(ref, "changes") : undefined,
			preview: caps.canPreview
				? this.command("Select write-back preview", () =>
						this.manager.writeback(
							{ action: "preview", ref, review: review.state === "pass", proposed: true },
							this.ctx,
							{ dialog: this.lifetime.signal },
						),
					)
				: undefined,
		};
	}

	private version(detail: Detail, v: Version) {
		const { ref, check, review } = v;
		const reopen = () => this.version(detail, v);
		const actions = [
			this.command("Inspect complete change", () => this.manager.revision({ action: "diff", ref }, this.ask), reopen),
		];
		if (v.kind === "derived")
			actions.push(
				this.command(
					"Inspect last step",
					() => this.manager.revision({ action: "diff", ref, step: true }, this.ask),
					reopen,
				),
			);
		const { delivered } = evaluateVersionCapabilities(
			{ ref, hasChecks: v.hasChecks, checkState: check.state, reviewState: review.state },
			detail.writes,
			detail.shortcuts.repair,
		);
		for (const action of Object.values(this.versionOptions(detail, v))) if (action) actions.push(action);
		if (v.kind === "saved") for (const other of partners(v, detail.versions)) actions.push(this.combine(v, other));
		this.show(
			{
				title: `Work · ${this.workId}`,
				summary: versionSummary(v),
				tone: versionTone(v),
				body: viewText(
					[
						versionIntro(v),
						delivered ? "Write receipt recorded. See Work for current Main checks." : "Isolated evidence only.",
						review.text,
						check.text,
					].join("\n"),
				),
				actions,
			},
			() => this.goal(detail),
		);
	}

	private draft(ref: string, kind: "repair" | "review" | "changes"): Action {
		return {
			label: kind === "changes" ? "Draft a change request in Pi" : `Draft ${kind} request in Pi`,
			run: () => {
				if (this.ctx.ui.getEditorText()) {
					this.show(
						{
							title: `Work · ${this.workId}`,
							summary: "Keep your existing draft",
							tone: "warning",
							body: "The Pi editor is not empty. Clear or save your text before drafting a request.",
							actions: [],
						},
						() => this.refresh(),
					);
					return;
				}
				const request = {
					repair:
						"Inspect the failed checks or review findings. Propose a scoped repair from this exact base. Do not change Main.",
					review: "Request a fresh read-only independent review of this exact base with purpose: review.",
					changes: "Start from this exact base. Do not change Main. Requested changes: ",
				}[kind];
				this.ctx.ui.setEditorText(
					`Use Herald for work ${this.workId}, base ${ref}. Read the current Work assessment first. ${request}`,
				);
				this.close();
			},
		};
	}
}
