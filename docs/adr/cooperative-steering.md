# ADR: Steering invalidates pending work, not running tools

- Status: Accepted
- Date: 2026-12-24
- Supersedes: [local tool interruption](steering-local-tool-interruption.md)
- Issues: #3153, #3154

## Context

A correction during a test run does not request process termination. Waiting
for every proposed call instead could let an obsolete write start after the
correction. A tool-start event alone does not distinguish these cases.

## Decision

The runtime skips unstarted calls in the old decision and waits for started
operations. For Host tools a per-invocation UUID allows invalidation to race
the dispatch claim under the Host lock, including after approval. Invalidation
cannot signal a running process. A skipped call still has one paired protocol
result. Only Stop uses the existing cancellation path. Steering never triggers
an early background handoff; existing timers and delegate ownership remain.

Acceptance, transcript persistence, inclusion in a model request and the reply
are separate observations. Direct input and promoted rows share the same
runtime queue. A receipt can reconcile an optimistic id but cannot prove the
provider received the message.

## Consequences

An uncertain operation can still require Stop. Older Hosts that do not support
invalidation continue settling their calls; no abort fallback, stored schema
change or replay migration is needed. Legacy activity remains readable.
