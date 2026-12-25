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
herald_wait({agents: ["api", "audit"], until: "all"})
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

Background dispatch returns a batch ID, names and run IDs, not final answers. `status`, `result`, `stop` and `steer` accept an agent name, agent ID or a specific run ID. Names resolve to the latest run on this branch. `result` can be read again. `herald_wait` defaults to `all` and blocks until completion when `timeout` is omitted; timing out or cancelling the wait leaves workers running. Timeout is in seconds (repeated short-timeout polls on the same running target are coalesced automatically).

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

List the exact foreground Bash commands you expect the worker to run. For ordinary delegation, Herald includes them in the assignment and observes the results. Declaring commands does not authorize Herald to run them. Work can run checks after separate approval. Writable resumes inherit the list unless you supply a replacement. Switching to read-only scope clears the list. Reviews, read-only tasks, and handoffs cannot declare shell checks.

Each command needs an observed zero exit on the same Git content as the final report. A background launch, a missing exit code, an edit after testing, or an unknown revision cannot prove success. An unrelated command such as `git status` cannot replace a test result. A worker's `verification` text is a claim, not an observed check. Use `herald_manage` with `action: "result"` for the recorded commands. Check the actual diff before accepting changes.

The scanner supports a Git checkout or a plain directory with direct child Git repositories. It limits a scan to 65,536 path entries, 32 repositories, 1 GiB of file content, 32 MiB per file and 16 MiB of Git listings. It skips ignored output in Git. Outside repositories, it excludes `.jj`, `.cache`, `node_modules`, `dist`, `target` and `coverage` directories. Unsupported entries such as gitlinks can leave the result unverified. A checkout change during a review invalidates a passing verdict if Herald captured the initial revision.

### Verify the integrated checkout

1. Apply or discard pending worktrees. Use writers with the same original working directory as Main.
2. Inspect `/herald verify <workId>`. Worker checks do not certify a three-way merge.
3. In a trusted TUI, use `/herald verify --run <workId>`. Read the commands before you approve them. Herald runs each distinct command in Bash in Main's directory. Each has a ten-minute timeout and an 8 MiB output limit. Commands can modify files. Keep other editors and processes idle during verification.
4. Request a new independent review on the same `workId`. Inspect `/herald verify <workId>` again. Only an independent review that starts after a full pass and covers the same revision can approve that integration.

`--path` selects literal files or directories for a partial check. It does not restrict shell access. Run the same selection to retrieve its result. Use `herald_manage({action:"verify", workId:"pagination"})` to inspect without executing. Use `action:"report"` with the same ID to get Markdown without writing a file. The Work list shows history. Opening or refreshing a named goal checks current evidence.

If a later partial check fails or cannot be confirmed, the full assessment flags it for the same writers, commands and checkout. A partial result never replaces a full check. Inspect the command and its scope. A new full check supersedes the warning. A Git index change can also make a pass stale even if no source file changed. Old records without an index observation remain visible but cannot establish a current pass.

Work distinguishes observed worker Bash exits from self-reported verification. For Main and isolated checks, Herald may save one short diagnostic from the first failed command in the session. It labels this as command output, not a verdict. It omits common credential patterns, but it cannot detect every secret. Avoid commands that print private data. Older receipts still show their exit codes.

### Pass selected context and sequence tasks

```js
herald({tasks: [
  {name:"api", workId:"pagination", task:"Fix the next cursor.", checks:["bun test"],
   context:{files:["src/api.ts"], decisions:["Keep cursor v1"], constraints:["Preserve old clients"], excerpts:["The last page has no cursor."]}},
  {name:"audit", workId:"pagination", purpose:"review", after:["api"], task:"Check the last page."}
]})
```

The pack contains only the strings you supply. Supported source paths in `context.files` (and `scope.paths`) also receive a compact host-extracted line-numbered symbol map on writable tasks. The serialized pack is limited to 16 KiB. Do not include secrets.

