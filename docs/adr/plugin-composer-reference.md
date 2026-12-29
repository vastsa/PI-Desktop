# ADR: Append references in the live composer

- Status: Proposed

## Context

A plugin cannot safely read and replace a remote draft. Concurrent edits could be lost and unrelated content exposed.

## Decision

Reserve an append-only async operation under existing renderer write and view permissions. Main authenticates the click and correlates a short-lived shell acknowledgement. The shell checks the active session and commits against live state synchronously, using the existing mark format.

## Consequences

Reject overflow rather than rewriting a fold. Plugins cannot submit the draft or read its other content through this operation. No persistence migration is required.
