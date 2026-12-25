import { dirname, join } from "node:path";

// Use the same TypeScript loader as the tests. Type-only references do not load a module.
const parser = new Bun.Transpiler({ loader: "ts" });
const files = ["index.ts", ...new Bun.Glob("src/**/*.ts").scanSync(".")].sort();
const graph = new Map<string, string[]>();
const errors: string[] = [];

/**
 * Runtime dependency boundaries enforcing a strict layered DAG (<= 46 modules):
 *   Layer 0: src/types.ts, src/io.ts, src/safe-path.ts, src/child-context.ts, src/tui-kit.ts
 *   Layer 1: src/git-cas.ts, src/sqlite-ledger.ts, src/config.ts, src/scope.ts, src/steering.ts,
 *            src/core-rpc.ts, src/worktree.ts, src/emacs.ts, src/checks.ts, src/outline.ts,
 *            src/artifacts.ts, src/watch.ts, src/compare.ts, src/writeback-ui.ts, src/work-screen.ts
 *   Layer 2: src/protocol.ts, src/snap-store.ts, src/ephemeral.ts, src/deliver.ts,
 *            src/agent-catalog.ts, src/model-router.ts, src/verification.ts,
 *            src/grant.ts, src/detached.ts, src/peer.ts, src/session-guard.ts, src/command-spec.ts
 *   Layer 3: src/core.ts, src/projection.ts, src/space-service.ts
 *   Layer 4: src/storage.ts
 *   Layer 5: src/queue.ts, src/recover.ts, src/admission.ts
 *   Layer 6: src/manager.ts
 *   Layer 7: src/child.ts, src/delivery.ts, src/config-ui.ts, src/ui.ts
 *   Layer 8: src/parent.ts
 *   Layer 9: index.ts
 */
