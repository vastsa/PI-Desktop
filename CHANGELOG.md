# Changelog

## Unreleased

- Trusted plugins can freeze their own system instructions per session, mode
  and context window. Restoring a session reuses the authorized sections
  without freezing Desktop rules or other plugins' dynamic hooks.
- Official Enhancements can include a bounded user/project memory overview
  when AI recall is enabled. The overview stays fixed across turns and restarts
  until the next context checkpoint. Recall reads current facts, including in
  background conversations. AI writes remain a separate opt-in.
- File Manager's Session artifacts view groups saved versions by file or
  user turn, independently of Git. Compare retained text, reveal the original
  or save a new copy, including in conversations without a project.
- Local Bash commands in a session turn now receive a per-execution
  `PI_OUTPUT_DIR` for generated deliverables. The Host retains bounded file
  versions separately from scratch, workspace changes and review rollback.
- Desktop conversations can switch model and thinking level during an active
  task. The saved selection applies at the next normal model request, preserving
  the current stream and its retries, already-started tools and results, and the
  same conversation and turn. Composer shows queued or failed/unknown delivery.
- Tasks that finish before another request keep the choice for the next user
  turn. Existing subagents keep their own model. Native Pi, remote Host-owned
  sessions and headless runtimes retain their current capabilities.
- Plugins with workspace read access can discover the active local session's
  scratch directory without changing the project's registered folders.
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
