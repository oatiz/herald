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

## Quick start

Ask Pi to delegate a small read-only task, for example: “Use Herald to read the README in this checkout and summarize the installation steps. Do not modify any files.”

The corresponding tool input is:

```js
herald({ tasks: [{ name: "docs", scope: { access: "read" }, task: "Read README.md and summarize installation." }] })
```

This uses the current directory and inherits the parent model and thinking level. Set `scope.access` to `read` to restrict the worker to read tools and reporting. A request in prose alone does not restrict tools. A [profile allowlist](docs/configuration.md#profiles) can narrow the read tools further. Paths coordinate scheduling, not filesystem permissions.

Open `/herald` to inspect workers. Press `w` to see work goals and suggested next steps. No Herald configuration is required.

## Key points

- Fresh workers do not see Main's conversation. Include the goal, constraints and checks in each task.
- Use background tasks to keep working. Steer a live worker or resume a settled session when policy permits.
- Give related tasks the same `workId`. Set `checks` on a write task to record the exact commands you expect. A completed review can still request changes.
- Profiles are optional. Names do not grant permissions or trigger reviews. Scope coordinates work but does not sandbox file access.

## Three ways to use Herald

1. Split a change across workers. Give them a shared `workId` and separate paths. Set `after: ["api", "ui"]` on a follow-up that needs both results. The queue shows why a worker is waiting.
2. Compare implementations. Run `/herald best-of --check "bun test" fast,careful Fix the empty-page case` with two configured presets. Use `/herald compare <agent> --blind --diff` before you reveal the models. Preview a merge with `/herald preview <agent>`.
3. Check the integrated checkout. After applying the changes, inspect `/herald verify <workId>`. Run `/herald verify --run <workId>` to approve and rerun the listed commands. Request an independent review. Save the evidence with `/herald report <workId>`.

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
