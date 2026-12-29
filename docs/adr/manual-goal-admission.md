# ADR: Recover a manual Goal resume after unavailable admission

- Status: Accepted
- Date: 2026-12-12

## Context

Resuming a paused Goal clears its checkpoint deadline. An idle run needs
an immediate Host turn. If Agent Host rejects admission while temporarily
unavailable, no turn or deadline remains to continue it. An unrelated
turn may claim that run without updating the Goal revision.

## Decision

Return the resumed run ID and revision alongside the existing continuation
flag. Desktop waits for manual admission, retries one unavailable start on
the unchanged idle run and reports persistent failure to the Goal bar.
Host Core checks both revisions and the absence of a claim or new deadline
before restoring Pause for any terminal non-busy admission failure. A refused
compensation is logged without replacing the admission error. If a verification read fails, Main does not retry
admission. It attempts the same guarded Pause only on the original Host
while the app is not quitting. Only Main supplies this condition.

## Consequences

A user can retry an unsuccessful resume. A busy session keeps its existing
turn. No persistent retry job, schema change or new renderer command is
needed. An older Host can still request one continuation but cannot authorize
a guarded retry or pause.
