# Herald

Herald is a lightweight subagent process and workspace microkernel for [Pi](https://github.com/earendil-works/pi-coding-agent), built directly on `herdr-core` terminals and [Jujutsu (`jj`)](https://jj-vcs.dev) workspaces.

## Why Herald

Delegating parallel work inside a coding agent requires five runtime guarantees that raw background shell scripts cannot enforce:

1. Context firewall: child workers consume large exploration and edit traces in isolated Pi processes and hand back concise `12 KiB` fair-share `RunReceipt` summaries.
2. Process capability ceiling: `mode: "read"` physically disables `bash`, `edit`, and `write` inside the child runtime; `mode: "write"` enforces hard relative `scope` write boundaries across direct tools, `codemode`, and default `apply`; nested delegation is disabled everywhere.
3. Real filesystem paths (`workspaceDir`): zero opaque snapshot handles. Every isolated run exposes a real directory path that the parent agent can inspect directly with `read`, `ffgrep`, `fffind`, or `bash`.
4. Zero-wheel-reinvention workspace transactions via `jj`: dirty edits and untracked files are snapshotted automatically, `clone` sandboxes pin frozen sibling `baseCommitId` snapshots (`jj duplicate`) so concurrent edits never mark workers stale, `apply` extracts the worker's net tree for zero-touch conflict preflight before three-way `jj rebase` + `jj squash` (preserving multi-commit runs and renames while keeping plain non-VCS directories zero-touch), `revert` selectively restores touched paths (`jj restore --from`), and `clean` unlinks symlinks before forgetting workspaces.
5. Zero-scan causal check gate (`CausalMutationGate`): tracks `mutationSeq` across write and shell tool calls, normalizes `cd <dir> &&` and environment variable prefixes across direct `bash` and `codemode`, and runs pending `checks` once on demand inside `herald_report`.

## Requirements

- Pi (`@earendil-works/pi-coding-agent` `1.10.0`)
- `herdr-core` (`hc` CLI and terminal daemon)
- Jujutsu (`jj >= 0.46`) and Git (`git >= 2.30`)

## Parent & Child Tool Surface

Parent sessions receive 2 tools:

- `herald({ tasks, background? })`
  - `mode`: `"read"` (default), `"exec"` (disposable `clone` with `bash`, auto-cleaned on exit), or `"write"` (`"shared"` or `"clone"`).
  - `cwd`, `scope`, `isolation`, `seats` (multi-model races or review panels), `checks`, `peers` (`true` or peer names), `after`, `resume`, `preset`, `model`, `thinking`, `diversity`, `preamble`.
- `herald_ctl({ action, target?, ... })` (lazy-activated automatically once the branch has workers; all target actions fan out across `string | string[]`)
  - `wait` (`until?: "all" | "any"`), `inspect` (`includeDiff?`, `transcript?`, `paths?`), `steer`, `stop`, `apply` (`into?`, `paths?`, `allowConflicts?`), `revert`, `clean`, `contract`.

Child sessions receive `herald_report({ outcome: "done" | "partial" | "blocked", summary, blocker? })`, plus `herald_send` and `herald_inbox` when `peers` is enabled.

## Documentation

- [Architecture](docs/architecture.md)
- [Delegation & Primitives](docs/delegation.md)
- [Commands & Monitor](docs/commands.md)
- [Configuration](docs/configuration.md)
- [Models & Routing](docs/models.md)

## Verification

```sh
bun scripts/verify-v2-gates.ts
bun run test:unit
bun run test:integration
```
