# Architecture

Herald is a Pi extension that coordinates independent Pi worker processes through local `herdr-core` terminals. The filesystem is shared across processes. Workspace isolation and `verify` checkouts do not provide an OS sandbox.

## Three-layer Unix microkernel

Herald separates low-level runtime plumbing from catalog defaults and user interfaces across three layers.

1. Layer 0 (plumbing microkernel): Manages worker process lifecycles, `SnapId` snapshot storage, ephemeral checkouts, 3-way delivery, event-driven waits, staged artifact publication, quota cooldowns, and project trust gates. All three tools (`herald`, `herald_ctl`, and `herald_space`) declare TypeBox `outputSchema` definitions and return typed `{ ok, ... }` objects in `structuredContent` alongside text in `content` and TUI state in `details`.
2. Layer 1 (unprivileged catalog and topologies): Loads the optional 2-layer agent catalog (`project > user`) in `src/agent-catalog.ts`, routes models and families in `src/model-router.ts`, and expands `race` and `panel` topologies. Layer 1 builds only on Layer 0 APIs and has no private kernel bypasses.
3. Layer 2 (shell, TUI, and optional integrations): Provides the 8 + 1 `/herald` slash commands, the `Alt+H` terminal panel (`src/ui.ts`), non-blocking `codemode` orchestration, and optional ecosystem hooks (`pi-orchestrator` planning-mode events and `hc-emacs` external diff/split views). Because Pi 1.10.0 allows at most 2 concurrent `codemode` QuickJS workers and fails waits over 60 seconds, blocking waits (`herald` foreground dispatch or `herald_ctl({ action: "wait" })`) run as direct top-level tool calls while `codemode` handles fast batch dispatch, `structuredContent` inspection, and `herald_space` queries.

## Identities and ownership

- Parent: One Pi session with a branch-aware transcript. Its session ID selects the on-disk root under `~/.pi/agent/herald-runs/<sessionId>/`.
- `AgentId`: A stable UUID with an optional human-readable name. One agent's Pi child session can span multiple resumed runs.
- `RunId`: One execution attempt with one UUID, one directory (`runs/<runId>/`), and at most one `herdr-core` terminal. A `resume` creates a new `RunId` on the same child session and never attaches a second writer to a live session.
- `GroupId`: An optional work group (`group` or `workId`) shared by runs contributing to one outcome on the active branch. Each group records its topology (`"partition"` or `"race"`) so `/herald stage` refuses to combine competing `race` branches.
- `SnapId` (`s:<24-hex>`): Content-addressed snapshot manifest for isolated worktree runs and combined results.
- `DeliverOpId` (`op:<24-hex>`): Write-back transaction ID recorded in `deliveries-v2.sqlite`.
- `DetachId` (`d:<24-hex>`): Detached background coordinator session ID recorded in the detached journal.

## Module boundaries and 46-module DAG

`index.ts` registers either a parent (`src/parent.ts`) or a child (`src/child.ts`), never both. Runtime imports form a strict acyclic graph across 46 TypeScript modules (`index.ts` plus 45 files under `src/`). Every non-shell domain module is limited to at most 10 internal runtime imports.

Run `bun run check:boundaries` (defined in `scripts/check-boundaries.ts`) to verify module count, allowed imports, fan-out limits, and zero cycles:

| Layer | Count | Modules |
| --- | --- | --- |
| Layer 0 | 5 | `src/types.ts`, `src/io.ts`, `src/safe-path.ts`, `src/child-context.ts`, `src/tui-kit.ts` |
| Layer 1 | 15 | `src/git-cas.ts`, `src/sqlite-ledger.ts`, `src/config.ts`, `src/scope.ts`, `src/steering.ts`, `src/core-rpc.ts`, `src/worktree.ts`, `src/emacs.ts`, `src/checks.ts`, `src/outline.ts`, `src/artifacts.ts`, `src/watch.ts`, `src/compare.ts`, `src/writeback-ui.ts`, `src/work-screen.ts` |
| Layer 2 | 12 | `src/protocol.ts`, `src/snap-store.ts`, `src/ephemeral.ts`, `src/deliver.ts`, `src/agent-catalog.ts`, `src/model-router.ts`, `src/verification.ts`, `src/grant.ts`, `src/detached.ts`, `src/peer.ts`, `src/session-guard.ts`, `src/command-spec.ts` |
| Layer 3 | 3 | `src/core.ts`, `src/projection.ts`, `src/space-service.ts` |
| Layer 4 | 1 | `src/storage.ts` |
| Layer 5 | 3 | `src/queue.ts`, `src/recover.ts`, `src/admission.ts` |
| Layer 6 | 1 | `src/manager.ts` |
| Layer 7 | 4 | `src/child.ts`, `src/delivery.ts`, `src/config-ui.ts`, `src/ui.ts` |
| Layer 8 | 1 | `src/parent.ts` |
| Layer 9 | 1 | `index.ts` |

