import { overlaps } from "./scope.ts";
import { exited } from "./storage.ts";
import { UnconfirmedExit, type Workspace } from "./types.ts";

// ---------------------------------------------------------------------------
// Resource claims & conflict detection
// ---------------------------------------------------------------------------

export interface ResourceClaim {
	exclusiveGroup?: string;
	workspace?: Workspace;
	runDir: string;
}

function workspacesConflict(workspaceA: Workspace, workspaceB: Workspace): boolean {
	if (workspaceA.access === "read" && workspaceB.access === "read") return false;
	return workspaceA.roots.some((rootA) => workspaceB.roots.some((rootB) => overlaps(rootA, rootB)));
}

function conflictReason(claimA: ResourceClaim, claimB: ResourceClaim): string | undefined {
	if (claimA.exclusiveGroup && claimA.exclusiveGroup === claimB.exclusiveGroup) return "exclusive group";
	if (claimA.workspace && claimB.workspace && workspacesConflict(claimA.workspace, claimB.workspace)) {
		return "overlapping workspace path";
	}
}

// ---------------------------------------------------------------------------
// Concurrency, exclusive-group & workspace scheduler
// ---------------------------------------------------------------------------

interface WaitingSlot {
	claim: ResourceClaim;
	start(): void;
}

/**
 * Coordinates worker concurrency across foreground and background runs.
 * Preserves FIFO fairness per resource: a waiting writer blocks later readers on the
 * same workspace path so writers cannot starve, while unrelated runs proceed immediately.
 */
export class RunQueue {
	private readonly active = new Set<ResourceClaim>();
	private readonly uncertain = new Map<string, ResourceClaim>();
	private waiting: WaitingSlot[] = [];

	constructor(private maxConcurrent: number) {}

	setMaxConcurrent(limit: number): void {
		this.maxConcurrent = Math.max(1, limit);
		this.pump();
	}

	queueReason(runDir: string, label: (dir: string) => string | undefined): string | undefined {
		const index = this.waiting.findIndex((slot) => slot.claim.runDir === runDir);
		if (index < 0) return;
		if (this.active.size >= this.maxConcurrent) return "Waiting for worker capacity";
		const { claim } = this.waiting[index];
		const describe = (blocker: ResourceClaim, reason: string) => {
			const worker = label(blocker.runDir);
			if (!worker) return reason;
			const resource =
				claim.exclusiveGroup && claim.exclusiveGroup === blocker.exclusiveGroup
					? claim.exclusiveGroup
					: claim.workspace?.roots.find((root) => blocker.workspace?.roots.some((other) => overlaps(root, other)));
			return `${reason}${resource ? ` '${resource}'` : ""} held by ${worker}`;
		};
		for (const active of this.active) {
			const reason = conflictReason(claim, active);
			if (reason) return `Waiting for ${describe(active, reason)}`;
		}
		for (let i = 0; i < index; i++) {
			const reason = conflictReason(claim, this.waiting[i].claim);
			if (reason) return `Waiting behind an earlier task (FIFO: ${describe(this.waiting[i].claim, reason)})`;
		}
	}

	retainUnconfirmed(claim: ResourceClaim): void {
		if (claim.exclusiveGroup || claim.workspace) this.uncertain.set(claim.runDir, claim);
	}

	async run<T>(claim: ResourceClaim, signal: AbortSignal, work: (wasQueued: boolean) => Promise<T>): Promise<T> {
		signal.throwIfAborted();
		const wasQueued = await this.acquireSlot(claim, signal);

		try {
			signal.throwIfAborted();
			await this.verifyUncertainClaims(claim, signal);
			return await work(wasQueued);
		} catch (error) {
			if (error instanceof UnconfirmedExit) this.retainUnconfirmed(claim);
			throw error;
		} finally {
			this.active.delete(claim);
			this.pump();
		}
	}

	private acquireSlot(claim: ResourceClaim, signal: AbortSignal): Promise<boolean> {
		return new Promise<boolean>((resolve, reject) => {
			let startedImmediately = false;
			let settled = false;

			const slot: WaitingSlot = {
				claim,
				start: () => {
					startedImmediately = true;
					signal.removeEventListener("abort", onAbort);
					if (!settled) {
						settled = true;
						resolve(false);
					}
				},
			};

			const onAbort = () => {
				this.waiting = this.waiting.filter((candidate) => candidate !== slot);
				if (!settled) {
					settled = true;
					reject(signal.reason);
				}
				this.pump();
			};

			signal.addEventListener("abort", onAbort, { once: true });
			this.waiting.push(slot);
			this.pump();

			if (!startedImmediately) {
				// Replace start handler so deferred admission reports `wasQueued = true`.
				slot.start = () => {
					signal.removeEventListener("abort", onAbort);
					if (!settled) {
						settled = true;
						resolve(true);
					}
				};
			}
		});
	}

	private pump(): void {
		if (this.waiting.length === 0 || this.active.size >= this.maxConcurrent) return;

		// Include blocked waiting claims in `blockers` so later compatible readers cannot leapfrog a waiting writer.
		const blockers: ResourceClaim[] = [...this.active];
		for (let index = 0; index < this.waiting.length && this.active.size < this.maxConcurrent; ) {
			const slot = this.waiting[index];
			if (!slot) break;

			const blocked = blockers.some((existing) => conflictReason(slot.claim, existing));
			blockers.push(slot.claim);
			if (blocked) {
				index++;
			} else {
				this.waiting.splice(index, 1);
				this.active.add(slot.claim);
				slot.start();
			}
		}
	}

	private async verifyUncertainClaims(claim: ResourceClaim, signal: AbortSignal): Promise<void> {
		for (const previous of this.uncertain.values()) {
			if (!conflictReason(claim, previous)) continue;

			const hasExited = await exited(previous.runDir, { unconfirmed: true }).catch(() => false);
			signal.throwIfAborted();
			if (!hasExited) {
				const resourceLabel =
					claim.exclusiveGroup && previous.exclusiveGroup === claim.exclusiveGroup
						? `Exclusive group "${claim.exclusiveGroup}"`
						: "Workspace scope";
				throw new Error(`${resourceLabel} may still be in use. Confirm worker exit before retrying.`);
			}
			this.uncertain.delete(previous.runDir);
		}
	}
}
