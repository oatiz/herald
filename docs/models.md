# Models

Herald rejects an explicit `thinking` level that the selected model does not support, even for tasks without a profile. Choose a supported level instead. Herald does not silently lower the requested level.

Agent pickers use all available models in Pi's registry. `enabledModels` and `--models` control quick switching in Main, not which models agents can use. This applies to roles, presets, branch defaults, new tasks and resumes. Herald leaves Main's list unchanged. Exact model IDs, authentication, thinking levels and cross-provider resume safeguards still apply.

For fresh tasks, explicit arguments take precedence over the branch profile default, then the loaded global profile and Main. The launch records `branch` for values from the branch default. Resumes keep their own baseline and per-agent preferences.

## Per-agent model preferences

In the manager or compact list, select an agent and press `t` to inspect its launch request, selected model, last response and future resume settings. In the future-resumes scope, use Enter to choose a model and thinking level, or uppercase R to reset a saved preference. In chat, t remains ordinary draft text.

```text
/herald model api
/herald model api --thinking high
/herald model api --model provider/model-id --thinking medium
/herald model api --reset
```

An agent preference applies to later resumes on the current Pi branch, not a running or queued job. It belongs to the agent ID, not the name or profile. It survives reload and follows the parent session tree. A resume uses explicit task arguments first, then the branch preference, then the agent's initial selection. Reset restores the initial selection. None of these operations edits global settings.

### Model presets

Explicit model IDs are exact even without a profile. A typo can produce up to three nearby IDs from the same provider's available models. Herald does not select a suggestion, switch providers or retry. Correct the ID before submitting again.

A preset names one exact model and thinking level. It grants no tools and carries no role prompt. Replace the example IDs with ones from your Pi catalog. The preset names below are examples, not defaults.

```json
{
  "modelPresets": {
    "quick": { "model": "provider/model-a", "thinking": "off" },
    "deep": { "model": "provider/model-b", "thinking": "high" }
  },
  "profiles": {
    "coder": { "description": "Implement changes.", "preset": "quick" }
  }
}
```

Choose `@deep` in the model picker, or pass the bare name to a tool or command:

```js
herald({tasks: [{name: "api", profile: "coder", preset: "deep", task: "Check concurrency."}]})
herald({tasks: [{resume: "api", preset: "quick", task: "Summarize the result."}]})
```

```text
/herald model api --preset quick
```

Use `preset` instead of manual model fields in the same profile, task or change. An explicit task can override a profile's preset, including just its thinking level. Unknown names and unsupported levels fail rather than silently falling back. The initial choice and branch preferences store the resolved pair, not a live reference to the preset.

### Virtual models supplied by Pi

Herald can select a virtual model that is available in both Pi processes. The extension that supplies it chooses the physical destination. Even when the provider name matches, a protected resume or an agent preference cannot use a virtual model without `allowCrossProviderResume: true`. Consultations require physical models.
