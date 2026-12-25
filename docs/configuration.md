# Configuration

Without a configuration file, the default profile list is empty. Named roles are not built in. To enable the examples below, copy [profiles.example.json](../profiles.example.json) to `herald/config.json` under Pi's agent directory, normally `~/.pi/agent`. Do not overwrite an existing file.

The supplied `coder` and `auditor` profiles need no additional extensions and inherit the active model and thinking level. Omit `model` and `thinking` in a profile to inherit. The special string `"inherit"` is a task argument, not a profile model ID.

## Edit settings

In the TUI, open `/herald config [session|global]` or press `g` / `,` inside the `Alt+H` panel, even before dispatching a task. `Tab` (or clicking the tab header) switches between **Session** and **Global**. Use ↑↓ to select a row, `Enter` to edit, `R` / `Backspace` to reset, and `Esc` to go back.

- **Session** manages branch-scoped overrides without touching `config.json`: switch delegation mode (`solo`, `auto`, `lead`, or `R` to reset to global default) and set temporary model/thinking overrides per profile (or `<default>` for unprofiled tasks) via the fuzzy model/preset picker (`Tab` cycles supported thinking levels inline).
- **Global** reads and atomically writes `herald/config.json` (preserving symlinks and untouched fields) and hot-applies changes live to the running session without requiring `/reload`: edit default `mode`, `maxConcurrent` (`1–16`, `+`/`-` or `Enter`), `allowCrossProviderResume`, `worktree.backend` / `autoInitJj`, profile models/`@preset`/`allowResume` (`a`), create or delete profiles (`+ New profile` wizard with `read-only`, `read-shell`, `coder`, or `unrestricted` tool templates; `D` to delete), and create, edit, or delete unused `@modelPresets`. Press `r` to reload from disk if edited externally.

For fresh tasks, explicit arguments take precedence over the branch profile default, then the loaded global profile and Main. The launch records `branch` for values from the branch default. Resumes keep their own baseline and per-agent preferences.

## Global options

