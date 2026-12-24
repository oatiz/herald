import { isDeepStrictEqual } from "node:util";
import { composePrepared, prepareRetention, type RetentionPlan, retainPrepared } from "./revision.ts";

export interface JointSource {
	runId: string;
	agentId: string;
	name: string;
	ref?: string;
}

interface JointContext {
	session: string;
	parentId: string;
	origin: string;
	workId: string;
	goal?: string;
	inputs: [JointSource, JointSource];
	commands: string[];
	onProgress?: (message: string) => void;
	assertCurrent(): void;
	confirm(title: string, body: string): Promise<boolean>;
}

function presentation(ctx: JointContext, plans: RetentionPlan[]) {
	return [
		`Work: ${ctx.workId}${ctx.goal ? ` · ${JSON.stringify(ctx.goal)}` : ""}`,
		`Project: ${JSON.stringify(ctx.origin)}`,
		"Keep both full inputs, combine them and check in a fresh copy.",
		...plans.flatMap((plan, i) => [
			`${i + 1}. ${plan.saved ? "Reuse" : "Save"} ${JSON.stringify(ctx.inputs[i].name)} · ${plan.ref}`,
		]),
		"",
		"Bash commands in order, once each. Stop on conflict or first failure:",
		...ctx.commands.map((cmd) => `$ ${cmd}`),
		"",
		"Includes unchanged and uncommitted files. Private archives remain until released. A short diagnostic may be saved.",
		"Local Bash is not a sandbox. Commands can access other files, credentials and the network.",
		"No automatic repair, review, write-back or Main checks.",
		"",
		`Common base: ${plans[0].base}`,
		...plans.flatMap((plan, i) => [`${i + 1}. Run: ${plan.owner.runId}`, `   Result: ${plan.result}`]),
	].join("\n");
}

// The caller pins both runs and workspaces throughout preparation, consent, publication and checking.
export async function prepareJointCandidate(ctx: JointContext) {
	const { session, parentId, origin, assertCurrent } = ctx;
	const prepare = async (input: JointSource) => {
		const { runId, agentId } = input;
		const plan = await prepareRetention(session, { parentId, origin, runId, agentId }, assertCurrent);
		if ((plan.saved ? plan.ref : undefined) !== input.ref) throw new Error("Saved inputs changed. Refresh Work.");
		return plan;
	};
	const [a, b] = ctx.inputs;
	const left = await prepare(a),
		right = await prepare(b);
	if (left.base !== right.base)
		throw new Error("Different Git bases. Inspect both inputs separately. No commands ran.");
	assertCurrent();
	if (!(await ctx.confirm("Start joint check?", presentation(ctx, [left, right]))))
		return { kind: "declined" as const };
	assertCurrent();
	// Revalidate both before publishing either. A changed second checkout must not leave a new first archive.
	ctx.onProgress?.("Verifying and saving both inputs");
	const currentLeft = await prepare(a),
		currentRight = await prepare(b);
	if (!isDeepStrictEqual([left, right], [currentLeft, currentRight]))
		throw new Error("Joint inputs changed. Refresh Work.");
	assertCurrent();
	await retainPrepared(session, left, assertCurrent);
	await retainPrepared(session, right, assertCurrent);
	assertCurrent();
	ctx.onProgress?.("Combining in a private Git repository");
	return composePrepared(
		session,
		[
			{ ...left.owner, ref: left.ref },
			{ ...right.owner, ref: right.ref },
		],
		assertCurrent,
	);
}
