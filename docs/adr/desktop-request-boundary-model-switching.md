# ADR: Desktop model selection at request boundaries

- Status: Accepted
- Date: 2026-12-01
- Amends: [ADR 0073](0073-next-turn-composer-configuration-and-stopped-throughput.md), model catalog §4

## Context

Deferring model selection until an entire task finishes prevents users from
changing the model used after a long tool round. Mutating a streaming request
or restarting the task would risk retry identity, tool duplication and history
loss. Generic session configuration also owns mode and permission snapshots,
which must retain their idle and approved-execution admission gates.

## Decision

Use a narrow model-only Host mutation serialized with Desktop prompt and
approved-plan startup. Persist the preference first, then stage a transient
turn/version selection on the current Desktop sidecar. Pi's `prepareRequest`
freezes the complete binding for one logical request, including recovery retries;
the latest accepted selection applies only at the next normal request. Emit
applied at adapter dispatch and keep durable preference distinct from runtime
delivery. Validate ACK/status tuples and current connection ownership.

Run asynchronous inline compaction before Pi delivers steering. Preview the
upcoming binding and retain the summary's auth, model and usage identity through
checkpoint persistence. Pi's synchronous main-request hook then consumes the
latest selection and checks the final context with declarations, delivered
steering and reminders. A late binding that cannot fit fails locally. Pi can pick
up steering accepted during preparation when it has no already selected batch.
Already-running children keep their bindings, and superseded warming is invalidated.

## Consequences

No turn restart, stream cancellation, tool replay, extra completion request,
storage migration or durable switch queue is introduced. Pending approval,
queued/claimed execution, generic policy configuration and permission ceilings
remain gated. This capability belongs only to Desktop-owned runtimes; native Pi,
remote Host-owned and headless engines retain their existing capabilities.
Unknown delivery is observable and reconciled without replay. Runtime restart
uses the saved preference and discards transient state. The turn row keeps the
model it was admitted with, so `usage.listTurns` reports that model for the
whole turn; per-request usage keeps each request's own provider for cost.

## Alternatives

Waiting for the next user turn preserves safety but fails the active-task use
case. Restarting or mutating an in-flight request breaks request/tool identity.
A durable distributed switch queue adds recovery complexity without improving
the saved-preference contract. The additive scoped path can be rolled back as a
whole without data migration; saved model fields remain ordinary session data.
