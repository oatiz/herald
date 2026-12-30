# Configuration

Herald starts with zero personal configuration. Optional settings live at `~/.pi/agent/herald/config.json` (or `<PI_CODING_AGENT_DIR>/herald/config.json`). See [profiles.example.json](../profiles.example.json).

```json
{
  "maxConcurrent": 5,
  "worktree": {
    "symlinkDirs": ["node_modules", ".venv"],
    "ttlHours": 72
  },
  "modelPresets": {
    "primary": {
      "model": "provider/flagship-model",
      "thinking": "high",
      "fallback": ["primary-backup"]
    },
    "primary-backup": {
      "model": "backup-provider/flagship-model",
      "thinking": "high"
    }
  }
}
```

## Supported Settings

- `maxConcurrent`: maximum concurrent active workers across foreground and background batches (`1` to `16`, default `5`).
- `allowCrossProviderResume`: allow `resume` to switch model providers (default `false`).
- `sharedPromptFile`: optional relative path to child worker shared Markdown instructions.
- `modelPresets`: named `{ model, thinking?, fallback? }` presets.
- `worktree`:
  - `symlinkDirs`: ignored dependency directory basenames or repo-relative paths symlinked into `clone` sandboxes (defaults to `["node_modules", ".venv"]`, automatically discovered across monorepo subpackages).
  - `copyFiles`: ignored local configuration files copied by value into `clone` sandboxes (defaults to `.env*`, `.dev.vars`, `mise.local.toml`, plus any patterns in `.worktreeinclude`).
  - `setup` / `setupTimeoutSec`: optional setup command executed after creating a `clone` sandbox.
  - `maxAutoRepos`: maximum child repositories mounted automatically inside an umbrella directory (default `16`).
  - `maxNewFileMiB`: maximum untracked new file size snapshotted by `jj` (default `16` MiB).
  - `ttlHours`: automatic garbage-collection TTL for unapplied inactive clone sandboxes (default `72` hours).

## Trusted Roots

Writable (`mode: "write"`) and executable (`mode: "exec"`) tasks accept directories inside the active trusted project, directories marked `true` in `~/.pi/agent/trust.json`, and system temporary directories (`os.tmpdir()`).