const ALLOWED_INTERNAL_IMPORTS: Record<string, ReadonlySet<string>> = {
	"src/types.ts": new Set(),
	"src/io.ts": new Set(),
	"src/safe-path.ts": new Set(),
	"src/child-context.ts": new Set(),
	"src/tui-kit.ts": new Set(),
	"src/git-cas.ts": new Set(["src/safe-path.ts"]),
	"src/sqlite-ledger.ts": new Set(["src/io.ts"]),
	"src/artifacts.ts": new Set(["src/types.ts", "src/io.ts", "src/safe-path.ts"]),
	"src/outline.ts": new Set(["src/io.ts"]),
	"src/checks.ts": new Set(["src/types.ts", "src/io.ts", "src/safe-path.ts"]),
	"src/config.ts": new Set(["src/types.ts", "src/io.ts"]),
	"src/scope.ts": new Set(["src/types.ts", "src/io.ts"]),
	"src/steering.ts": new Set(["src/types.ts", "src/io.ts"]),
	"src/core-rpc.ts": new Set(["src/io.ts"]),
	"src/worktree.ts": new Set(["src/types.ts", "src/io.ts", "src/safe-path.ts"]),
	"src/emacs.ts": new Set(["src/types.ts", "src/io.ts"]),
	"src/watch.ts": new Set(["src/types.ts"]),
	"src/compare.ts": new Set(["src/types.ts"]),
	"src/verification.ts": new Set(["src/checks.ts", "src/io.ts", "src/types.ts"]),
	"src/snap-store.ts": new Set([
		"src/types.ts",
		"src/io.ts",
		"src/safe-path.ts",
		"src/git-cas.ts",
		"src/worktree.ts",
		"src/checks.ts",
	]),
	"src/ephemeral.ts": new Set([
		"src/types.ts",
		"src/io.ts",
		"src/safe-path.ts",
		"src/worktree.ts",
		"src/snap-store.ts",
	]),
	"src/deliver.ts": new Set([
		"src/types.ts",
		"src/io.ts",
		"src/safe-path.ts",
		"src/sqlite-ledger.ts",
		"src/git-cas.ts",
		"src/snap-store.ts",
		"src/worktree.ts",
	]),
	"src/agent-catalog.ts": new Set(["src/types.ts", "src/io.ts", "src/safe-path.ts", "src/config.ts"]),
	"src/model-router.ts": new Set(["src/types.ts", "src/io.ts", "src/config.ts", "src/agent-catalog.ts"]),
	"src/grant.ts": new Set(["src/io.ts", "src/types.ts", "src/sqlite-ledger.ts"]),
	"src/detached.ts": new Set(["src/io.ts", "src/types.ts", "src/sqlite-ledger.ts"]),
	"src/peer.ts": new Set(["src/io.ts", "src/types.ts", "src/sqlite-ledger.ts"]),
	"src/session-guard.ts": new Set(["src/config.ts"]),
	"src/command-spec.ts": new Set(["src/types.ts", "src/grant.ts", "src/detached.ts"]),
	"src/protocol.ts": new Set([
		"src/types.ts",
		"src/io.ts",
		"src/config.ts",
		"src/scope.ts",
		"src/steering.ts",
		"src/worktree.ts",
	]),
	"src/space-service.ts": new Set([
		"src/types.ts",
		"src/io.ts",
		"src/snap-store.ts",
		"src/ephemeral.ts",
		"src/deliver.ts",
		"src/worktree.ts",
		"src/emacs.ts",
		"src/verification.ts",
		"src/grant.ts",
	]),
	"src/projection.ts": new Set([
		"src/types.ts",
		"src/io.ts",
		"src/snap-store.ts",
		"src/deliver.ts",
		"src/verification.ts",
	]),
	"src/core.ts": new Set([
		"src/artifacts.ts",
		"src/outline.ts",
		"src/checks.ts",
		"src/detached.ts",
		"src/peer.ts",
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
	"src/recover.ts": new Set(["src/types.ts", "src/io.ts", "src/storage.ts", "src/protocol.ts", "src/detached.ts"]),
	"src/admission.ts": new Set([
		"src/types.ts",
		"src/io.ts",
		"src/config.ts",
		"src/artifacts.ts",
		"src/agent-catalog.ts",
		"src/model-router.ts",
		"src/scope.ts",
		"src/storage.ts",
		"src/peer.ts",
	]),
	"src/manager.ts": new Set([
		"src/admission.ts",
		"src/agent-catalog.ts",
		"src/artifacts.ts",
		"src/config.ts",
		"src/deliver.ts",
		"src/detached.ts",
		"src/emacs.ts",
		"src/ephemeral.ts",
		"src/grant.ts",
		"src/io.ts",
		"src/model-router.ts",
		"src/peer.ts",
		"src/projection.ts",
		"src/queue.ts",
		"src/session-guard.ts",
		"src/snap-store.ts",
		"src/space-service.ts",
		"src/steering.ts",
		"src/storage.ts",
		"src/types.ts",
		"src/verification.ts",
		"src/worktree.ts",
	]),
	"src/child.ts": new Set([
		"src/artifacts.ts",
		"src/child-context.ts",
		"src/peer.ts",
		"src/checks.ts",
		"src/types.ts",
		"src/io.ts",
		"src/config.ts",
		"src/protocol.ts",
		"src/steering.ts",
		"src/storage.ts",
	]),
	"src/delivery.ts": new Set(["src/types.ts", "src/manager.ts"]),
	"src/config-ui.ts": new Set(["src/types.ts", "src/io.ts", "src/config.ts", "src/tui-kit.ts", "src/command-spec.ts"]),
	"src/work-screen.ts": new Set(["src/tui-kit.ts"]),
	"src/writeback-ui.ts": new Set(["src/tui-kit.ts"]),
	"src/ui.ts": new Set([
		"src/projection.ts",
		"src/agent-catalog.ts",
		"src/snap-store.ts",
		"src/deliver.ts",
		"src/tui-kit.ts",
		"src/work-screen.ts",
		"src/verification.ts",
		"src/types.ts",
		"src/io.ts",
		"src/config.ts",
		"src/config-ui.ts",
		"src/protocol.ts",
		"src/storage.ts",
		"src/worktree.ts",
		"src/emacs.ts",
	]),
	"src/parent.ts": new Set([
		"src/agent-catalog.ts",
		"src/command-spec.ts",
		"src/compare.ts",
		"src/config.ts",
		"src/config-ui.ts",
		"src/deliver.ts",
		"src/delivery.ts",
		"src/detached.ts",
		"src/emacs.ts",
		"src/grant.ts",
		"src/io.ts",
		"src/manager.ts",
		"src/peer.ts",
		"src/projection.ts",
		"src/protocol.ts",
		"src/recover.ts",
		"src/scope.ts",
		"src/snap-store.ts",
		"src/storage.ts",
		"src/types.ts",
		"src/ui.ts",
		"src/verification.ts",
		"src/watch.ts",
		"src/worktree.ts",
		"src/writeback-ui.ts",
	]),
};

function isAllowedImport(source: string, target: string): boolean {
	if (source === "index.ts") return true;
	if (source === "src/types.ts") return /^(node:util$|typebox(?:\/|$))/.test(target);
	if (source === "src/io.ts") return /^node:(fs\/promises|path)$/.test(target);
	if (target === "@earendil-works/pi-tui")
		return ["src/tui-kit.ts", "src/ui.ts", "src/config-ui.ts", "src/writeback-ui.ts", "src/work-screen.ts"].includes(
			source,
		);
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

const TOP_LEVEL_SHELLS = new Set([
	"index.ts",
	"src/parent.ts",
	"src/child.ts",
	"src/manager.ts",
	"src/ui.ts",
	"src/core.ts",
]);
const MAX_DOMAIN_IMPORTS = 10;
for (const [file, deps] of graph) {
	if (!TOP_LEVEL_SHELLS.has(file) && deps.length > MAX_DOMAIN_IMPORTS) {
		errors.push(`Module fan-out budget exceeded (${deps.length} > ${MAX_DOMAIN_IMPORTS}): ${file}`);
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
console.log(`Verified runtime boundaries and import cycles in ${files.length} modules.`);
