# Commands and TUI controls

Herald exposes 8 primary `/herald` subcommands plus `/herald admin` (the 8 + 1 command set) and an interactive terminal panel bound to `Alt+H`. Typing `/herald ` in the Pi editor provides autocomplete for subcommands, flags, catalog agents, branch runs, work groups, presets, and models.

## The 8 + 1 `/herald` commands

### `/herald`

Open the inbox and group desk overlay in TUI mode. Outside TUI mode, print command usage.

### `/herald run [@agent] [-w] [--base REF] [--fork] <task>`

Dispatch a background worker task.

- `@agent`: Optional agent from your `project > user` catalog (omit to dispatch directly without a named agent).
- `-w` (or `--worktree`): Isolate edits in a worktree and capture a `SnapId` on completion.
- `--base REF`: Start from an existing `SnapId` (`s:<24-hex>`) or a Git branch/commit ref.
- `--fork`: Clone the active parent branch conversation into the worker.

### `/herald race [--verify] [--fork] [--check "CMD"]... <s1,s2,...> <task>`

Launch 2 to 6 parallel seats from comma-separated presets, agents, or exact `provider/model` slugs. Aliases: `best-of`, `compete`.

- Default mode runs competing isolated worktree writers (`topology.kind: "race"`) and marks the group as `"race"` so `stage` does not combine competing implementations.
- `--verify`: Runs a cross-family adversarial verification panel (`topology.kind: "panel"`, `authority: "verify"`) in disposable ephemeral checkouts.
- `--fork`: Clones parent branch history into each seat.
- `--check "CMD"`: Repeatable verification command recorded on each seat.

### `/herald stage [--main] [group]`

Combine all ready `SnapId` snapshots in `group`, run isolated checks in an ephemeral checkout, and nominate the resulting `SnapId` as the staged candidate for `group`.

- Without a group argument, print the branch group summary.
- Refuses to combine groups created by `race`.
- `--main`: Run approved integration checks directly on the Main checkout (equivalent to `herald_space({ action: "check_main", runChecks: true })`).

### `/herald deliver <target> [--exact] [--path FILE]... [--hunks 1,3]`

Review the net diff of `<target>` (a `SnapId`, agent name, run ID, or staged group) in a trusted TUI session and confirm one write-back to Main. Alias: `apply`.

- Defaults to 3-way merge (`mode: "merge"`).
- `--exact`: Require Main to match the snapshot's `baseTree` exactly.
- `--path FILE` (repeatable) and `--hunks 1,3`: Deliver only selected paths or 1-based hunks.

### `/herald handoff [-w] [--fresh] [--no-split] <task>`

Launch an independent interactive Pi session in `herdr-core` that outlives the parent session.

- `-w` (or `--worktree`): Isolate the interactive session in a pinned worktree.
- `--fresh` (or `--no-fork`): Start without parent conversation history.
- `--no-split`: Do not open a split window in `hc-emacs`.

### `/herald agents [import | reload | <name>]`

Manage the optional 2-layer agent catalog or inspect runs. Alias: `details`.

- `/herald agents`: Open the inbox panel in TUI, or list loaded catalog agents outside TUI.
- `/herald agents <name>`: Open the panel focused on a run in TUI, or inspect a catalog agent outside TUI.
- `/herald agents import`: Scan `.claude/agents` and `.cursor/agents` and preview importable Markdown definitions (never auto-loaded; skips untrusted projects and symlinks).
- `/herald agents reload`: Reload `project > user` agent definitions live without restarting Pi.

### `/herald config [session | global | mode | contract]`

Configure Herald settings, delegation mode, or branch worker contracts.

- `/herald config` or `/herald config session`: Open branch-scoped mode and temporary model overrides in TUI.
- `/herald config global`: Edit `config.json` in TUI and apply changes live without `/reload`.
- `/herald config mode [solo|auto|lead|reset]`: Show or change the active branch delegation mode.
- `/herald config contract [<file>|show|clear]`: Mount, inspect, or clear the branch `herald:contract-v1` worker contract file.

### `/herald admin <subcommand>`

Secondary control, autonomy, comparison, and recovery commands:

- `reply <agent> <message>`: Answer a live blocked terminal prompt or a settled worker's `attention` question.
- `deny <agent> [reason]`: Reject a blocked prompt or request changes on a settled worker.
- `steer <agent> <message>`: Send steering instructions to a running worker.
- `resume <agent> <message>`: Resume a settled worker in the background.
- `stop <agent>`: Stop a queued or running worker.
- `grant [list | status [group] | revoke <group> | <group> [--check "CMD"]... [checks=0..32] [repairs=0..16] [reviews=0..16] [usd=LIMIT]]`: Manage bounded autonomous grants for isolated checks, repairs, and reviews.
- `detach [list | status <group|d:...> | stop <group|d:...> | adopt <group|d:...> | <group> <task>]`: Start, inspect, stop, or adopt detached background coordinators.
- `peers [group]`: Show peer messages, `SnapId` attachments, and continuation cursors.
- `recover`: Inspect interrupted runs, prior sessions for the same trusted directory, and `uncertain` deliveries without restarting workers.
- `watch [idle=N] [repeat=N] [work=N]`: Configure branch idle, repetition, and USD spend alerts.
- `cleanup [--keep N] [--older-than <dur>] [--dry-run] [--force]`: Release verified finished `herdr-core` terminals on this branch. Never stops live or pinned terminals.
- `compare <target> [--blind] [--diff] [--review]`: Compare `race` or `panel` candidates.
- `diff <target>`: Open a snapshot or worktree diff in `hc-emacs` (or show an inline diff preview).
- `discard <target>`: Discard an isolated snapshot or worktree.

Run `/herald help` to print all usages. Direct shortcuts such as `/herald work`, `/herald list`, `/herald mode`, `/herald contract`, `/herald reply`, `/herald deny`, `/herald steer`, `/herald stop`, `/herald recover`, `/herald cleanup`, `/herald grant`, and `/herald detach` also route to their canonical handlers.

## `Alt+H` TUI controls

### Dock and quick switcher

- `Alt+H`: Open or close the Herald panel.
- `Down` in an empty editor: Open the compact switcher for live workers.
- In switcher: `Up`/`Down` or `j`/`k` move selection, `Enter` opens live chat, `x` stops the selected live worker, `Alt+H` or `m` opens the full panel, and `Esc`, `q`, or `0` closes the switcher.

### Live worker chat

- `Enter`: Send a steering message to a running worker.
- `Down` in an empty editor: Switch between live workers.
- `PgUp` and `PgDn`: Scroll the bounded run transcript (up to 120 recent messages/tool events, 100,000 text chars in `transcript.json`).
- `Alt+H`: Return to the panel.
- `Esc`: Return to Main without stopping the worker.

### Inbox panel (`Alt+H` or `/herald`)

Runs are grouped in priority order: **Needs input**, **Working**, **Ready**, and **Settled**.

| Key | Action |
| --- | --- |
| `Up`/`Down`, `j`/`k` | Move selection |
| `PgUp`/`PgDn` | Scroll detail pane |
| `Enter` | Open live chat for a running worker |
| `w` | Toggle between the inbox and GroupDesk (`/herald work`) |
| `n` | Dispatch a new background worker (`Tab` cycles agent, `Ctrl+W` toggles worktree, `Ctrl+F` toggles fork) |
| `r` | Answer a structured `attention` prompt (`Tab`/`Up`/`Down` picks options, or type a reply) or reply to a blocked terminal |
| `R` | Deny a blocked prompt or request changes with a reason |
| `s` | Send steering instructions to a running worker |
| `x` | Request stop on a queued or running worker |
| `d` | Open worktree or `SnapId` diff in `hc-emacs` or inline |
| `a` | Deliver the selected isolated result to Main (opens confirmation dialog) |
| `A` | Deliver a `race` winner and discard ready sibling alternatives |
| `D` | Discard the selected worktree or snapshot |
| `C` | Discard remaining ready sibling alternatives after delivery |
| `t` | Inspect model selection and edit per-agent resume model preferences (`R` resets) |
| `c` | Copy the `hc` attach command for the selected worker |
| `g` or `,` | Open the interactive settings panel (`session` and `global`) |
| `q`, `Esc`, `Alt+H` | Close the overlay |

### GroupDesk (`w` or `/herald work`)

- `Up`/`Down` or `j`/`k`: Select a work group or action.
- `Enter`: Inspect the selected group or run the selected action.
- `Tab`: Open the focused agent for that group.
- `PgUp`/`PgDn`/`Home`/`End`: Scroll group evidence and diffs.
- `r`: Refresh group state after a worker finishes or you edit Main.
- `Esc`: Return to the inbox panel.

### Delivery confirmation dialog

- Default focus is **Cancel**.
- `PgUp`/`PgDn`: Scroll through the diff or large-diff summary (for diffs over 48 KiB or 1,900 lines, inspect the full read-only diff file in `hc-emacs` or your editor).
- `Right` then `Enter`: Approve one write to Main.
- `Esc`: Cancel without modifying Main.

## Terminal ownership

Run Pi inside an `hc` terminal for automatic grouping under the current `HC_TERMINAL_ID`. Launching workers does not steal focus or split windows unless you run `/herald handoff` with `hc-emacs` splits enabled. Without a parent terminal, Herald connects through `hc connect` (or an explicit `HC_SOCKET` pointing to a running Core) and creates independent terminals labeled with `herald.session`, `herald.agent`, `herald.run`, `herald.profile`, and `herald.name`.

Workers start the local Pi executable with their own working directory, child session file, agent prompt, and tool policy. Core supplies the login environment; Herald does not copy parent provider credentials into child command arguments.