`src/config.ts` exports `NESTED_DELEGATION_TOOLS`, which blocks `herald`, `herald_ctl`, `herald_space`, `herald_manage`, `herald_wait`, `subagent`, and `subagent_herdr` in every child process via `--exclude-tools` and runtime call checks.

## Delta-pinned `SnapManifestV1` and `HotWorktreeCache`

`src/snap-store.ts` replaces whole-tree archiving (which previously hit 2,048-file and 32 MiB ceilings) with delta-pinned `SnapManifestV1` manifests.

### Snapshot capture

- Single-repo Git, linked Git worktrees, multi-repo umbrellas, and colocated `jj` members pin `baseCommitOid`/`baseTreeOid` and `resultCommitOid`/`resultTreeOid` directly in the host repository's `.git/objects` under `refs/herald/snaps/<snapId>/<member>`. Capture work scales with changed files rather than total repository size and supports large monorepos, tracked symlinks, and submodules.
- Loose files outside member Git repositories and non-colocated `jj` members store delta packs in `src/git-cas.ts`.
- Even when a run edits zero files, Herald records an `empty: true` manifest (`baseTreeOid === resultTreeOid`) so a later cold `resume` starts from the exact baseline.

### `K=2` `HotWorktreeCache` and cold reconstruction

`HotWorktreeCache` (`src/snap-store.ts`, default capacity `K=2`) keeps the two most recently used isolated checkouts warm under `workspaces/<agentId>` and evicts older checkouts when capacity is exceeded.

- Commit ordering: Herald writes and verifies `SnapManifestV1` and persists `runs/<runId>/state.json` before admitting a checkout to the LRU eviction pool.
- Pinned set: Running workers, active snapshot readers, `exit-unconfirmed` runs, failed captures awaiting rescue, and `handoff -w` sessions (`outlive_parent: true`) are pinned and cannot be evicted by LRU or parent shutdown.
- Cold reconstruction: When `resume` or `{ from: snapId }` targets an evicted checkout, Herald recreates `workspaces/<agentId>` from the pinned snapshot refs, reapplies `copyFiles`, `symlinkDirs`, and optional `setup`, and sets `reconstructedCheckout: true` in the run receipt to signal that untracked build caches were reset.

## Ephemeral verify checkouts

`src/ephemeral.ts` implements `authority: "verify"` checkouts under `runs/<runId>/ephemeral-checkout`.

1. Before creating any files or linked Git worktrees, Herald writes `runs/<runId>/ephemeral.json` with `ephemeral: true` and `state: "creating"` so crash recovery can locate and clean up interrupted runs.
2. The checkout initializes from the current dirty Main baseline by default, or from `{ gitRef }` or `{ from: snapId }`.
3. `mountCheckoutExtras` applies `copyFiles`, `symlinkDirs` (including gitignored `node_modules` and `.venv`), and optional `setup` so local test suites run directly.
4. On confirmed exit, cleanup unlinks every recorded `symlinkDirs` entry before removing the checkout directory, preventing deletion of Main's dependencies. Verify runs never create a deliverable `SnapId`.

## TOCTOU-free `staged-outputs` artifact publication

`src/artifacts.ts` and `src/safe-path.ts` enforce atomic output delivery for `authority: "artifact"` (and optional `outputs` on `verify` and `write` runs).

1. Under `authority: "artifact"`, Herald launches the child with `--exclude-tools write,edit,bash` and registers `herald_artifact` (`mode: "overwrite" | "append" | "copy"`).
2. During execution, `herald_artifact` writes only into the run's private staging directory `runs/<runId>/staged-outputs/<relPath>`. `src/safe-path.ts` rejects `..`, `.git`, `.jj`, `.env*`, and private key paths while allowing normal dotfiles and relative paths.
3. Only after the child exits cleanly does the parent walk every component of each declared destination path with `lstat` (`verifyNoSymlinkWalk`), rejecting any symbolic link component to eliminate TOCTOU symlink escapes.
4. Parent-level `OutputFileClaims` allow sibling tasks declaring the same directory with different filenames to publish concurrently via atomic temp-file rename. If two runs target the same file or a run fails, staged files remain isolated in `runs/<runId>/staged-outputs/` and the receipt records the error without touching Main.

