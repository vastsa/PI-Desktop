# ADR frozen-plugin-session-context: Freeze scoped plugin data outside system instructions

## Status

Accepted.

## Context

Memory changes independently of a conversation. Rebuilding the system prompt
from current records changes the shared request prefix. A per-turn note also
moves on every new user message. Replaying either without rechecking access
can expose data after a scope change. The existing turn hook is intentionally
short-lived and cannot silently acquire durable storage semantics.

## Decision

Keep fixed guidance in a bounded trusted extension event. Add a separate,
opt-in process hook under `agent.modelContext` for untrusted reference data.
Main owns dispatch and eligibility. Host Core stores one versioned snapshot
and user ordinal per session and plugin in a reserved namespace of the existing
context cache. The runtime projects the snapshot onto an outgoing copy only.
An access key identifies a read policy, not the current memory contents.
Session ownership, project scope, grants and the context window constrain reuse.
Warming a captured request requires a live authorization check; opaque hooks
and dynamic context providers do not gain new warming privileges.

## Consequences

Ordinary edits do not move or regenerate memory in existing request prefixes.
Freshness within a window requires a tool lookup. Snapshots are local cached
copies, not transcript entries or a second memory store. History replacement,
session deletion and uninstall follow cache cleanup. Authorization loss blocks
reuse even before eviction. No schema migration or extra model call is needed.
Older hosts can still use the memory tool and the existing prompt hook.
