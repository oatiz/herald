# Delegation

## Tools

`herald({tasks: [...]})` waits for all results in input order. One failure does not cancel siblings. Fresh workers have no parent conversation: include the goal, editable files, constraints and verification in each task. `model: "inherit"` inherits model and thinking, not history. Explicit overrides never bypass the profile policy.

These are tool inputs, not slash commands. In Codemode use `await tools.herald(...)` and the corresponding `tools.herald_manage` or `tools.herald_wait`.

The next example assumes the optional `coder` and `auditor` profiles from the [template](../profiles.example.json). Run it in a checkout appropriate for the task.

```js
herald({background: true, tasks: [
  {name: "api", profile: "coder", scope: {access: "write", paths: ["src", "test"]},
   task: "Implement pagination and run the API tests."},
  {name: "audit", profile: "auditor", scope: {access: "read", paths: ["docs"]},
   task: "Summarize the published pagination contract."}
]})
herald_manage({action: "list"})
herald_manage({action: "steer", agent: "api", message: "Keep the previous default page size."})
herald_wait({agents: ["api", "audit"], until: "all", timeout: 120})
herald_manage({action: "result", agent: "audit"})
// Isolated parallel edits in temporary Git/Jujutsu worktrees:
herald({tasks: [
  {name: "impl-a", workspace: "worktree", task: "Implement approach A and run tests."},
  {name: "impl-b", workspace: "worktree", task: "Implement approach B and run tests."}
]})
herald_manage({action: "diff", agent: "impl-a"})
herald_manage({action: "apply", agent: "impl-a"})
herald_manage({action: "discard", agent: "impl-b"})
```

Background dispatch returns a batch ID, names and run IDs, not final answers. `status`, `result`, `stop` and `steer` accept an agent name, agent ID or a specific run ID. Names resolve to the latest run on this branch. `result` can be read again. `herald_wait` defaults to `all`; timing out or cancelling the wait leaves workers running. Timeout is in seconds.

Foreground dispatch and `herald_wait` return compact reports, not launch diagnostics. Each run gets up to 4 KiB and 100 lines, sharing Pi's 50 KiB / 2,000-line limit. A clipped or omitted report does not count as read by `wait`; the worker remains eligible for a completion notice. Use `herald_manage({action: "result", agent: "<run ID>"})` for one handback with Pi's full output budget and its run directory. If that reply is still clipped, inspect the saved `result.json` or `/herald details`. Launch settings, usage and session paths remain available in the inspector and batch archive.

Completed workers report a short summary at a turn boundary or wake an idle parent. Reading a result through `wait` or `result` suppresses the pending notification once the read is recorded in the parent transcript. In Codemode return the actual result, not just a count. Print and JSON sessions wait at settlement for outstanding work.

```js
// Only after api has settled. A model or thinking override affects this run only.
herald({tasks: [{resume: "api", task: "Fix the verified boundary case and rerun the tests.", thinking: "high"}]})
```

Resume starts a new process with the original child session and records only new output and usage. A missing session, changed directory or trust, concurrent writer, or later child history from another branch blocks resume. Start a fresh reviewer without `resume` for independent verification. `steer` queues a message for the next safe turn boundary; queued does not mean the worker has seen it. It never types into a terminal or restarts an exited worker.

Resume preserves the original model and thinking level by default. You can choose a `preset` or override `model`, `provider` and `thinking`, but not the name, profile, directory or permissions. Use an exact `provider/model` or `model: "inherit"` to select the current parent model and thinking. Only specify levels the model supports. Switching providers requires explicit permission in the loaded and on-disk config. A provider change can disclose the whole child history to a different service.

Check both execution state and outcome. `completed` means the child reported and exited successfully. `done`, `partial`, `blocked` and `unknown` describe the work. A live terminal waiting for input is distinct from a settled `blocked` outcome.

Workers finish with `herald_report({outcome, summary, artifacts?, verification?, remaining?, blockers?, review?, attention?})`. Put the requested answer, evidence and open questions in that report. The parent may not see earlier replies or terminal output. If only text is available, include the same evidence and exactly one standalone `Status: done`, `Status: partial` or `Status: blocked` line. Missing or ambiguous status is `unknown`.