## `deliveries-v2.sqlite` and write-back recovery

`src/deliver.ts` manages Main write-back in `.writebacks/deliveries-v2.sqlite` keyed by `DeliverOpId` (`op:<24-hex>`).

- Phases: `planned`, `declined`, `armed`, `uncertain`, `applied`, and `reconciled`.
- Active claim lock: A partial unique index (`delivery_active_claim`) allows at most one `armed` or `uncertain` operation per `origin_root`. On startup, `src/deliver.ts` also inspects any legacy v1 `.writebacks/ledger.sqlite` read-only for unresolved locks without writing v2 `s:` refs into the v1 schema.
- Merge and exact modes: `mode: "merge"` (default) performs an in-memory 3-way merge of `baseTree`, `resultTree`, and Main across Git repositories, linked worktrees (`--git-common-dir` and index checks), colocated `jj` (observing `@` change, commit, and `jjOpId` without mutating the index), pure `jj`, and loose files. `mode: "exact"` requires Main to match `baseTree` exactly.
- Large-diff review: When an escaped net diff exceeds `MAX_INLINE_DIFF_BYTES` (`48,000` bytes) or `MAX_INLINE_DIFF_LINES` (`1,900` lines), Herald writes the full diff to a read-only file (openable in `hc-emacs` when available) and displays file counts, line stats, SHA-256 digests, and a scrollable preview in the TUI confirmation dialog with `Cancel` selected by default.
- Crash recovery: If a write stops mid-flight, the operation stays `uncertain`. Run `herald_space({ action: "status" })` and `herald_space({ action: "reconcile", target: "op:...", acceptCurrent: true })` to inspect and clear the lock.

## `QuotaCircuitBreaker`

`src/model-router.ts` persists provider/model cooldowns atomically in `~/.pi/agent/herald/quota-cooldowns.json` using temp-file rename and `stat` caching so multiple parent sessions and detached coordinators share cooldown state.

- `parseQuotaResetMs` extracts reset intervals from provider error messages and falls back to 15 minutes (`DEFAULT_QUOTA_COOLDOWN_MS`), capped at 7 days.
- `canAutoRetryOnQuota` allows at most one automatic fallback retry only when `isFresh === true`, `exitConfirmed === true`, `startedToolCalls === 0`, and `retryCount === 0`.
- Protected `resume` and `fork` runs never switch providers or route to virtual models (`api: "pi-virtual"`) unless `allowCrossProviderResume: true` is set.

## Branch contracts (`herald:contract-v1`) and fork stripping

`BranchContractStore` in `src/admission.ts` stores branch-scoped worker contract paths in `herald:contract-v1` session entries.

- On fresh admission, Herald freezes the active contract file text into `runs/<runId>/contract.md` and records `contractHash` on the batch entry.
- On `resume`, Herald checks `contractHash` stability.
- When `src/storage.ts` clones a session for `fork`, it strips parent policy, Lead, shared, and contract system sections from cloned messages before injecting the child's own instructions.

## Delivery, fair-share reports, and receipt reconciliation

- Every settled run writes an idempotent Markdown report to `runs/<runId>/report.md`. In-flight background runs and rejected requests omit `reportPath`.
- `workerReports` in `src/parent.ts` enforces Pi's 50 KiB (`DEFAULT_MAX_BYTES`) and 2,000-line (`DEFAULT_MAX_LINES`) window using water-filling allocation across concurrent runs so short reports donate unused budget to longer ones.
- Each report begins with a decision header containing `outcome`, review `verdict`, up to 3 blocking findings plus total blocking count, `SnapId`, `reportPath`, and `artifacts`.
- `src/delivery.ts` tracks acknowledged run receipts per branch and holds an in-turn reservation lock (`reserveInTurn`) so a report delivered in a foreground `herald` or `herald_ctl` response does not trigger a duplicate `<pi-steering>` notification in the same turn.
- If a child terminates with `stopReason === "length"`, Herald keeps `outcome: "unknown"` and `truncated: true`.
