# herald

Multi-agent orchestration for [Pi](https://pi.dev) built on [herdr-core](https://github.com/herdrdev/herdr-core).

Herald runs independent Pi processes in local Core terminals. It gives you 7 built-in agents with zero configuration, 3 core tools (`herald`, `herald_ctl`, and `herald_space`), 4 task authority levels, and automatic `SnapId` snapshots for isolated code edits. Each worker has its own provider runtime. Workspace isolation is not an OS sandbox.

## Requirements

- [herdr-core](https://github.com/herdrdev/herdr-core) with `hc` on `PATH` (tested with 0.1.22, generation 1, Unix)
- Pi `1.10.0`
- Node.js `>=22.19.0` for the Node distribution of Pi. Local development and tests use Bun.

## Install

Install from a Git URL with `pi install <git-url>`, or run these commands from a local checkout:

```sh
cd herald
bun install --frozen-lockfile
pi install "$PWD"
```

You can also add the absolute path of this checkout to the `packages` array in Pi settings. Reload Pi after installation. Configure a working model in Pi and start Core with `hc server start` if it is not running.

For long-running workers, install [`pi-smart-compact`](https://www.npmjs.com/package/pi-smart-compact) with `pi install npm:pi-smart-compact` for automatic context compaction.

## Quick start

Herald works without a configuration file. Seven bundled agents are available immediately: `coder`, `coder-fast`, `reviewer`, `verifier`, `scout`, `researcher`, and `operator`.

Ask Pi to delegate a read-only lookup, or invoke `herald` directly:

```js
herald({
	tasks: [
		{
			agent: "scout",
			name: "docs",
			authority: "read",
			task: "Read README.md and list the installation commands.",
		},
	],
});
```

Press `Alt+H` or run `/herald` in Pi to open the inbox and group desk. No `config.json` is needed.

## Three core tools

Herald exposes 3 tools to the parent Pi session. Every tool declares a TypeBox `outputSchema` and returns a typed `{ ok, ... }` object in `structuredContent` alongside human-readable text in `content`.

- `herald`: Dispatch foreground or background workers, `race` competitions, and `panel` reviews.
- `herald_ctl`: Wait for workers (`wait`), query status, results, transcripts, groups, peers, or comparisons (`query`), send guidance (`steer`), answer or reject prompts (`reply`, `deny`), stop runs (`stop`), mount branch contracts (`contract`), and release finished terminals (`cleanup`).
- `herald_space`: Inspect diffs (`diff`), merge 2 to 16 snapshots with optional isolated checks (`combine`), run isolated or Main checks (`check`, `check_main`), nominate a candidate (`stage`), confirm write-back to Main (`deliver`), inspect or recover interrupted deliveries (`status`, `reconcile`), export trees (`export`), and delete snapshots (`discard`).

Use `codemode` for fast non-blocking calls such as `background: true` dispatch, reading `structuredContent` and `reportPath`, and `herald_space` queries. Call `herald` in foreground mode or `herald_ctl({ action: "wait", target })` directly at the top level instead of blocking inside `codemode`, because Pi allows at most 2 concurrent `codemode` workers.

## Four authority modes

Set `authority` explicitly or inherit it from a catalog agent:

- `read`: Zero writes to the project or host. Runs without `bash`, `write`, or `edit`. Allowed in untrusted projects.
- `artifact`: Trusted projects only. Disables `bash`, `write`, and `edit` in the child and publishes declared `outputs` atomically through `herald_artifact`.
- `verify`: Trusted projects only. Runs `bash` and tests inside a disposable `ephemeral` checkout without creating a deliverable snapshot.
- `write`: Trusted projects only. Edits in `shared` or an isolated `worktree`, `from`, or `gitRef` checkout. Isolated runs capture an automatic `SnapId` (`s:<24-hex>`) on settlement.

## Common workflows

### Run a code race or adversarial verify panel

Compare 2 to 6 competing implementations in isolated worktrees:

```text
/herald race --check "bun test" primary,quick Fix the pagination boundary
```

Run a cross-family adversarial verification panel in disposable checkouts without touching Main:

```text
/herald race --verify verifier,reviewer Reproduce the pagination failure on main
```

Compare candidates blind before inspecting models with `/herald admin compare <agent> --blind --diff`.

### Stage and deliver changes to Main

Give parallel isolated writers the same `group` (or `workId`) and explicit `checks`. When they settle, combine their `SnapId` snapshots and run isolated checks:

```text
/herald stage <group>
```

Review the net diff and confirm one write-back to Main in a trusted TUI session:

```text
/herald deliver <target>
```

`deliver` defaults to 3-way merge (`mode: "merge"`) so clean edits on unrelated files still land. Pass `--exact` when Main must match the snapshot base tree byte for byte. If a delivery is interrupted, inspect it with `herald_space({ action: "status" })` or `/herald admin recover` before taking another action.

## Customize agents and config

Override any bundled agent with a sparse YAML file or add a full agent in Markdown:

- Project layer (trusted projects only): `.pi/herald/agents/<name>.{yml,md}`
- User layer: `~/.pi/agent/herald/agents/<name>.{yml,md}`
- Bundled layer: `src/bundled-agents/*.md`

Keep `~/.pi/agent/herald/config.json` slim for global `mode`, `maxConcurrent`, `worktree` settings, and `modelPresets` with `fallback` chains. See [profiles.example.json](profiles.example.json) for a starting template.

If you have a Herald v1 `config.json`, preview a migration to v2 without modifying disk:

```sh
bun scripts/migrate-config-v2.ts --dry-run
```

Pass `--apply` when you are ready to write the slimmed `config.json` and generated agent files.

## Documentation

- [Configuration](docs/configuration.md): bundled agents, 3-layer `.md` and `.yml` overlays, `modelPresets`, `worktree` defaults, and delegation modes
- [Delegation](docs/delegation.md): `herald`, `herald_ctl`, `herald_space`, 4 authorities, `herald_artifact`, `race` and `panel`, `codemode`, `stage`, `deliver`, `grant`, `detach`, and `peers`
- [Commands](docs/commands.md): the 8 + 1 `/herald` commands, `Alt+H` TUI controls, and terminal ownership
- [Models](docs/models.md): `tier`, `diversity`, `classifyModelFamily`, `modelPresets` fallbacks, and `QuotaCircuitBreaker`
- [Architecture](docs/architecture.md): 3-layer microkernel, 46-module DAG, `SnapManifestV1`, `HotWorktreeCache`, `staged-outputs`, and `deliveries-v2.sqlite`

## Development

```sh
bun install --frozen-lockfile
bun run check
bun run check:boundaries
bun run lint
bun run format:check
bun run test:unit
bun run test:integration
bun run check:package
bun scripts/verify-v2-gates.ts
```

The integration tests run real Pi processes and a temporary Core server with an offline fixture provider. They do not need a personal Pi setup or provider key. See [CONTRIBUTING.md](CONTRIBUTING.md) for prerequisites.

## License

[MIT](LICENSE).
