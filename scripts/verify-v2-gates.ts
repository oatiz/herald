import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { NESTED_DELEGATION_TOOLS } from "../src/config.ts";
import { TASK_AUTHORITIES } from "../src/types.ts";

function run(cmd: string, args: string[]): void {
	execFileSync(cmd, args, { stdio: "inherit" });
}

for (const tool of ["herald", "herald_ctl", "herald_space", "herald_manage", "herald_wait"]) {
	assert.ok(NESTED_DELEGATION_TOOLS.has(tool), `Missing nested delegation exclusion for ${tool}`);
}
assert.deepEqual(TASK_AUTHORITIES, ["read", "artifact", "verify", "write"]);

run("bun", ["run", "check"]);
run("bun", ["run", "check:boundaries"]);
run("bun", ["run", "lint"]);
run("bun", ["run", "format:check"]);
run("bun", ["run", "check:package"]);

const srcFiles = readdirSync("src", { recursive: true }).filter((entry) => String(entry).endsWith(".ts"));
assert.ok(srcFiles.length + 1 <= 46, `TS module budget exceeded: ${srcFiles.length + 1} > 46`);
const bundledDir = "src/bundled-agents";
const bundledCount = existsSync(bundledDir)
	? readdirSync(bundledDir).filter((entry) => entry.endsWith(".md")).length
	: 0;

console.log(
	`v2 gates green: ${srcFiles.length + 1} TS modules (index.ts + ${srcFiles.length} src), ${bundledCount} bundled agents.`,
);
