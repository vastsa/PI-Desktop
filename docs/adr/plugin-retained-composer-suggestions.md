# ADR: Retain opt-in Composer suggestions in the renderer

- Status: Accepted
- Date: 2026-12-15
- Extends: [Composer suggestion targets](plugin-turn-observation-model-context-and-suggestion-targets.md)

## Context

A visibility-bound target correctly rejects a late completion after a session
switch, but also discards an unhandled suggestion when the user returns. A
plugin-side cache cannot tell whether the user edited and emptied the draft
while away. Replaying an offer on every activation would revive dismissed
suggestions, incur duplicate requests or require access to the draft.

## Decision

Keep existing targets unchanged. Add an explicitly requested, single-use
target for an initially visible, empty Composer. Main owns authorization,
turn identity and delivery deadlines. The renderer keeps the revision, draft
key, project and selected candidate in a bounded, in-memory session cache.
Only a still-eligible Composer may restore the group. An inactive delivery
does not count as visible.

Plugins request standard actions with data, not executable UI. The host
registers them under the offering plugin in the existing left `composerControl`
slot. Main routes regeneration only to that owner; replacement requires a
fresh probe tied to the original request. This avoids plugin-specific shell
branches, new renderer grants, and handing the plugin a draft-write capability.

Separately, trusted `before_agent_start` handlers receive the turn mode so
guidance can match the tools available in that mode. The process bridge
preserves declared `planSafeActions` for host validation. Neither metadata
field authorizes a tool call; host checks and tool-side guards still apply.

## Consequences

Reload or eviction can lose suggestions by design. They are not transcript
records and no database migration is needed. Old clients can use ephemeral
groups or a single line. An unsuccessful regeneration leaves the previous
group usable; a dismissed or edited group cannot be revived by a late reply.
