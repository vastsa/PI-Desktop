# 04. Builtin Commands

## 1. Goal

Define the six first-party command palette entries available without plugins.
The same entries are available in the composer `/` menu.

Shortcuts: **Cmd/Ctrl + Shift + P** (`openCommandPalette`, D014) and **Cmd/Ctrl + K** (`openSearch`, global search Commands section)

**Cmd/Ctrl + F** (`findInChat`, configurable) focuses a fixed floating field in the
visible conversation, separate from global search. Find matches literal text
case-insensitively in loaded top-level user and assistant messages, starting
at the newest hit. Page controls extend the range. Enter and Shift+Enter cycle
through matching messages. Escape closes find even after focus moves to the
transcript or composer. Active dialogs and IME composition take precedence.
Switching away discards the query.

## 2. Command ID convention

```text
builtin.<domain>.<action>
```

## 3. Core builtin catalog

The builtin registry intentionally contains exactly these six commands. Base
Modes (`Agent` / `PTC`) are switched strictly via the composer toolbar picker,
never via slash commands. Plan and Goal are Host Task commands (`/plan`,
`/goal`), not modes. Plugin commands extend the searchable command list
dynamically; app navigation, project management, settings, plugin management,
and diagnostics are not builtin command contracts.

| id | title | keywords | category | risk | behavior |
|---|---|---|---|---|---|
| `builtin.task.plan` | Plan | plan, planning, task, steps | Task | low | pin the leading Plan task chip in the composer (or start Plan directly with a prompt body) |
| `builtin.task.goal` | Goal | goal, objective, autonomous, task | Task | low | pin the leading Goal task chip in the composer (or start Goal directly with a prompt body) |
| `builtin.session.new` | New session | new, chat, task, session | Session | low | open an unsent New Task draft in the current workspace scope and focus the composer |
| `builtin.agent.compact` | Compact conversation context | compact, context, tokens, summarize | Session | low | create a model-context checkpoint for the idle active session |
| `builtin.session.fast` | Toggle Fast inference | fast, speed, priority, service tier | Session | medium | toggle the session's OpenAI priority service tier (ADR 0334) |
| `builtin.session.ultrafast` | Toggle Ultrafast inference | ultrafast, fast, speed, service tier | Session | medium | toggle the session's OpenAI `ultrafast` service tier on the same switch (#2507) |

## 4. Visibility and execution rules

- The six IDs are the complete first-party registry. Removed IDs (including
  former Base Mode slash commands) are not palette results and are not renderer
  dispatch cases; plugin commands remain independently discoverable.
- `Plan` (`/plan`) and `Goal` (`/goal`) are Host Task triggers, not Base Modes.
  Accepting `/plan` or `/goal` from the `/` menu — or typing `/plan ` / `/goal `
  anywhere in the composer — pins an atomic leading task chip at row 1, col 1
  without moving the user's logical caret. Sending `/plan <prompt>` or
  `/goal <prompt>` submits `<prompt>` with that task attached. Mutual exclusion
  enforces at most one active Plan or Goal task per session (`TASK_SLOT_OCCUPIED`).
- `New session` (`/new`) opens an unsent in-memory New Task draft (without
  creating an empty persisted session row until the first message is sent) and
  focuses the composer.
- `Compact conversation context` (`/compact`) is available while the active
  session is idle; an active turn or checkpoint remains busy according to the
  existing compaction contract.
- `Toggle Fast inference` (`/fast`) flips the session's persisted `fastMode`
  through the same configuration path (ADR 0334). With no active session it
  records the switch on the new-task draft, and the created session starts with
  it. The selected model must allow Fast mode in Settings → Models → Advanced on
  a Responses wire (Codex subscription or OpenAI Responses); otherwise, in
  either direction, a warning toast points to that setting and nothing is
  stored. A stored switch on an unconfigured model has no effect at launch.
  Remote sessions refuse it. The risk is medium because the priority tier spends
  plan limits faster or bills more per token.