Use unique earlier names in `after`. An unambiguous earlier run on this branch also works. Forward references, handoffs and isolated dependents are not supported. A failed, incomplete or blocked result, pending patch, failed review or unverified declared check stops the dependent before launch. No job applies a patch automatically. Use `list` or `status` to inspect the queue.

### Isolated worktrees (`workspace: "worktree"`)

Set `workspace: "worktree"` on write tasks to isolate edits in a temporary Git or Jujutsu checkout seeded from the admission-time dirty working tree (staged, unstaged, and untracked files). Parallel workers in the same batch share the same base snapshot and run concurrently without blocking each other in `RunQueue`. Plain umbrella folders containing child repositories are also supported (filter child repos with `scope.paths`).

When a worker settles, Herald saves net changes to `changes.patch` and disposes of empty checkouts. Inspect changes with `herald_manage({action: "diff", agent, paths?})`. Apply them with `herald_manage({action: "apply", agent, keepWorkspace?})` or discard them with `herald_manage({action: "discard", agent})`. Herald checks all members for conflicts before writing. Read-only and review tasks cannot request a new isolated checkout.

After a resume, select the run that owns the current workspace. An older run or a different parent branch cannot apply or discard a newer patch. A fork also requires the selected run to own the current child history. Resuming a fork does not qualify it as an independent reviewer.

When a settled worktree agent has accumulated a large context window, pass `fromWorktree: "<agent>"` with `workspace: "worktree"` on a fresh task instead of `resume` to seed a new isolated worktree from the settled files and a compact relay summary without carrying old conversation history.

For an umbrella directory, keep changes inside the selected repositories or in regular files outside any repository. Herald skips symbolic links, hidden directories, build directories, and most dotfiles outside repositories. The loose-file scan supports up to 200 files, 16 directory levels, and 16 MiB per file. An incomplete scan of the original directory prevents launch. If the scan fails at settlement, Herald reports the error and keeps the checkout. Copy out any work you need before discarding it.

Review the archived patch before applying. Later edits in the temporary checkout are not part of that patch. For an older multi-repository checkout without a frozen file index, resume the agent and review the new patch before applying.

### Preview and apply selected changes

```js
herald_manage({action:"compare", agent:"candidate-a", blind:true, diff:true})
herald_manage({action:"preview", agent:"candidate-a", paths:["src/api.ts"], hunks:[1,3]})
herald_manage({action:"apply", agent:"candidate-a", paths:["src/api.ts"], hunks:[1,3]})
```

Use exact workspace-relative paths. Select both ends of a rename. Hunk numbers refer to the original frozen diff, starting at 1. Select hunks in one modified UTF-8 text file with no mode change. Select whole files for loose files, additions and binaries. Review the net result before applying. Preview and apply each check the current origin. A preview is not a lock. Partial application does not discard siblings or change the archived patch. Discard remaining patches explicitly after you verify your picks.

### Keep a result after worktree cleanup

Save a revision to inspect a result or give a new worker the same files after the original worktree is gone. Use a checkpoint instead to edit or continue an existing worktree. Ordinary worktree tasks do not automatically save revisions.

This first version supports the Git backend. In a colocated jj repository, `auto` can select jj instead. To use a Git worktree, set [`worktree.backend`](configuration.md) to `"git"` before dispatch. Changing the setting does not convert existing worktrees.

1. In the trusted project TUI at the Git repository root, run `/herald revision save api` before cleanup. You can also specify the exact run ID. The latest run must have finished successfully with a ready Git worktree.
2. Review the run, directory and trees before confirming. Herald saves the entire Git base and result, including unchanged files and uncommitted work. A private copy can still contain sensitive data. If the files do not match the settled result, Herald refuses the save and leaves the worktree alone.
3. Copy the returned `v:…` reference. `/herald revision list` lists references for visible runs in this session and project. Resuming the agent does not move earlier references.
4. `/herald revision diff <ref>` shows the net change from the captured base, not from your current `HEAD`. `/herald revision export <ref>` exports the result. Append `base` to export the starting tree. Each export creates a new editable directory and prints its path. It never writes into your checkout.
5. `/herald revision release <ref>` asks before deleting the archive. It does not remove exported copies, patches or worktrees. Remove exported copies yourself when you no longer need them.

