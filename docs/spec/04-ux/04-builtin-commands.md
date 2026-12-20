# 04. Builtin Commands

## 1. Goal

Define the seven first-party command palette entries available without plugins.
The same entries are available in the composer `/` menu.

Shortcut: **Cmd/Ctrl + Shift + P** (D014)

## 2. Command ID convention

```text
builtin.<domain>.<action>
```

## 3. Core builtin catalog

The builtin registry intentionally contains exactly these seven commands. Plugin
commands extend the searchable command list dynamically; app navigation,
project management, settings, plugin management, and diagnostics are not
builtin command contracts.

| id | title | keywords | category | risk | behavior |
|---|---|---|---|---|---|
| `builtin.session.new` | New Task | new, chat, task | Session | low | reuse the selected eligible empty session in the target group, else its latest empty session, or create a durable empty session, then focus the composer |
| `builtin.agent.compact` | Compact Conversation Context | compact, context, tokens | Session | low | create a model-context checkpoint for the idle active session |
| `builtin.mode.agent` | Switch to Agent | mode, agent | Session | low | select Agent for subsequent input |
| `builtin.mode.ptc` | Switch to PTC | mode, ptc, codemode | Session | low | select PTC for subsequent input |
| `builtin.mode.plan` | Switch to Plan | mode, plan, planning | Session | low | select Plan for subsequent input |
| `builtin.mode.goal` | Switch to Goal | mode, goal, objective, autonomous | Session | low | select Goal for subsequent input |
| `builtin.session.fast` | Toggle Fast mode | fast, speed, priority, service tier | Session | medium | toggle the session's OpenAI priority service tier (ADR 0334) |

## 4. Visibility and execution rules

- The seven IDs are the complete first-party registry. Removed IDs are not
  palette results and are not renderer dispatch cases; plugin commands remain
  independently discoverable.
- `New Task` starts in the temporary group, never the project the user happens
  to be viewing (issue #2455). Within the target group it reuses the selected
  eligible empty session, then that group's most recent empty session;
  otherwise it reveals the empty home on the first frame and creates the
  durable empty session. The selected empty slot also leads the Recent list
  while it stays empty and composing, so a background append cannot displace
  it (#2405). The action is idempotent within the temporary group.
  Project-scoped actions — a project row's `+`, the empty-home project
  switcher, the project index, and worktree sessions — pass their target path
  explicitly and stay in that project. An active remote session
  keeps creating in its remote project.
- `Compact Conversation Context` is available while the active session is idle;
  an active turn or checkpoint remains busy according to the existing compaction
  contract.
- Mode commands use the same active-session configuration path as the Composer
  Agent/PTC/Plan/Goal chip. They update an idle session immediately. With no active
  session, a standalone switch updates the persisted default; an alias with
  text applies only to that draft. Commands never reconfigure a running turn
  or pending approval. A PTC switch during
  a turn selects the mode for subsequent input, following normal queue rules.
  With a running local turn, a mode alias with text (e.g. `/plan-mode review this`)
  queues the body under that selection without waiting for settlement. Clear
  the draft only on acceptance. Send now appends ordinary input to the live
  turn without switching its mode, tools, permissions or budget.
- `Toggle Fast mode` flips the session's persisted `fastMode` through the same
  configuration path (ADR 0334). With no active session it records the switch on
  the new-task draft, and the created session starts with it. The selected
  model must allow Fast mode in Settings → Models → Advanced on a Responses
  wire (Codex subscription or OpenAI Responses); otherwise, in either
  direction, a warning toast points to that setting and nothing is stored. A
  stored switch on an unconfigured model has no effect at launch. Remote
  sessions refuse it. The risk is medium because the priority tier
  spends plan limits faster or bills more per token.
- `SubmitPlan` is a model tool, not a palette command. `/goal-mode` selects
  staged Goal; there is no Goal proposal tool, Chat mode or request-changes alias.
- The former app/project/settings/plugin/log commands remain available through
  their dedicated surfaces where applicable, but are not part of the command
  palette or the composer builtin namespace.

## 5. Execution results

Commands return:

```ts
type CommandExecutionResult =
  | { ok: true; navigation?: string; message?: string }
  | { ok: false; error: AppError }
```

## 6. Acceptance

1. The builtin registry contains exactly seven unique, prefixed IDs.
2. Palette search matches each title and keyword set.
3. Mode switch commands update the idle session mode immediately; PTC, Plan, Goal,
   and Agent refer to the same pi Agent.
4. Compact works while idle and returns `AGENT_BUSY` during an active
   turn/checkpoint.
5. Removed IDs and the legacy `newChat`, `openProject`, and `openSettings`
   dispatch aliases do not appear in the registry or renderer switch.

## 7. Composer slash aliases (D123, ADR 0024, ADR 0106)

Builtin commands surface in the composer `/` menu through short aliases defined
in the same registry that feeds palette search
(`electron/main/builtin-commands.ts`); execution reuses the renderer switch.

| alias | palette id |
|---|---|
| `/new` | `builtin.session.new` |
| `/compact` | `builtin.agent.compact` |
| `/agent-mode` | `builtin.mode.agent` |
| `/ptc-mode` | `builtin.mode.ptc` |
| `/plan-mode` | `builtin.mode.plan` |
| `/goal-mode` | `builtin.mode.goal` |
| `/fast` | `builtin.session.fast` |

Aliases share one namespace with template and plugin command names; builtin
aliases win collisions, then project templates, then user templates, then
plugin commands. Selecting an alias inserts `/alias `; sending `/new`,
`/compact`, or `/fast` alone executes locally without creating an empty prompt. The
Agent/PTC/Plan/Goal aliases also support a prompt body:
`/agent-mode <prompt>`, `/ptc-mode <prompt>`, `/plan-mode <prompt>`, or `/goal-mode <prompt>` switches
the idle session or queues the body for the selected mode during a running
turn. Without a session, the selection belongs to the first draft, not the
global default. A mode alias sent with no body remains a local mode switch.
The prompt body remains the visible user turn; a failed dispatch does not clear
the composer draft. Former builtin aliases are no longer resolved and are
handled as ordinary unknown slash text unless supplied by another command
source.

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
