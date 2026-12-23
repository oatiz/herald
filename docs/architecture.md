# Herald architecture

Herald is a Pi extension. It coordinates independent Pi processes through local
herdr-core terminals. The filesystem is shared. Neither profiles nor separate
sessions provide an OS sandbox.

## Identities and ownership

- **Parent**: one Pi session with a branch-aware transcript. Its session ID selects the on-disk root.
- **Agent**: a stable UUID, optional profile and human-readable name. Its Pi session can span multiple runs.
- **Run**: one attempt, one UUID, one directory, at most one child terminal. A resume creates a run, never a second writer to a live session.
- **Batch**: one dispatch, with a fixed order of run IDs. Jobs can finish in any order.
- **Work**: optional `workId` shared by attempts contributing to one outcome on the active branch. It is not a directory or a cross-session identifier.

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

### Isolated worktrees

`src/worktree.ts` (Layer 1) implements dual-backend (`jj >= 0.46` colocated and `git >= 2.42`) isolation for single repositories and plain-folder multi-repo umbrellas. At batch admission, `HeraldManager` discovers target repos, primes a batch-shared `BaseSnapshotCache` (freezing dirty working trees without mutating `.git/index`), and remaps `scope` roots into per-agent `workspaces/<agent-id>` paths so parallel writers run concurrently.

At settlement, `settleAgentWorkspace` archives net changes in `changes.patch`. It removes empty checkouts only after a complete scan. For files outside member repositories, the run also stores the changed bytes and their hashes. `applyAgentWorkspace` checks all member merges and loose files before applying any patch. It uses the frozen results, not later edits in the temporary checkout. `discardAgentWorkspace` unlinks recorded gitignored symlinks before removing temporary checkouts.

A candidate group identifies the alternatives from one expansion. It is not a work ID or a batch ID. Only ready siblings of that group participate in winner cleanup. A handoff completes when the detached terminal launches. Its active worktree remains in use until Core confirms terminal exit. A stored `-1` alone does not prove terminal exit. For a definitive pre-spawn rejection or a verified nonstandard exit, `exit-proof.json` records `not-launched` or `finished`. Neither value establishes task success.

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

`src/verification.ts` checks the actual integrated checkout. The parent holds a write claim during the approved commands. It records exit codes in a branch entry keyed by the writer runs, directory, exact commands and scope. The current fingerprint must match before the result counts. Selection, approval and execution are separate. Switching branch or shutting down aborts the verification. A partial check cannot establish a full pass. Integration checks never rewrite worker reports or grant permission to publish.

Dependencies bind to admitted jobs before execution. Waiting for dependencies does not take a queue slot. A failed prerequisite ends the dependent run before a terminal is launched. User waits follow the visible branch. Admitted jobs retain their dependencies when the user switches branches.

## Work history

`src/manager.ts` prevents a writer from reviewing its own work. For a shared `workId`, reviews cannot overlap active writers or other reviews. `src/work.ts` projects the selected branch's runs in admission order. The panel and the work command use the same decision and focus run. Untagged and rejected requests stay separate. No second status file is written. Reading the summary never consumes results.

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
  tasks-<batch-id>.txt           diagnostic archive
```

Files can contain sensitive task data. JSON snapshots are written by rename.
Restore validates the batch and isolates damaged individual states. A placeholder
has no agent identity and cannot resume a worker. If the first running checkpoint
was missed, recovery checks the launch, terminal target and agent record before
rebuilding details. An uncertain exit is never converted into success. Recovery
does not adopt, signal or relaunch workers.

## Presentation

`src/ui.ts` owns the activity dock, switcher, chat, and panel. `src/config-ui.ts` owns settings and command completion. See [commands](commands.md) for keyboard controls.
