# ADR: Per-delegation thinking override on Task

- Status: Accepted
- Date: 2026-12-09
- Related: ADR 0194, ADR 0202, ADR 0144

## Context

`Task` can override a delegate's model for one run, but its thinking level is
only selected by the resolved model pin, the subagent definition, or the parent
session. A parent cannot raise or lower reasoning for one bounded delegation,
and `model` alone cannot express that intent. ADR 0202 already reports the
effective delegate level, so the runtime has a single observable source of
truth for this value.

## Decision

`Task` accepts an optional `thinkingLevel` using the subagent selector values:
canonical levels plus `omit`. The override wins over the selected model pin,
the definition, and the parent session, then passes through the same capability
clamping as every other subagent thinking selection. `omit` remains an explicit
no-override choice and stays in force when a delegate moves to a fallback
model. A resume cannot change the thinking level because it cannot change the
original role, model selection, or permissions.

The effective level continues to appear in the immediate `Task` result and in
`TaskWait` / `TaskList` / `TaskStop` snapshots (ADR 0202). Invalid values and a
resume override return tool errors instead of silently falling back.

## Consequences

- A parent can choose reasoning depth per delegation without editing a
  definition or changing the session.
- Existing definitions and sessions keep their inheritance behavior when the
  parameter is absent.
- Fallback pins cannot silently undo an explicit per-run thinking choice.
