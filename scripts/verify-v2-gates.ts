import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { NESTED_DELEGATION_TOOLS } from "../src/config.ts";
import { HERALD_CTL_ACTIONS, TASK_MODES } from "../src/types.ts";

function run(cmd: string, args: string[]): void {
	execFileSync(cmd, args, { stdio: "inherit" });
}

for (const tool of [
	"herald",
	"herald_ctl",
	"herald_space",
	"herald_manage",
	"herald_wait",
	"subagent",
	"subagent_herdr",
]) {
	assert.ok(NESTED_DELEGATION_TOOLS.has(tool), `Missing nested delegation exclusion for ${tool}`);
}
assert.deepEqual(TASK_MODES, ["read", "exec", "write"]);
assert.deepEqual(HERALD_CTL_ACTIONS, ["wait", "inspect", "steer", "stop", "apply", "revert", "clean", "contract"]);
assert.equal(existsSync("src/bundled-agents"), false, "Herald core must ship zero bundled agents.");

run("bun", ["run", "check"]);
run("bun", ["run", "check:boundaries"]);
run("bun", ["run", "lint"]);
run("bun", ["run", "format:check"]);
run("bun", ["run", "check:package"]);

const srcFiles = readdirSync("src", { recursive: true }).filter((entry) => String(entry).endsWith(".ts"));
assert.ok(srcFiles.length + 1 <= 16, `TS module budget exceeded: ${srcFiles.length + 1} > 16`);

console.log(
	`Herald v3 gates green: ${srcFiles.length + 1} TS modules (index.ts + ${srcFiles.length} src), 2 parent tools.`,
);
