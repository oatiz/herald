# Herald architecture

Herald is a Pi extension. It coordinates independent Pi processes through local
herdr-core terminals. The filesystem is shared. Neither profiles nor separate
sessions provide an OS sandbox.

## Identities and ownership

- **Parent**: one Pi session with a branch-aware transcript. Its session ID selects the on-disk root.
- **Agent**: a stable UUID, optional profile and human-readable name. Its Pi session can span multiple runs.
- **Run**: one attempt, one UUID, one directory, at most one child terminal. A resume creates a run, never a second writer to a live session.
- **Batch**: one dispatch, with a fixed order of run IDs. Jobs can finish in any order.
- **Work**: optional `workId` shared by attempts contributing to one outcome on the active branch. It is not a directory or a cross-session identifier. `workGoal` is a display label, not identity, an instruction or a permission. Only admitted runs on the selected branch can supply it.

The entry point, `index.ts`, registers either a parent or a child, never both.
The parent in `src/parent.ts` registers tools and commands. The child in `src/child.ts` reports progress and applies tool policy. They share the types in `src/types.ts` and the handback format in `src/protocol.ts`. Run `bun run check:boundaries` to check runtime imports and cycles.

## Admission and execution

1. `src/config.ts` validates settings and resolves profiles, models, and tools. A read scope or review limits a profile to known read tools. The child checks declarations and calls. Paths coordinate work but do not sandbox file access.
2. `src/manager.ts` serializes admission and reserves names. A rejected request does not prevent other tasks in the batch from starting. The manager saves ordered run IDs before appending the batch to the parent branch.
3. `src/queue.ts` shares a concurrency limit across foreground and background work. Exclusive groups serialize access. Declared paths conflict when at least one run writes. Later readers cannot jump a waiting writer. Claims cover one live parent, including hidden branches.
4. `src/storage.ts` protects a child session with a lease. Resume checks the session head against predecessors visible at admission. Fork and worktree operations require the selected run to own the session head. An unconfirmed exit retains the claim. On restart, the manager reads leases across branches and restores the recorded workspace roots and exclusive group without exposing hidden jobs.
5. `src/core.ts` records launch intent before asking Core to start a terminal. A lost launch reply triggers reconciliation by identity, not another launch. Events wake the executor. The terminal record determines exit.
6. The manager saves the final state before releasing waiters. Cancelling a wait does not cancel a worker.

### Prompt ownership

The parent injects shared text and the mode policy. Lead text stays in Main. Each child gets shared text, role instructions, and the handback protocol. Fresh workers only inherit conversation history when explicitly forked. A resume opens the original child session with a new run directory.

`src/strategy.ts` resolves a branch override, explicit opt-out or the configured default. Only Lead mode adds the active `herald_strategy` section. The `herald:strategy-v1` record identifies the selection and parent session. Pi separately persists system section patches. When Herald creates a new fork, `src/storage.ts` strips the parent policy, Lead, strategy and shared sections from each cloned system message before the new worker receives its own instructions. This does not remove ordinary conversation content or rewrite old sessions.

`src/work.ts` first establishes eligible shortcuts from current evidence. It then uses the strategy's `prefer` values to rank the suggestions. The Work screen, reports and work queries use that same assessment. The manager rechecks eligibility against exact inputs, not menu order or prompt text. A different strategy cannot bypass a check or select a write-back.

### Isolated worktrees

`src/worktree.ts` (Layer 1) implements dual-backend (`jj >= 0.46` colocated and `git >= 2.42`) isolation for single repositories and plain-folder multi-repo umbrellas. At batch admission, `HeraldManager` discovers target repos, primes a batch-shared `BaseSnapshotCache` (freezing dirty working trees without mutating `.git/index`), and remaps `scope` roots into per-agent `workspaces/<agent-id>` paths so parallel writers run concurrently.

