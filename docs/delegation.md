# Delegation & Primitives

## Parent Tool 1: `herald({ tasks, background? })`

Each item in `tasks` specifies:

- `task`: self-contained assignment prompt.
- `mode`:
  - `"read"` (default): read-only investigation or static review; `bash`, `edit`, and `write` are disabled at the child runtime level.
  - `"exec"`: runs inside an isolated `clone` workspace with `bash` enabled for test reproduction, probing, or adversarial verification; the clone is destroyed automatically when the run settles.
  - `"write"`: permits file modifications within optional `scope?: string[]` prefixes (enforced across child `edit`/`write`, `codemode`, and parent default `apply`) and verifies declared `checks?: string[]` before accepting `outcome: "done"`.
- `cwd`: target directory within the current project, `~/.pi/agent/trust.json` trusted roots, or system `tmpdir()`. Supports single repositories, subdirectories, multi-repo umbrella folders, and plain directories.
- `isolation`: `"shared"` or `"clone"`. Single or disjoint-scope writers default to `"shared"`; concurrent overlapping writers and multi-seat `"write"` tasks automatically upgrade to `"clone"`.
- `seats`: `Array<{ preset?: string; name?: string }>` for multi-model candidate races or independent review panels.
- `peers`: `true` to connect all peer-enabled workers in the batch via `herald_send` and `herald_inbox`, or an explicit list of peer names.
- `after`: worker names that must complete before this task launches.
- `name` vs `resume`: passing `name` starts a fresh context window (archiving any settled worker of the same name as `name#1`). Pass `resume` only when continuing prior conversation history.
- `preset`, `model`, `thinking`, `diversity` (`"inherit"` or `"cross-family"`), `preamble`.

## Parent Tool 2: `herald_ctl({ action, target?, ... })`

`herald_ctl` stays hidden on empty branches to eliminate idle schema overhead and activates automatically as soon as the first `herald` run is dispatched or restored. Every target-taking action natively accepts `target: string | string[]`:

- `wait`: blocks until `"all"` (default) or `"any"` target settles or blocks.
- `inspect`: displays run receipts, optional `includeDiff: true` unified diffs (filtered by `paths`), and optional `transcript: true` logs.
- `steer`: delivers `message` at the next child turn boundary.
- `stop`: terminates running worker process groups.
- `apply`: extracts the worker's net directory tree against `baseCommitId` (handling multi-commit worker runs and renames) and runs zero-touch three-way conflict preflight against `into` (default `originDir`). Clean merges apply immediately via `jj squash` and auto-clean the clone sandbox. Conflicting merges abort cleanly without touching `into` unless `allowConflicts: true` is passed to materialize standard `diff3` markers.
- `revert`: selectively restores only the files modified by the targeted run via `jj restore --from`, preserving unrelated concurrent edits.
- `clean`: disposes inactive clone sandboxes safely.
- `contract`: inspects, mounts (`contractFile: "/path/to/worker.md"`), or clears (`contractFile: null`) the active branch worker contract.