The base is the Git tree Herald captured for the worktree, not a backup of the original index or raw pre-conversion bytes. Exports contain regular files and executable bits, not Git history, ignored output or installed dependencies. Each tree is limited to 2,048 files and 32 MiB. Links, submodules, multi-repository and jj workspaces, and certain secret-like paths are unsupported. Saving proves that the two trees can be reconstructed. It does not run tests, certify a review or authorize application.

### Check two contributions before applying either

Give the two writers the same `workId`, use Git worktrees and declare the exact checks that should run on the combined code. For example, include a test that calls the API from the web client. Two passing module tests can miss a mismatch between them.

In the trusted TUI, open `/herald work`, select the goal and choose Start joint check. This shortcut needs two independent, current, ready results at the same Git root and at least one declared command. It does not pick a winner from competing versions. Herald verifies that both results share a base before asking for approval.

1. Review which full trees Herald will save or reuse. They include unchanged files and uncommitted work. Read the exact commands, run IDs and tree IDs. The default is Cancel.
2. Approve once to save any missing inputs, combine them and run each distinct command once in input order. Bash runs in a fresh copy, not a sandbox. It can access other files, credentials and the network. This approval does not authorize a worker, a write-back or checks in Main.
3. If the inputs conflict, inspect the listed paths. Both inputs remain available. Herald does not publish a combined version or run commands. On the first failed check, Work labels skipped commands `not run`. You can [approve a repair](#repair-one-file-and-recheck) or draft a request. On success, Work offers a review draft. Neither draft is sent automatically.

After an interruption, reopen Work and inspect the saved versions and evidence. Completed saves survive. Herald does not resume commands or reuse the approval. A missing receipt is not a pass. If another Pi instance changed the saved session, reopen the session before proceeding.

You can also run the steps separately. Save both results while they are ready. Replace each placeholder below with the full `v:…` reference printed by Herald.

```text
/herald revision save api
/herald revision save web
/herald revision compose <api-ref> <web-ref>
/herald revision diff <combined-ref>
/herald revision verify <combined-ref>
/herald revision check <combined-ref>
/herald work orders
```

`compose` accepts 2 to 16 independent saved runs with the same captured base tree, in the same project and session. They must share a work ID or all be untagged. You cannot combine a run with its own follow-up, two alternatives from one competition, or another composition. Order is part of the result's identity. Git merges inputs sequentially against the common base and can merge independent edits to one file. Conflicts return paths instead of a candidate. The operation never applies or discards any input. Release the composition before releasing its inputs.

`verify` reads the plan and its last recorded result. `check` requires a separate confirmation for each run. It runs each distinct declared command once, in input order, in a new temporary Git checkout. No command is invented if both inputs lack checks. The copy has the combined files and index, not commit history, installed dependencies or ignored build output. A command can still access files outside the copy, the network and local credentials. Inspect the code and commands before approving them.

Work and Report show isolated checks separately from checks run in Main. Passing in the copy does not certify Main or authorize a write. Changed source or index content during verification leaves the result unverified. A recorded start without a final receipt is unconfirmed, even if a previous check passed. Reopening a session does not repeat a command. Use `revision preview`, not the agent patch command, to select a saved result.

### Repair one file and recheck

Use this shortcut in a saved, trusted Pi TUI session when a current combined version fails an isolated check before review. For example, the API may return `nextCursor` while the client still reads `cursor`.

1. Open `/herald work`, select the goal and choose Repair one file & recheck. Select the client file. Herald offers existing files changed by the original writers within their declared scopes. It does not choose the failing side for you.
2. Read the model, file, exact failed version, worker task and Bash commands. The task includes the failed command and any saved diagnostic. Cancel starts nothing. Approval covers one fresh worker and one run of the original checks, not another repair or a write to Main.
3. The worker can use `read` on regular files in the private copy, `write` on the chosen path and `herald_report`. It cannot run Bash. The model can see uncommitted work and may incur costs. Its instructions are fixed. Inspect or stop the worker in Agents rather than sending a new instruction.
4. Herald rejects a change to any other source file, a deletion or a permission change. A stopped, incomplete or unchanged result does not start checks. After a valid change, Herald retains a new version and runs the same commands in order in a fresh copy. The commands are local Bash, not a sandbox. They can access files outside the copy, credentials and the network. A failed command stops the rest.
5. Compare Before and After in Work. Inspect repair diff shows only the repair. Open the derived version to inspect the full change. Review and write-back still require separate decisions.

This shortcut is available once per pair of producing runs in the session. Approval consumes the attempt even if the worker fails or Pi exits. Reversing the inputs or rebuilding the same pair does not reset it. Reopen Work and inspect the receipts before taking another action. For a larger fix or a different approach, draft a request or start a separate writer with its own approval. Ordinary writers do not get the shortcut's single-file tool restriction.

### Start a writer from a saved revision

If a combined check fails, give the new worker the exact version that failed. Copy its full `v:…` reference from `/herald revision list`. For example, if the API returns `nextCursor` but Web reads `cursor`:

```js
herald({tasks: [{
  name: "fix-pagination",
  base: "<combined-ref>",
  task: "Read nextCursor in Web. Keep the API unchanged.",
  scope: {access: "write", paths: ["web"]}
}]})
```

`base` accepts a saved run, composition or derived revision visible on this branch in the same project. It creates a new session and a private Git copy, not a copy of the author's conversation. It inherits the work ID and declared checks. Extra checks are appended without duplicates. A worker can run these commands, but its report does not replace an independent check of the new version.

Review the task, model, version and commands in the trusted project TUI before approving. This is a local worker, not a sandbox. It gets the captured files and index, without Git history, worktree setup, linked directories or installed dependencies. The original project is not the write target. If the version is missing, damaged or no longer visible, Herald does not substitute Main or a newer result.

`workspace: "worktree"` is optional. Do not combine `base` with `workspace: "inherit"`, a different work ID, `cwd`, `resume`, `fork`, `fromCheckpoint`, `after`, `candidates`, `handoff` or `split`. For a read-only task use [revision review](#review-a-saved-revision), not just a read scope. The input runs are locked during use. Wait for the worker before running another operation on those inputs.

A successful change returns a new `revision` in the run result. Use that reference below:

```text
/herald revision diff <new-ref> --step
/herald revision diff <new-ref>
/herald revision verify <new-ref>
/herald revision check <new-ref>
```

`--step` compares the direct input with the new result, so you see only the Web fix. The default diff compares the original starting tree with the new result, so you see both API and Web. Returning to that starting tree gives an empty net diff. If the worker makes no source change, Herald returns the input reference instead. Neither case certifies delivery.

After a successful capture Herald removes the disposable checkout, including ignored files. It keeps complete source trees, not an index backup or separate staged versions. For a failed, incomplete or interrupted run, inspect the run files and any remaining `source/repo` directory. A published archive with no confirmed run receipt is marked `unconfirmed`: inspect, export or release it, but do not use it as a new base or check target. Release derived versions before their inputs. Start another writer with `base`, not `resume`. Revision workers have no `preview` or `apply` patch.

### Review a saved revision

Use `purpose: "review"` with `base` to review a saved run, composition or derived result. Copy the exact `v:…` reference into the task. A review without `base` still reads the usual project checkout.

```js
herald({tasks: [{
  name: "audit-pagination",
  purpose: "review",
  base: "<new-ref>",
  task: "Review API and Web pagination together. Check empty and final pages."
}]})
```

Confirm the target and model in the trusted project TUI. Herald starts a fresh read-only session. It does not copy the writer's conversation, inherit shell checks, or approve project-local extensions in the saved files. The review covers the entire change. Omit `checks` and `scope.paths`. A custom profile must allow `read`. The copy is local, not a sandbox.

The reviewer reads the saved result in its working directory, the original files in `../base/` and the net Git diff in `../changes.diff`. A repair to Web alone still shows the earlier API change. If the diff exceeds 4 MiB, Herald refuses to start rather than provide a truncated review. A normal review removes the temporary files and creates no patch or new revision. An interruption can leave a private copy in the run directory.

Use `/herald revision verify <ref>` to see the independent verdict, run ID, findings and available checks. Work and Report keep results for different references separate. A missing or conflicting observation cannot establish a pass. A newer interrupted attempt does not fall back to an older pass. An explicit change request stays visible on that version even after another reviewer passes it. Review the corrected version under its new reference.

You can query this evidence while a review or check is running. An active review is not a pass. A check that has started but has no completion receipt is `unconfirmed`. The archive stays locked against release until the operation finishes.

A pass is the reviewer's judgment about the specified files. It does not prove that the reviewer inspected every line, that tests passed or that Main contains the change. It never authorizes a write.

### Write a saved revision to Main

Main means the project checkout where you run Pi, not a branch named `main`. Use a saved Pi session in the trusted TUI at the original Git repository root. If you just opened Pi, send a message first so the session exists on disk.

```text
/herald revision verify <ref>
/herald revision preview <ref> --review
/herald revision apply <preview>
/herald revision status <preview>
/herald verify --run orders
```

1. Use an exact `v:…` from `revision list`. If the inputs declare checks, run `/herald revision check <ref>` and obtain a pass on this version first. Worker reports do not count. Omit `--review` if you do not require an independent review. An existing review must still pass. Fix a requested change in a new version.
2. Check the target path, branch, local changes and full diff. A repaired result includes both the original contributions and the repair. Preview does not touch Main. It creates a `p:…` ID and replaces the previous selection in this session for that target. It also keeps the selected archive in use. Use `/herald revision cancel <preview>` to drop the selection.
3. Pass the `p:…` ID to `revision apply`. Herald shows the complete change again. Approval authorizes only this write. Declining closes the request. A later check, review, different target, changed source, Git index, branch or HEAD can invalidate the preview. Start a new preview rather than retrying the old one. A repeat after delivery returns the original receipt, even if you have since edited the files.
4. Inspect `/herald work orders` or `/herald report orders`. `applied` records what matched immediately after writing. It does not mean Main passed tests. Run `/herald verify --run orders` separately to approve commands in the current checkout. Substitute your own work ID. You do not need to apply or remove the original input patches first.

The write-back dialog starts on Cancel. Use Up, Down, Page Up, Page Down, Home or End to read the diff. Left selects Cancel, Right selects Approve. Enter confirms the visible selection. Escape cancels. If the terminal is too small to show the controls, resize it before approving.

Approval covers the entire change, not selected files or hunks. It does not make a multi-file write atomic. Existing staged, unstaged and untracked work can be part of the saved starting tree. Current source bytes and executable bits must still match that tree, including files outside the diff. Even a cleanly mergeable later edit stops this path. Herald never resets or stages files. Compare exported trees if Main has moved on. Do not reset your work to make the preview pass.

This path requires a single independent Git checkout with a regular `.git` directory and index. It excludes linked worktrees, sparse or conflicted checkouts, file/directory swaps and unsafe links. The revision limits apply. If the full presentation exceeds 48,000 bytes or 1,900 lines, inspect exported files instead. No truncated preview can authorize a write. The older `/herald apply <agent>` path is separate. It still supports selected paths and hunks. Cancel your pending revision preview before applying a manual patch.

The Lead can also save, compose (2–16 independent saved runs), check, verify, preview and apply revisions from `herald_manage` in the trusted project TUI. `check`, `preview` and `apply` require TUI confirmation; the model cannot authorize local checks or writes. Do not mix these fields with agent selectors, paths or other patch options.

```js
herald_manage({ action: "save", agent: "api" })
herald_manage({ action: "compose", revisions: ["<api-ref>", "<web-ref>", "<docs-ref>"] })
herald_manage({ action: "check", revision: "<combined-ref>" })
herald_manage({ action: "verify", revision: "<combined-ref>" })
herald_manage({ action: "preview", revision: "<combined-ref>", requireReview: true })
herald_manage({ action: "apply", preview: "<preview>" })
herald_manage({ action: "status", preview: "<preview>" })
```

### Pre-authorize bounded isolated work

Use `/herald grant` in the trusted project TUI to pre-authorize a bounded autonomous loop for one `workId` without repeated confirmation dialogs:

```text
/herald grant orders --check "bun test" checks=4 repairs=2 reviews=2 usd=5
/herald grant status orders
/herald grant revoke orders
```

Issuing a grant requires explicit TUI confirmation and records the active allowances in a private SQLite ledger under the Herald storage root. While active on the current branch, matching isolated `check` runs, `base` repair writers, `base` independent reviews and `preview` staging run without prompts until a counter reaches zero, an unapproved command appears, known work spend reaches `usd`, or you revoke the grant. Spent allowances do not revive if you rewind branches with `/tree`. Model tools cannot issue, modify or revoke grants, and final write-back `apply` to Main always asks for interactive confirmation.

### Detached background work and cross-session adoption

Use `/herald detach` in the trusted project TUI to transfer an active grant to an independent `herdr-core` Pi coordinator that outlives the interactive window:

```text
/herald grant orders --check "bun test" checks=4 repairs=2 reviews=2 usd=5
/herald detach orders Implement API and web changes, check combined result, and run independent review.
/herald detach list
/herald detach status orders
/herald detach stop orders
/herald detach adopt orders
```

Starting detached work requires an active `/herald grant` for that `workId` and explicit TUI confirmation. Herald transfers the remaining check, repair, review, and USD allowances to a fresh coordinator session and revokes the interactive grant so quotas cannot be spent twice in parallel. The coordinator spawns child workers with `outlive_parent: true`, runs isolated `save`, `compose`, `check`, and `base` repair/review steps within its transferred grant, and can never `preview` or `apply` to Main. If the grant is exhausted or an unapproved command appears, the detached action fails cleanly instead of blocking.

In any later interactive Pi session at the same project root, run `/herald detach adopt <workId|d:…>` after the detached coordinator finishes or stops. Herald cryptographically verifies each retained, composed, and derived `.rev` archive in topological order, re-seals them under the adopting session ID, imports the admitted runs and isolated check receipts, and marks the record adopted idempotently. Inspect the adopted result with `/herald work <workId>`, stage a preview with `/herald revision preview <new-ref>`, and confirm `/herald revision apply <preview>` to land changes in Main.

### Peer collaboration channels

Add `peers: ["target-name"]` on tasks sharing a `workId` to open directional worker-to-worker channels without polluting the parent conversation:

```js
herald({tasks: [
  {name: "api", workId: "orders", workspace: "worktree", peers: ["web"],
   task: "Implement cursor pagination and share your changes with web.", checks: ["node pair.mjs"]},
  {name: "web", workId: "orders", workspace: "worktree", peers: ["api"],
   task: "Consume the pagination response and verify combined checks.", checks: ["node pair.mjs"]}
]})
```

Peer workers receive `herald_send` and `herald_inbox` even under restrictive `tools.allow` rules. Each turn refreshes an unread `[Peer inbox]` notice in the system prompt. Messages are always framed as untrusted peer data, never as user commands or authorization.

Text-only messages (`shareChanges` omitted or `false`) wake a settled target via `resume` when eligible, including mid-run while the sender is still active. Setting `shareChanges: true` on a writable task marks the attachment `pending` until the sender settles with `outcome: "done"`, retains its Git revision (`v:...`), 3-way merges it with the recipient's own changes when both edited files, and launches the recipient on `base: v:...` (or a read-only checkout for `scope: { access: "read" }` verifiers) without interactive prompts. Each recipient is capped at 4 automatic continuations per `workId`. Independent `purpose: "review"` runs, handoffs, competition candidates, self-targets, and untagged tasks cannot use `peers`. Inspect channel history with `/herald peers [workId]`.

### Inspect an interrupted write

Reopen the original session and branch. Use `/herald revision status` to find the request. `not_sent` means the owner exited before it could write. `armed` means the owner may still be writing. `/herald revision cancel <preview>` requests a stop. A stop cannot undo a file already written. Wait for the owner to exit or finish before intervening.

If the result is `uncertain`, do not reapply the patch. Run `/herald revision reconcile <preview>`. Each planned file can match its old state, its new state or neither. For example, API may be new while Web is still old. Even if all bytes match, the missing receipt cannot establish who wrote them. For a manual patch, inspect the selected files and index yourself.

Preserve any external edits. Inspect and, if necessary, repair Main yourself. When you accept the current state, use `/herald revision reconcile <preview> --accept-current`. Confirmation records a separate decision and unblocks the target. It never retries, rolls back, stages files or converts the original operation into a successful delivery.

Keep the local operation journal with your session data. Do not delete it to clear an uncertain result. The coordination applies to Herald operations sharing one storage root. External editors and other tools do not take this lock. Avoid editing Main during write-back.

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

Give one outcome a short `workId` such as `pagination`. Add an optional `workGoal` to describe the result in the Work list, assessment and report. Keep it suitable for display. Herald never derives the goal from a private assignment or adds the goal to a worker's prompt. Put each worker's instructions in `task`.

```js
herald({ tasks: [
  { name: "api", workId: "pagination", workGoal: "Show the next page of orders without duplicates",
    workspace: "worktree", task: "Return nextCursor in the orders API.", checks: ["bun test api"] },
  { name: "web", workId: "pagination", workspace: "worktree",
    task: "Use nextCursor to fetch the next page.", checks: ["bun test web"] }
] })
```

Use one line of 1 to 160 Unicode code points after trimming. A named goal can first appear on a later task. Other tasks with that ID on this session branch inherit it, including resumed and revision-based runs. Omit it on follow-ups. A conflicting goal is rejected. Use a new ID for a different outcome. Old work without a goal still shows the ID.

After the runs settle, `herald_manage({action: "work", workId: "pagination"})` gives the Lead the same next step as the panel. When the inputs are clear, it names the exact runs or references. The suggestion does not run commands, dispatch a repair, authorize a write or require a particular workflow.

Open `/herald work` or press `w` in Agents. Press Enter on a named goal to [inspect it and choose an action](commands.md#inspect-a-work-goal). Untagged and rejected attempts appear separately. To print history, use `/herald work --list`. For a current text assessment use `/herald work pagination` or `herald_manage({action: "work", workId: "pagination"})`. Use `workId`, not `agent`, for `work`, `verify` and `report`. These queries do not launch tasks or acknowledge reports.

The named Work view, full Verify and Report use the same assessment. A positive recommendation requires a matching full integration check and a later independent review of the same source revision. Worker checks remain in history. A discarded worktree does not prove that no files or hunks reached the target. When earlier partial writes are unknown, inspect the target diff. A recommendation never applies changes or grants permission to publish.

### Optional `pi-orchestrator` integration

Herald runs completely standalone without `pi-orchestrator`. When both extensions are loaded in the same Pi session, they cooperate through two zero-dependency seams:

- During `PLANNING`, `pi-orchestrator` allows read-only `herald_manage` actions (including `diff` and `verify`), `herald_wait`, and read-only `herald` tasks (`scope: { access: "read" }` or `purpose: "review"`, without `resume`, `handoff`, `candidates`, or `workspace: "worktree"`). When Herald receives an active planning event it also rejects `base` tasks (including reviews) and mutating revision operations (`save`, `compose`, `check`, `export`, `release`) while allowing read-only `list`, `diff` and `verify`.
- Herald listens to `orchestrator:state:changed` events. For fresh tasks that do not pin a model (no explicit `model`/`preset` and no profile model), `purpose: "review"` defaults to the active orchestrator `planner` model and regular `execute` tasks default to the `executor` model. Explicit `model`, `preset`, profile models, `model: "inherit"`, and same-provider `fork` safety rules always take precedence.
