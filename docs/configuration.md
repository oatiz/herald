# Configuration

Herald requires zero configuration to start. Without a `config.json` file, Herald loads 7 bundled agents, defaults to `mode: "auto"` and `maxConcurrent: 3`, and auto-symlinks gitignored `node_modules` and `.venv` directories into isolated checkouts.

## Bundled agents

Herald ships 7 agents under `src/bundled-agents/`:

| Agent | Authority | Tier | Diversity | Resume | `codemodeOnly` | Extra notes |
| --- | --- | --- | --- | --- | --- | --- |
| `coder` | `write` | `deep` | `inherit` | `true` | `lookup` | Full implementation, debugging, and verification |
| `coder-fast` | `write` | `fast` | `inherit` | `true` | `lookup` | Scoped edits, renames, and mechanical refactors |
| `reviewer` | `read` | `deep` | `cross-family` | `false` | `false` | Static read-only defect review with structured verdicts |
| `verifier` | `verify` | `deep` | `cross-family` | `false` | `lookup` | Adversarial reproduction and tests in a disposable checkout |
| `scout` | `read` | `fast` | `inherit` | `true` | `true` | Fast read-only codebase search and call-site tracing |
| `researcher` | `read` | `balanced` | `inherit` | `true` | `lookup` | Primary-source local and web research (`package:pi-web-access`) |
| `operator` | `write` | `deep` | `cross-family` | `true` | `false` | Native GUI automation via `mcp:cua-driver` (`exclusiveGroup: desktop`) |

Optional package, MCP, and extension selectors declared on bundled agents (such as `package:pi-web-access`, `package:@ff-labs/pi-fff`, `package:pi-smart-compact`, `package:realtasks`, and `mcp:cua-driver`) are skipped automatically if those extensions are not installed on your machine.

## Three-layer agent catalog

`src/agent-catalog.ts` resolves agents with strict precedence from highest to lowest:

1. Project layer: `<projectRoot>/.pi/herald/agents/` (loaded only when the project is trusted; symlinks must stay inside `<projectRoot>`).
2. User layer: `~/.pi/agent/herald/agents/` (plus legacy `profiles` in `config.json` for transitional compatibility).
3. Bundled layer: `src/bundled-agents/*.md`.

Run `/herald agents reload` after adding or editing agent files to reload the catalog without restarting Pi.

### Full `.md` definitions vs sparse `.yml` overlays

Each agent file uses its filename stem as the agent name (matching `^[a-z][a-z0-9_-]{0,63}$`). Do not place both `<name>.md` and `<name>.yml` in the same directory.

Use a `.yml` (or `.yaml`) file to override specific fields on an existing lower-layer agent without duplicating its prompt:

```yaml
# ~/.pi/agent/herald/agents/coder.yml
preset: primary
```

Overlay rules:

- A `.yml` overlay cannot exist without a matching agent in a lower layer.
- A `.yml` overlay cannot set `systemPrompt` or `systemPromptFile`. Use a `.md` file to replace the prompt body.
- Set an optional field to `null` in a `.yml` overlay to clear it (for example, `preset: null` or `exclusiveGroup: null`).
- Setting `preset` clears inherited `model` and `thinking`; setting `model` or `thinking` clears inherited `preset`.

Use a `.md` file with YAML frontmatter and a Markdown prompt body to define a new agent or replace a bundled agent in full:

```markdown
---
name: docs-writer
description: Draft and verify technical documentation.
authority: artifact
tier: balanced
allowResume: true
tools: { allow: [read, codemode, package:@ff-labs/pi-fff] }
---

Write concise documentation verified against source files.
Publish output files through herald_artifact only.
```

Supported agent fields: `name`, `description`, `authority` (`read`, `artifact`, `verify`, `write`), `tier` (`deep`, `balanced`, `fast`), `diversity` (`inherit`, `cross-family`), `preset`, `model`, `thinking`, `allowResume`, `skills`, `codemodeOnly` (`true`, `false`, or `"lookup"`), `exclusiveGroup`, `preflightChecks` (1 to 8 commands), and `tools: { allow: [...] }`.

### Authority tool ceilings

`enforceAuthorityToolCeiling` enforces hard security limits regardless of what a user or project file declares:

- Nested delegation tools (`herald`, `herald_ctl`, `herald_space`, `herald_manage`, `herald_wait`, `subagent`, `subagent_herdr`) are stripped on all authorities.
- `read` and `artifact` strip `bash`, `powershell`, `edit`, `write`, `group:write`, `package:realtasks`, wildcard tool names, and mutating `mcp:*` server namespaces. They keep `group:read`, `codemode`, `load_skill`, `fffind`, `ffgrep`, `package:pi-web-access`, `package:@ff-labs/pi-fff`, `package:pi-smart-compact`, and MCP read-only resource tools (`read_mcp_resource`, `list_mcp_resources`, `list_mcp_resource_templates`).
- `read` also strips `herald_artifact`.

### Importing external agents

Herald never auto-loads external agent directories. Run `/herald agents import` to discover and preview Markdown agents from Claude (`.claude/agents`) and Cursor (`.cursor/agents`). Discovery skips untrusted project directories and ignores all symbolic links.

## Global `config.json`

