import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { registerChild } from "./src/child.ts";
import { coreExecutor } from "./src/core.ts";
import { registerParent } from "./src/parent.ts";

export { registerChildReporter } from "./src/child.ts";
export { readChildPreview, readChildResult } from "./src/protocol.ts";
export type { BatchDetails, BatchEntry, RunDetails, RunStatus, TaskActivityStep } from "./src/types.ts";

export function resolveConfigPath(agentDir = getAgentDir()): string {
	return path.resolve(agentDir, "herald/config.json");
}

export default async function heraldExtension(pi: ExtensionAPI): Promise<void> {
	if (process.env.PI_HERALD_CHILD === "1") return registerChild(pi);

	const configPath = resolveConfigPath();
	const execute = coreExecutor(fileURLToPath(import.meta.url), configPath);
	await registerParent(pi, configPath, path.join(getAgentDir(), "herald-runs"), execute);
}
