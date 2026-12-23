# Contributing to Herald

Use a Unix checkout. CI uses Bun 1.4.5, Node.js 26 with npm, and herdr-core 0.1.22. The repository pins the Pi SDK and the development tools in `bun.lock`. Keep dependencies minimal and avoid importing tools from a global Pi installation.

## Local checks

```sh
bun install --frozen-lockfile
bun run check
bun run check:boundaries
bun run lint
bun run format:check
bun run test:unit
bun run check:package
```

Use `bun run format` to apply Biome formatting and organize imports. Run a focused test with `bun test ./test/unit/manager.test.ts`. The unit suite does not require a running Core or personal Pi setup. `check:package` inspects the npm file list without publishing.

For runtime changes install [herdr-core](https://github.com/herdrdev/herdr-core) and check that `hc --version` works. Run `bun run test:integration`, or `bun test` for both suites. The runtime tests start temporary servers, use an offline test provider and stop only their own servers. Never point them at an existing session or a user's config. The fixture needs a writable short Unix socket path under `/var/tmp`.

## Code organization

Use TypeScript ESM, kebab-case file names and named exports. Use type-only imports and import values from their owning modules. Prefer explicit status branches over nested conditionals. Validate external data at its boundary. Never infer protocol state from display text.

Put user-specific workflows in personal profiles and prompt files. Names must not grant permissions or select a scheduling or review policy. Only the parent setup should opt in to a third-party integration. See [module boundaries](docs/architecture.md#module-boundaries).

Use `bun:test` in `test/unit/` for focused behavior and `test/integration/` for real process tests. Shared fixtures live in `test/fixtures/`.

## Before opening a pull request

- Describe the observed behavior, expected result and a minimal reproduction. Include a regression test with a deterministic barrier for races, not a timing guess.
- Test current-format recovery, including incomplete checkpoints and unconfirmed exits. Do not add migration paths for pre-release formats. Update [the architecture notes](docs/architecture.md) when changing persistence, branch visibility, execution or reporting.
- Keep the basic example usable with a parent model and built-in tools. Put optional third-party adaptations behind capability checks. Never depend on local dotfiles, private project paths, API keys or a provider account.
- Add English and Chinese labels together for translated controls. Use protocol values, not display strings, for decisions. Check narrow terminals and both keyboard and mouse behavior where relevant.
- State the checks you ran and any environment you could not test. Do not include real prompts, terminal captures, session IDs, or provider credentials in a reproduction.
