# Architecture

Herald v3 is a 14-module layered microkernel with zero circular imports and a hard fan-out ceiling enforced by `scripts/check-boundaries.ts`:

- Layer 0 (`src/types.ts`, `src/io.ts`, `src/gate.ts`): protocol types, UTF-8 byte budgeting, Linux `/proc` zombie-aware process exit verification, and `CausalMutationGate` causal tool sequence verification.
- Layer 1 (`src/core-rpc.ts`, `src/steering.ts`, `src/jj.ts`, `src/peer.ts`): `herdr-core` JSON-RPC client, turn-boundary steering queue, `JjDriver` workspace and three-way merge driver, and lock-free atomic file peer mailbox.
- Layer 2 (`src/config.ts`): fault-tolerant configuration loader, `trust.json` root validator, and parent policy prompt builder.
- Layer 3 (`src/plan.ts`, `src/runner.ts`, `src/ui.ts`): pure side-effect-free `planBatch` admission and cross-family model router with `QuotaCircuitBreaker`, `herdr-core` terminal process runner, and live `Alt+H` observer UI (`herald:ui:v1` and `herald:observer:v1`).
- Layer 4 (`src/child.ts`, `src/parent.ts`): child capability ceiling and `herald_report` gate, parent 2-tool (`herald` and `herald_ctl`) controller, and `herald:contract:v1` event bridge.
- Layer 5 (`index.ts`): Pi extension entrypoint branching on `PI_HERALD_CHILD === "1"`.

## Key Invariants

1. Zero custom VCS wheel-reinvention: all repository snapshotting, frozen sibling baselines (`jj duplicate`), isolated checkouts, net-tree three-way conflict preflight and merges (`jj restore --from` + `jj rebase` + `jj squash`), and selective path rollbacks are delegated directly to Jujutsu (`jj >= 0.46`). Zero `refs/herald/*` references are written to `.git`, and plain non-VCS directories remain zero-touch without initializing `.jj` or `.git`.
2. Pure atomic batch planning: `planBatch` validates every task before creating any run directory or launching any process.
3. Symlink-safe four-step disposal: every sandbox cleanup `lstat`-unlinks recorded symlinks first, runs `jj workspace forget`, abandons unmerged worker commits (`jj abandon`), removes the sandbox directory, and prunes colocated Git worktrees.
4. Zero-scan causal verification: `CausalMutationGate` tracks `mutationSeq` across `edit`, `write`, non-read-only `bash`, and mutating `codemode` calls, avoiding full-tree hashing and running pending checks once in a real shell inside `herald_report`.
