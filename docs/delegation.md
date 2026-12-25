# Delegation

Herald provides 3 tools to the parent Pi session: `herald`, `herald_ctl`, and `herald_space`. Every tool returns readable text in `content` and a typed `{ ok: boolean, ... }` object in `structuredContent`.

Fresh workers do not see Main's conversation unless you pass `fork`. Include the goal, constraints, file paths, and required `checks` in `task` (or attach a branch contract with `herald_ctl`).

## Authority modes

Every task runs under one of 4 authorities (`authority`). If you omit `authority` and pass `outputs`, Herald infers `artifact`. Otherwise Herald uses the selected catalog agent's authority or defaults to `write`. Resuming a run cannot silently escalate authority.

| Authority | Project trust required | Child shell (`bash`) | Child file edits | Output mechanism |
| --- | --- | --- | --- | --- |
| `read` | No | Blocked | Blocked | `herald_report` and `runs/<runId>/report.md` |
| `artifact` | Yes | Blocked | Blocked (`write`, `edit` excluded) | `herald_artifact` (`staged-outputs` to parent `lstat` publish) |
| `verify` | Yes | Allowed in `ephemeral` checkout | Disposable copy only (discarded on exit) | `herald_report`, optional `outputs` |
| `write` | Yes | Allowed | `shared` or isolated checkout | Automatic `SnapId` (`s:<24-hex>`), optional `outputs` |

### `read`

Zero writes to the project or host. Runs in untrusted projects. Keeps read tools declared by the agent or host read defaults (`group:read`, `codemode`, `load_skill`, read-only extension tools, and read-only MCP resource tools) while blocking `bash`, `write`, `edit`, `handoff`, and `outputs`.

### `artifact`

Use `artifact` when a worker must write deliverables (such as reports, specs, or generated diagrams) without running shell commands or editing arbitrary source files.

- Herald launches the child with `--exclude-tools write,edit,bash` and provides `herald_artifact({ path, content | sourcePath, mode?: "overwrite" | "append" | "copy" })`.
- `herald_artifact` writes only into `runs/<runId>/staged-outputs/<relPath>`. Path validation rejects `..`, `.git`, `.jj`, `.env*`, and private keys.
- When the child exits cleanly, the parent checks every path component of each declared `outputs` destination with `lstat` (refusing any symlink) and publishes files atomically.
- Sibling tasks in the same batch that declare the same directory with different filenames publish concurrently. Filename collisions or failed runs stay isolated in `runs/<runId>/staged-outputs/` and report an error without touching Main.

### `verify`

Use `verify` for adversarial reproduction, test execution, and bug confirmation without mutating Main.

- Herald creates a disposable checkout under `runs/<runId>/ephemeral-checkout`, initialized from the current dirty Main baseline by default (or from `gitRef` or `from: SnapId`).
- Dependencies configured in `worktree.copyFiles` and `worktree.symlinkDirs` (including gitignored `node_modules` and `.venv`) are mounted automatically.
- Cleanup unlinks symlinks before deleting the disposable checkout. Verify runs never create a deliverable `SnapId` and disallow `resume` and `handoff`.
- `verify` is not an OS sandbox. Shell commands run with your OS user permissions.

### `write`

Use `write` for code changes. Set `space: "worktree"` (or `{ from }` / `{ gitRef }`) to isolate edits in `workspaces/<agentId>` and capture an automatic `SnapId` (`s:<24-hex>`) on settlement. Declare exact verification commands in `checks` (1 to 12 commands) so Herald records post-edit check receipts tied to the settled tree.

## `herald` tool

Dispatch 1 or more tasks in foreground (`background: false`, default) or background (`background: true`).

### Task inputs