At settlement, `settleAgentWorkspace` archives net changes in `changes.patch`. It removes empty checkouts only after a complete scan. For files outside member repositories, the run also stores the changed bytes and their hashes. `applyAgentWorkspace` checks all member merges and loose files before applying any patch. It uses the frozen results, not later edits in the temporary checkout. `discardAgentWorkspace` unlinks recorded gitignored symlinks before removing temporary checkouts.

A candidate group identifies the alternatives from one expansion. It is not a work ID or a batch ID. Only ready siblings of that group participate in winner cleanup. A handoff completes when the detached terminal launches. Its active worktree remains in use until Core confirms terminal exit. A stored `-1` alone does not prove terminal exit. For a definitive pre-spawn rejection or a verified nonstandard exit, `exit-proof.json` records `not-launched` or `finished`. Neither value establishes task success.

### Retained Git revisions

`/herald revision save` is opt-in. The manager locks the producing session, checks the visible run head and verifies a single ready Git worktree against its settled tree. `src/revision-git.ts` checks both trees before packing only their trees and blobs. It rebuilds files from raw blobs in a private directory, without checkout filters or a dependency on the producer's object database. `src/revision.ts` verifies the stored bytes and both reconstructions before publishing a new archive without overwriting an existing one.

The reference binds the parent session, project root, agent, run and both tree IDs. The archive lives under `herald-runs/<session>/revisions/` and contains the source data, not just a diff. It is private, not encrypted. Operations that need a retained input share a run-local lease with release. `revision verify` checks the immutable archive and reads visible evidence without taking that lease. It cannot start execution or release an input. A missing or damaged archive is not reconstructed from another source. A crash may leave private temporary files. Only published archives appear in the list. No automatic migration or garbage collection runs.

### Isolated composition and verification

Start joint check is an optional Work action, not a stored workflow. The manager acquires both run and workspace leases in stable order. `src/joint.ts` prepares two exact retention plans without creating archives. The trusted TUI shows those plans and the ordered commands. After approval, Herald checks branch visibility, session freshness, current writers, commands and both sources again before publishing either input. Each save and the composition use the same publication checks as their manual counterparts. Completed archives survive later failures. Approval lives only for this invocation.

Joint checks stop at the first failed command. A receipt can mark a skipped suffix only after a recorded nonzero exit. Missing exit codes without that evidence remain unconfirmed. This distinguishes “not run” from “started but outcome unknown” without treating either as a pass.

Two to 16 saved run references identify the ordered inputs. The manager checks visibility of each run, locks them in stable order, and rejects duplicates, shared agents, and incompatible origins, work groups, or competition alternatives. The Git layer verifies each pack in its own temporary repository, then merges result trees sequentially against the common base with `git merge-tree --write-tree`. Conflicts never become archives. A clean result is checked against the same size and path limits and repacked from the base and final trees only. The version 2 header binds the ordered input references and run IDs. Three or more inputs use a fixed-length `composed.<key>.rev` filename whose header and identity are verified fail-closed during indexing. Version 1 run archives remain readable. A retained composition pins all of its inputs.

An approved single-file repair reuses revision dispatch. The manager binds the failed receipt, ordered inputs, project, file, model and commands. After confirmation, `src/repair.ts` exclusively creates a private claim keyed by the sorted input run IDs. This claim can only block reuse. It does not grant permission on restart. The repair flag is internal to Work, not a task argument.

The child disables steering and Bash. Core and the child share the same path checks. The parent separately compares the captured tree with the failed version before publishing. Only the selected file's content may differ. The parent runs the original checks against the exact derived version. The worker's own report is not check evidence. If the process stops between publication and the checks, Work shows the existing version without inventing a pass.

An explicitly approved candidate check rebuilds a new independent index and the raw result files. The manager records the start before the first command and a result after cleanup in separate `herald:revision-check-v1` entries. The visible session branch, exact reference, producing runs and commands scope these receipts. A later start without a receipt prevents reuse of an older pass. Work lists evidence for the visible candidates without choosing one or converting its result into main-checkout evidence. There is no transaction across the session file, command execution and private files. A process exit can leave a temporary checkout behind.