Optional global settings live at `~/.pi/agent/herald/config.json` (or `<PI_CODING_AGENT_DIR>/herald/config.json`). Copy [profiles.example.json](../profiles.example.json) as a slim starting file if you want custom modes, worktree defaults, or `modelPresets`:

```json
{
  "mode": "auto",
  "maxConcurrent": 4,
  "worktree": {
    "backend": "auto",
    "symlinkDirs": ["node_modules", ".venv"]
  },
  "modelPresets": {
    "primary": {
      "model": "provider/flagship-model",
      "thinking": "high",
      "fallback": "primary-backup"
    },
    "primary-backup": {
      "model": "backup-provider/flagship-model",
      "thinking": "high"
    }
  }
}
```

Supported top-level keys:

- `mode`: Default delegation mode (`solo`, `auto`, or `lead`). Defaults to `auto`.
- `maxConcurrent`: Shared concurrency cap across foreground and background runs (1 to 16, default `3`).
- `allowCrossProviderResume`: Set to `true` to allow `resume` or `fork` to fall back across providers or use virtual models. Defaults to `false`.
- `sharedPromptFile`: Relative path to shared instructions injected into parent and child system prompts. Resolved relative to the real config file path (preserving symlinked dotfiles setups).
- `leadPromptFile`: Relative path to instructions injected into the parent only when `mode` is `lead`.
- `modelPresets`: Named model and thinking pairs with optional `fallback` chains (a single preset alias or `provider/model` string, or an array of 1 to 6 unique entries). See [Models](models.md).
- `worktree`: Checkout settings for isolated `write` and `verify` runs.

Deprecated v1 keys (`profiles`, `strategy`, and `strategies`) remain syntactically tolerated during transition, but v2 replaces `strategies` with skills and `race`/`panel` topologies and moves agent definitions to `agents/*.{yml,md}`.

## Delegation modes

Set the global default in `config.json`, or switch per branch with `/herald config mode <solo|auto|lead|reset>`:

- `solo`: Instructs the parent to work alone unless you ask for delegation. Unlike v1, `solo` keeps `herald` directly visible so explicit delegation works immediately, while hiding `herald_ctl` and `herald_space` until the active branch has runs.
- `auto`: Work directly by default and delegate parallel work, context isolation, or independent review.
- `lead`: Keep architecture, integration, and final checks in Main; delegate parallel slices, context-heavy investigations, and independent reviews.

When `pi-orchestrator` emits planning mode, Herald admits only fresh `authority: "read"` tasks until planning mode ends.

## Worktree settings

Configure `worktree` in `config.json` to tune isolated checkouts (`space: "worktree"`, `from`, `gitRef`, and `verify` ephemeral copies):

- `backend`: `"auto"` (default), `"jj"` (requires `jj >= 0.46`), or `"git"` (requires `git >= 2.42`).
- `autoInitJj`: Boolean controlling automatic colocated `jj` initialization when `backend` is `"jj"`.
- `copyFiles`: Relative file paths copied into each checkout. Defaults to `.env`, `.env.local`, `.env.development.local`, `.env.test.local`, `mise.local.toml`, and `.dev.vars` (up to 16 MiB per file in `worktree.ts`).
- `symlinkDirs`: Relative gitignored directory paths symlinked into each checkout so test runners work without reinstalling packages. By default Herald auto-symlinks gitignored `node_modules` and `.venv`. Cleanup unlinks symlinks before removing a checkout directory.
- `setup`: Optional shell command run after checkout creation.
- `setupTimeoutSec`: Timeout in seconds for `setup` (1 to 3600, default `120`).
- `maxAutoRepos`: Maximum member repositories discovered inside a plain-folder multi-repo umbrella (1 to 64, default `8`).

All paths in `copyFiles` and `symlinkDirs` must be relative and cannot contain `..`.

## Branch worker contracts

Mount a shared worker contract file (such as a project or skill `worker.md`) once per branch instead of pasting it into every task brief:

```text
/herald config contract /path/to/worker.md
/herald config contract show
/herald config contract clear
```

You can also manage branch contracts from tool calls with `herald_ctl({ action: "contract", contractFile })`. Herald freezes the contract into `runs/<runId>/contract.md` on fresh admission, checks `contractHash` on `resume`, and strips it on `fork`.

## Migrating a v1 `config.json`

Use `scripts/migrate-config-v2.ts` to convert a v1 `config.json` to the slim v2 layout. The script defaults to `~/.pi/agent/herald/config.json` and runs in `--dry-run` mode without modifying disk:

```sh
bun scripts/migrate-config-v2.ts --dry-run
bun scripts/migrate-config-v2.ts --config /path/to/config.json --dry-run
bun scripts/migrate-config-v2.ts --apply
```

What the migration script does:

1. Auto-wires matching `ultra-<name>` entries into `modelPresets[name].fallback` when `fallback` is unset.
2. Removes deprecated `strategy`, `strategies`, and `profiles` blocks from `config.json`.
3. Compares each v1 profile against the 7 bundled agents and emits sparse `agents/<name>.yml` overlays for bundled agents (or full `agents/<name>.md` files for custom agents, or for bundled agents when `--keep-custom-prompts` is passed).
4. Writes files atomically on `--apply` while preserving symlinks on `config.json`.

If no `config.json` exists, the script prints a message noting that zero configuration is required in v2 and exits `0`.
