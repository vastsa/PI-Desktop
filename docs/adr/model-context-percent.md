# ADR: Keep context preferences separate from model ceilings

- Status: Accepted
- Date: 2026-12-25

## Context

Changing a model's configured limit to control compaction would discard its
original value and could turn a catalog-following model into a manual one.
A session-only override would not carry over to new conversations.

## Decision

Store an optional percentage on the existing provider model binding. Rust
owns a narrow write rather than accepting a stale provider snapshot from a
drag. Main supplies trusted metadata when a binding must be materialized.
Launch resolution applies the percentage after resolving the ceiling. The UI
and runtime share budget arithmetic; running sessions reuse the existing
model switch boundary rather than interrupting a request.

## Consequences

This adds a preference RPC but no new database column or session format.
Absent values preserve the old behavior. Older clients can ignore the field
and may drop the preference on a full model rewrite, but the original limit
and its source remain usable. Independent input limits can still make the
actual compaction line lower than the displayed window.
