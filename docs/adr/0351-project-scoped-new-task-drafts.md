# ADR 0351: New Task drafts stay in their project

- Status: Accepted
- Date: 2026-12-20
- Related: ADR 0113, ADR 0154, E2E-011d,
  E2E-SESSION-restore-project-drafts, Pie Code issue #79

## Context

ADR 0113 resolves New Task per group. A newer background update can make an
unsent draft in that group hard to find again. Pie Code issue #79 requires
users to resume separate drafts in two projects, including their attachments.

## Decision

Keep each local New Task session bound to its project or Temporary. New Task
prefers the selected eligible empty session, then the destination's most
recent eligible unsent session with a cached draft, then the usual
latest-session fallback from ADR 0113. An ordinary project switch resumes a
cached draft in the destination. Explicit session selection and forking
continue to select their requested conversation.

Drafts keep their session keys. Before a session exists, the Composer uses a
home draft key for the current project or Temporary. Creating a session
adopts only the home draft from that session's scope.

## Consequences

- Returning to the original project restores its draft text and references,
  including workspace-relative references. Explicitly moving a conversation
  still invalidates relative references when its workspace changes.
- A first send during a pending project switch keeps its original session and
  project. Ordinary navigation makes no session-ownership mutation.
- Recent keeps its updated-time ordering. Draft content keeps the existing
  renderer-memory lifetime and the host retains ownership of sessions.

## Alternatives considered

- Carry the source session to the destination, as upstream PR #2985 does.
  This provides one draft across scopes and can change the project used by a
  first send while the old Composer is still visible.
