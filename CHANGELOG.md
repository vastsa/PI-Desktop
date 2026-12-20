# Changelog

## Unreleased

- In the built-in Browser, choose **Select an element** and click an
  element to attach its HTML to the current draft. Review or remove the
  file before sending. Press Escape to cancel selection.
- Desktop conversations can switch model and thinking level during an active
  task. The saved selection applies at the next normal model request, preserving
  the current stream and its retries, already-started tools and results, and the
  same conversation and turn. Composer shows queued or failed/unknown delivery.
- Tasks that finish before another request keep the choice for the next user
  turn. Existing subagents keep their own model. Native Pi, remote Host-owned
  sessions and headless runtimes retain their current capabilities.
- Reply typography now reaches the surface it belongs to: Reply text size
  resizes the AI reply, the code blocks inside it, and the prompt bubble, while
  Interface text size moves only the interface, and the reply and code font
  pickers style their own text instead of inheriting the interface stack.
  An installation that only had an interface size keeps the transcript size it
  already showed, and from then on the two sizes are independent. Portable
  backups and config sync now carry the reply size, reply font, and the
  typography axes marker.

Stable release notes shown in the app remain in
`packages/shared/src/changelog-*.ts`; this unreleased entry does not change the
current app version or retroactively amend a shipped release.
