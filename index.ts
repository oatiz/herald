import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { registerChild } from "./src/child.ts";
import { registerParent } from "./src/parent.ts";
import { createCoreExecutor } from "./src/runner.ts";

export { registerChildReporter } from "./src/child.ts";
export { readChildPreview, readChildResult } from "./src/runner.ts";
export type {
	BatchDetails,
	BatchEntry,
	HeraldCtlAction,
	HeraldCtlInput,
	HeraldInput,
	HeraldTaskInput,
	IsolationMode,
	RunDetails,
	RunReceipt,
	RunStatus,
	TaskActivityStep,
	TaskMode,
} from "./src/types.ts";

export function resolveConfigPath(agentDir = getAgentDir()): string {
	return path.resolve(agentDir, "herald/config.json");
}

export default async function heraldExtension(pi: ExtensionAPI): Promise<void> {
	if (process.env.PI_HERALD_CHILD === "1") return registerChild(pi);

	const configPath = resolveConfigPath();
	const execute = createCoreExecutor(fileURLToPath(import.meta.url));
	await registerParent(pi, configPath, path.join(getAgentDir(), "herald-runs"), execute);
}
