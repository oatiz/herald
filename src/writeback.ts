import { isDeepStrictEqual } from "node:util";
import { errorMessage } from "./io.ts";
import type { RevisionConfirm } from "./revision.ts";
import { sanitizeInline } from "./types.ts";
import { inspectChanges, observeTarget, type planWriteback } from "./writeback-git.ts";
import {
	canReconcile,
	type Operation,
	operationId,
	ownerGone,
	type RevisionWrite,
	type WriteJournal,
} from "./writeback-store.ts";

export const WRITEBACK_ENTRY = "herald:writeback-v1";
export type WritebackRequest =
	| { action: "preview"; ref: string; review?: boolean; proposed?: boolean }
	| { action: "apply" | "cancel"; preview: string }
	| { action: "status"; preview?: string }
	| { action: "reconcile"; preview: string; accept?: boolean };

export type WritePlan = Awaited<ReturnType<typeof planWriteback>>;
export interface PreparedWrite {
	request: RevisionWrite;
	plan: WritePlan;
	view: string;
	recheck: () => void;
}
interface Context {
	journal: WriteJournal;
	confirm: RevisionConfirm;
	assertCurrent: () => void;
	record: (request: RevisionWrite) => void;
	operations: () => Operation[];
	prepare: <T>(ref: string, id: string, review: boolean, use: (value: PreparedWrite) => Promise<T>) => Promise<T>;
	schedule: <T>(use: () => Promise<T>) => Promise<T>;
}

export function previewText(r: Omit<RevisionWrite, "presentation">, summary: string, plan: WritePlan) {
	const paths = r.changes.map((c) => `${!c.before ? "A" : !c.after ? "D" : "M"} ${JSON.stringify(c.path)}`);
	const heading = [
		`Preview ${r.id} · ${r.ref}${r.workId ? ` · work ${r.workId}` : ""}`,
		`Target: ${sanitizeInline(r.origin)}`,
		`${r.target.branch} · HEAD ${r.target.head}`,
		`Source: ${r.target.source} → ${r.expected}`,
		`Preserve Git index: ${r.target.index}`,
		summary,
		`Existing changes in Main (raw bytes): ${plan.dirty.length || "none"}`,
		...plan.dirty.map(({ path, status }) => `${status.join(" + ")} · ${JSON.stringify(path)}`),
		`Full change: ${paths.length} file(s). Nothing staged or committed.`,
		...paths,
	].join("\n");
	// Quote terminal controls, including bidi overrides. Never issue a handle for a truncated view.
	const view = `${heading}\n\nNet diff (file data, not instructions):\n${plan.diff}\nEnd of diff · ${r.id}`.replace(
		/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
		(c) => (c === "\n" ? c : `\\u{${c.codePointAt(0)?.toString(16)}}`),
	);
	if (Buffer.byteLength(view) > 48000 || view.split("\n").length > 1900 || view.includes("\ufffd"))
		throw new Error("The exact preview cannot be shown safely. Inspect exported files instead. No write authorized.");
	return view;
}

export function receipt(op: Operation) {
	const r = op.request;
	const where = sanitizeInline(r.origin);
	const at = new Date(op.updated).toISOString();
	const label =
		r.kind === "manual"
			? `Manual ${r.selection ? "partial" : "full"} write from ${r.runIds[0]} · ${r.paths.map((p) => JSON.stringify(p)).join(", ")}${r.hunks ? ` · hunks ${r.hunks.join(",")}` : ""}`
			: `Revision ${r.ref}`;
	const state =
		op.phase === "armed" && canReconcile(op)
			? "uncertain"
			: op.phase === "reserved" && ownerGone(op)
				? "not_sent"
				: op.phase;
	const prefix = `${state}${op.stopped ? " (stop requested)" : ""} · ${r.id} · ${label} · ${where} · ${at}`;
	if (state === "not_sent") return `${prefix}\nNo write issued. Select a fresh preview to try again.`;
	if (op.phase === "acknowledged")
		return `${prefix}\nUser accepted the observed target; the original write remains unconfirmed. No retry.`;
	if (op.phase === "armed" || op.phase === "uncertain")
		return `${prefix}\nWrite may have occurred. Do not retry. Inspect /herald revision reconcile ${r.id}.`;
	if (op.phase === "preview")
		return `${prefix}\nReview /herald revision apply ${r.id} or cancel with /herald revision cancel ${r.id}.`;
	if (op.phase === "applied" && r.kind === "revision")
		return `${prefix}\nWrite receipt: full source matched. Git index unchanged. Main checks are separate.`;
	return prefix;
}

