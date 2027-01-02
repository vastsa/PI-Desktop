# Changelog

## Unreleased

- Ask for a specific image size, quality, background or file format when
  generating or editing images on supported models. The agent can check the
  actual dimensions returned by the provider.

- Failed image generations and edits now show the provider's error message
  alongside the error code when available, with sensitive details redacted.

- WebUI in a desktop browser is as compact as the Desktop app: menus, the
  project and model pickers, buttons, lists, dialogs and the composer no longer
  use phone sizes under a mouse. Touch screens keep their large targets.

- On phones, WebUI keeps drafts and files open while you visit Settings,
  locks the first message while starting a chat and closes the project picker
  on Back. Swipe to open the drawer or organize conversations, hold a message
  to copy, quote or edit its text for resending, and preview images before
  sending. Supported browsers can add WebUI to the home screen.

- Choose 日本語 in Settings → Appearance → Language for a Japanese interface
  and release notes. Auto also picks Japanese on Japanese systems (#3344).

- LAN and Public WebUI settings, device pairing warnings and remote host
  controls now follow your chosen language.
  Traditional Chinese no longer shows Simplified Chinese on these screens.

- In an empty WebUI chat, click the underlined project name or “temporarily”
  in the greeting to search and switch projects, just like on Desktop.

- Summon Expert and the hover card now show translated names and descriptions
  when available. Switching languages also updates the Expert in an open chat.

- Alt+Space finds Windows apps by their localized names, original shortcut
  names, pinyin, initials and executable names. The launcher loads sharper
  Windows icons on demand, supports 64 reorderable pins and uses a frosted
  background on supported Windows and macOS desktops.

- Opening a conversation right after launch no longer jumps back to the empty
  home page while plugins are still loading.
- Windows portable ZIP and EXE builds are labelled as portable again, so they
  link to the download page instead of offering the installer's in-app update.

- Dragging the sidebar edge is smoother with many sessions. Pressing Escape
  also restores both columns when the work panel lent space to the sidebar.

- WebUI and remote host connections recover by themselves: a connection that
  died silently after sleep or a network switch is noticed and replaced, coming
  back to the page reconnects at once, a page opened before Desktop is reachable
  keeps trying, and slow links are no longer dropped after one late heartbeat.

- WebUI folds earlier progress notes and tool calls into one expandable row
  per exchange, keeping the latest reply visible.

- WebUI layout and controls: a new conversation keeps its greeting, project
  and composer together, menus open beside the control you clicked and are
  grouped, questions show their choices as full rows, and the sidebar no longer
  stays empty for a moment after the page loads.

- With an empty composer, Alt+Enter (Option+Enter on macOS) sends the first
  ordinary queued message, even right after Enter while it is still saving.
  During context compaction, priority messages wait for the checkpoint to finish.
- Keep sidebar plugin pages escapable when the sidebar is collapsed: leave
  the shell controls clear and provide a Close action in the page header (#3279).
- The composer keeps the caret in view: drafts past the seven-line cap now
  scroll instead of clipping, and the cursor never lands outside the visible
  input area (#3231).
- Fixed plugin agent runs stopping on correctable tool errors, losing track of
  queued follow-ups, or reporting a settled answer as cancelled during save.
  Runs now report sanitized failures and bound retries for safe model requests.

- PTC scripts now get fields from Read, Grep, Bash and the other workspace
  tools instead of one JSON string, and Read returns the file text without
  line numbers. Copies keep the file's final newline.

- Each session can now run up to 64 subagents at once, up from 10.
- Configure skills, MCP servers and plugins separately for a custom
  subagent. Search and select sources across pages without changing builtins.
- Paste a conversation link or send a standalone conversation UUID in the
  desktop Composer to quote a bounded excerpt from another local project
  without a second confirmation (#3218).
- Press Cmd+F (Ctrl+F on Windows and Linux) to find text in the current
  conversation. Use Enter or Shift+Enter to move between matching messages.
- In Settings → Models, find AI services by name, account label, base URL,
  or configured model ID (#3204).
- Fix Responses conversation continuation when a provider returns an
  oversized tool call id, without changing stored tool identities (#3239).

- Plugins can run bounded background agent tasks with your models after you
  grant the new `agent.run` permission. Runs use only the supplied context,
  have no tools by default, and leave no chat history unless the plugin opts
  in and has permission to save a temporary chat (#3117).
- Plugins can start runs without waiting, listen for progress, and stop,
  pause, resume, or send user text to their own runs. Separate permissions
  cover project access, registered tools, delegation events, and persistent
  plugin sessions. Showing those sessions in chats requires session import
  permission (#3195).

- Alt+Enter now sends the current draft ahead of waiting prompts even while
  only background work remains. Empty shortcuts leave the queue alone. Send
  now and corrections share a two-second pause after the last input and show
  one waiting hint without combining the individual messages.

- Drag a model's context size in the Composer to limit its window without
  changing its configured maximum. New sessions remember the limit, and
  running turns pick it up at the next model request. Double-click to reset
  (#3124).

- Reading busy background logs no longer holds up session operations. Output
  updates reuse existing conversation history and keep the final task result
  visible if a late progress event arrives (#3155).

- The 0.25.2 release guide covers Plan and Goal, conversation search, experts,
  model context limits and scheduled reports in five cards. Replay it from
  Settings → About. Opening the beta preview does not dismiss the stable guide.

- Steering and Send now wait for running tools instead of stopping them.
  Pending calls can be skipped before dispatch, and the conversation shows
  what an accepted follow-up is waiting for (#3153, #3154).

- Background replies now stay after your follow-ups and context checkpoints.
  Earlier tools keep their results, and the request shows one usage total
  across automatic continuations (#3151, #3152).

- Scrolling up with the mouse wheel no longer snaps back to the latest message
  when the window is briefly busy, in conversations and in subagent panels
  (#3132).
- Resuming a settled subagent no longer fails with "Could not verify the
  archived delegation history" when another parallel subagent finishes while
  the resume is reading archived pages. The transcript rewrite now answers
  with a dedicated `SESSION_HISTORY_CHANGED` code and the reader restarts
  paging from the tail, bounded; a failure that survives the restarts keeps
  the underlying reason in the tool error (#3111).
- A first follow-up on a settled subagent no longer pages the whole session
  transcript from the archive. An uncompacted restore is complete in memory,
  so Task(resume) and TaskList answer from it — with every chain check kept —
  and archived paging now applies only after a compaction checkpoint trims the
  in-memory history (#3111).
- Long tasks no longer stop after eight automatic follow-ups. Subagent reports
  distinguish partial work from failure diagnostics. After three identical
  failures on one delegation chain, Desktop asks before retrying it (#3074).
- Long tasks no longer get stuck compacting. Each context checkpoint is now
  rewritten as a short handoff instead of growing from the previous one, so
  compaction stays fast and comes no more often than the work needs. A summary
  cut off at the output limit is asked for once more instead of being saved,
  and a checkpoint is only kept when it actually makes the context smaller.
  When the context refills right after every compaction, or compaction keeps
  failing, automatic compaction pauses with a message; run `/compact` to retry
  (#3099).
- Automatic background Bash and subagent continuations now reach the model as
  framed untrusted tool data on Anthropic Messages providers with thinking
  enabled, instead of a fabricated unsigned tool call that strict endpoints
  rejected and that kept poisoning later turns (#3102).
- LAN WebUI conversations now show a session context card from the right side
  of the bar: the branch, the files the session changed and the todo
  checklist. It fits phones as a full-width drop-down and tablets and desktop
  windows as a compact floating card, reads context only while open and never
  exposes local paths.
- LAN WebUI conversations can now choose the reasoning level. Tap the chip
  beside the model to pick from the levels the current model accepts; the new
  conversation page offers the same choice. The level applies to the next turn
  on both the phone and Desktop.
- In the built-in Browser, a page-managed login popup opened with window
  features gets a real window handle in the same browser session, so sign-in
  flows such as Figma's Google login complete and can close the popup. The
  popup stays sandboxed and can only navigate to HTTP(S) pages. It appears only
  for a visible browser page, one at a time, after a trusted user click or
  key press; it hides with the panel and closes when the page navigates or the
  tab closes (#3046).
- Agent behavior settings now let you retry specific provider errors by HTTP
  status or message. For example, a shared gateway can retry a credit error
  without retrying every invalid API key. No rules are enabled by default.
  Thanks to @czxieddan for the proposal and initial implementation (#3066, #3067).
- Windows can now use SSH password authentication with a compatible OpenSSH
  client. Remote project creation distinguishes denied or missing directories
  from connection failures, including paths entered by hand.
- Public WebUI is now available separately under Settings → System. Set a
  password and point a same-machine HTTPS reverse proxy at the displayed
  upstream. No fixed domain or IP is required. The LAN port keeps its direct
  address and pairing checks and explains rejected proxy requests (#3022).
- In the built-in Browser, choose **Select an element** and click an
  element to attach its HTML to the current draft. Review or remove the
  file before sending. Press Escape to cancel selection.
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
- Windows chat links and images keep path separators before punctuation,
  so files in `.pi-desktop` session directories open at the intended path.
- Reply typography now reaches the surface it belongs to: Reply text size
  resizes the AI reply, the code blocks inside it, and the prompt bubble, while
  Interface text size moves only the interface, and the reply and code font
  pickers style their own text instead of inheriting the interface stack.
  An installation that only had an interface size keeps the transcript size it
  already showed, and from then on the two sizes are independent. Portable
  backups and config sync now carry the reply size, reply font, and the
  typography axes marker.
- Regenerating, retrying or editing a message in a long conversation no longer
  freezes other conversations and settings while the kept history is rewritten.
- When the shared AI runtime runs out of memory, every interrupted conversation
  now says that the shared runtime ran out of memory and the turn was
  interrupted, that the runtime restarts automatically, and to check what
  already ran before retrying, instead of blaming each conversation's own
  length (#3131).
- After a staged run reports a blocker, finishing it now requires a new
  completed report. A later report-less CompleteStage call or an ordinary
  completed turn used to mark the run finished and the goal achieved while the
  stored blocked report stayed unchanged; both now keep the run waiting until
  a new report replaces the blocker and its acceptance criteria are reported
  complete again (#3135).

Stable release notes shown in the app remain in
`packages/shared/src/changelog-*.ts`; this unreleased entry does not change the
current app version or retroactively amend a shipped release.
