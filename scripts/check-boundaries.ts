import { dirname, join } from "node:path";

const parser = new Bun.Transpiler({ loader: "ts" });
const files = ["index.ts", ...new Bun.Glob("src/**/*.ts").scanSync(".")].sort();
const graph = new Map<string, string[]>();
const errors: string[] = [];

/**
 * Herald v3 strict layered microkernel DAG (<= 14 modules):
 *   Layer 0: src/types.ts, src/io.ts, src/gate.ts
 *   Layer 1: src/core-rpc.ts, src/steering.ts, src/jj.ts, src/peer.ts
 *   Layer 2: src/config.ts
 *   Layer 3: src/plan.ts, src/runner.ts, src/ui.ts
 *   Layer 4: src/child.ts, src/parent.ts
 *   Layer 5: index.ts
 */
const ALLOWED_INTERNAL_IMPORTS: Record<string, ReadonlySet<string>> = {
	"src/types.ts": new Set(),
	"src/io.ts": new Set(),
	"src/gate.ts": new Set(),
	"src/core-rpc.ts": new Set(["src/io.ts"]),
	"src/steering.ts": new Set(["src/types.ts", "src/io.ts"]),
	"src/jj.ts": new Set(["src/io.ts"]),
	"src/peer.ts": new Set(["src/types.ts", "src/io.ts"]),
	"src/config.ts": new Set(["src/types.ts", "src/io.ts", "src/jj.ts"]),
	"src/plan.ts": new Set(["src/types.ts", "src/io.ts", "src/config.ts"]),
	"src/runner.ts": new Set(["src/types.ts", "src/io.ts", "src/config.ts", "src/core-rpc.ts", "src/peer.ts"]),
	"src/ui.ts": new Set(["src/types.ts", "src/io.ts"]),
	"src/child.ts": new Set([
		"src/types.ts",
		"src/io.ts",
		"src/config.ts",
		"src/gate.ts",
		"src/peer.ts",
		"src/runner.ts",
		"src/steering.ts",
	]),
	"src/parent.ts": new Set([
		"src/types.ts",
		"src/io.ts",
		"src/config.ts",
		"src/jj.ts",
		"src/peer.ts",
		"src/plan.ts",
		"src/runner.ts",
		"src/steering.ts",
		"src/ui.ts",
	]),
};

function isAllowedImport(source: string, target: string): boolean {
	if (source === "index.ts") return true;
	if (source === "src/types.ts") return /^(node:util$|typebox(?:\/|$))/.test(target);
	if (source === "src/io.ts") return /^node:(fs|fs\/promises|path)$/.test(target);
	if (target === "@earendil-works/pi-tui") return source === "src/ui.ts";
	if (!target.startsWith("src/")) return true;

	const allowed = ALLOWED_INTERNAL_IMPORTS[source];
	return allowed ? allowed.has(target) : false;
}

for (const file of files) {
	const dependencies = new Set<string>();
	for (const { path } of parser.scan(await Bun.file(file).text()).imports) {
		const target = path.startsWith(".") ? join(dirname(file), path) : path;
		if (!isAllowedImport(file, target)) {
			errors.push(`Forbidden runtime import: ${file} -> ${target}`);
		}
		if (path.startsWith(".")) dependencies.add(target);
	}
	graph.set(file, [...dependencies]);
}

const MAX_MODULES = 16;
if (files.length > MAX_MODULES) {
	errors.push(`Module budget exceeded (${files.length} > ${MAX_MODULES}).`);
}

const MAX_FAN_OUT = 10;
for (const [file, deps] of graph) {
	if (deps.length > MAX_FAN_OUT) {
		errors.push(`Module fan-out budget exceeded (${deps.length} > ${MAX_FAN_OUT}): ${file}`);
	}
}

const visited = new Set<string>();
const stack: string[] = [];

function visit(file: string): void {
	const cycleStart = stack.indexOf(file);
	if (cycleStart >= 0) {
		errors.push(`Runtime cycle: ${[...stack.slice(cycleStart), file].join(" -> ")}`);
		return;
	}
	if (visited.has(file)) return;
	visited.add(file);
	stack.push(file);
	for (const target of graph.get(file) ?? []) {
		if (!graph.has(target)) errors.push(`Unknown source: ${file} -> ${target}`);
		else visit(target);
	}
	stack.pop();
}

for (const file of files) visit(file);
if (errors.length > 0) throw new Error(errors.join("\n"));
console.log(`Verified v3 microkernel boundaries and zero import cycles across ${files.length} modules.`);
