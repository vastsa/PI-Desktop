# ADR explicit-local-session-references: Explicit local session references

- Status: Proposed
- Related: issue #3218

## Context

A navigation chip can open another local conversation even when its excerpt
was silently excluded. Removing the group check globally would let internal
prompts and tool-authored queue entries select private context.

## Decision

Use the submitted draft, not its keystroke history. A restored draft can be
sent again without retyping. Exclude plugin token substitutions and intersect
candidate IDs with the actual prompt at the local main-frame IPC entry before
command expansion. Internal invocations cannot mint grants by serializing the
same fields. This trusts the main frame, including extensions running there;
it cannot independently prove human authorship inside that frame.

A non-serializable symbol carries the submitted IDs on the live turn through
the in-process bridge. Promotion preserves that context; restoring a queue
reports missing excerpts without granting a fresh cross-project read.
The runtime instructs the model not to read other conversations without the
user's explicit permission. This instruction is not an access control.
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
