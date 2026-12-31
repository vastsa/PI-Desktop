# ADR: Remove Answer Versions and Confirm Destructive Resends

- Status: Accepted
- Date: 2026-12-21
- Supersedes: ADR 0060, ADR 0216
- Related: D109, D137, D199, D274, D307, D390

## Context

Regenerate kept every discarded answer tail as an archived answer version:
`sessions/<id>.revisions.jsonl`, SQLite `message_revisions`, five session RPCs
`session.saveRevision`, `session.saveActiveRevision`, `session.listRevisions`
and `session.activateRevision`, renderer pager controls, and revision metadata
on user messages. The feature was rarely used, made snapshots and persistence
complex, and kept two extra storage shapes alive. Users expect Regenerate and
edit-resend to replace the current answer, not to become an implicit archive
browser.

## Decision

Answer versions are removed. Regenerate, retry, edit-resend, and truncate are
in-place rewrites: the discarded answer, following messages, and their session
artifacts are removed and are not archived or restorable. `session.truncateFrom`
returns counts and the aborted turn id only.

- Remove `message_revisions` from the fresh schema and stop creating or reading
  `.revisions.jsonl`. Existing profiles keep the legacy table and files inert
  with no destructive migration or schema version bump; deleting a session
  still removes its legacy revision file and cascaded rows along with its
  other files.
- Remove revision metadata fields from messages, revision IPC/preload/MCP/plugin
  surfaces, renderer pager/menu controls, and the related locale keys.
- Before any renderer-triggered action that rewrites the tail (assistant
  Regenerate, edit-resend, error-banner retry), show a confirmation dialog that
  names the current answer, following messages, and their file copies (session
  artifacts) as permanently removed, and states that workspace files
  are not reverted. Cancel leaves the transcript untouched.

Fork/branch behavior is unchanged.

## Consequences

- One transcript truth: regenerate and edit simply rewrite history.
- Older profiles retain a small inert `message_revisions` table and revision
  files; new profiles do not create them.
- Users get an explicit, irreversible-action confirm step before a destructive
  resend instead of a hidden version archive.

## Alternatives considered

- Keep the archive but hide the pager: rejected; the extra tables, files, RPC
  surface, and persistence races would remain without user value.
- Drop legacy tables/files on open: rejected; destructive user-data migration
  is unnecessary because the old shapes are already inert.