- `task`: Assignment text, or follow-up text when using `resume`.
- `agent` (or legacy `profile`): Optional catalog agent name from `.pi/herald/agents/` or `~/.pi/agent/herald/agents/`. Omit to run directly on `authority`, `tier`, `diversity`, `review`, and `space` primitives.
- `name`: Unique alias on the active branch.
- `authority`: `"read"`, `"artifact"`, `"verify"`, or `"write"`.
- `outputs`: Array of 1 to 32 relative file or directory paths for staged artifact publication.
- `space`: `"shared"`, `"ephemeral"`, `"worktree"`, `{ from: TargetRef }`, `{ gitRef: string }`, or `{ snaps: SnapId[] }`. Top-level shorthand fields `from`, `gitRef`, and `snaps` are also accepted.
- `topology`: `{ kind: "race" | "panel", seats: [...] }` with 2 to 6 seats.
- `group` (or `workId`) and `goal` (or `workGoal`): Group alias and 1-line public goal (1 to 160 chars).
- `checks`: 1 to 12 exact bash verification commands for writable tasks.
- `after`: Wait for earlier named tasks in the same batch to finish cleanly.
- `peers`: 1 to 16 allowed peer agent names in the same group.
- `resume`: Resume a settled agent when allowed.
- `fork`: `true` (fork parent branch) or a settled agent/run ID.
- `handoff` and `split`: Launch an independent interactive terminal (`split` defaults to `true` when the optional `hc-emacs` integration is active).
- `review`: `true` or `{ target }` for structured static review with proof binding. Defaults to `authority: "read"`, `tier: "deep"`, `diversity: "cross-family"`, and disallows `resume`.
- `context`: Bounded context pack (`files`, `decisions`, `constraints`, `excerpts`, max 16 KiB).
- `preset`, `provider`, `model`, `thinking`, `tier`, `diversity`: Model routing overrides. See [Models](models.md).

### `structuredContent` output

`herald` returns `HeraldOutputV2` in `structuredContent`:

```ts
{
	ok: boolean,
	batchId?: string,
	background: boolean,
	group?: string,
	groupTopology?: "partition" | "race",
	error?: string,
	runs: RunReceiptV2[],
}
```

Each `RunReceiptV2` includes `runId`, `agentId`, `name`, `agent`, `authority`, `status`, `outcome`, `failureKind`, `error`, `model` (`provider`, `model`, `thinking`, `fallbackUsed`, `diversityDegraded`), `snapId`, `reportPath`, `artifacts` (`ArtifactRecord[]` with `name`, `path`, `bytes`, `lines` or `binary`, and `sha256`), `changedFiles`, `reconstructedCheckout`, `checks`, `review`, `report`, `metrics`, and `usage`.

Every settled run writes an idempotent Markdown report to `runs/<runId>/report.md` and populates `reportPath`. In-flight background runs and rejected tasks omit `reportPath`.

### `race` and `panel` topologies

Use `topology` to expand 2 to 6 parallel seats from a single task entry:

```js
herald({
	background: true,
	tasks: [
		{
			task: "Fix retry jitter without breaking existing backoff tests.",
			group: "retry-fix",
			goal: "Fix retry jitter calculation",
			checks: ["bun test test/unit/retry.test.ts"],
			topology: {
				kind: "race",
				seats: ["primary", "quick"],
			},
		},
	],
});
```

- `race` runs 2 to 6 isolated worktree writers on the same task and marks the group topology as `"race"`. `/herald stage` and `herald_space` `combine` refuse to merge competing `race` snapshots by mistake.
- `panel` runs 2 to 6 review or verification seats across distinct model families via `routePanelModels`. Combine with `authority: "verify"` for adversarial reproduction panels, or `authority: "read"` for static review panels.

### Multi-snapshot judge (`snaps`) and `gitRef` checkouts

- Mount multiple snapshots read-only for a cross-judge reviewer: pass `space: { snaps: ["s:...", "s:..."] }` (or top-level `snaps: [...]`, 1 to 16 `SnapId` values) with `authority: "read"`.
- Start a writer or verifier from a specific Git branch or commit: pass `space: { gitRef: "main" }` (or top-level `gitRef: "main"`).
- Continue from an earlier snapshot: pass `space: { from: "s:..." }` (or top-level `from: "s:..."`).

## `herald_ctl` tool

Control and inspect active or settled workers.

