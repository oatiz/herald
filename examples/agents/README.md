# Starter Agent Templates

Herald ships with zero bundled agents and does not auto-load this directory. Every task can run directly using orthogonal primitives (`authority`, `tier`, `diversity`, `review`, `space`, `outputs`, `checks`, and `topology`).

If you prefer reusable named agents, copy any template below into your user directory (`~/.pi/agent/herald/agents/`) or a trusted project directory (`.pi/herald/agents/`), edit it to match your workflow and installed Pi extensions, and run `/herald agents reload`.

| Template | Authority | Tier | Diversity | Notes |
| --- | --- | --- | --- | --- |
| `coder.md` | `write` | `deep` | `inherit` | Inherits host tools (minus nested delegation); suitable for implementation and debugging |
| `reviewer.md` | `read` | `deep` | `cross-family` | Static read-only defect review with structured verdicts (`allowResume: false`) |
| `verifier.md` | `verify` | `deep` | `cross-family` | Adversarial reproduction and tests in a disposable checkout (`allowResume: false`) |
| `explorer.md` | `read` | `fast` | `inherit` | Fast read-only codebase exploration using Pi core read tools |
