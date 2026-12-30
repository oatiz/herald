# Starter Worker Contract & Preamble Templates

Herald ships zero bundled agents and runs every task directly on orthogonal primitives (`mode: "read" | "exec" | "write"`, `isolation: "shared" | "clone"`, `seats`, `preset`, `diversity`, `checks`, and `preamble`).

You can mount any Markdown file below as a branch-wide worker contract via `/herald contract <path>` (or `herald_ctl({ action: "contract", contractFile })` once active) or pass its body per task in `preamble`:

| Template | Recommended Mode | Recommended Diversity | Purpose |
| --- | --- | --- | --- |
| `coder.md` | `write` | `inherit` | Scoped implementation and verified code changes |
| `reviewer.md` | `read` | `cross-family` | Independent static defect review |
| `verifier.md` | `exec` | `cross-family` | Adversarial reproduction and runtime verification in a disposable clone |
| `explorer.md` | `read` | `inherit` | Fast codebase scouting and evidence gathering |
