# Changelog

## Unreleased

- Reuse fixed guidance across session restores on compatible hosts. Changes
  to actions, scopes or tool availability invalidate the guidance separately.
- With AI recall enabled, send one bounded user/project overview per context
  window on compatible hosts. Reuse it after writes and restarts; use recall
  for current details. Background tools now follow their own session.
- Guide PTC through ToolSearch and the script SDK for enabled memory actions.
- Fix host-bound memory writes, deletions and compaction. Register only enabled
  actions and scopes, remove the always-on skill, and keep disabled levels local.
  Check source coverage and key facts before retiring a level's previous rows.
- Improve draft rewrites without changing custom prompts or automatic send behavior.
- Offer one to three follow-ups per request. Newer hosts retain unused groups across
  session switches and support optional left-slot navigation, acceptance and retry.

## 0.14.1 — 2026-12-09

- Choose the model compaction uses. The memory page gains **Compaction model**:
  follow the conversation (the default, unchanged behaviour) or pin one. A pinned
  model that is disabled or missing falls through the plugin's usual chain instead
  of failing, and the choice travels with the compaction request — the service
  never resolves a model itself.
- Configure the memory thresholds. Each level now stores its own per-memory
  length, entry count and total characters in the document's settings, and every
  read path — validation, projection, compaction target, history pruning, the
  panel's limit placeholder — uses them instead of the built-in table. Files
  written before this release carry no thresholds and open with the same numbers
  they had, so nothing changes until someone edits one.
- Only minimums are enforced: 100/5/500 for the user level, 200/5/2000 for the
  project level. There is no maximum, because the honest bound is the compaction
  model's input budget, which the plugin cannot measure; the panel says so beside
  the fields instead of inventing a number. A ceiling set below what a level
  already holds is refused where it is set, with the current count in the message,
  rather than turning the next write into a storage error.
- The panel's numbers commit on blur or Enter, not per keystroke: each commit is
  a settings write, and clamping mid-typing would fight the user. `memory.state`
  and `memory.settings` now also return the model list, so the picker survives a
  switch being flipped.
- Tests: the configured ceiling, the 80% target derived from it, a partial limits
  patch keeping the rest, a ceiling below usage, a threshold under its floor, a
  hand-edited file with an unusable number, and a pinned model reaching the
  provider.
- Reading is more forgiving than writing: a file someone edited by hand opens even
  with a threshold this build cannot use (below its floor, not a whole number) —
  that one key falls back to the shipping value instead of failing the whole
  document — and a per-memory limit larger than its level's total is clamped on
  read and refused when it is written.

## 0.14.0 — 2026-12-09

- Put a resident memory policy in the system prompt. `contributes.agentExtensions`
  adds `agent/memory-policy.mjs`, an agent extension the host runs in the Agent
  sidecar and calls in `before_agent_start`, which appends the paragraph
  `agent/memory-policy.md` (generated from `memory/prompts.js`) whenever the
  **Use memory** switch is on. The switch reaches the sidecar as one small file in
  the plugin's data directory, republished by the plugin process on every load and
  on every panel change; a missing or unreadable file means "no policy", so
  turning memory off withdraws the paragraph instead of leaving a stale one. No
  memory content is read or injected — recall stays the only path by which stored
  text reaches the model. This needs the new `agent.extension` grant, which the
  host accepts from local and development installs only, and raises
  `engines.piDesktop` to `>=0.25.0-beta.2`.