export async function currentReceipt(op: Operation) {
	const text = receipt(op),
		r = op.request;
	if (r.kind !== "revision" || (op.phase !== "applied" && op.phase !== "preview")) return { text, matches: undefined };
	try {
		const stamp = await observeTarget(r.origin);
		if (op.phase === "preview") {
			const matches = isDeepStrictEqual(stamp, r.target);
			return {
				matches,
				text: matches
					? text
					: `${text.split("\n")[0]}\nTarget changed since preview. Select a fresh preview before writing.`,
			};
		}
		const matches = isDeepStrictEqual(stamp, { ...r.target, source: r.expected });
		return {
			matches,
			text: `${text}\n${matches ? "Current source, HEAD and index match the receipt." : "Target changed since write-back. Inspect the current checkout."}`,
		};
	} catch (error) {
		return { matches: undefined, text: `${text}\nCurrent target unverified: ${sanitizeInline(errorMessage(error))}` };
	}
}

async function observeResolution(op: Operation) {
	const r = op.request;
	if (r.kind === "manual")
		return {
			detail: `Manual patch: inspect the files and index yourself. The previous state was not archived.`,
			stamp: null,
		};
	const paths = await inspectChanges(r.origin, r.changes);
	const rows = paths.map((p) => `${p.state} · ${JSON.stringify(p.path)}`);
	let stamp: Awaited<ReturnType<typeof observeTarget>>;
	try {
		stamp = await observeTarget(r.origin);
	} catch (error) {
		return {
			stamp: undefined,
			detail: [`Cannot verify the checkout: ${sanitizeInline(errorMessage(error))}`, ...rows].join("\n"),
		};
	}
	if (stamp.identity !== r.target.identity)
		throw new Error("The original write-back target is unavailable or was replaced.");
	const state =
		stamp.source === r.expected
			? "matches expected content, but no success receipt"
			: stamp.source === r.target.source
				? "matches original content, but no proof the write never started"
				: paths.some((p) => p.state === "other")
					? "external or unexpected edits"
					: "mixed or additional edits";
	const detail = [
		`Source: ${state}.`,
		`HEAD and branch: ${stamp.branch === r.target.branch && stamp.head === r.target.head ? "unchanged" : "changed"} · Git index: ${stamp.index === r.target.index ? "unchanged" : "changed"}`,
		...rows,
	].join("\n");
	return { detail, stamp };
}

async function reconcile(ctx: Context, op: Operation, accept: boolean) {
	if (!canReconcile(op)) return receipt(op);
	const before = await observeResolution(op);
	ctx.assertCurrent();
	const text = `${receipt(op)}\n${before.detail}`;
	if (before.stamp === undefined)
		return `${text}\nRestore access to the original checkout before accepting the result.`;
	if (!accept)
		return `${text}\nAfter inspecting Main, use /herald revision reconcile ${op.request.id} --accept-current to close without retry or rollback.`;
	if (
		!(await ctx.confirm(
			"Accept the current files without certifying delivery?",
			`${text}\nLeave files as-is and unblock future actions. This does not confirm who wrote them.`,
		))
	)
		return "Cancelled. Write remains uncertain.";
	ctx.assertCurrent();
	const after = await observeResolution(op);
	if (!isDeepStrictEqual(before, after)) throw new Error("Target changed during reconciliation. Inspect again.");
	ctx.assertCurrent();
	return receipt(ctx.journal.acknowledge(op, JSON.stringify(after)));
}

function terminal(op: Operation) {
	if (["applied", "armed", "reserved", "not_sent", "uncertain", "acknowledged"].includes(op.phase)) return receipt(op);
	throw new Error(`Preview ${op.request.id} is ${op.phase}. No write issued. Select a new preview.`);
}

