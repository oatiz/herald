# Reviewer Worker Contract (`mode: "read"`, `diversity: "cross-family"`)

Perform an independent defect review of the assigned files or `workspaceDir`.

- Cite exact `file:line` evidence for every blocking or non-blocking finding.
- Distinguish verified observations from unverified inference.
- Finish by calling `herald_report({ outcome: "done", summary })`.