The manager shows a reason and a next step for the selected failure or unconfirmed result. Press d to inspect the full evidence. These are not retry buttons.

| Display | Meaning | Next step |
| --- | --- | --- |
| rejected | The request did not pass admission. No worker started. | Correct the request. A fresh-only role cannot use `resume`. |
| launch failed | The request was accepted, but startup failed. | Check the working directory and terminal service. |
| runtime failed | The worker ran but did not finish successfully. | Inspect its log and any file changes. |
| exit unconfirmed | Herald could not verify termination. | Verify the old process has exited before retrying. |
| recovery failed | A saved run could not be verified. | Inspect the saved files before starting more work. |
| completed/unconfirmed | The process exited cleanly but the final response had no clear outcome. | Read the latest reply and verify the work. |

If a queued instruction arrives after a report, that report is no longer final. Herald saves it as superseded-1.json in the run directory, numbering any later superseded reports in order. It asks for a fresh outcome on the next natural turn. It never starts a new turn just to obtain a status.

Esc cancels a foreground invocation, not accepted background work. `stop` never rolls back edits. Switching parent sessions, reloading or quitting requests shutdown of unfinished workers. No worker is automatically restarted. `/tree` filters visibility and delivery by the active branch. After a crash, check the recorded Core terminal and session before retrying a job with uncertain exit status.

Under `~/.pi/agent/herald-runs/<parent-session-id>/`, `agents/` holds identity and Pi sessions, `runs/` holds per-attempt state, reports, steering receipts, launch intent and verified terminal metadata, and `batches/` records membership. These files may contain sensitive task data.

### Declare checks on a write task

```js
herald({tasks: [{
  name: "api", workId: "pagination", task: "Fix the empty-page case.",
  scope: {access: "write"}, checks: ["bun run check", "bun test test/unit/work.test.ts"]
}]})
```

List the exact foreground Bash commands you expect the worker to run. Herald includes them in the assignment and observes their results. It does not execute the commands itself. Writable resumes inherit the list unless you supply a replacement. Switching to read-only scope clears the list. Reviews, read-only tasks, and handoffs cannot declare shell checks.

Each command needs an observed zero exit on the same Git content as the final report. A background launch, a missing exit code, an edit after testing, or an unknown revision cannot prove success. An unrelated command such as `git status` cannot replace a test result. A worker's `verification` text is a claim, not an observed check. Use `herald_manage` with `action: "result"` for the recorded commands. Check the actual diff before accepting changes.

The scanner supports a Git checkout or a plain directory with direct child Git repositories. It limits a scan to 65,536 path entries, 32 repositories, 1 GiB of file content, 32 MiB per file and 16 MiB of Git listings. It skips ignored output in Git. Outside repositories, it excludes `.jj`, `.cache`, `node_modules`, `dist`, `target` and `coverage` directories. Unsupported entries such as gitlinks can leave the result unverified. A checkout change during a review invalidates a passing verdict if Herald captured the initial revision.

### Verify the integrated checkout

1. Apply or discard pending worktrees. Use writers with the same original working directory as Main.
2. Inspect `/herald verify <workId>`. Worker checks do not certify a three-way merge.
3. In a trusted TUI, use `/herald verify --run <workId>`. Read the commands before you approve them. Herald runs each distinct command in Bash in Main's directory. Each has a ten-minute timeout and an 8 MiB output limit. Commands can modify files. Keep other editors and processes idle during verification.
4. Request a new independent review on the same `workId`. Inspect `/herald verify <workId>` again. Only an independent review that starts after a full pass and covers the same revision can approve that integration.

`--path` selects literal files or directories for a partial check. It does not restrict shell access. Run the same selection to retrieve its result. Use `herald_manage({action:"verify", workId:"pagination"})` to inspect without executing. Use `action:"report"` with the same ID to get Markdown without writing a file. The Work panel shows historical evidence, not a live fingerprint.

### Pass selected context and sequence tasks

```js
herald({tasks: [
  {name:"api", workId:"pagination", task:"Fix the next cursor.", checks:["bun test"],
   context:{files:["src/api.ts"], decisions:["Keep cursor v1"], constraints:["Preserve old clients"], excerpts:["The last page has no cursor."]}},
  {name:"audit", workId:"pagination", purpose:"review", after:["api"], task:"Check the last page."}
]})
```