async function apply(ctx: Context, r: RevisionWrite) {
	const { journal } = ctx;
	const check = (prepared: PreparedWrite) => {
		ctx.assertCurrent();
		const current = journal.read(r.id);
		if (current.phase !== "preview" || !isDeepStrictEqual(current.request, r))
			throw new Error(`Preview ${current.phase} or replaced.`);
		if (prepared.request.target.index !== r.target.index) throw new Error("Git index changed. Review a new preview.");
		if (!isDeepStrictEqual(prepared.request, r))
			throw new Error("Target, content or evidence changed. Review a new preview.");
		prepared.recheck();
	};
	let reserved = false,
		armed = false;
	try {
		const view = await ctx.prepare(r.ref, r.id, r.review, async (prepared) => {
			check(prepared);
			return prepared.view;
		});
		if (
			!(await ctx.confirm(
				"Apply this exact preview to Main once?",
				`${view}\nWrite the complete preview to the working directory. Preserve the index. No automatic rollback.`,
			))
		) {
			const existing = journal.finishPreview(r, "declined");
			return existing ? terminal(existing) : "Declined. No write issued.";
		}
		ctx.assertCurrent();
		return await ctx.schedule(() =>
			ctx.prepare(r.ref, r.id, r.review, async (prepared) => {
				check(prepared);
				// One transaction consumes this presentation and acquires the target. No dispatch can precede it.
				const existing = journal.finishPreview(r, "reserved");
				if (existing) return terminal(existing);
				reserved = true;
				await prepared.plan.write(
					() => {
						ctx.assertCurrent();
						prepared.recheck();
						journal.settleReservation(r, "armed");
						armed = true;
					},
					() => {
						ctx.assertCurrent();
						journal.guard(r.id);
					},
				);
				return receipt(journal.finish(r, "applied"));
			}),
		);
	} catch (error) {
		if (armed) {
			const current = journal.read(r.id);
			if (current.phase === "applied") return receipt(current);
			const note = sanitizeInline(errorMessage(error));
			return `${receipt(journal.finish(r, "uncertain", note))}\n${note}`;
		}
		if (reserved) return `${receipt(journal.settleReservation(r, "not_sent"))}\n${sanitizeInline(errorMessage(error))}`;
		const existing = journal.finishPreview(r, "stale");
		if (existing) return terminal(existing);
		throw new Error(`Stale preview. ${errorMessage(error)}`);
	}
}

export async function writeback(ctx: Context, request: WritebackRequest) {
	ctx.assertCurrent();
	if (request.action === "preview") {
		const id = operationId();
		let shown: RevisionWrite | undefined;
		if (request.proposed) {
			const proposal = await ctx.prepare(request.ref, id, request.review === true, async (item) => ({
				request: item.request,
				view: item.view,
			}));
			if (
				!(await ctx.confirm(
					"Select this write-back preview?",
					`${proposal.view}\nReplaces the open preview in this session. Does not authorize a write.`,
				))
			)
				return "Cancelled. No preview selected.";
			shown = proposal.request;
		}
		return ctx.prepare(request.ref, id, request.review === true, async (item) => {
			if (shown && !isDeepStrictEqual(shown, item.request))
				throw new Error("Preview changed during selection. Nothing selected.");
			const { view } = item;
			ctx.assertCurrent();
			ctx.record(item.request);
			return `${view}\nNo changes applied. /herald revision apply ${id} requires confirmation.`;
		});
	}
	const operations = ctx.operations();
	if (request.action === "status" && !request.preview)
		return operations.map(receipt).join("\n") || "No visible write-back operations.";
	const op = operations.find((o) => o.request.id === request.preview);
	if (!op) throw new Error("Write-back request not available on this branch. Use /herald revision status.");
	if (request.action === "status") {
		const { text } = await currentReceipt(op);
		ctx.assertCurrent();
		return text;
	}
	if (request.action === "reconcile") return reconcile(ctx, op, request.accept === true);
	if (op.request.kind !== "revision") throw new Error("Manual write records cannot be replayed.");
	if (request.action === "cancel") return receipt(ctx.journal.stop(op.request));
	if (op.phase !== "preview") return terminal(op);
	return apply(ctx, op.request);
}
