# herald

Multi-agent orchestration for [Pi](https://pi.dev) using [herdr-core](https://github.com/herdrdev/herdr-core).

Herald runs independent Pi processes in Core terminals. It supports ordered foreground batches, background work, follow-up runs on the same child session, and steering a running worker. Each worker has its own provider runtime. Files and OS permissions are not sandboxed.

## Requirements

- [herdr-core](https://github.com/herdrdev/herdr-core) with `hc` on `PATH` (tested with 0.1.22, generation 1, Unix)
- Pi `1.10.0`
- Node.js `>=22.19.0` for the Node distribution of Pi. The local checkout and development workflow also use Bun.

## Install

Install from a Git URL with `pi install <git-url>`, or run these commands from the directory containing a local checkout:

```sh
cd herald
bun install --frozen-lockfile
pi install "$PWD"
```

Alternatively, add the absolute path to this checkout to the `packages` array in Pi's settings. Reload Pi after installation. Configure a working model in Pi and start Core with `hc server start` if needed.

For long-running workers, we also recommend installing [`pi-smart-compact`](https://www.npmjs.com/package/pi-smart-compact) with `pi install npm:pi-smart-compact` for automatic context cleanup and compaction. If a profile uses a restrictive `tools.allow` list, include `"package:pi-smart-compact"` so those workers can use it.

## Quick start

Ask Pi to delegate a small read-only task, for example: “Use Herald to read the README in this checkout and summarize the installation steps. Do not modify any files.”

The corresponding tool input is:

```js
herald({ tasks: [{ name: "docs", scope: { access: "read" }, task: "Read README.md and summarize installation." }] })
```

This uses the current directory and inherits the parent model and thinking level. Set `scope.access` to `read` to restrict the worker to read tools and reporting. A request in prose alone does not restrict tools. A [profile allowlist](docs/configuration.md#profiles) can narrow the read tools further. Paths coordinate scheduling, not filesystem permissions.

Open `/herald` to inspect workers. No Herald configuration is required.

For a change that spans modules, ask Pi to use separate Git worktrees, a shared `workId` and explicit checks. Give the work a short `workGoal`, such as “Show the next page of orders without duplicates”. Open `/herald work` and press Enter on the goal. Next is a suggestion, not permission.

With two ready contributions, choose [Start joint check](docs/delegation.md#check-two-contributions-before-applying-either). Review the inputs and Bash commands. One approval saves the results, combines them and checks a fresh copy. Commands run locally without a sandbox.

If the combined version fails, choose [Repair one file & recheck](docs/delegation.md#repair-one-file-and-recheck) or draft a request. You choose the file and approve the worker and checks separately from the joint check. Compare the repair diff and both results in Work. Nothing applies changes to Main for you. See [Work controls](docs/commands.md#inspect-a-work-goal).

## Key points

- Fresh workers do not see Main's conversation. Include the goal, constraints and checks in each task.
- Use background tasks to keep working. Steer a live worker or resume a settled session when policy permits.
- Give related tasks the same `workId`. Set `checks` on a write task to record the exact commands you expect. A completed review can still request changes.
- Profiles are optional. Names do not grant permissions or trigger reviews. Scope coordinates work but does not sandbox file access.

## Try a Lead strategy

Merge the keys you want from [strategies.example.json](strategies.example.json) into your local `~/.pi/agent/herald/config.json`, then reload Pi. The examples cover feature development, diagnosis, competing solutions and research. They need no extra roles or models.

```text
/herald mode lead
/herald strategy show diagnose
/herald strategy diagnose
/herald work
```

For the same failed combination, `diagnose` suggests drafting a request first. Switch to `/herald strategy feature` to put the one-file repair first when eligible. Both choices still require your input. See [Lead strategies](docs/configuration.md#lead-strategies) to define your own.

## Three ways to use Herald

1. Split a change across workers. Give them a shared `workId` and separate paths. Set `after: ["api", "ui"]` on a follow-up that needs both results. The queue shows why a worker is waiting.
2. Compare implementations. Run `/herald best-of --check "bun test" fast,careful Fix the empty-page case` with two configured presets. Use `/herald compare <agent> --blind --diff` before you reveal the models. Preview a merge with `/herald preview <agent>`.
3. Check the integrated checkout. After applying the changes, inspect `/herald verify <workId>`. Run `/herald verify --run <workId>` to approve and rerun the listed commands. Request an independent review. Save the evidence with `/herald report <workId>`.

To test contributions before applying either, [combine two saved Git results](docs/delegation.md#check-two-contributions-before-applying-either). If their checks fail, [start a fresh worker from that exact version](docs/delegation.md#start-a-writer-from-a-saved-revision). You can also [review the complete saved change](docs/delegation.md#review-a-saved-revision) without applying it.

To [deliver one exact version](docs/delegation.md#write-a-saved-revision-to-main), use `/herald revision preview <ref>` in a saved, trusted TUI session. `/herald revision apply <preview>` opens a scrollable diff with Cancel selected. Check the target and local changes. Use Right then Enter to approve one write. Herald leaves the Git index alone. If the process stops, check `/herald revision status` before doing anything else.

Use `/herald watch idle=10 repeat=4 work=3` for optional progress and spending alerts. Use `/herald recover` to inspect interrupted work without restarting it.

## Documentation

- [Configuration](docs/configuration.md): modes, profiles, tool restrictions and optional integrations
- [Delegation](docs/delegation.md): tasks, results, consultation and review
- [Models](docs/models.md): selection, overrides and presets
- [Commands](docs/commands.md): manager, shortcuts and terminals
- [Architecture](docs/architecture.md): lifecycle and protocol invariants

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
```

The integration tests use real Pi processes and a temporary Core with an offline provider. They do not require a personal Pi configuration or provider key. See [CONTRIBUTING.md](CONTRIBUTING.md) for prerequisites.

## License

[MIT](LICENSE).