The pack contains only the strings you supply. Files are references, not automatic uploads. The serialized pack is limited to 16 KiB. Do not include secrets.

Use unique earlier names in `after`. An unambiguous earlier run on this branch also works. Forward references, handoffs and isolated dependents are not supported. A failed, incomplete or blocked result, pending patch, failed review or unverified declared check stops the dependent before launch. No job applies a patch automatically. Use `list` or `status` to inspect the queue.

### Isolated worktrees (`workspace: "worktree"`)

Set `workspace: "worktree"` on write tasks to isolate edits in a temporary Git or Jujutsu checkout seeded from the admission-time dirty working tree (staged, unstaged, and untracked files). Parallel workers in the same batch share the same base snapshot and run concurrently without blocking each other in `RunQueue`. Plain umbrella folders containing child repositories are also supported (filter child repos with `scope.paths`).

When a worker settles, Herald saves net changes to `changes.patch` and disposes of empty checkouts. Inspect changes with `herald_manage({action: "diff", agent, paths?})`. Apply them with `herald_manage({action: "apply", agent, keepWorkspace?})` or discard them with `herald_manage({action: "discard", agent})`. Herald checks all members for conflicts before writing. Read-only and review tasks cannot request a new isolated checkout.

After a resume, select the run that owns the current workspace. An older run or a different parent branch cannot apply or discard a newer patch. A fork also requires the selected run to own the current child history. Resuming a fork does not qualify it as an independent reviewer.

For an umbrella directory, keep changes inside the selected repositories or in regular files outside any repository. Herald skips symbolic links, hidden directories, build directories, and most dotfiles outside repositories. The loose-file scan supports up to 200 files, 16 directory levels, and 16 MiB per file. An incomplete scan of the original directory prevents launch. If the scan fails at settlement, Herald reports the error and keeps the checkout. Copy out any work you need before discarding it.

Review the archived patch before applying. Later edits in the temporary checkout are not part of that patch. For an older multi-repository checkout without a frozen file index, resume the agent and review the new patch before applying.

### Preview and apply selected changes

```js
herald_manage({action:"compare", agent:"candidate-a", blind:true, diff:true})
herald_manage({action:"preview", agent:"candidate-a", paths:["src/api.ts"], hunks:[1,3]})
herald_manage({action:"apply", agent:"candidate-a", paths:["src/api.ts"], hunks:[1,3]})
```

Use exact workspace-relative paths. Select both ends of a rename. Hunk numbers refer to the original frozen diff, starting at 1. Select hunks in one modified UTF-8 text file with no mode change. Select whole files for loose files, additions and binaries. Review the net result before applying. Preview and apply each check the current origin. A preview is not a lock. Partial application does not discard siblings or change the archived patch. Discard remaining patches explicitly after you verify your picks.

### Continue from a checkpoint

Run `/herald checkpoint api save v1` on a ready, single-repository worktree. Use `/herald checkpoint api diff v1` after a follow-up run. To start another worker without changing the original:

```js
herald({tasks:[{name:"alternative", workspace:"worktree", fromCheckpoint:{agent:"api", name:"v1"},
  task:"Try a smaller implementation.", checks:["bun test"]}]})
```

You can also set `candidates` on that task. The new checkout must have the same base tree. The checkpoint copies files, not conversation history. It requires a trusted project, a ready source and a linked Git checkout or compatible colocated jj workspace. Snapshots include up to 2,048 regular files and 32 MiB of content. They exclude ignored output. Links, unsupported entries and certain secret-like filenames can prevent capture.

`/herald checkpoint api restore v1` saves a recovery copy and replaces files only in the isolated checkout. It rejects staged changes and drift from the settled snapshot. It invalidates earlier checks. Inspect the restored diff and run fresh checks. Checkpoints and exported files may contain sensitive data.

### Session forking (`fork` and `/herald fork`)

Pass `fork: true` (or `fork: "parent"`) to clone the active parent conversation branch into a brand-new child agent, or pass `fork: "<agent-name-or-id>"` to clone a settled worker's history without mutating the source session. From the TUI, `/herald fork <task>` starts a forked background worker directly.

