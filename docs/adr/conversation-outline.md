# ADR conversation-outline: Navigate a session by request and reply

- Status: Accepted
- Date: 2026-12-27
- Amends: [ADR 0130](0130-bounded-mounted-transcript-window.md), sections 6 and 6a
- Related: [Transcript reading ownership](transcript-reading-ownership.md), [Request boundaries](request-lifecycle-across-automatic-turns.md)

## Context

An outline derived from mounted rows cannot address messages outside the
current page. A single earlier-history control still requires sequential reads.
Loading all bodies instead would defeat bounded transcript rendering.

## Decision

Use a read-only outline independent of the reading range. Host Core reads
indexed candidate IDs and turn ownership, then projects canonical records to
bounded previews and compact continuation links. Native Pi projects its current
branch. Remote hosts expose optional navigation on viewer-authorized history
reads. No new persistent index or migration is required.

The retained pane overlays its live tail on this projection and pairs requests
with their latest substantive replies using existing turn and continuation
identities. It does not create turns or change automatic task delivery. A dash
identifies a message, not a row number. An unmounted target uses the shared
reading view and a bounded read around its ID, never a loop over body pages.

## Consequences

The first index read costs work proportional to the candidate records and
the pane retains small previews. The rail only mounts its visible slice plus
overscan. Reading, streaming, and returning to latest keep their existing data
owners. Older remote hosts without the optional response retain ordinary
history paging and navigation within displayed history.
