# Herald

<!-- impeccable:product-schema 1 -->

## Platform

adaptive

Herald runs inside Pi in a terminal. The interface adapts to terminal width and the host theme. This is not a web or mobile app.

## Users

Individual developers who delegate a change across modules and still need to decide whether the combined result belongs in their working directory. The maintainer is the first user. Other Pi users should not need the maintainer's model choices, prompts, editor or extensions.

## Product Purpose

Let a developer ask for one change and evaluate one result. The main conversation should say what changed, what the evidence covers, what remains uncertain and who needs to act next. A developer should be able to inspect the underlying work without having to reconcile separate worker reports.

## Positioning

Herald coordinates independent Pi processes and relates their contributions to a work goal. An agent finishing, a command passing, a reviewer approving a revision and a developer accepting a change are different events. Show which version each claim is about.

## Operating Context

The primary scenario is a cross-module code change with an implementation and tests. Developers can continue editing while work is running. The ordinary entry point is a conversation in Pi. A terminal panel supports inspection, intervention and switching between agents. The baseline environment uses Pi, herdr-core and one configured model. Extra models and integrations are optional.

## Capabilities and Constraints

Herald supports branch-scoped work groups, per-agent workspaces, patch preview and application, integration checks in the main checkout and independent review. The Work list shows recorded activity. Opening a goal checks the current evidence and shows available actions. It does not consume a report, start a worker or grant permission to write.

An explicit `workGoal` gives the outcome a human-readable name. Without one, the list shows the short ID rather than a worker's private assignment. The panel and Lead share a recommendation for the current evidence. If the inputs are ambiguous, ask the developer to choose. Never select a winner from list order.

In Lead mode, developers can choose a local collaboration strategy per branch. The strategy guides the parent and ranks available Work actions. It does not start a pipeline or change permissions.

For two ready Git contributions, the developer can review and approve one joint check or run the steps separately. A joint check saves or reuses the inputs, combines them and runs declared commands in a private copy. A conflict stops before execution. A failed check stops later commands and points to the exact version for repair. Commands run locally without a sandbox.

The developer can inspect the complete change, prepare a repair or review request in the editor, select a preview and authorize one write to Main. A new version needs its own evidence. A check in a copy never certifies Main. Approval does not authorize a commit, push, pull request or deployment.

Workspace isolation is not an OS sandbox. Running commands can have effects outside the checkout. A changed checkout can invalidate a preview. A multi-file write can stop partway through. Keep the candidate available and let the developer reconcile uncertain changes. Do not retry automatically.

After a combined check fails, the developer can approve one repair to one changed file. A fresh worker can read regular files in the copy and write only the chosen file. Herald checks the new tree and runs the original commands in a separate copy. The developer can compare versions, diagnostics and the repair diff. Rebuilding the combination does not renew the allowance. There is no unattended repair loop. A draft remains available for a different plan.

## Evidence on Hand

- `docs/delegation.md` describes what the current extension can and cannot verify.
- `test/unit/integration-check.test.ts` exercises confirmation, partial checks and stale evidence.
- `test/unit/work-screen.test.ts` covers keyboard and mouse actions on the terminal grid. `test/unit/compose.test.ts` checks goal-specific choices, repair drafts and leaving the view after approval.
- `test/unit/joint.test.ts` checks one-file repairs, skipped commands, stopping, replay and out-of-scope changes. `test/unit/repair-child.test.ts` checks the worker's actual tool policy and launch configuration.
- `test/unit/worktree.test.ts` covers dirty snapshots, applying selected edits and conflicts.
- `test/integration/runtime.test.ts` exercises real Pi processes with an offline provider. This is not a study of adoption or developer productivity.

## Product Principles

- Organize a complex change around the result the developer requested. Keep a small task small.
- Ask the developer for a decision, not for a status reconciliation.
- Separate evidence collected by Herald from interpretations made by an agent.
- Make an ordinary workflow possible without personal configuration. Keep expert controls available without requiring them.
