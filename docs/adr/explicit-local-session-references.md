# ADR explicit-local-session-references: Explicit local session references

- Status: Proposed
- Related: issue #3218

## Context

A navigation chip can open another local conversation even when its excerpt
was silently excluded. Removing the group check globally would let internal
prompts and tool-authored queue entries select private context.

## Decision

The trusted Composer observes native paste and contiguous input, not plugin
or history text. It intersects those IDs with the submitted draft excluding
plugin substitutions. Main independently intersects the evidence with the
actual text only at the local main-frame IPC entry, before command expansion.
Internal calls cannot mint grants by serializing the same fields. This trusts
the desktop renderer, not plugins or other frames; it is not an isolation
boundary against a compromised main window.

A non-serializable symbol carries the approved IDs through the
in-process bridge. Queued permission belongs to the admitted turn in a weak
map, not its text, transcript ID, principal, or serialized queue record.
Promotion preserves the original admission; restoring a queue does not.
The desktop principal alone is insufficient because internal producers use it.

At dispatch both roots must resolve to local Host groups. Same-group behavior
is unchanged. Only a matching explicit target may cross groups. The existing
bounded excerpt is a snapshot, not a capability to search, recurse into links,
read files, mutate a source, or refresh its history in a later turn.

## Consequences

The receiving conversation and its model can see and retain that excerpt.
An unavailable explicit target is reported in the model input without changing
the visible message. After restart the user must submit the reference again
if its queued turn had not yet captured the excerpt. No schema migration or
plugin API expansion is required.