- `Toggle Ultrafast inference` (`/ultrafast`, #2507) uses the same switch, the
  same model opt-in, and the same refusals as `Toggle Fast inference`; it also
  stores `fastModeTier: "ultrafast"`, so requests send
  `service_tier: "ultrafast"` instead of `"priority"`. The command naming the
  tier that is already on turns the switch off and resets the tier to `fast`;
  the other command keeps it on and changes the tier. A change the session
  refuses shows no confirmation. The Composer model chip shows a bolt for Fast and, for
  Ultrafast, a filled bolt with an outline trail.
- `SubmitPlan` is a model tool, not a palette command. Base Mode (`Agent` / `PTC`)
  switching happens exclusively via the composer toolbar picker, never via `/`
  or palette commands.
- The former app/project/settings/plugin/log/mode commands remain available
  through their dedicated surfaces where applicable, but are not part of the
  command palette or the composer builtin namespace.

## 5. Execution results

Commands return:

```ts
type CommandExecutionResult =
  | { ok: true; navigation?: string; message?: string }
  | { ok: false; error: AppError }
```

## 6. Acceptance

1. The builtin registry contains exactly six unique, prefixed IDs.
2. Palette search matches each title and keyword set.
3. `/plan` and `/goal` activate Host Tasks (respecting the single-task slot
   mutual exclusion); Base Modes (`Agent` / `PTC`) have no slash commands.
4. Compact works while idle and returns `AGENT_BUSY` during an active
   turn/checkpoint.
5. Removed IDs and the legacy `newChat`, `openProject`, `openSettings`, and
   `mode.*` dispatch aliases do not appear in the registry or renderer switch.

## 7. Composer slash aliases (D123, ADR 0024, ADR 0106)

Builtin commands surface in the composer `/` menu through short aliases defined
in the same registry that feeds palette search
(`electron/main/builtin-commands.ts`); execution reuses the renderer switch.

| alias | palette id | group |
|---|---|---|
| `/plan` | `builtin.task.plan` | Tasks |
| `/goal` | `builtin.task.goal` | Tasks |
| `/new` | `builtin.session.new` | Commands |
| `/compact` | `builtin.agent.compact` | Commands |
| `/fast` | `builtin.session.fast` | Commands |
| `/ultrafast` | `builtin.session.ultrafast` | Commands |

Aliases share one namespace with template and plugin command names; builtin
aliases win collisions, then project templates, then user templates, then
plugin commands. In the `/` menu, **Tasks** (`/plan`, `/goal`) appear first and
are also available inline at any cursor position; **Commands** (`/new`,
`/compact`, `/fast`, `/ultrafast`) follow at the start of the input. While
typing, commands whose name matches come before those matched only by title or
description, so `/fast` never highlights `/plan`. Sending `/new`,
`/compact`, `/fast`, or `/ultrafast` alone executes locally without creating an
empty prompt.
`/plan <prompt>` and `/goal <prompt>` submit `<prompt>` with that Host Task
active. Former builtin aliases (including Base Mode aliases) are no longer
resolved and are handled as ordinary unknown slash text unless supplied by
another command source.

Prompt-template arguments preserve explicitly quoted empty strings (`""` or
`''`) as positional arguments. An empty first argument can activate a template
default without shifting later `$2` / slice substitutions. Ordinary quoting,
literal argument content, and the stored original slash command are unchanged.

For an idle active session, `/compact` clears its submitted draft when
dispatching the checkpoint. Completion leaves the next draft available. If the
session is busy or changes during command lookup, the draft stays available.

Other commands clear the submitted draft on successful completion. Clearing
affects only the submitted revision, so newer edits survive even if the user
restores exactly the submitted text and attachments or switches sessions.
A failed dispatch keeps the draft available.

## 8. Composer skill entries

Active built-in, plugin, and user-owned Skills also surface in the composer `/`
menu. Their slash names use the explicit `skill:<id>` prefix while retaining
the original Skill id for send-time resolution. The menu shows each Skill's
display name and description in a separate **Skills** group after extension
commands. This group is always last; a Skill with the same unprefixed name as a
command or template remains independently addressable.

Selecting a Skill inserts a non-editable inline chip followed by an editable space.
The chip shows the catalog title, deletes as a unit, and sends `/skill:<skill-id>`.
Typing the slash form by hand still works as plain text. After the first token, typing `/`
offers Skills only; app commands and templates remain first-token actions.
Multiple Skills may be selected in one message. Sending keeps each validated
Skill as its own transcript chip, with ordinary prompt text between chips, and
asks the model to call the existing `Skill` tool for each id before answering.
Only Skills active for the current project are listed or accepted, so project
scope and plugin activation remain enforced at send time. If the Skill is no
longer active, its token remains literal prompt text. Unprefixed names are not
Skill aliases; existing app commands and prompt templates keep their names.
Bundled Skills are active by default and can be disabled globally in Settings
> Agent > Skills. A disabled built-in is omitted from the session and slash
catalogs; a stale direct load is rejected. This switch does not change agent
tool availability.

## 9. Ideographic comma opens the slash menu (D405)

A Chinese IME produces `、` (U+3001) where the ASCII `/` is meant, so reaching
the menu otherwise means switching input methods mid-sentence. When the composer
is empty, a committed `、` as its first character is rewritten to `/` before
trigger detection runs, and the ordinary slash menu opens with the same
insertion, filtering, and send behavior described above.

Only the first character of an empty draft is rewritten. A `、` anywhere else in
the draft is ordinary punctuation and is never touched, and the alias has no
effect on the `@` file menu.