- Compact a level when a write reaches its ceiling, not only when it overflows it.
  The trigger is the projected total and entry count before the write lands
  (`>=`, per the level's hard limit), an update is charged for the length it
  replaces rather than for the whole new body, and the target is 80% of the
  ceiling — one maximum-length entry fits afterwards without compacting again.
  The waiting write now travels to the model with the stored entries, so a
  compaction can drop what the new fact supersedes; the waiting entry itself is
  still committed verbatim by the ordinary write path, so it cannot be
  paraphrased away.
- Take the model call out of the write queue. A compaction is planned in a short
  turn of the commit queue, asked with no queue or lock held, then committed in a
  second short turn that re-reads the level, refuses if its fingerprint moved
  (`MEMORY_CONFLICT`), re-checks the session and project (`MEMORY_CONTEXT_CHANGED`),
  and publishes through the same temp-file, `fsync`, `rename` path as any other
  write. A recall, a panel refresh, or a write to the other level no longer waits
  for a completion; writes to the same level still serialize behind it.
- Separate the failure codes: `MEMORY_COMPACTION_FAILED` when no model could be
  asked (none available, rate limited, provider error), `MEMORY_COMPACTION_INVALID`
  when the answer is unusable, and `MEMORY_CAPACITY` when a well-formed answer
  freed no room. Compaction reserves two of the host's eight completions a minute
  so suggestions, titles, or prompt enhancement cannot starve it.
- Fix: an update could push a level past its character ceiling. Saves were
  checked against `totalChars`; edits were not, so a level could be walked past
  the same limit one rewrite at a time.
- Fix: the per-level entry cap counted retired rows, so a compaction at the entry
  ceiling could become unwritable — it adds rows while retiring others. The cap now
  counts active entries, and the document as a whole is bounded by
  `MAX_STORED_ENTRIES` (four rewrites of both levels) and the 4 MiB file limit.
  A document that reaches that row ceiling drops its oldest retired rows of the
  level being compacted (`HISTORY_ROW_BUDGET`), because otherwise a store that had
  merely been compacted often enough would become permanently unwritable —
  including unable to compact again. Active entries are never pruned.
- Tests: `scripts/memory-compaction.test.mjs` covers the projection, the 80%
  target, an update crossing the ceiling, level isolation, a commit refused after
  the project moved, a cancelled compaction, the fingerprint, and the policy
  extension with and without the switch. 48 tests across the memory suites.

## 0.13.0 — 2026-12-09

- Compact a memory level instead of refusing the write that overflows it. When a
  save would exceed a level's character or entry budget, the plugin sends that
  level's active entries to its own model with the remaining budget, validates the
  answer with the same rules as any entry, retires the originals as history, and
  retries the write once. Both levels and both writers take this path; a
  compaction that frees nothing leaves the store and the original error alone,
  and at most one attempt is made per minute.
- Ship the memory guidance as fixed, versioned text in `memory/prompts.js` and
  deliver it on three surfaces from that one module: the `memory` tool's runtime
  description (every request), `skills/memory.md` (generated by the build, whose
  catalog line reaches the system prompt once `agent.prompt.inject` is granted),
  and the compaction prompt. The manifest's tool description is now the
  install-time summary of the same contract.
- Add the `agent.prompt.inject` permission and the `contributes.skills` entry the
  skill catalog needs, and show both in the panel's About page together with the
  one completion a compaction may spend.

## 0.12.0 — 2026-12-09

- Fix the panel's window controls disappearing. A detached panel is frameless, so
  the host preload draws minimize/maximize/close and paints them from the text
  and background colours it samples off the page once, at document-ready. The
  page applied its palette only after an async appearance read, so in a dark
  panel the capsule was painted dark-on-dark. The palette is now applied from
  `prefers-color-scheme` before React mounts, the stylesheet's pre-script
  defaults follow the same switch, and the page publishes the capsule's two
  colour variables itself (`!important`, so the host's stale sample cannot win).
- Save instructions as they are typed. The Save and Defaults buttons are gone:
  one debounced write (600 ms after the last keystroke, immediately on blur and
  on window hide) covers every changed prompt, and an emptied editor restores
  the built-in text when focus leaves it.
- Make the model choice one chain everywhere: the pinned model, then the
  session's model, then the model the last session used. The "app default model"
  is gone — the host no longer has one — so the picker's follow option names the
  model it will actually use, and the last session's choice is remembered as
  `recentModelKey` instead of being called a default.
- Redesign the memory page. Settings fold into one disclosure whose summary
  states all four switches (open by default while memory is off), and the records
  become a workspace: level switch, search, count, then a list beside the record
  being read, with edit and delete on the record itself rather than on hover.
  Project level stays visible but disabled when no project is selected.
- Remove the memory confirmation queue. A user-level save from the assistant is
  stored and recalled immediately, marked as AI-written and editable in the
  panel like any other entry. A file that still holds pending proposals is
  upgraded on read: each one becomes a user-level entry, so nothing that was
  waiting is lost.

## 0.11.1 — 2026-12-08

- Stop drawing a second divider: the page header no longer carries a rule, and a
  card made only of rows now dissolves into the page, so each row is one tile and
  the gap between tiles replaces the hairline that used to draw twice.
- Reserve the host's titlebar band from `--pi-plugin-titlebar-height` instead of a
  fixed inset, so nothing of ours lands under the window controls a detached panel
  paints there.

## 0.11.0 — 2026-12-08

- Redesign the settings panel. It now opens as a rail plus a page — Capabilities
  (overview, next-message suggestion, prompt enhancement, session titles) and
  Workspace (memory, about) — instead of one long column. Each capability page
  carries its own switch, model, reasoning level, and instruction, and the
  instruction prompt sits behind a disclosure so it never competes with the
  switch.
- Rebuild the panel's visual system on the host's own settings tokens: tonal
  tiles instead of rings, a raised layer for the active pill, filled fields that
  lift only while focused, and the host's 32x20 switch. Both appearances come
  from one rule set, so nothing depends on rule order.
- Drop the Tailwind compile step. The panel is now one hand-written stylesheet,
  which also removes a build that silently emitted utilities for class names it
  found inside JavaScript strings.
- Fail the panel build when a placeholder is not inlined. The script slot once
  stopped matching while the build still printed a size, so the page shipped
  blank.


## 0.10.0 — 2026-11-04

- Fix the next-message suggestion never appearing. Two independent defects kept
  it off: the manifest declared `session.read`, while `session.listMessages` is
  gated by `session.read.own` and answers only for sessions the plugin imported
  itself, and the read then looked for a `messages` field in a result that
  carries `items`, so even a successful read produced an empty excerpt and a
  wasted completion.
- Declare `session.read.all` (ADR 0339, host PR #2092) instead of the unused
  `session.read`. `.all` is a separate grant that reaches the conversations the
  user started in the app; plain `session.read` only ever covered
  `session.getLlmContext`, which this plugin does not call.
- Report a refused read instead of swallowing it. The empty `catch` turned
  `PERMISSION_DENIED` into `not-visible`, so the settings window had nothing to
  say and the capability looked unimplemented. A refusal now keeps the
  suggestion off, spends no completion, and shows the host's error code.
- Raise `engines.piDesktop` to `>=0.22.0-beta.4`, the first release that carries
  `session.read.all`.

## 0.9.1 — 2026-10-30

- Key a project by its normalized folder path, the same key the sidebar uses to
  group sessions. Project groups are no longer consulted, so the panel and the
  sidebar show one grouping instead of two: `F:\PI-Desktop`, `F:/PI-Desktop/` and
  the Windows extended-length form all resolve to one project.
- Keep 0.9.0 records that were keyed by a group id visible for their own folder,
  so the key change does not hide existing memories.

## 0.9.0 — 2026-10-30

- Give pending user-level proposals a home. The assistant could only suggest
  them and the suggestion was discarded with the tool result, so a user who saw
  the switch on could never find or confirm one. Proposals are now stored, listed
  in settings, and turned into entries by the user.
- Split the manager into two panes, list on the left and editor on the right, so
  a long list no longer pushes the form out of view. Widen the panel to 960x720
  to give both panes a usable column; a narrow window falls back to one column.
- Raise the storage schema to 3 and migrate forward from 1 and 2 in order, so a
  0.7.0 file gains the temporal fields and the empty proposal list.
## 0.8.0 — 2026-10-30

- Keep only the user and project memory levels. The session level is removed:
  mid-task context already lives in the transcript, and a second copy only
  added staleness and a session-switch race.
- Add per-entry labels with supersession. Saving the same label with new content
  retires the earlier row (`validUntil` + `supersededBy`) instead of deleting
  it, so facts stay auditable, revertible, and queryable as of a past moment.
- Make user-level assistant writes proposals. A user preference shapes every
  conversation, so the assistant now returns a proposal the user confirms in
  settings instead of writing it directly.
- Split limits per level: 500 characters / 50 entries for the profile, 2,000
  characters / 32 KB / 100 entries per project. Capacity errors are explicit
  rather than silent truncation.
- Migrate 0.7.0 files by dropping session entries and the `sessionEnabled`
  switch while keeping user and project rows. A read never rewrites the file.
- Fix the panel dropping `expectedRevision` on edit, which turned an edit into
  an insert.

## 0.7.0 — 2026-10-30

- Add optional local user, project, and session memories with separate level,
  AI recall, and AI write switches. Existing enhancements keep their defaults.
- Add English and Simplified Chinese memory management with add, edit, search,
  explicit delete confirmation, context-switch protection, and visible errors.
- Add a host-bound memory agent tool with bounded local retrieval and revision
  checks. The new `agent.tool.register` permission requires a grant when loading
  this version. Memory and AI writes start disabled.
- Persist versioned private records with serialized writes and atomic rename;
  reject corrupt or future-version storage without clearing it.
- Document source research and behavior contracts. Memory retrieval is on demand;
  no background extraction, cloud service, or automatic per-turn injection.
- Fix HTML generation so literal JavaScript dollar tokens survive template
  insertion; cover the generated script with a syntax regression test.
