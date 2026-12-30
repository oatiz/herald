# Herald

## Platform

adaptive

Herald runs inside Pi in a terminal on macOS and Linux.

## Users

Developers who delegate parallel research, adversarial reproduction, multi-model code races, and scoped implementation slices to isolated Pi subagents while keeping full control of their working directory.

## Positioning

Herald is a subagent process and workspace microkernel built on two mature peer dependencies: `herdr-core` for terminal process lifecycle and Jujutsu (`jj >= 0.46`) for working-copy snapshotting, isolated workspaces, diffs, three-way merges, and path-level rollback. Herald owns neither a custom storage engine nor a workflow methodology; higher-level workflows live in skills and planners.

## Core Primitives

Parent sessions operate through 2 orthogonal tools:

1. `herald({ tasks, background? })`
   - `mode: "read" | "exec" | "write"` replaces multi-dimensional authority and review matrices.
   - `isolation: "shared" | "clone"` defaults to `"shared"` for single or disjoint-scope writers and automatically upgrades to `"clone"` for overlapping concurrent writers, `seats` races, and all `"exec"` runs.
   - Reusing a settled worker `name` starts a fresh context window by default and archives the previous worker as `name#1`; only explicit `resume` continues prior conversation history.
   - Every response and background completion notice returns a `12 KiB` batch fair-share `RunReceipt` containing real filesystem paths (`workspaceDir`, `originDir`, `reportPath`), mechanically collected `changedFiles`, and `checksVerified`.
2. `herald_ctl({ action, target?, ... })`
   - Natively fans out across `target: string | string[]` for `wait`, `inspect`, `steer`, `stop`, `apply`, `revert`, `clean`, and `contract`.

Child sessions operate through `herald_report` (with automatic on-demand verification of declared `checks` via `CausalMutationGate`), plus `herald_send` and `herald_inbox` when `peers` is enabled.

## Artifact & Build Hygiene

Herald stays vendor-neutral and binds zero personal environment scripts:

- Build and cache outputs follow standard Git ignore layers, the `CACHEDIR.TAG` cache directory specification, `jj` `snapshot.auto-track` filesets, and a configurable `snapshot.max-new-file-size` guard.
- Ignored read-only dependency trees (`node_modules`, `.venv`, including nested monorepo packages) are discovered via `git ls-files --others --ignored --exclude-standard --directory` and symlinked into `clone` sandboxes; cleanup always `lstat`-unlinks symlinks before removing sandbox directories.
- Ignored local configuration files (`.worktreeinclude` and `.env*`) are copied by value and excluded from `auto-track`.
- Mutable build directories (`target/`, `dist/`, `__pycache__/`) stay isolated per sandbox and are destroyed automatically when `"exec"` runs settle, `"write"` clones are applied, `clean` is invoked, or the `72h` TTL expires.
