# ADR 0189: Parent fatal error aborts leftover delegates

- Status: Superseded by [async-background-task-and-subagent-scheduling](async-background-task-and-subagent-scheduling.md)
- Date: 2026-09-08
- Related: ADR 0166, ADR 0089, D352, D328

## Context

Under the former within-turn delegation model (D328 / ADR 0166), a terminal
parent error left running delegates attached to `isRunning`, blocking Continue
with `AGENT_BUSY`.

## Decision

The original decision aborted leftover delegates on terminal parent errors and
on subsequent prompt epochs. It is superseded by
[Decoupled Cross-Turn Background Task and Subagent Scheduling](async-background-task-and-subagent-scheduling.md),
which decouples subagents into a process-level `SubagentScheduler` that survives
main turn completion, fatal parent errors, and turn-scoped aborts while keeping
the main session idle for user input.

## Consequences

See [async-background-task-and-subagent-scheduling](async-background-task-and-subagent-scheduling.md)
for the current cross-turn lifecycle and dual Stop semantics.
