# Commands & Live Monitor

Herald keeps interactive UI restrained and high-signal, leaving workspace mutations (`apply`, `revert`, `clean`) in conversation tools while exposing fast observation and lifeline controls:

- `Alt+H` or `/herald` opens Herald Agents. The panel uses side-by-side panes at 120 columns and 16 rows or more, stacked panes at 48 columns and 14 rows or more, and a compact list below that. Groups are `Attention`, `Working`, `Ready` and `Settled`. Select with `↑/↓`, `j/k`, `1` through `9` or a row click. `f` filters, `a` toggles archives, `x` requests stop with confirmation, `s` sends a short instruction and `c` copies the workspace path or a blocked terminal’s attach command. Click a footer action to run it. `Esc`, `q` or `Alt+H` closes the panel.
- Live output: the monitor follows the latest lines of the selected worker in all layouts. Press `o` to expand. `PgUp` or the mouse wheel scrolls back and freezes the view without pausing the worker. Press `End` or scroll to the bottom to follow again. `o` or `Esc` returns to the overview. The rolling preview holds up to 4,000 characters of visible assistant text and tool output. Tools that do not stream show their result when they finish.
- Above the editor, the `Agents` tree shows at most three workers, or two below 24 rows. Blocked workers come first. The header counts hidden workers. Click the header for the panel, a running row for chat, or another row to inspect it. A single clock animates the stars while the dock shows running workers. The tree disappears when all workers settle. It respects `herald:ui:v1` insets and detail settings.
- Status bar (`herald:ui:v1`): displays live (`∥ N`), non-archived attention (`! N`), and unapplied clone (`◆ N`) counts; hidden when idle.
- Chat stream renderers: `herald`, `herald_ctl`, and `herald:completion` render compact collapsible cards highlighting gate failures, unapplied clones, and quota errors.
- `/herald clean`: sweeps all inactive and expired clone sandboxes across `~/.pi/agent/herald-runs`.
- `/herald contract [show | clear | <path>]`: inspects, clears, or mounts a Markdown worker contract for the active branch.

## Live worker chat

Press `Enter` on a running worker. Chat follows visible replies and tool events. `Tab` expands or folds tool output. `PgUp` or the wheel pauses following; `PgDn` scrolls forward and `End` with an empty draft resumes following. Type an instruction and press `Enter` to steer the selected run. The receipt distinguishes sending, queued, delivered and undelivered. Delivery means Pi received the instruction, not that the worker finished it. Chat is read-only in plan mode and after the worker stops. `Esc` or `Alt+H` returns to the panel without stopping the worker.

## Detail tabs

Click a tab or cycle with `Tab` / `Shift+Tab`. `PgUp` / `PgDn` scroll the selected view.

- `Live` follows active work. `Summary` opens by default after settlement. For multiple seats, the comparison shows status, verified checks, changes and duration for this batch only. `+N -N` counts text lines; a file count is shown when line counts are unavailable.
- `Transcript` (`t`) shows recent messages and tool events. `v` toggles tool output. Chat and Transcript show up to 120 recent events within a 100,000-character budget, plus the current streaming text.
- `Details` shows the assignment, workspace, model routing, checks, usage, dependencies and peers. `compactions 2 run · 5 session` means two compactions in this run and five across the Pi session, including earlier runs. A single count is shown when the counts match.
- `Diff` (`d`) is available for settled write tasks with changes. It reads the saved, size-limited diff preview from the run directory and never writes to the workspace. Older runs may have no saved preview. Applying, discarding and reverting changes remain separate conversation tools.
