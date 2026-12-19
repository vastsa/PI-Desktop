# ADR: Read project Skills from the paired workspace

- Status: Accepted
- Date: 2026-12-13
- Related: [Local Agent and model requests for remote workspaces](local-agent-remote-workspace-tools.md)

## Context

The [local Agent](local-agent-remote-workspace-tools.md) knows a remote project
by an opaque group identity. Using that identity with the local Skill scanner
misses remote documents and can prune activation records. Listing a document
without preserving its origin also risks loading a different same-named Skill.

## Decision

Keep the paired Host responsible for bounded, read-only discovery and document
reads under the selected root. Reuse the Rust parser and deterministic duplicate
selection, but not the remote registry or its activation state. Extend the
owner-only workspace file protocol rather than exposing arbitrary RPCs.
Desktop applies its own activation and shadowing policy, advertises metadata,
and retains the selected source for each session, published only when the
Host admits the turn it was read for. A tool call rechecks that source and the
current activation; steering refuses a selection whose source has changed.
Settings shows remote documents read-only. A per-project switch that
disables a remote document is deferred; activation state for it is already
honored, so the switch needs no protocol change.

## Consequences

Older Hosts require an upgrade for this capability. Until then their sessions
keep locally activated globals, with project overrides, as before; any other
listing failure exposes no user Skill, since the missing listing could hold a
project document that shadows a global. No project or document migration is
required. Re-enumerating on demand costs an extra remote read but
keeps permission and deletion checks current. Generic file traversal would
transfer bodies during discovery and duplicate parser policy. Mirroring into
local folders would retain untrusted content, confuse resource paths and
require invalidation across reconnects. Neither is used.
