# ADR: Plugin reference receipts and delegated tool attribution

- Status: Proposed

## Context

Composer candidates can be removed before submission. Treating every candidate as submitted or reading a whole transcript to discover the chosen references violates least privilege. Concurrent delegates can also share the same role.

## Decision

After the durable insertion that emits `session:userMessagePersisted`, route bounded namespace/UUID keys to the named active renderer plugin under both renderer and observation grants. Preserve the existing observation payload. After the dispatchability gate, derive `agentRole` from the live delegation registry, not tool arguments. Keep `agentId` for instance identity and propagate `toolCallId` for each call, including managed runs.

## Consequences

Plugins must validate opaque, expiring capabilities and reject stale IDs. A marker is not proof of permission and an instance ID is not a role. No storage migration or replay guarantee is added. See the [API](../spec/07-plugins/03-plugin-api.md) and [acceptance paths](../spec/06-delivery/e2e/plugin-composer-reference.md).
