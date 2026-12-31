# Models & Routing

Herald resolves worker models through `src/plan.ts` against Pi's full authenticated model registry (`ctx.modelRegistry.getAvailable()`, independent of the UI quick-switch `settings.json` `enabledModels` subset) in strict order:

1. `preset`: looks up `config.modelPresets[preset]`, filters to models available in the full registry, and walks its `fallback` chain whenever a candidate model is currently cooling down in `QuotaCircuitBreaker` (`~/.pi/agent/herald/quota-cooldowns.json`).
2. `model`: explicit `"provider/model"`, bare model ID resolved across available providers (such as `"gpt-6.3-astra"`), or `"inherit"` to match the parent conversation.
3. `diversity: "cross-family"`: automatically selects the first available preset—or, when no cross-family preset is configured, an available reasoning model directly from the full model registry—from a vendor family distinct from the parent model (`anthropic`, `google`, `openai`, `xai`, `deepseek`).
4. Default: inherits the parent conversation's model and thinking level.

Herald calls Pi's `clampThinkingLevel` before launching the worker. For reasoning models, omitted levels from `off` through `high` are supported, `null` disables a level, and `xhigh` and `max` require explicit mappings. When no capability data is available, Herald passes the requested level to Pi.

`resume` without a new model or preset keeps the previous selection and preset label. An explicit new preset uses its own thinking level, not the old worker's level. The cross-provider resume restriction still applies.

## Reading model information

`herald_ctl inspect` and the monitor use the same model data. Structured receipts keep `model.provider`, `model.model` and `model.thinking` for compatibility. The nested fields distinguish three stages:

- `model.requested`: the original target and thinking level before fallback and capability checks.
- `model.selected`: the provider, model and thinking level passed to Pi.
- `model.observed`: the latest assistant message's provider, model and Pi `thinkingLevel`, when available. `providerThinkingLevel` is the native effort reported by the provider, if supplied.

The monitor shows the selected model until it receives an observation. It shows a separate plan line if the observed provider, model or thinking level differs, and a request line if routing changed the original target. Historical receipts are not rewritten.

## Automatic Quota Failover

Herald records a confirmed quota failure against the affected provider and model. It reads relative delays such as `Resets in 2h 30m` and ISO timestamps such as `Resets at 2026-12-31T23:30:00Z`. The default cooldown is 15 minutes. If every available candidate in a preset chain is cooling down, admission fails instead of launching the last candidate.

Herald retries at most once, only for a fresh worker that reports exactly zero started tool calls and has an eligible backup in its configured preset chain. Explicit model requests, resumed runs and workers with missing tool counts do not retry. If no backup is available, the original error is returned. Before a retry, Herald archives the failed attempt's runtime files in `attempt-1/` under the run directory and starts a new Pi session. The logical worker, workspace and active control paths stay the same.
