import { dirname, join } from "node:path";

// Use the same TypeScript loader as the tests. Type-only references do not load a module.
const parser = new Bun.Transpiler({ loader: "ts" });
const files = ["index.ts", ...new Bun.Glob("src/**/*.ts").scanSync(".")].sort();
const graph = new Map<string, string[]>();
const errors: string[] = [];

/**
 * Runtime dependency boundaries enforcing a strict layered DAG:
 *   Layer 0: src/types.ts, src/io.ts
 *   Layer 1: src/config.ts, src/scope.ts, src/steering.ts, src/core-rpc.ts, src/worktree.ts, src/emacs.ts
 *   Layer 2: src/protocol.ts
 *   Layer 3: src/core.ts
 *   Layer 4: src/storage.ts
 *   Layer 5: src/queue.ts
 *   Layer 6: src/manager.ts
 *   Layer 7: src/child.ts, src/delivery.ts, src/config-ui.ts, src/ui.ts
 *   Layer 8: src/parent.ts
 *   Layer 9: index.ts
 */
const ALLOWED_INTERNAL_IMPORTS: Record<string, ReadonlySet<string>> = {
	"src/types.ts": new Set(),
	"src/io.ts": new Set(),
	"src/context.ts": new Set(),
	"src/verification.ts": new Set(["src/checks.ts", "src/io.ts", "src/types.ts"]),
	"src/watch.ts": new Set(["src/types.ts"]),
	"src/compare.ts": new Set(["src/types.ts"]),
	"src/checkpoint.ts": new Set(["src/types.ts", "src/io.ts", "src/worktree.ts"]),
	"src/recover.ts": new Set(["src/types.ts", "src/io.ts", "src/storage.ts", "src/protocol.ts"]),
	"src/checks.ts": new Set(["src/types.ts", "src/io.ts"]),
	"src/work.ts": new Set(["src/types.ts"]),
	"src/config.ts": new Set(["src/types.ts", "src/io.ts"]),
	"src/scope.ts": new Set(["src/types.ts", "src/io.ts"]),
	"src/steering.ts": new Set(["src/types.ts", "src/io.ts"]),
	"src/core-rpc.ts": new Set(["src/io.ts"]),
	"src/worktree.ts": new Set(["src/types.ts", "src/io.ts"]),
	"src/emacs.ts": new Set(["src/types.ts", "src/io.ts"]),
	"src/protocol.ts": new Set([
		"src/types.ts",
		"src/io.ts",
		"src/config.ts",
		"src/scope.ts",
		"src/steering.ts",
		"src/worktree.ts",
	]),
	"src/core.ts": new Set([
		"src/types.ts",
		"src/io.ts",
		"src/config.ts",
		"src/scope.ts",
		"src/protocol.ts",
		"src/core-rpc.ts",
		"src/worktree.ts",
		"src/emacs.ts",
	]),
	"src/storage.ts": new Set([
		"src/types.ts",
		"src/io.ts",
		"src/config.ts",
		"src/protocol.ts",
		"src/core.ts",
		"src/worktree.ts",
	]),
	"src/queue.ts": new Set(["src/types.ts", "src/scope.ts", "src/storage.ts"]),
	"src/manager.ts": new Set([
		"src/context.ts",
		"src/verification.ts",
		"src/checkpoint.ts",
		"src/work.ts",
		"src/types.ts",
		"src/io.ts",
		"src/config.ts",
		"src/scope.ts",
		"src/steering.ts",
		"src/storage.ts",
		"src/queue.ts",
		"src/worktree.ts",
		"src/emacs.ts",
	]),
	"src/child.ts": new Set([
		"src/checks.ts",
		"src/types.ts",
		"src/io.ts",
		"src/config.ts",
		"src/protocol.ts",
		"src/steering.ts",
		"src/storage.ts",
	]),
	"src/delivery.ts": new Set(["src/types.ts", "src/manager.ts"]),
	"src/config-ui.ts": new Set(["src/types.ts", "src/io.ts", "src/config.ts"]),
	"src/ui.ts": new Set([
		"src/work.ts",
		"src/types.ts",
		"src/io.ts",
		"src/config.ts",
		"src/config-ui.ts",
		"src/protocol.ts",
		"src/storage.ts",
		"src/worktree.ts",
		"src/emacs.ts",
	]),
	"src/operations.ts": new Set(["src/compare.ts", "src/recover.ts", "src/verification.ts", "src/watch.ts"]),
	"src/parent.ts": new Set([
		"src/context.ts",
		"src/operations.ts",
		"src/compare.ts",
		"src/types.ts",
		"src/config.ts",
		"src/config-ui.ts",
		"src/scope.ts",
		"src/protocol.ts",
		"src/manager.ts",
		"src/delivery.ts",
		"src/ui.ts",
		"src/worktree.ts",
		"src/emacs.ts",
	]),
};

function isAllowedImport(source: string, target: string): boolean {
	if (source === "index.ts") return true;
	if (source === "src/types.ts") return /^(node:util$|typebox(?:\/|$))/.test(target);
	if (source === "src/io.ts") return /^node:(fs\/promises|path)$/.test(target);
	if (target === "@earendil-works/pi-tui") return source === "src/ui.ts" || source === "src/config-ui.ts";
	if (!target.startsWith("src/")) return true;

	const allowedTargets = ALLOWED_INTERNAL_IMPORTS[source];
	return allowedTargets ? allowedTargets.has(target) : false;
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
console.log(`Verified runtime boundaries and import cycles in ${files.length} modules.`);
