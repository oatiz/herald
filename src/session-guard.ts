import { realpathSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isChoice, modelChoice, type OrchestratorPairHint } from "./config.ts";
import type { ModelChoice } from "./types.ts";

export interface EpochGuardCheckOptions {
	readonly signal?: AbortSignal;
	readonly ctx?: ExtensionContext;
	readonly origin?: string;
	readonly generation?: number;
	readonly requireTrusted?: boolean;
	readonly requireTui?: boolean;
	readonly requireUi?: boolean;
	readonly requireSameSessionId?: boolean;
	readonly disallowPlanning?: boolean;
	readonly mismatchMessage: string;
	readonly planningMessage?: string;
	readonly extraCheck?: () => void;
}

export class SessionEpochGuard {
	ctx: ExtensionContext;
	readonly parentId: string;
	closing = false;
	planning = false;
	branchGeneration = 0;
	verificationLifetime = new AbortController();
	orchestratorPair?: OrchestratorPairHint;
	readonly branchModelOverrides = new Map<string, ModelChoice>();

	constructor(ctx: ExtensionContext, parentId: string) {
		this.ctx = ctx;
		this.parentId = parentId;
	}

	advanceBranch(nextCtx: ExtensionContext): number {
		this.ctx = nextCtx;
		const generation = ++this.branchGeneration;
		this.verificationLifetime.abort();
		this.verificationLifetime = new AbortController();
		return generation;
	}

	setOrchestratorState(pair: OrchestratorPairHint | undefined, planning: boolean): void {
		this.planning = planning;
		this.orchestratorPair = pair
			? { planner: modelChoice(pair.planner), executor: modelChoice(pair.executor) }
			: undefined;
	}

	getBranchModelOverride(profile?: string): ModelChoice | undefined {
		const override = this.branchModelOverrides.get(profile ?? "");
		return override ? modelChoice(override) : undefined;
	}

	setBranchModelOverride(
		pi: ExtensionAPI,
		entryType: string,
		profile: string | undefined,
		choice: ModelChoice | null,
		onChange: () => void,
	): void {
		const key = profile ?? "";
		if (choice === null) this.branchModelOverrides.delete(key);
		else this.branchModelOverrides.set(key, modelChoice(choice));
		const serialized: Record<string, ModelChoice> = {};
		for (const [k, v] of this.branchModelOverrides) serialized[k] = modelChoice(v);
		pi.appendEntry(entryType, {
			parentId: this.parentId,
			overrides: serialized,
		});
		onChange();
	}

	restoreBranchModelOverrides(ctx: ExtensionContext, entryType: string): void {
		this.branchModelOverrides.clear();
		const entry = ctx.sessionManager.getBranch().findLast((candidate) => {
			if (candidate.type !== "custom" || candidate.customType !== entryType) return false;
			const data = candidate.data as { parentId?: unknown; overrides?: unknown } | undefined;
			return data?.parentId === this.parentId && Boolean(data?.overrides) && typeof data?.overrides === "object";
		});
		if (entry?.type !== "custom") return;
		const overrides = (entry.data as { overrides?: Record<string, unknown> } | undefined)?.overrides;
		if (!overrides) return;
		for (const [key, value] of Object.entries(overrides)) {
			if (isChoice(value)) this.branchModelOverrides.set(key, modelChoice(value));
		}
	}

	markClosing(): void {
		this.closing = true;
		this.verificationLifetime.abort();
	}

	combinedSignal(...signals: Array<AbortSignal | undefined>): AbortSignal {
		const base = this.verificationLifetime.signal;
		const active: AbortSignal[] = [base];
		for (const sig of signals) {
			if (sig && sig !== base) active.push(sig);
		}
		return active.length === 1 ? base : AbortSignal.any(active);
	}

	createAssertCurrent(options: EpochGuardCheckOptions): () => void {
		const {
			signal,
			ctx,
			origin,
			generation,
			requireTrusted = true,
			requireTui = false,
			requireUi = false,
			requireSameSessionId = false,
			disallowPlanning = false,
			mismatchMessage,
			planningMessage = "Finish planning before continuing.",
			extraCheck,
		} = options;

		const boundSignal = signal ?? this.verificationLifetime.signal;

		return () => {
			boundSignal.throwIfAborted();
			if (disallowPlanning && this.planning) {
				throw new Error(planningMessage);
			}
			if (this.closing) {
				throw new Error(mismatchMessage);
			}
			if (generation !== undefined && this.branchGeneration !== generation) {
				throw new Error(mismatchMessage);
			}
			if (requireTui && ctx && ctx.mode !== "tui") {
				throw new Error(mismatchMessage);
			}
			if (requireUi && ctx && !ctx.hasUI) {
				throw new Error(mismatchMessage);
			}
			if (requireSameSessionId && ctx && ctx.sessionManager.getSessionId() !== this.parentId) {
				throw new Error(mismatchMessage);
			}
			if (requireTrusted) {
				if (!this.ctx.isProjectTrusted() || (ctx && !ctx.isProjectTrusted())) {
					throw new Error(mismatchMessage);
				}
			}
			if (origin !== undefined) {
				if (realpathSync(this.ctx.cwd) !== origin || (ctx && realpathSync(ctx.cwd) !== origin)) {
					throw new Error(mismatchMessage);
				}
			}
			extraCheck?.();
		};
	}
}