| `action` | Key parameters | Purpose |
| --- | --- | --- |
| `wait` | `target`, `until` (`"all"` or `"any"`), `maxWaitSec` | Event-driven wait. Wakes immediately when all/any targets finish or when any target enters `status: "blocked"` (returning `blocked: true` in `structuredContent`). |
| `query` | `view` (`status`, `result`, `transcript`, `group`, `peers`, `compare`), `target`, `blind`, `includeDiff` | Inspect branch runs, full reports, bounded transcripts, group views, peer messages, or blind candidate comparisons. |
| `steer` | `target`, `message` | Send live steering instructions to a running worker. |
| `reply` | `target`, `message` | Answer a live blocked terminal prompt or a settled worker's structured `attention` question. |
| `deny` | `target`, `message` | Reject a blocked prompt or request changes on a settled worker. |
| `stop` | `target` | Stop queued or running workers. |
| `contract` | `contractFile` (path, `null` to clear, or omit to inspect) | Mount, inspect, or clear the branch `herald:contract-v1` worker contract. |
| `cleanup` | `keep`, `force`, `dryRun` | Release verified finished `herdr-core` terminals. |

`structuredContent` returns `{ ok, action, view?, message?, error?, timedOut?, blocked?, runs?, group?, groups?, contract?, transcript?, comparison?, peers? }`.

If a caller repeatedly polls `wait` with a short `maxWaitSec` (at most 300 seconds) on the same targets, Herald automatically coalesces the timeout up to 1,800 seconds. Omit `maxWaitSec` to wait until completion or a blocked prompt without polling.

## Non-blocking `codemode` orchestration

Pi 1.10.0 allows at most 2 concurrent `codemode` QuickJS workers globally and aborts calls waiting over 60 seconds for a worker slot. Follow this split:

1. Inside `codemode`, run fast non-blocking calls: `herald({ background: true, tasks })` fan-out, `herald_ctl({ action: "query", ... })`, `tools.read` on `reportPath` or `artifacts`, and `herald_space` (`diff`, `combine`, `status`).
2. Outside `codemode`, run blocking waits as direct top-level tool calls: `herald({ tasks })` in foreground mode or `herald_ctl({ action: "wait", target })`. Direct top-level calls occupy zero QuickJS worker slots.

Example non-blocking dispatch and post-wait aggregation:

```js
// Step 1 (codemode): fan out background tasks and capture run IDs
const dispatched = await tools.herald({
	background: true,
	tasks: [
		{ authority: "read", tier: "fast", name: "api-map", task: "Map routes in src/api/." },
		{ authority: "read", tier: "fast", name: "db-map", task: "Map queries in src/db/." },
	],
});
return dispatched.structuredContent.runs.map((r) => ({ name: r.name, runId: r.runId }));
```

Then call `herald_ctl({ action: "wait", target: ["api-map", "db-map"] })` directly as a top-level tool call.

## 50 KiB dynamic fair-share reports

Foreground `herald`, `herald_ctl({ action: "wait" })`, and `herald_ctl({ action: "query", view: "result" })` render reports within Pi's 50 KiB (`DEFAULT_MAX_BYTES`) and 2,000-line (`DEFAULT_MAX_LINES`) window using water-filling slack redistribution:

- Short reports take only what they need and donate leftover bytes and lines to longer reports in the same batch.
- Every entry starts with a decision header showing `outcome`, review `verdict`, up to 3 blocking findings plus the total blocking count, `SnapId`, `reportPath`, and `artifacts`.
- Runs that fit completely are marked read in the branch receipt and reserved in-turn to prevent duplicate `<pi-steering>` notifications.
- Any entry that exceeds its share appends a pointer to read the full Markdown report at `reportPath` with `read(offset, limit)` or `herald_ctl({ action: "query", view: "result", target })`.

## `herald_space` tool

Manage `SnapId` snapshots, isolated verification, staging, and Main write-back.

