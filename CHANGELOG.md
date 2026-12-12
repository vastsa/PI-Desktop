# Changelog

## Unreleased

- Desktop conversations can switch model and thinking level during an active
  task. The saved selection applies at the next normal model request, preserving
  the current stream and its retries, already-started tools and results, and the
  same conversation and turn. Composer shows queued or failed/unknown delivery.
- Tasks that finish before another request keep the choice for the next user
  turn. Existing subagents keep their own model. Native Pi, remote Host-owned
  sessions and headless runtimes retain their current capabilities.

Stable release notes shown in the app remain in
`packages/shared/src/changelog-*.ts`; this unreleased entry does not change the
current app version or retroactively amend a shipped release.
