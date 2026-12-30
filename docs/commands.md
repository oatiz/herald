# Commands & Live Monitor

Herald keeps interactive UI minimal and read-only, delegating orchestration to conversation tools:

- `Alt+H` shortcut: opens the live Herald worker monitor overlay showing active and settled runs, `workspaceDir` paths, live output snippets, token usage, and `o` to split-observe an active `herdr-core` terminal in Emacs (`herald:observer:v1`).
- `/herald`: displays recent runs on the active branch.
- `/herald clean`: sweeps all inactive and expired clone sandboxes across `~/.pi/agent/herald-runs`.
- `/herald contract [show | clear | <path>]`: inspects, clears, or mounts a Markdown worker contract for the active branch.
- Footer integration (`herald:ui:v1`): exposes live running (`∥ N`) and blocked (`! N`) worker counts to compatible status-bar extensions.