| Optional key | Default | Behavior |
| --- | --- | --- |
| `mode` | `"auto"` | Delegation guidance for the parent |
| `sharedPromptFile` | none | Markdown instructions for the parent in every mode and all workers, including those without a profile. |
| `leadPromptFile` | none | Additional parent instructions only while the current branch is in `lead` mode. |
| `strategies` | none | Named [Lead strategies](#lead-strategies) with instructions and optional Work preferences. |
| `strategy` | off | Name of the default strategy. Must exist in `strategies`. |
| `maxConcurrent` | `3` | Shared foreground and background slots per parent, from 1 to 16 |
| `allowCrossProviderResume` | `false` | Explicitly authorize sending existing child history to another provider on resume. Prefer a fresh agent when in doubt. |
| `modelPresets` | none | Named pairs of model and thinking level. See [model presets](models.md#model-presets). |
| `profiles` | none | Named [roles and tool policies](#profiles). |
| `worktree` | none | Isolated Git/Jujutsu checkout settings for `workspace: "worktree"` (`backend`, `autoInitJj`, `copyFiles`, `symlinkDirs`, `setup`, `setupTimeoutSec`, `maxAutoRepos`). |

## Worktree isolation (`worktree`)

Configure optional defaults under the top-level `worktree` object when using `workspace: "worktree"`:

- `backend`: `"auto"` (default: uses colocated `jj` when `.jj/` exists and `jj >= 0.46`, otherwise `git >= 2.42`), `"jj"`, or `"git"`
- `autoInitJj`: when `backend: "jj"` and `.jj/` is absent, runs `jj git init --colocate` (with a `.jj/herald-auto-init` marker) unless disabled (`false`) or gated off by linked worktrees, submodules, or Git LFS (falls back to `"git"`)
- `copyFiles`: relative file paths copied into each isolated checkout (defaults to `.env`, `.env.local`, `.env.development.local`, `.env.test.local`, `mise.local.toml`, `.dev.vars`)
- `symlinkDirs`: relative gitignored directory paths symlinked into each checkout (unlinked safely before cleanup)
- `setup`: shell command run in the new checkout before the worker starts (output logged to `setup.log`; failures roll back the checkout)
- `setupTimeoutSec`: setup command timeout in seconds (`1..3600`, default `120`)
- `maxAutoRepos`: max child repositories automatically included in a plain-folder umbrella directory when `scope.paths` is omitted (`1..64`, default `8`)

## Prompt files

To opt in, add `"sharedPromptFile": "shared.md"` or `"leadPromptFile": "lead.md"` at the top level of `config.json`. No files are discovered by name. Paths resolve beside the real config file, even through symlinks. Configured files must be readable and nonblank. Only share instructions suitable for every worker and provider.

Reload Pi after changing configuration or prompts. Profiles-only files remain valid. A worker receives shared text before its role, not the Lead instructions. Resumes load the updated prompt files without invalidating the existing worker session. Prompts do not grant tools or permissions.

## Lead strategies

Mode guides when to delegate. A strategy tells the Lead how to approach the work. A profile describes one worker. Strategies do not replace the built-in delegation policy, `sharedPromptFile` or `leadPromptFile`.

Start with [four examples](../strategies.example.json) or add your own to `herald/config.json` in the Pi agent directory:

```json
{
  "mode": "lead",
  "strategy": "feature",
  "strategies": {
    "feature": {
      "description": "Agree on the API and check the combined result.",
      "prompt": "Clarify the interface first. Split independent changes. Include a client test against the API."
    },
    "diagnose": {
      "description": "Reproduce the failure before proposing a fix.",
      "promptFile": "strategies/diagnose.md",
      "prefer": { "readyPair": "manual", "failedCheck": "draft", "passedCheck": "inspect" }
    }
  }
}
```

Create `strategies/diagnose.md` beside the real config before loading this example. Write ordinary instructions such as “Reproduce the error first. List the observed facts, then explain the smallest change that would fix it.” Each entry needs a single-line `description` of up to 160 characters and exactly one nonblank `prompt` or `promptFile`. All files must be readable, even for inactive strategies. Use 1 to 64 lowercase letters, digits, `_` or `-`, starting with a letter. `show`, `off`, `reset` and `constructor` are reserved.

### Choose a strategy

- `/herald strategy` shows the selection, its source and available names. `/herald strategy show diagnose` displays the guidance without selecting it.
- `/herald strategy diagnose` overrides the default on this Pi branch. You can also use Lead strategy in `/herald config session`. Switches apply to the next parent request and the next Work assessment. They do not change existing runs.
- `/herald strategy off` explicitly disables the strategy on this branch. `/herald strategy reset` or `R` on the settings row restores inheritance. In `auto` and `solo`, a selection is paused. Selecting a strategy never changes the mode.
- Reload Pi after editing files, or press `r` in Global settings. A saved selection uses the latest definition of that name. If the selected name disappears, the strategy stays inactive instead of silently switching to the default. Choose another name or reset it.

### Work preferences

| Optional `prefer` key | Default | Alternative |
| --- | --- | --- |
| `readyPair` | `joint`: propose one joint check | `manual`: save inputs separately, then combine |
| `failedCheck` | `repair`: offer a one-file repair when eligible | `draft`: prepare a request in the editor first |
| `passedCheck` | `review`: draft a review request | `inspect`: open the checked version for inspection first |

These preferences rank available actions. They cannot replace a blocker, pick a winner, run a command, change a tool allowlist, renew a repair attempt or authorize a write. The parent model interprets the prompt. It is not guaranteed to choose a particular team or sequence.

Only the active strategy is added to the Lead's system prompt. The selection record stores the name, not the text. Pi can retain the actual system messages in its session history. Switching or disabling a strategy does not erase earlier messages or undo data already shared. Keep secrets out of prompts.

## Delegation modes

Use `/herald mode` to inspect the current policy. Set a branch-local override with `/herald mode solo`, `/herald mode auto` or `/herald mode lead`. A switch during a tool turn applies to the next model request. It cannot recall work already sent. These are instructions to the parent model, not permissions or an extra planning model.

| Mode | Parent behavior |
| --- | --- |
| `solo` | Do the work yourself. Parallel tool calls and background commands are fine. Delegate only what the user explicitly assigns to another agent. |
| `auto` | Work directly by default. Delegate for a concrete benefit: parallel progress, isolating a large investigation, or an independent check of a specific risk. |
| `lead` | Own architecture, integration and final verification. Handle fast lookups, single-file edits, docs and final checks directly when faster than briefing a worker; delegate parallel slices, context-heavy investigations or independent reviews. |

A request not to delegate takes precedence in every mode.

In `solo` on a branch with no Herald runs, Pi omits the direct management and wait declarations. With Codemode active it also omits the dispatch declaration. For an explicit request, discover it with `return await api("herald")` in Codemode, then call `tools.herald`. Without Codemode, `herald` stays declared. Once the branch has a run, the usual controls return on the next model request. This changes direct tool visibility, not permissions. Codemode can still describe callable tools in its own instructions.

## Profiles

Each profile can define:

- `description`: shown in the `herald` tool schema so the parent model picks the right role
- `preset`: one entry from `modelPresets`, instead of `model` and `thinking`
- `model`: exact `provider/model` ID
- `thinking`: `off` | `minimal` | `low` | `medium` | `high` | `xhigh` | `max`
- `systemPrompt` or `systemPromptFile`: inline role prompt or Markdown file resolved relative to `config.json`'s real directory
- `tools.allow`: allowlist enforced on declarations, direct calls, and `codemode` calls
- `allowResume`: set `false` to require a fresh session for each task
- `skills`: optional boolean override to enable (`true`) or disable (`false`, passing `--no-skills`) skill loading regardless of tool allowlist
- `codemodeOnly`: when `true` and `codemode` is permitted, hides all allowed data-plane tools from direct declarations and lists their TypeScript declarations and guidelines in `<codemode>`; when `"lookup"` and `codemode` is permitted, hides search/discovery tools (`fffind`, `ffgrep`, `fff-multi-grep`, `grep`, `find`, `ls`) into `<codemode>` so searches batch in `codemode` while `read`, `edit`, `write`, and `bash` remain direct
- `preflightChecks`: exact foreground Bash commands prepended to `checks` on writable tasks for this profile
- `exclusiveGroup`: profiles naming the same resource cannot run at the same time under one parent. Use 1–64 letters, digits, underscores, periods or hyphens, starting with a letter or digit. Set `false` for no group.

All profiles allow resume and have no exclusive group by default. Names such as `reviewer` and `operator` have no special behavior. Use the same group for differently named roles that operate the same resource. This coordinates workers within a parent, not across Pi processes.

Herald marks fresh-only roles with [no resume] in the tool description and lists them in the parent instructions. Start a fresh run without `resume` for follow-up work on those roles (settled agent names can be reused cleanly). The rejected attempt does not take over the original agent.

If a terminal's exit cannot be confirmed, the parent refuses new work in that group until it can verify exit. Inspect the reported run directory before retrying. After editing a group's name or a resume rule, reload Pi so new and resumed jobs use the same policy.

For example, the following optional profiles share an exclusive slot. Replace `provider/model-id` with a model available in your own Pi installation, or omit it. Only configure an MCP selector when that server is installed.

```json
{
  "profiles": {
    "browser": {
      "description": "Check the website in a browser.",
      "exclusiveGroup": "desktop",
      "model": "provider/model-id",
      "tools": { "allow": ["codemode", "mcp:browser"] }
    },
    "desktop": {
      "description": "Check a native application.",
      "exclusiveGroup": "desktop",
      "allowResume": false,
      "tools": { "allow": ["codemode", "mcp:desktop"] }
    }
  }
}
```

### `tools.allow` selectors

| Selector | Matches |
| --- | --- |
| `read`, `bash`, `task_*` | Tool name or `*` wildcard |
| `group:read`, `group:write` | Built-in tool groups (`read/grep/find/ls`, `edit/write`) |
| `package:<name>` | Any Pi package whose `package.json` `name` matches (stable across npm, git, and local package paths; supports `*`) |
| `extension:npm:<pkg>`, `extension:git:<host/repo>`, `extension:<path>` | Tool source by npm/git origin or entry file path |
| `mcp:<server>` | MCP server namespace (`mcp__<server>`) |

Herald children cannot invoke `subagent`, `subagent_herdr`, `herald`, `herald_manage` or `herald_wait`. The child-only `herald_report` tool is available even with an empty allowlist. Assign disjoint edit scopes or pass different worktree directories via `cwd`.

For `purpose: "review"` or `scope: { access: "read" }`, Herald intersects the profile with its read tools. Without a profile allowlist, the worker gets `group:read` and installed helpers such as `fffind`, `ffgrep`, and `load_skill`. An empty allowlist still permits only `herald_report`. Even a `coder` profile cannot enable shell, editing, Codemode, or MCP in these tasks. Run checks that require a shell separately in Main or in a write task. Scope paths do not restrict which files a read tool can see.

When no MCP tools are permitted, Herald passes `--no-mcp` to skip MCP startup.
When skills are disabled for a task (via `skills: false`, or when `load_skill` is in the host catalog and not permitted by `tools.allow`), Herald also passes `--no-skills`. Headless workers always pass `--no-themes`, `--no-prompt-templates`, and pre-computed `--exclude-tools`.
If you install `npm:pi-smart-compact` for automatic worker context cleanup and compaction, include `"package:pi-smart-compact"` in restrictive profile `tools.allow` lists so those workers can access its tools.

Tool policy limits calls, not operating system access. A role with `bash` can modify files even without `edit` or `write`. See [delegation](delegation.md) for scheduling and review rules.
