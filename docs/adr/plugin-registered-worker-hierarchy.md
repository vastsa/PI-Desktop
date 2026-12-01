# ADR: Let a loaded plugin opt into the worker hierarchy

- Status: Accepted

## Context

A collaboration worker is a durable session, not an in-process Task. Showing the ledger hierarchy unconditionally would change navigation for people who do not use session collaboration. Giving a plugin control of sidebar rows would let it redefine session identity, accessibility and navigation.

## Decision

Use the data-free `contributes.sessionCollaborationSidebar: true` declaration. The host projects a registration only while the declaring plugin is loaded. It groups existing local sidebar rows in the plugin's activation scope using the bounded Host projection from [ADR 0240](0240-independent-session-discovery-and-navigable-projections.md). Nothing is sent to the plugin, and it gains no session read or mutation capability.

## Consequences

Disabling a plugin changes presentation only: workers remain durable and navigable as ordinary rows. The read-only IPC does not change `SessionSummary` or the six reviewed plugin operations. Incomplete creation links leave sessions flat rather than attributing them to the wrong parent.
