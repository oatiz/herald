# Commands

- `/herald` or `/herald agents [name-or-ID]`: manage this branch or enter a conversation in the TUI; `/herald help` lists commands
- `/herald config [session|global]`: open the interactive Herald settings panel in the TUI (`Session` branch overrides or `Global` `config.json` with live hot-reload; also accessible via `g` or `,` inside the `Alt+H` panel)
- `/herald mode [solo|auto|lead|reset]`: inspect, change, or reset the branch delegation policy
- `/herald fork <task>`: clone the active parent conversation branch into a new background worker
- `/herald handoff [--worktree|-w] [--no-fork|--fresh] [--no-split] <task>`: launch an independent interactive detached Pi session (`outlive_parent: true`) that optionally forks parent history, isolates edits in a worktree, and opens an interactive `hc-emacs` split beside the current terminal
- `/herald best-of [--fork] [--check "COMMAND"]... <cand1,cand2[,...]> <task>`: run 2 to 6 candidates in separate worktrees with the same checks. The alias is `/herald compete`.
- `/herald compare <agent> [--blind] [--diff] [--review]`: compare the latest attempts in that competition. Use `--blind` to hide identities and `--diff` for paired excerpts. Run again without `--blind` to reveal names. `--review` sends blind excerpts to a fresh read-only reviewer. It requires ready patches. Source text can still identify the author.
- `/herald reply <agent> <message>`: send input to a live blocked terminal or resume a settled worker with a decision/follow-up
- `/herald deny <agent> [reason]`: dismiss a live blocked prompt (with optional steered rejection reason) or resume a settled worker with changes requested
- `/herald list`: list runs on this branch
- `/herald work [id]`: show related attempts, reviews, verification evidence and usage on this branch
- `/herald resume <agent> <message>`: start a background follow-up
- `/herald steer <agent> <message>`: send a running worker instructions
- `/herald stop <agent>`: stop a queued or running worker
- `/herald diff <agent>`: open net changes in Emacs via `hc-emacs` when `$HC_TERMINAL_ID` and `hc-bridge-mode` are active, or preview the diff and patch path inline
- `/herald preview <agent> [--path FILE]... [--hunks 1,3]`: check a three-way merge and show the net patch without changing checkout files.
- `/herald apply <agent> [--path FILE]... [--hunks 1,3]`: apply the full patch or a selection. A selection leaves the original patch ready. For paths containing spaces use the tool's `paths` array.
- `/herald checkpoint <agent> [list | save|diff|restore|fork <name>]`: manage a settled, isolated checkout. Restore requires TUI confirmation and creates a recovery copy. Fork exports an editable private copy. Use [fromCheckpoint](delegation.md#continue-from-a-checkpoint) for managed candidates.
- `/herald verify [--run] [workId] [--path FILE]...`: inspect integration evidence for a goal. The default is the most recent tagged work. Only `--run` asks to execute the commands. A path filter limits the fingerprint, not the shell commands.
- `/herald report <workId>`: save a new private Markdown file under the parent session's `reports/` directory. Review it for sensitive content before sharing.
- `/herald watch [off | idle=10 repeat=4 agent=1 work=3 session=5]`: inspect or replace branch alerts. Time is in minutes. Repetitions range from 2 to 4. The last three limits use estimated USD per agent, goal and visible session. Unknown costs are not free. Alerts never stop workers.
- `/herald recover`: inspect current work and prior sessions for the same trusted directory. No worker is signalled, adopted or restarted. Reopen the original session to inspect a patch or resume an eligible agent.
- `/herald discard <agent>`: discard a settled worktree agent's temporary checkout
- `/herald details`: browse saved subagent outputs, launch configs, commands, and read-only terminal snapshots
- `/herald cleanup [--older-than 24h] [--keep 3] [--dry-run] [--force]`: remove verified finished terminals on this branch, retaining recent or newest runs. `--force` includes unsuccessful runs, never live or pinned terminals. Does not delete session files, stop servers or modify layouts.

## Working with agents in Pi

Press `Alt+H` for the agent panel. Press `Down` in an empty editor to switch among live workers. Select an agent with the arrow keys and `Enter`, or press its number. In a live chat, `Enter` sends a steering message. `Esc` leaves the chat without stopping the worker.

Press `w` in the panel or click `w Work` to group runs by goal. The selected goal shows the next step and recent runs. Use the arrow keys or `j` and `k` to select a goal. `Enter` opens the relevant run in Agents. `w` or `Esc` returns without choosing a new run. Work does not acknowledge reports, send replies, or modify worktrees.

In the panel, `x` requests a stop and `s` sends instructions. A queue receipt does not prove the worker has seen a message.

For isolated worktrees, `d` opens a diff, `a` applies changes, and `D` discards the checkout. Exit a detached session before inspecting, applying, or discarding its worktree. For Best-of-N, `A` applies the winner and discards ready alternatives in its candidate group. `C` discards remaining ready alternatives after apply. Sharing a `workId` alone never enables group cleanup.

The agents overlay groups runs in inbox priority order (`Needs input` -> `Working` -> `Ready` -> `Settled`). Press `n` to dispatch a new background worker directly from the panel (`Tab` cycles profile, `Ctrl+W` toggles isolated worktree, `Ctrl+F` toggles parent session fork). Press `r` to answer a structured `attention` question (cycle or pick `1`–`6` on provided options, or type a custom reply) or send input to a live blocked terminal, and `R` (Shift+R) to deny or request changes with a reason. Press `g` or `,` (or click `g Settings`) to open the interactive settings panel at any time. Typing `/herald ` in the editor provides context-aware autocomplete for subcommands, flags, active/worktree agents, `workId`s, and `best-of` candidates.

The conversation is a bounded projection, not a second writer to the child session. Each run records up to 120 recent messages and tool events, at most 100,000 text characters, in its own private `transcript.json`. Thinking and images are excluded. Tool output previews are abbreviated and may contain sensitive information. Old runs without this file fall back to the available brief, preview and result. The full child session remains separate. Reloading or leaving the parent session discards in-memory drafts and requests worker shutdown.

## Terminal ownership

Run Pi inside an hc terminal for automatic grouping. Herald uses the local Core socket and sets the current `HC_TERMINAL_ID` as the parent. Launching work does not create tabs, split windows or change focus. Without a parent terminal, Herald uses the configured Core through `hc connect` and creates independent terminals. Explicit `HC_SOCKET` selects that socket; it must belong to a running Core. Do not copy another terminal's identity variables into a shell.

Each run gets a fresh terminal with `herald.session`, `herald.agent`, `herald.run`, `herald.profile` and `herald.name` labels. A session shares one event subscription. Core lifecycle events drive status and exit detection; Pi's child report plus a verified clean process exit determine success. `blocked` reports a real prompt, not a failed task. Lost launch replies are reconciled by run identity, never by spawning again.

Workers run the local Pi executable directly with their own cwd, session path, role and tool policy. Core supplies the login environment. Herald forwards standard executable, shell and locale settings, not a copy of the parent's credentials. Configure providers and provider-specific paths in Pi or the Core environment.
