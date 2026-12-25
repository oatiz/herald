# Herald

## Platform

adaptive

Herald runs inside Pi in a terminal. The interface adapts to terminal width and the host theme. This is not a web or mobile app.

## Users

Individual developers who delegate research, review, adversarial verification, or cross-module edits to isolated Pi workers and decide which result lands in their working directory. The maintainer is the first user. Other Pi users need no personal model configuration, custom prompts, editor integration, or extra extensions.

## Product Purpose

Let a developer delegate parallel work and evaluate one verified outcome. The parent conversation states what changed, what evidence covers which snapshot, what remains uncertain, and who must act next. A developer inspects and delivers results through a single workflow without reconciling scattered worker patches by hand.

## Positioning

Herald coordinates independent Pi processes in local `herdr-core` terminals and tracks their artifacts and snapshots per branch. A worker finishing, an isolated check passing, a reviewer approving a `SnapId`, and a developer approving write-back to Main are distinct events. Herald labels every claim with the exact snapshot or run it covers.

## Operating Context

The primary scenario is a cross-module code change with implementation, isolated tests, adversarial verification, and review. Developers keep working in Main while background runs execute. The default entry point is a conversation in Pi using 3 tools (`herald`, `herald_ctl`, and `herald_space`) and 8 + 1 `/herald` commands. The `Alt+H` terminal panel supports inspection, replies, steering, and delivery. The baseline environment needs Pi, `herdr-core`, and one configured model. Extra models, presets, and editor integrations are optional.

## Capabilities and Constraints

Herald works with zero configuration and ships zero bundled agents. Every task runs directly on orthogonal primitives (`authority`, `tier`, `diversity`, `review`, `space`, `outputs`, `checks`, and `topology`). Users and trusted projects can optionally define reusable named agents through a 2-layer catalog (`project > user`) using full `.md` files or sparse `.yml` project overlays, or copy starter templates from `examples/agents/`. Authority tool ceilings prevent any agent definition or overlay from granting shell or write tools to `read` or `artifact` workers.

Every task runs under one of 4 explicit authorities:

- `read` allows zero host or project writes and works in untrusted projects.
- `artifact` disables `bash`, `write`, and `edit` in the child and stages declared `outputs` via `herald_artifact` for parent-side `lstat` atomic publication.
- `verify` runs shell commands and reproduction tests inside an `ephemeral` disposable copy without producing a deliverable snapshot.
- `write` edits in `shared` or an isolated checkout (`worktree`, `from`, or `gitRef`) and captures an automatic `SnapId` (`s:<24-hex>`) on settlement.

Every settled run writes an idempotent `runs/<runId>/report.md`. Parent tool responses distribute the 50 KiB / 2,000-line budget dynamically across concurrent runs and return typed `structuredContent` receipts for non-blocking `codemode` orchestration.

For isolated changes, Herald combines 2 to 16 `SnapId` inputs (`herald_space` `combine`), runs isolated checks in ephemeral copies with mounted dependencies (`node_modules`, `.venv`), nominates candidates with `stage`, and writes to Main only after explicit TUI confirmation through `deliver`. `deliver` defaults to 3-way merge (`mode: "merge"`), supports `mode: "exact"`, handles net diffs larger than 48 KiB through an external read-only diff file and scrollable confirmation dialog focused on Cancel, and tracks writes in `deliveries-v2.sqlite` (`DeliverOpId` `op:<24-hex>`).

Herald supports `race` and `panel` topologies (2 to 6 seats), cross-family model routing, persistent cross-process quota cooldowns (`quota-cooldowns.json`), bounded autonomous grants (`grant`), detached background coordinators (`detach`), and work-group peer messaging with `SnapId` attachments (`peers`).

Workspace isolation and `verify` checkouts are not OS sandboxes. Shell commands run with the current user's OS permissions and can affect state outside the checkout. An isolated check never certifies Main. Main write-back is blocked in non-interactive, print, RPC, detached, and planning modes. Approval authorizes one write to Main and never authorizes a commit, push, pull request, or deployment. If a multi-file delivery stops partway through, Herald marks the operation `uncertain` and waits for explicit `reconcile` instead of retrying automatically.

## Evidence on Hand

- `docs/delegation.md` documents the tool contracts, authority boundaries, and delivery rules.
- `test/unit/snap-store.test.ts` verifies delta-pinned `SnapManifestV1` capture, `K=2` `HotWorktreeCache` eviction, cold reconstruction, multi-repo and `jj` handling, and 2 to 16 input `combine`.
- `test/unit/deliver.test.ts` verifies 3-way `merge` and `exact` delivery, >48 KiB large-diff handling, `deliveries-v2.sqlite` crash recovery, and `reconcile`.
- `test/unit/space-service.test.ts` verifies `diff`, `combine`, `check`, `check_main`, `stage`, `deliver`, `status`, `export`, and `discard`.
- `test/unit/agent-catalog.test.ts` verifies 2-layer `project > user` loading, `.yml` overlays, untrusted project gating, authority tool ceilings, and external agent import.
- `test/unit/model-router.test.ts` verifies `tier`, `diversity: "cross-family"`, `classifyModelFamily`, `modelPresets` fallback chains, `QuotaCircuitBreaker`, and cross-provider `resume`/`fork` protection.
- `test/unit/admission-v2.test.ts` verifies 4-mode authority admission, `race`/`panel` topology expansion, `herald:contract-v1`, and `pi-orchestrator` planning restrictions.
- `test/unit/artifacts-v2.test.ts` verifies `herald_artifact` (`overwrite`, `append`, `copy`), `staged-outputs` symlink rejection, concurrent sibling publication, collision isolation, and `report.md` generation.
- `test/unit/tools-v2.test.ts` verifies `herald`, `herald_ctl`, `herald_space` `structuredContent` outputs, 50 KiB dynamic fair-share reports, and `solo` mode visibility.
- `test/integration/runtime.test.ts` runs real Pi processes and a temporary `herdr-core` server with an offline provider, including non-blocking `codemode` orchestration.
- `scripts/verify-v2-gates.ts` enforces typecheck, 46-module DAG boundaries, lint, formatting, package manifest, and nested delegation exclusions.

## Product Principles

- Work out of the box with zero personal configuration. Keep overrides sparse and declarative.
- Keep the core small: 3 tools, 4 authorities, and 1 snapshot identifier (`SnapId`).
- Separate facts collected by Herald (exit codes, `SnapId` diffs, check receipts) from claims written by a worker.
- Ask the developer for decisions and delivery approval, not manual patch reconciliation.