| `action` | Key parameters | Purpose |
| --- | --- | --- |
| `diff` | `target`, `paths`, `step` | Inspect net diff from base (or single derivation step with `step: true`). |
| `combine` | `target` (2 to 16 snaps/runs or `group:<id>`), `group`, `runChecks` | Merge 2 to 16 snapshots into a new `SnapId` and optionally run isolated checks (`runChecks: true` or command array) in an ephemeral copy with mounted dependencies. Returns `conflicts` on merge conflict. |
| `check` | `target`, `runChecks` | Run declared or explicit commands against one `SnapId` in an isolated ephemeral checkout. |
| `check_main` | `group` or `target`, `paths`, `runChecks` | Inspect Main integration evidence, or approve and run declared checks in Main when `runChecks` is set. |
| `stage` | `target`, `group` | Nominate a verified `SnapId` as the candidate for a group without blocking on a TUI confirmation dialog. Designed for `grant` and `detach` workflows. |
| `deliver` | `target`, `mode` (`"merge"` or `"exact"`), `paths`, `hunks`, `requireReview`, `discardSiblings` | Review net diff in TUI and write to Main once on approval. Records `DeliverOpId` (`op:<24-hex>`). |
| `status` | `group` or `target` | List snapshots, deliveries, uncertain operations, and staged groups. |
| `reconcile` | `target` (`op:<24-hex>`), `acceptCurrent` | Inspect or clear an interrupted `uncertain` delivery lock. |
| `export` | `target`, `destDir`, `side` (`"result"` or `"base"`) | Export a snapshot tree into `destDir`. |
| `discard` | `target` | Discard an isolated snapshot and worktree. |

### `deliver` modes, large diffs, and recovery

- `mode: "merge"` (default): Runs a 3-way merge of `baseTree`, `resultTree`, and current Main across Git repos, linked Git worktrees, colocated `jj`, pure `jj`, and loose files. Clean edits on unrelated files in Main do not block delivery.
- `mode: "exact"`: Requires Main to match `baseTree` exactly before writing.
- Partial selection: Passing `paths` or `hunks` delivers only the selected subset and marks the delivery as partial (not covered by whole-tree check or review receipts).
- Large diffs (>48 KiB or >1,900 lines): Instead of rejecting large refactors, Herald writes the complete escaped net diff to a private read-only file (openable in `hc-emacs`), lists all changed paths, line counts, and SHA-256 digests, and opens a scrollable TUI confirmation dialog with `Cancel` focused.
- Non-interactive safety: `deliver` is refused in print, RPC, detached, and planning modes.
- Crash recovery: If a delivery stops partway through, the operation enters `uncertain` in `deliveries-v2.sqlite` and locks further writes to that root. Inspect the files and run `herald_space({ action: "reconcile", target: "op:...", acceptCurrent: true })` to unlock.

## Grants, detached coordinators, and peers

### Autonomous grants (`grant`)

A branch grant (`/herald admin grant <group> --check "CMD" checks=N repairs=M reviews=K usd=LIMIT`) authorizes bounded autonomous isolated checks, repairs, and reviews within a group. Grants never authorize Main write-back: use `herald_space({ action: "stage" })` to nominate a verified snapshot, then review and run `/herald deliver` interactively in TUI.

### Detached coordinators (`detach`)

Start a background coordinator in `herdr-core` that continues after you close Pi:

```text
/herald admin detach <group> <task>
/herald admin detach status <group|d:...>
/herald admin detach adopt <group|d:...>
/herald admin detach stop <group|d:...>
```

Detached coordinators work in isolated worktrees under an active grant, nominate candidates with `stage`, and never call `deliver`. Use `adopt` in an interactive session to pull finished `SnapId` references and `report.md` results into your branch.

### Peer messaging (`peers`)

Assign `peers: ["api", "ui"]` on tasks sharing a `group` to enable `herald_send` and `herald_inbox` inside those children.

- Writable workers can set `shareChanges: true` on `herald_send` to attach their settled `SnapId` on completion so the peer receives the concrete snapshot reference.
- Read-only workers can send text feedback through `herald_send` but cannot set `shareChanges: true`.
- Inspect group peer logs and continuation cursors with `herald_ctl({ action: "query", view: "peers", target: "<group>" })` or `/herald admin peers [group]`.