Herald trims any in-flight incomplete assistant tool-call turn before writing the cloned JSONL session, omits parent-only `herald:*` metadata entries, rewrites the session header for the new `agent.id` and `cwd`, and anchors the child's usage/output boundary at the fork point so only post-fork turns and tokens are attributed to the run. `fork` composes orthogonally with `workspace: "worktree"` (cloning parent context directly into an isolated dirty-snapshot worktree) and respects `allowCrossProviderResume` to prevent unintended cross-provider history disclosure.

### One-way detached handoff (`handoff` and `/herald handoff`)

Use `handoff: true` or `/herald handoff [--worktree|-w] [--no-fork|--fresh] [--no-split] <task>` for an independent interactive Pi terminal. The command forks the current conversation by default. It can open an `hc-emacs` split. This terminal outlives Main. A successful handoff confirms launch, not task completion. It sends no completion notification and cannot be resumed as a worker. Do not use it for read-only tasks. Exit the detached terminal before `diff`, `apply`, or `discard` on an isolated checkout. Herald refuses to modify the checkout if it cannot confirm exit.

### Multi-model `best-of-n` competition (`candidates` and `/herald best-of`)

Pass `candidates: [...]` on a task or run `/herald best-of [--fork] <cand1,cand2,...> <task>`. Each competition has 2 to 6 alternatives in isolated worktrees. They share a base snapshot and a `workId`. Compare diffs and checks in `/herald`. Use `herald_manage({action: "apply", agent: "<winner>", discardOthers: true})` or `A` to apply the winner and discard ready alternatives from that competition only. Two tasks with the same `workId` are not necessarily alternatives. A resume keeps its candidate group. Older records without this group require individual cleanup.

### Finished terminal retention & cleanup

Herald automatically releases verified finished `herdr-core` child terminals once more than 4 completed non-handoff runs accumulate (skipping runs with unapplied `ready` worktrees), and also releases an agent's finished terminals when its worktree is applied or discarded. Use `/herald cleanup [--keep N] [--older-than 24h] [--dry-run] [--force]` or `herald_manage({action: "cleanup", keep?, dryRun?, force?})` to reclaim older finished terminals on demand.

### Structured `attention` decisions, live prompt replies, and `ParkGuard`

Workers reporting `handback.attention` may include optional `options` (1–6 short choices). From the `Alt+H` panel, press `r` to pick an option or send a custom reply (automatically resuming the worker in the background), or `R` to reject with a reason. For live `blocked` terminals waiting on an interactive prompt, `r` sends verified input via `herdr-core` (`terminal.send` with `force: true`) and `R` sends `Esc` plus an optional steered rejection reason.

Background completion delivery guards the `turn_end`, `agent_before_settle`, `agent_settled`, and `session_compact` boundaries (`ParkGuard`): it deduplicates in-flight boundary drafts, delivers notifications that arrive during settlement synchronously inside `agent_settled` before Pi parks, flushes reports that arrive during compaction, and scopes `Esc` muting to pre-abort run IDs so newly dispatched background workers always wake the parent.

## Coordinating work in Lead mode

Use `/herald mode lead` on the branch where you want Pi to coordinate a change. Give Main a goal, non-negotiable constraints and an observable result. It chooses who to involve. A named role alone is not proof of a review or an authorization to change files.

Declare `scope` on tasks that share a checkout. For example:

```js
herald({background: true, tasks: [
  {name: "orders", workId: "pagination", profile: "coder", task: "Keep filters on page changes. Run the pagination tests.",
   scope: {access: "write", paths: ["src/orders", "test/orders"]}},
  {name: "contract", workId: "pagination", task: "Look up compatibility constraints in the existing public contract.",
   scope: {access: "read", paths: ["docs/orders.md"]}}
]})
```

Use literal files or directories relative to the worker's `cwd`, not globs. Omit `paths` to cover the entire directory. A resume inherits the previous run's scope unless you specify another one. Within a live parent, overlapping declarations queue when at least one writes, even across `/tree` branches. Two readers can run together. If a hidden branch overlaps and either run lacks a declaration, Herald warns instead of queuing the runs. This coordinates scheduling, not filesystem access. Separate parents do not share this queue.

