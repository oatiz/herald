# Models

`src/model-router.ts` routes models across zero-config capability tiers, cross-family diversity policies, `modelPresets` fallback chains, and a cross-process `QuotaCircuitBreaker`.

Agent pickers and model routing use all authenticated models in Pi's registry. `enabledModels` and `--models` control quick switching in Main only and do not restrict which models Herald workers can run.

## Resolution order

For a fresh task, Herald resolves the primary model in this order:

1. Explicit task `preset`, or explicit `model`/`provider` (and optional `thinking`), including `model: "inherit"`.
2. Agent definition `preset`, or agent `model` (and optional `thinking`) from `project > user > bundled` catalog files.
3. Named preset matching the agent or task `tier` (`deep`, `balanced`, or `fast`) when `diversity` is `"inherit"` and `modelPresets` defines that tier name.
4. Zero-config `tier` and `diversity` synthesis across authenticated catalog models and presets, falling back to the parent model.

Do not combine `preset` with manual `model`, `provider`, or `thinking` fields in the same agent file or preset patch. A task can override an agent's preset with its own `preset`, `model`, or `thinking`.

## Capability tiers (`tier`)

Set `tier` on an agent or task to express model strength without hardcoding provider IDs:

- `deep`: High-capability reasoning and flagship models. Default thinking level is `high`. Used by bundled `coder`, `reviewer`, `verifier`, and `operator`.
- `balanced`: Mid-tier general models. Default thinking level is `medium`. Used by bundled `researcher`.
- `fast`: Low-latency models (matching names such as `flash`, `haiku`, `mini`, `nano`, `lite`, `fast`, `small`, `instant`, or `turbo`). Default thinking level is `low`. Used by bundled `coder-fast` and `scout`.

When routing from a catalog without an explicit preset, `scoreModelForTier` ranks healthy, authenticated physical models by tier fit, reasoning capability, cost, and context window, then clamps the requested thinking level to the model's supported thinking levels. Explicit `thinking` overrides on an unrouted request that a model does not support are rejected rather than silently lowered.

## Cross-family diversity (`diversity`) and `classifyModelFamily`

Set `diversity: "cross-family"` on an agent (such as bundled `reviewer`, `verifier`, and `operator`) or task to choose a model from a different vendor family than the parent session.

`classifyModelFamily` strips provider prefixes and vendor namespaces before normalizing model IDs to canonical families:

- `gemini`, `claude`, `gpt` (including `chatgpt`, `codex`, and `o1` through `o9`), `qwen` (including `qwq`), `deepseek`, `grok`, `llama`, `mistral` (including `mixtral` and `codestral`), `kimi` (including `moonshot`), `glm`, or the leading name token for other families.

Because family classification is provider-independent, two providers serving the same model family (for example `antigravity/gemini-4-neon` and `google-ai-ultra/gemini-4-neon`) map to the same canonical family (`gemini`) and are not treated as cross-family alternatives.

### Multi-seat panels (`routePanelModels`)

When a task uses `topology: { kind: "panel", seats }` (2 to 6 seats), `routePanelModels` assigns healthy, authenticated models to maximize distinct canonical families across seats. If cooldowns or a single-family catalog force a seat onto a duplicate family, Herald still completes the routing and marks `diversityDegraded: true` in `RunReceiptV2.model`.

## `modelPresets` and `fallback` chains

Define `modelPresets` in `~/.pi/agent/herald/config.json` to bind short names to exact `provider/model` IDs, thinking levels, and optional `fallback` chains:

```json
{
  "modelPresets": {
    "primary": {
      "model": "provider/flagship-model",
      "thinking": "high",
      "fallback": "primary-backup"
    },
    "primary-backup": {
      "model": "backup-provider/flagship-model",
      "thinking": "high"
    },
    "review": {
      "model": "other-provider/review-model",
      "thinking": "high",
      "fallback": ["primary", "backup-provider/review-model"]
    }
  }
}
```

Preset rules:

- `fallback` accepts a single string or an array of 1 to 6 unique entries. Each entry can name another preset alias or an exact `provider/model` ID.
- When a primary model is cooling down, `expandPresetFallbackChain` walks the fallback graph breadth-first (skipping cycles and duplicates) and selects the first healthy, authenticated physical model.
- When `diversity: "cross-family"` is active, fallback selection prefers a healthy cross-family candidate before falling back to a same-family candidate (which sets `diversityDegraded: true`).
- `scripts/migrate-config-v2.ts` automatically wires matching `ultra-<name>` presets into `modelPresets[name].fallback` when `fallback` is unset.

Pass presets by bare name in tools (`preset: "primary"`), in agent `.yml`/`.md` files, or in `/herald race primary,review <task>`. In the TUI model picker, presets appear with a `@` prefix (`@primary`).

## `QuotaCircuitBreaker`

`QuotaCircuitBreaker` tracks rate-limit and quota failures across every Pi session and detached coordinator on the machine.

### Cross-process persistence

- Cooldowns are stored atomically in `~/.pi/agent/herald/quota-cooldowns.json` via temp-file write and rename, with `stat` caching so concurrent processes see updates immediately without reparsing unchanged files.
- `parseQuotaResetMs` extracts reset durations from provider messages (such as `Resets in 9h31m51s` or `try again in 45m`). When no duration is present, Herald applies `DEFAULT_QUOTA_COOLDOWN_MS` (15 minutes), capped at 7 days.

### One-shot zero-tool retry

When a worker exits with a quota failure, `canAutoRetryOnQuota` permits at most 1 automatic fallback retry only when all four conditions hold:

1. `isFresh === true` (not a `resume` or `fork`).
2. `exitConfirmed === true` (the failed child process has exited cleanly).
3. `startedToolCalls === 0` (the worker started zero tool calls, so no side effects occurred).
4. `retryCount === 0` (no retry has been attempted yet for this task).

If any tool call started, or if the task is a `resume` or `fork`, Herald never retries automatically.

### Cross-provider `resume` and `fork` protection

By default (`allowCrossProviderResume: false`), `resume` and `fork` lock the child session to its original provider and reject virtual models (`api: "pi-virtual"`).

- If the locked model is cooling down during `resume` or `fork`, Herald only selects a healthy, non-virtual fallback on the same provider.
- If no same-provider non-virtual fallback is healthy, Herald returns an explicit error instructing you to start a fresh task or set `"allowCrossProviderResume": true` in `config.json`.

## Per-agent preferences and virtual models

In the `Alt+H` panel, select any agent and press `t` to inspect its launch model, observed model, and future resume preferences. Press `Enter` to set a branch-scoped model preference for future resumes of that `AgentId`, or `R` to reset it. Resumes check explicit task arguments first, then the branch per-agent preference, then the agent's initial model.

Virtual models supplied by Pi extensions can run fresh tasks when available in both parent and child Pi processes. Protected `resume`, `fork`, fallback chains, and cross-family panels require authenticated physical models unless `allowCrossProviderResume: true` is explicitly configured for `resume`/`fork`.
