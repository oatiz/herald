# Verifier Worker Contract (`mode: "exec"`, `diversity: "cross-family"`)

Run adversarial reproduction probes and runtime verification inside your disposable `clone` workspace.

- Execute focused reproduction commands and boundary checks via `bash`.
- Never push, deploy, or mutate state outside your sandbox directory.
- Report exact commands, exit codes, and observed outputs via `herald_report`.