A model cut off at its output limit can leave a convincing `Status: done` prefix. Herald shows the evidence as unconfirmed. Explicit blockers also take precedence over a `done` claim. `remaining` can contain optional follow-ups, so check it against the original request.

### Passing context and running a review

Put the goal, constraints, relevant file paths and verification commands directly in `task`. Workers do not see Main's transcript.

For an independent review after a writer settles, set `purpose: "review"` and share the `workId` (read-only scope is defaulted automatically if omitted):

```js
herald({tasks: [{name: "pagination-check", workId: "pagination", profile: "auditor",
  purpose: "review", task: "Review pagination changes in src/orders and test/orders. Report a verdict and concrete findings."}]})
```

Reviewers report a structured `review` object in `herald_report`:

```js
herald_report({ outcome: "done", summary: "Reviewed pagination",
  review: { verdict: "changes-requested", reviewedRevision: "fixture-v1",
            findings: [{blocking: true, description: "An empty page still offers a next cursor.",
                        evidence: "orders.ts:42"}] } })
```

A review with `outcome: "done"` must include a verdict. A `pass` cannot have a blocking finding. Use `inconclusive` if you lack evidence. Completing the review does not approve the change.

Each finding includes a boolean `blocking`, a nonblank `description` and optional `evidence` (`reviewedRevision` and `missingEvidence` are optional). Code defects go in `review.findings`, not top-level `blockers`, which describe obstacles to completing the run. Only `purpose: "review"` tasks can submit `review`; profile names alone do not trigger review mode.

Wait for active writers in the same `workId` to settle before dispatching a review. Within a `workId`, reviews stay read-only, do not overlap active writes or other reviews, and an agent that wrote to the work cannot review its own work.

### When a worker needs help

`herald_report` ends the worker run. For a decision, missing context, permission, environment issue or scope conflict, include one question in the report:

```js
herald_report({
  outcome: "blocked", summary: "The test fixture format is ambiguous.",
  attention: {kind: "missing-context", question: "Which fixture version is required?",
              evidence: ["Two versions are present"], canContinue: false}
})
```

`canContinue` describes whether other useful work is possible without an answer. It does not keep that worker alive. Main can answer factual questions from the available evidence and resume a permitted role. Permission still comes from a person.

A **live** prompt is different. The terminal and its declared scope are still occupied. In Lead mode, `herald_wait` can return a live prompt instead of results, and background prompts can wake Main. Respond in the worker terminal, not by sending a second worker. The prompt itself is not a completion receipt.

### Trace a goal across batches

Give one outcome a short `workId` such as `pagination`. A resume inherits that ID automatically.

Use `/herald work`, or press `w` in the Agents panel. Each goal shows its status, next step, and recent runs. Untagged and rejected attempts appear separately. `/herald work pagination` or `herald_manage({action: "work", workId: "pagination"})` shows that goal's history, verification evidence, and recorded usage. Neither query launches tasks or acknowledges reports.

New writing attempts invalidate the previous review. A positive recommendation requires observed checks and a later independent review of the same recorded revision. A missing fingerprint leaves the evidence unconfirmed. The view summarizes recorded runs, not edits outside Herald. Verify the current diff before accepting changes. A work recommendation never applies changes or grants permission to publish.

### Optional `pi-orchestrator` integration

Herald runs completely standalone without `pi-orchestrator`. When both extensions are loaded in the same Pi session, they cooperate through two zero-dependency seams:

- During `PLANNING`, `pi-orchestrator` allows read-only `herald_manage` actions (including `diff`), `herald_wait`, and read-only `herald` tasks (`scope: { access: "read" }` or `purpose: "review"`, without `resume`, `handoff`, `candidates`, or `workspace: "worktree"`).
- Herald listens to `orchestrator:state:changed` events. For fresh tasks that do not pin a model (no explicit `model`/`preset` and no profile model), `purpose: "review"` defaults to the active orchestrator `planner` model and regular `execute` tasks default to the `executor` model. Explicit `model`, `preset`, profile models, `model: "inherit"`, and same-provider `fork` safety rules always take precedence.
