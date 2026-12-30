# Models & Routing

Herald resolves worker models through `src/plan.ts` against Pi's full authenticated model registry (`ctx.modelRegistry.getAvailable()`, independent of the UI quick-switch `settings.json` `enabledModels` subset) in strict order:

1. `preset`: looks up `config.modelPresets[preset]`, filters to models available in the full registry, and walks its `fallback` chain whenever a candidate model is currently cooling down in `QuotaCircuitBreaker` (`~/.pi/agent/herald/quota-cooldowns.json`).
2. `model`: explicit `"provider/model"`, bare model ID resolved across available providers (such as `"gpt-6.3-astra"`), or `"inherit"` to match the parent conversation.
3. `diversity: "cross-family"`: automatically selects the first available preset—or, when no cross-family preset is configured, an available reasoning model directly from the full model registry—from a vendor family distinct from the parent model (`anthropic`, `google`, `openai`, `xai`, `deepseek`).
4. Default: inherits the parent conversation's model and thinking level.

Requested thinking levels are automatically clamped against the target model's `reasoning` capability and `thinkingLevelMap`.

## Automatic Quota Failover

When a fresh worker (`!resume`, zero tool calls started) fails immediately due to a rate-limit or quota error (`429`, `resource_exhausted`, `quota exceeded`), Herald parses the reset window (defaulting to 15 minutes), records the cooldown in `quota-cooldowns.json`, and retries once automatically on the next fallback preset.
