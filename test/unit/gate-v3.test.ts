import { describe, expect, test } from "bun:test";
import { CausalMutationGate, isReadOnlyShellCommand, normalizeCheckCommand } from "../../src/gate.ts";

describe("CausalMutationGate (src/gate.ts)", () => {
	test("normalizes cd prefix and env assignments across direct bash and codemode", () => {
		const spec = normalizeCheckCommand(
			'cd .scratch/wave2/s2 && CARGO_SLOT_COUNT=2 RUST_BACKTRACE="0" cargo test --locked -p store',
			"/workspace/inai-mono",
		);
		expect(spec.resolvedCwd).toBe("/workspace/inai-mono/.scratch/wave2/s2");
		expect(spec.env).toEqual({ CARGO_SLOT_COUNT: "2", RUST_BACKTRACE: "0" });
		expect(spec.coreCmd).toBe("cargo test --locked -p store");
	});

	test("recognizes read-only git and jj commands without bumping mutationSeq", () => {
		expect(isReadOnlyShellCommand("git status --short && git diff --stat")).toBe(true);
		expect(isReadOnlyShellCommand("cd sub && jj --ignore-working-copy log -n 3")).toBe(true);
		expect(isReadOnlyShellCommand("git diff > out.patch")).toBe(false);
		expect(isReadOnlyShellCommand("rm -rf tmp")).toBe(false);
	});

	test("passes in 0ms when declared checks succeed at latest mutationSeq even with trailing git status", async () => {
		const gate = new CausalMutationGate(
			["cd sub && cargo fmt --all -- --check", "cd sub && FOO=1 cargo test -p core"],
			"/repo",
		);
		gate.recordWriteTool();
		expect(gate.mutationSeq).toBe(1);
		expect(gate.evaluate().verified).toBe(false);

		gate.observeBash("cd sub && cargo fmt --all -- --check", 0);
		gate.observeBash("cd sub && FOO=1 BAR=2 cargo test   -p   core", 0);
		// Trailing read-only inspection must not invalidate verification
		gate.observeBash("cd sub && git status", 0);
		expect(gate.mutationSeq).toBe(1);
		expect(gate.evaluate().verified).toBe(true);

		let rerunCount = 0;
		const res = await gate.verifyOrRunMissing(async () => {
			rerunCount++;
			return { exitCode: 0, output: "" };
		});
		expect(res.verified).toBe(true);
		expect(rerunCount).toBe(0);
	});

	test("invalidates check when a subsequent edit or mutating bash runs, and runs active runner once", async () => {
		const gate = new CausalMutationGate(["bun test"], "/repo");
		gate.recordWriteTool();
		gate.observeBash("bun test", 0);
		expect(gate.evaluate().verified).toBe(true);

		// Post-check mutation invalidates verification
		gate.recordWriteTool();
		expect(gate.evaluate().verified).toBe(false);
		expect(gate.evaluate().pendingChecks).toEqual(["bun test"]);

		const calls: string[] = [];
		const okRes = await gate.verifyOrRunMissing(async (cmd) => {
			calls.push(cmd);
			return { exitCode: 0, output: "1 pass" };
		});
		expect(okRes.verified).toBe(true);
		expect(calls).toEqual(["bun test"]);
	});

	test("categorically blocks repeated done attempts when active check fails (no 2nd-try bypass)", async () => {
		const gate = new CausalMutationGate(["bun run typecheck"], "/repo");
		gate.recordWriteTool();

		const firstTry = await gate.verifyOrRunMissing(async () => ({
			exitCode: 2,
			output: "error TS2322: Type string is not assignable to number",
		}));
		expect(firstTry.verified).toBe(false);
		expect(firstTry.failedCheck).toBe("bun run typecheck");
		expect(firstTry.failedExitCode).toBe(2);

		const secondTry = await gate.verifyOrRunMissing(async () => ({
			exitCode: 2,
			output: "error TS2322: still failing",
		}));
		expect(secondTry.verified).toBe(false);
	});

	test("refuses to spoof passing checks from codemode return text while preserving read-only codemode", () => {
		const gate = new CausalMutationGate(["bun test"], "/repo");
		gate.recordWriteTool();

		// Codemode returning free-form text without exit_code must NEVER mark declared check verified!
		gate.observeCodemode('const r = await tools.bash({ command: "bun test" }); return r.output;', "FAIL 1 test", false);
		expect(gate.evaluate().verified).toBe(false);

		// Direct bash passes the check
		gate.observeBash("bun test", 0, "1 pass");
		expect(gate.evaluate().verified).toBe(true);
		const seqAfterPass = gate.mutationSeq;

		// Read-only codemode bash does not invalidate verified check
		gate.observeCodemode('return (await tools.bash({ command: "git status --short" })).output;', "", false);
		expect(gate.mutationSeq).toBe(seqAfterPass);
		expect(gate.evaluate().verified).toBe(true);

		// Mutating codemode invalidates verified check
		gate.observeCodemode('await tools.write({ path: "src/a.ts", content: "x" });', "ok", false);
		expect(gate.mutationSeq).toBe(seqAfterPass + 1);
		expect(gate.evaluate().verified).toBe(false);
	});
});
