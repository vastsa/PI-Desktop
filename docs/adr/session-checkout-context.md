# ADR: Read message-pane Git context from the session checkout

- Status: Accepted

## Context

The branch and commits in the message pane should remain useful with every extension disabled. A project-wide Git view includes other conversations' edits, and an isolated conversation may be on a different branch. The file manager's plugin view is therefore not the authority or the required navigation destination.

## Decision

Extend [the existing host-owned Git boundary](0329-session-worktree-isolation.md) with a read-only snapshot keyed by session ID. Host-core resolves its local project or isolated worktree, releases the database lock before running Git, and returns bounded metadata for the captured branch tip. No path, Git arguments, URL, or revision is supplied by the caller.

## Consequences

This changes neither the repository nor the conversation. Session changes still come from the native Review history and subagents from Task delegations. Collaboration workers remain separate durable sessions. The native views work offline and do not need a Git plugin.

## Amendment: Keep history in File Manager

The host retains the same session-scoped lookup for the branch and tip, but
no longer lists or inspects commits. Native commit preview and inspection would
duplicate File Manager's history view. A compatible File Manager contributes
history through the [data-only card interface](plugin-session-context-cards.md)
and owns history navigation. Without that contribution, only the branch label
remains; Review and subagent records are independent of the plugin.