### Revision-based dispatch

`tasks[].base` selects a fresh, single-use writer. Admission resolves the exact visible archive, work ID and check plan before asking for TUI confirmation. Execution holds the source and result run leases in stable order, checks the branch and project, and reconstructs `runs/<run>/source/repo`. It skips ordinary workspace discovery, snapshot priming and setup. The worker cannot produce a patch for the original checkout.

The result uses the worker index for the tracked file list and reads raw working bytes and executable bits twice. Git builds the tree and object pack in a separate repository. The version 3 header binds the new run, input reference, original base and final tree. The archive pins its parent for `--step`; the default net diff and export need only the new archive. Each further derivation preserves the original base. The input check plan carries forward, but the receipts do not.

Archive publication and the run's completion record are separate writes. An interrupted publication cannot turn a worker report into a confirmed revision. A linked archive without a matching successful run remains available for manual inspection rather than a new check or dispatch. Restart never replays the task. The two observations are not a filesystem lock against external edits.

### Review evidence for a frozen result

`purpose: "review"` with `base` uses the same source leases and branch visibility as a revision writer. The parent prepares a fresh read-only session with the complete result, the original tree and their net diff. It computes the diff before loading the result index or its attributes. It never sends a truncated preview as review input. The reviewer has no shell checks and does not enter the writer's capture or patch flow.

The parent checks the observed source and index before and after the run, checks the original files and diff for changes, and compares the child's observed source fingerprint. `reviewProof` binds these observations to the review run and exact reference. A model's optional `reviewedRevision` string cannot create that proof. A crash before the parent records the proof leaves no confirmed verdict. A later check and a review are separate observations, not a mandatory sequence.

The visible run records supply review history, not a second status store. Work, Report and revision verification match by reference, not just by file content or work ID. Main and competition summaries never count isolated reviews as evidence for other targets.

### Managed write-back

`src/writeback-git.ts` reconstructs both trees in private storage. It compares Main with the complete starting tree, not the last repair step. A mismatch stops planning. This makes the displayed base-to-result diff the proposed change to Main. The plan binds the physical checkout and Git directory, branch, HEAD, source, index, expected result and per-file before/after digests. It checks ignore rules against the result with Main's index. The writer uses raw bytes and checks each destination again. It verifies the final source and unchanged Git observations before recording success.

Opening a file for writing can change its metadata on macOS. After arming, Herald opens existing files to modify without truncation, holds the descriptors and verifies identity, link count, mode, size and bytes before changing content. It checks stability during each read, not across the writable open. It rechecks the destination and cancellation before each edit. A low file descriptor limit can stop preflight. A later failure, including one during creation or deletion, can still leave a partial change.

`src/writeback-ui.ts` presents a scrollable view with a fixed warning and decision controls. The parent supplies this confirmation function to the manager. Selection, application and reconciliation default to cancellation. Approval requires a visible choice in the trusted TUI. There is no fallback to an unbounded confirmation prompt.

The manager checks branch visibility, project trust, producing runs and the latest isolated evidence. It binds the exact presentation and a `herald:writeback-v1` entry in the saved Pi session to the request. The TUI and `herald_manage` use the same `src/writeback.ts` flow. A new selection supersedes the previous one for that session and target. Confirmation does not refer to a movable agent name. Herald rebuilds the plan after confirmation and rechecks the branch and evidence before dispatch.

`src/writeback-store.ts` loads `node:sqlite` on demand. The private `herald-runs/.writebacks/ledger.sqlite` stores requests and decisions across sessions. It does not store source trees or replace run history. A `BEGIN IMMEDIATE` transaction consumes the preview and reserves the target. Overlapping roots cannot hold concurrent claims. The final synchronous gate records `armed` before the first mutation. No session entry, check result or review alone grants a write. The existing manual patch path records its target, run, full or partial selection and outcome at the write boundary. Old patches do not gain invented receipts.

