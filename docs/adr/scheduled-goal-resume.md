# ADR: Validate a scheduled Goal resumption in Host Core

- Status: Accepted
- Date: 2026-12-12

## Context

A checkpoint pauses its mode run while the Session goal stays active. If the
user pauses the goal after Desktop polls it, the run is already paused and
its revision stays unchanged. A run revision alone cannot authorize a timer.

## Decision

Desktop passes the revision, deadline and last run ID from the poll to
`goals.resumeDue`. Host Core checks the active goal and its due time under
the same state lock used to resume the carrying run. A stale poll produces
no continuation. The usual turn claim still controls admission.

Use the same snapshot for the scheduler's deadline and status writes.
Checkpoints can replace a deadline without changing the goal revision.

## Consequences

Manual controls keep their existing semantics. The scheduler requires the
matching Host and never falls back to unguarded run control. If dispatch fails,
a retry can use the resumed run while it has no active turn.
No schema change is needed.
