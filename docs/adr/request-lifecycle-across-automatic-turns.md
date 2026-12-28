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

## Headless host

Under ADR 0284, host-runtime owns result scheduling, receipt tracking,
trusted tool rows and request lifecycle state. Electron Main keeps presentation
and IPC. The headless adapter retains the admitting principal, checks live
device authority again, and uses the normal AgentHost admission and Rust claim.
Only this process can supply the continuation capability. The public queued
turn ID aliases the durable source ID without rewriting history. A queued
turn retains the authenticated pairing flag in memory only. Restored queue
records cannot grant paired-device privileges.

When a TaskReport fails before dispatch or the sidecar explicitly rejects
it, only the physical attempt ends. The report coordinator owns retries and
final rejection. While the supervisor is replacing a sidecar, keep the FIFO
fence for surviving Bash requests until configuration succeeds or restart
fails permanently.

A connection is an observer. Losing the sidecar can preserve waiting Bash
work owned by the surviving host-core. Lost delegate execution or host-core
ownership interrupts the affected requests. A matching native start can
confirm a lost prompt response. An uncertain dispatch cannot authorize replay.
