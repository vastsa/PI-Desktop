# ADR 0351: An unsent New Task follows a project switch

- Status: Accepted
- Date: 2026-12-20
- Related: ADR 0113, ADR 0154, E2E-011d,
  E2E-SESSION-unsent-draft-follows-project-switch, issue #2455

## Context

ADR 0113 resolves New Task per group: the target group's latest empty slot is
reused, otherwise a durable empty slot is created. The groups stayed
independent. A user who starts a New Task, types a draft, and then changes
project therefore left that session behind and landed on a different empty slot:
the visible session switched and the composer, whose draft cache is keyed by
session id, showed an empty input.

## Decision

An active unsent New Task slot is one conversation regardless of the visible
project. When a project switch changes the visible project (or leaves for
Temporary) while the active session is an unsent draft — `messageCount` zero,
no live renderer rows, no running turn, no submitted draft, not archived, not
an isolated worktree, not remote or native — the store reassigns that session
to the opened scope with `session.moveProject` and keeps it active instead of
clearing it or reusing another group's slot. The composer draft stays keyed by
the same session id, so typed text survives any number of switches. Session
selection and forking opt out because they replace the visible conversation;
active projects that are remote skip the carry because a local session cannot
join one.

## Consequences

- Switching projects in a new conversation keeps one session and its composer
  draft; project-relative file chips still drop with the workspace, as they do
  when an idle conversation is moved.
- Once a message is sent the conversation belongs to the project it was written
  in, and the next switch resolves the target group's slot as ADR 0113 states.
- A host refusal to move falls back to the previous behavior: the project
  switch completes, the active session clears, and the draft stays cached under
  its own session id.
- A newer navigation supersedes an in-flight move: the stale result is not
  applied, and its host-side assignment is restored before the newer move runs.
- No protocol, storage, or host RPC change: the carry uses the existing
  `session.moveProject` mutation that already rejects running and isolated
  sessions.

## Alternatives considered

- Create a fresh session in the target project: reproduces the report — a
  second empty row while the typed draft is left behind.
- Keep the unsent session in its original project and only skip the switch:
  the visible project would disagree with the session the next turn runs in.