After a process exit, a reservation with a demonstrably dead owner is `not_sent`. An armed request without a successful receipt stays blocked as `uncertain`, even when all files match. Reconciliation compares observations before and after explicit confirmation. It records acceptance without claiming that the original operation succeeded. PID reuse can delay recovery. An unavailable or damaged journal fails closed. Keep the SQLite database and its sidecars together. This is local process-crash recovery, not a transaction across SQLite, Git, Pi and the filesystem. It does not protect against restoring an old database, power loss, arbitrary local edits or another storage root.

Main verification includes the delivery ID and exact version in its plan. It can use the declared commands of delivered inputs even after their checkouts were removed. It does not silently include a different outstanding patch or grant credit for isolated checks. Listing historical work does not scan the checkout.

## Configuration scopes

Global edits lock the resolved configuration target before checking its revision and replacing it. The parent reloads settings and updates the concurrency limit without changing existing launches. Session mode and model overrides follow Pi branch entries. A resume keeps the initial model baseline unless explicitly overridden. Provider changes require permission both in memory and on disk.

See [model selection](models.md) and [tool policy](configuration.md#toolsallow-selectors).

## Child protocol

The child captures the initial history boundary so resumes and forks only account for new usage. Preview and transcript writes are coalesced. A structured `herald_report` takes precedence over the plain-text fallback.

Execution status and work outcome are separate. A live `blocked` status means a
terminal prompt needs input. Terminal execution states are `completed`, `failed`
and `stopped`. Completion requires a valid completed report **and** a verified
normal exit with code zero. Work outcomes are `done`, `partial`, `blocked` and
`unknown`; completion alone does not prove the work is finished.

A rejected request is stored as failed with failureKind
set to rejected. The requested name is for display only: it cannot occupy
an alias, authorize a resume or change a branch head. Other failure kinds
distinguish launch, runtime, unconfirmed exit and recovery. A failed or
stopped run has no authoritative outcome, even if an older checkpoint
contains one. Completed runs with unknown outcomes display as unconfirmed.

`handback.attention` is a settled question. It is validated on submission and when reading stored reports. It takes precedence over a positive summary. Live Core prompts are not handbacks. In Lead mode they can interrupt an explicit wait and get a separate `herald:live-prompt` alert, without consuming a result, auto-answering the question or releasing capacity. Stop still waits for termination. After a live alert, print and JSON hosts continue waiting for outstanding work.

Steering uses one request and acknowledgement per ID. A child claims a request
by rename and queues a Pi user message. Pi 1.10 does not carry the steering ID
on that message. Only a matching user `message_start` consumes one queued
request; `message_end` records the transcript. Identical text is matched in
queue order. A queued receipt is not proof of delivery.

If Pi starts another turn after a successful report, that report cannot
cover the new work. Clear it before doing I/O, save it privately as
superseded-N.json in the run directory and remind the child to report again
in the next request. This does not change the queued message, start a request
or retry. The final answer comes only from the latest turn. A plain answer
without a valid status stays unconfirmed. The count of archived reports is
present only when the worker superseded a report.

The model stop reason `length` invalidates even a recognizable verdict. The child preserves evidence and marks the handback truncated. `workOutcome` also checks recorded results. Explicit nonempty blockers override `done`, unlike optional suggestions in `remaining`.

`src/parent.ts` never acknowledges a clipped result as a full read. `src/delivery.ts` reconstructs receipts from committed messages on the selected branch. Nested Codemode reads count only when the complete text reaches the outer result. The delivery sidecar is diagnostic, not the authority.

### Check evidence

`src/checks.ts` observes declared foreground Bash commands. A successful edit invalidates prior results. The child compares fingerprints at command start and settlement. For reviews it compares the launch and settlement fingerprints. These fingerprints identify the effective checkout content, not Git staging status or the reviewer's `reviewedRevision` claim. Herald reads the paths that Git lists, the file modes, and the bytes of tracked and unignored files. It does not stage files or create Git objects. Ignored build output and external services are outside the snapshot.

Small full Git snapshots keep the original raw-byte fingerprint. Larger snapshots, umbrella directories and partial selections use a separate digest format. Its header records sorted repository names and the selected paths. A process-local cache keys file digests by path, device, inode, mode, size, and high-resolution change and modification times. The scanner checks the inventory again after reading. A warning, unsupported entry, missing selection or exceeded bound leaves the revision unconfirmed.

`src/verification.ts` checks the actual integrated checkout. The parent holds a write claim during the approved commands. It records exit codes in a branch entry keyed by the writer runs, directory, exact commands and scope. A separate Git index fingerprint uses tracked entries from the same two inventory reads. Both source and index must stay stable during execution and match on inspection. Older source-only records cannot establish a fresh pass. This does not track arbitrary command inputs such as external services or ignored files.

The latest matching record on the active branch supplies the result. For a full query, a later failed or unconfirmed partial record for the same plan apart from scope is counterevidence, not a full result. A new full check supersedes it. Selection, approval and execution are separate. Switching branch or shutting down aborts verification. Integration checks never rewrite worker reports or grant permission to publish.

Dependencies bind to admitted jobs before execution. Waiting for dependencies does not take a queue slot. A failed prerequisite ends the dependent run before a terminal is launched. User waits follow the visible branch. Admitted jobs retain their dependencies when the user switches branches.

## Work history

The Work list in `src/ui.ts` uses recorded runs. Opening a goal calls `HeraldManager.workDetail()` once. It returns the assessment text, Main check state, eligible runs, visible revisions and write receipts. `src/work-desk.ts` binds menu actions to those IDs, not to text from a report. `src/work-screen.ts` handles rendering, scrolling and focus. A redraw never runs Git. Refresh requests a new snapshot.

`src/work.ts` derives one recommendation for both the Lead and the panel. The result names an action and its exact input IDs where applicable. It does not persist a plan. A discarded experiment does not invalidate a current pair. A new uncovered writer or changed evidence can retire a recommendation to apply a preview without cancelling that preview. The write-back path still checks the actual request independently.

Choosing a version does not grant permission to write it. Actions go back through the same manager operations as commands. The lifetime of the view controls outstanding dialogs, not a write that the user has already approved. Tool cancellation, branch changes and explicit stops still reach the execution guards.

`src/manager.ts` prevents a writer from reviewing its own work. For a shared `workId`, reviews cannot overlap active writers or other reviews. Untagged and rejected requests stay separate. For one named goal, Work, full Verify and Report use `src/work.ts` to assess the same integration evidence and visible runs. They distinguish the application target from the check location. Discarding a worktree says nothing about earlier partial applications. No second status file is written. Reading the summary never consumes results.

## Storage and recovery

Under the Pi agent directory:

```text
herald-runs/<parent-id>/
  agents/<agent-id>/agent.json
  agents/<agent-id>/session/     Pi history, .running lease and head.json
  batches/<batch-id>.json        ordered run IDs
  runs/<run-id>/                 state.json, hc-launch.json, target.json,
                                 exit-code, exit-proof.json, result.json, task.md, preview.json,
                                 transcript.json, steering/, delivery.json
  agents/<agent-id>/workspace.json  isolated worktree metadata & lifecycle state
  agents/<agent-id>/loose-base/  original loose files until checkout disposal
  workspaces/<agent-id>/         temporary Git/Jujutsu checkout(s) for worktree runs
  runs/<run-id>/changes.patch    binary-safe net patch archived at settlement
  runs/<run-id>/loose-blobs/     frozen contents of added and modified loose files
  revisions/                     private retained, composed, and derived .rev archives
  repair-<sha256>.json           spent one-shot repair claim for a composition
  peers.sqlite                   WAL SQLite peer messages, attachments and continuation cursors
  candidate-checks.json          persisted isolated revision check receipts for cross-session adoption
  tasks-<batch-id>.txt           diagnostic archive
herald-runs/.writebacks/
  ledger.sqlite                  cross-session write-back requests and receipts
herald-runs/.grants/
  ledger.sqlite                  cross-session bounded autonomous grants
herald-runs/.detached/
  ledger.sqlite                  cross-session detached coordinator records and adoption state
```

Files can contain sensitive task data. JSON snapshots are written by rename.
Restore validates the batch and isolates damaged individual states. A placeholder
has no agent identity and cannot resume a worker. If the first running checkpoint
was missed, recovery checks the launch, terminal target and agent record before
rebuilding details. An uncertain exit is never converted into success. Recovery
does not adopt, signal or relaunch workers.

### Directional peer channels

`src/peer.ts` stores peer messages and per-recipient cursors in `<sessionDir>/peers.sqlite` using `node:sqlite` (`WAL`, `BEGIN IMMEDIATE`, `busy_timeout = 5000`, `0o600` permissions). `src/core.ts` passes validated `PeerChildConfig` via `PI_HERALD_PEERS`. `src/child.ts` registers `herald_send` and `herald_inbox`, permits them in `registerHeraldToolPolicy` for peer-enabled non-repair runs, and refreshes a turn-boundary `[Peer inbox]` notice in `before_agent_start` and `context_with_system`.

`HeraldManager` resolves `pending` revision attachments on sender settlement (retaining Git revisions only for `completed/done` runs and marking failed runs `failed`), serializes continuation pumping through `peerPump`, and merges independent revisions with `composeRevisionSources` (pruning ancestors to avoid false conflicts) before launching `peerAuthorized` continuations or read-only `checkoutReadOnlyRevision` verifiers. Foreground dispatches with `peers` wait until the peer loop quiesces before returning all settled runs.

## Presentation

`src/ui.ts` owns the activity dock, switcher, chat, and panel. `src/config-ui.ts` owns settings and command completion. See [commands](commands.md) for keyboard controls.

### Detached coordinators and cross-session adoption

`src/detached.ts` stores detached coordinator records in `herald-runs/.detached/ledger.sqlite` (`STRICT` table `detached_works`, WAL mode, `BEGIN IMMEDIATE`, `busy_timeout = 5000`, `0o700` dir, `0o600` database and sidecars) with a partial unique index preventing more than one `running` detached coordinator per `(origin, workId)`. Launch credentials use a one-time random token stored only as its SHA-256 hash and verified with constant-time comparison (`authenticate`).

`src/core.ts` launches detached coordinators via `terminal.run` with `no_parent: true`, `outlive_parent: true`, and `herald.detached` / `herald.work` / `herald.session` labels. When `src/parent.ts` authenticates `PI_HERALD_DETACHED_ID` and `PI_HERALD_DETACHED_TOKEN` on `session_start`, it forces Lead policy mode, injects `herald_detached`, sets `outliveParent: true` on child worker launches, permits isolated `save`/`compose`/`diff`/`verify`/`check` and `base` dispatch strictly against the transferred SQLite grant without ever opening a confirmation prompt, blocks all `preview`/`apply` writes to Main, and finalizes `latestRevision` on `agent_settled` and `session_shutdown`.

`adoptRevisionArchive` in `src/revision.ts` verifies source `.rev` checksums and headers under the runner session owner, then re-seals each archive topologically (`RunRevision` -> `Composition` -> `DerivedRevision`) under the adopting session's `parentId` without sharing mutable `.rev` files across sessions. `HeraldManager.detach({ action: "adopt" })` maps run references, `reviewProof`, `reviewedRevision`, and persisted `candidate-checks.json` receipts through the re-sealed reference map, appends a new branch batch, and marks adoption idempotently in `DetachedJournal`.
