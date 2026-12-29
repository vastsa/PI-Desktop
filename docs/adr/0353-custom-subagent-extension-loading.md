# ADR 0353: Independent extension loading for custom subagents

- Status: Proposed
- Related: ADR 0062, ADR 0246, ADR 0270

## Context

Inheriting a session catalog can declare hundreds of tool schemas to a worker
that needs only one server. Changing inheritance globally would also change
existing workers and would not let users select a subset of skills.

## Decision

Add optional per-category overrides to user-authored definitions. Keep the
legacy path for unconfigured definitions and shipped workers. Once configured,
start from an empty grant: intersect selected native tools with actual native
registrations, then add only eligible sources. Inheritance with no explicit
native names means the seven editor tools, not every parent control. Omitted
categories follow the legacy editor defaults within the public catalog.
Use source IDs supplied by the session, not tool-name prefixes. The main process forwards
the plugin owner alongside a registration, just as it forwards an MCP server ID.
Keep deferred discovery and activation local to the delegate rather than giving
it the parent's ToolSearch instance. Existing authorization remains mandatory.

Store a fixed selection as included IDs and a selection that admits future
sources as excluded IDs. A single allowlist cannot distinguish a deliberate
omission from a source added later. Reject conflicting lists rather than
guessing which one should grant access. Clearing the map restores legacy
behavior; omitting it on update preserves the saved policy.

Do not reuse system rows from a configured worker's transcript. Rebuild one
baseline at launch and after compaction from the effective prompt and active
tools. Keep task history, successful eligible activation records, and workspace
rules, not the parent's memory or extension instructions. A role, scope, or
source mismatch must not silently transfer the old conversation.

A role can also own a local skill package. Publishing it to the session and
filtering it later would expose the name to the parent and to other workers
that include future skills. Instead, preview native selections in Host Core
and bind them only on a successful role save. Use opaque IDs, not paths or
names, to distinguish an imported guide from a public one. Keep the package
outside shared skill discovery and supply metadata only to its owner.
Electron verifies the active delegation and Host checks current ownership
and selection for each load. No new sidecar-to-Host RPC is exposed.

## Consequences

The editor can work with paginated metadata without starting tools. Explicit
selection can narrow a category without changing the parent's settings. Full
loading trades prompt size for immediate availability. Old clients that ignore
new policy fields cannot enforce those restrictions; do not rely on the new
selection to restrict legacy clients running an inherited catalog.
