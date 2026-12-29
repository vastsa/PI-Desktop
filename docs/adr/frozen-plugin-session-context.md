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

Keep fixed guidance in a bounded trusted extension event. Save each plugin's
contribution as a distinct section in the chronological system journal, not
as a copy of the assembled prompt. The session, project, window, mode, plugin,
relative entry names and registration revisions identify a reusable section.
Process IDs and policy generations authorize live requests but are not stable
snapshot identities. A tool policy can change while the read key stays the
same. Invalidate the live binding in that case rather than making a write
permission change refresh the session's reference data.
The outgoing copy omits obsolete sections and replaces local scope digests
with stable section labels. Checkpoints drop these window-scoped sections.
Do not cache arbitrary `before_agent_start` transformations: their output can
depend on user text, current host policy or earlier extensions.

Use a separate, opt-in process hook under `agent.modelContext` for untrusted
reference data.
Main owns dispatch and eligibility. Host Core stores one versioned snapshot
and user ordinal per session and plugin in a reserved namespace of the existing
context cache. The runtime projects the snapshot onto an outgoing copy only.
An access key identifies a read policy, not the current memory contents.
Session ownership, project scope, grants and the context window constrain reuse.
Reading plugin data is asynchronous. A cache miss therefore issues a single-use
in-memory permit bound to the running turn, provider lease, revision and anchor.
This costs one pending entry per session and plugin, but prevents a delayed
callback from overwriting a newer result. The Host checks the durable window;
only the runtime sees the final model projection and can place its user ordinal.
Warming a captured request requires a live authorization check; opaque hooks
and dynamic context providers do not gain new warming privileges.
The [runtime contract](../spec/03-runtime/02-agent-runtime.md) separates
read-only warming checks from active-turn snapshot dispatch. Requiring a
running turn for both would break idle warming after a completed turn.

## Consequences

Ordinary edits do not move or regenerate memory in existing request prefixes.
Freshness within a window requires a tool lookup. Unlike fixed guidance, data
snapshots are local cached copies, not transcript entries or a second memory
store. History replacement, session deletion and uninstall follow cache
cleanup. Authorization loss blocks
reuse even before eviction. No schema migration or extra model call is needed.
Older hosts can still use the memory tool and the existing prompt hook.
Trusted plugin authors must keep changing content and secrets out of system
instructions. Changing one policy revision does not invalidate other plugins.
Freezing the final system string would also freeze tool and safety changes.
