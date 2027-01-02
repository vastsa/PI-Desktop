# ADR: Request boundaries across automatic turns

- Status: Accepted
- Date: 2026-12-23
- Related: [Cross-turn scheduling](async-background-task-and-subagent-scheduling.md), #2612, #3096, #3098, #3101

## Context

The scheduler deliberately lets a parent finish while a delegate or a finite
shell command is working. A terminal turn is therefore not sufficient evidence
of a completed user request. Queue priority based only on session occupancy
also makes a continuation wait behind the input that is waiting for its answer.

## Decision

Keep physical turns for permission, plugin, persistence and billing boundaries.
Main joins trusted continuation capabilities to their source turn, retaining
the initial turn as a stable request key. Host and sidecar supply the pending
work snapshot. Main holds ordinary queue admission and success notification
across the handoff, without representing idle workers as an occupied model.
An explicit promotion remains a separate decision. The renderer uses source
metadata only to project history, never to authorize a continuation.

Use that same boundary for Goal rounds. Main binds the root to its claimed
Goal run and reports an intermediate `handoff` to Host settlement, rather
than charging a round and refunding it after delivery. An intermediate charge
could exhaust the last round and prevent the very continuation needed to
finish it. Token accounting and hard token limits remain per physical turn.

## Alternatives

A session-wide spinner alone cannot identify a waiting request after a second
question. Keeping a physical turn running would block the very admission needed
to deliver its results. Rewriting replies into one stored turn would invalidate
existing receipts, usage and permission scopes.

## Consequences

Additive tool-result
metadata survives bounded display reads; old unlinked rows remain independent.
No database migration is required. Only an explicitly rejected admission can
move a saved TaskReport to a retry, without adding a second tool result. Live
ownership is process-local: cold history restores grouping, not authority to
restart a worker or replay a notification.
