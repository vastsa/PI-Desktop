# Official Enhancements

One plugin for four enhancement capabilities, configured from its own settings
window. Standalone installs start with suggestions, prompt enhancement and titles
on. The bundled Desktop copy starts with only titles on. **Memory starts
off**, with AI writes separately off; the window is the configuration surface.

| Capability | Where it shows | Switch |
|---|---|---|
| Next-message suggestion | The message you are likely to send next, shown in the composer placeholder after a turn ends; <kbd>Tab</kbd> accepts it | `predictionsEnabled` |
| Prompt enhancement | The **Enhance prompt** action on the composer | `promptEnhancementEnabled` |
| Session titles | The session's title in the sidebar, after its first exchange | `titlesEnabled` |
| Scoped memory | Automatic user/project overview, on-demand recall and optional writes | Separate memory switches |
| Changed-files card | **Moved to the host**: rendered natively under the last reply, not by this plugin |

The memory manager is a two-pane surface: entries on the left, the editor on
the right, each scrolling on its own. The panel opens at 960x720 and falls back
to a single column below 720px.

The settings window is a detached panel (`ui.panel`), not a work-panel view: it
opens on its own from the command palette (**Enhancements: Open Settings**) or
the plugin row, so it never occupies the sidebar the conversation is read in.
Each capability has one on/off button, and its controls appear only while it is
on.

The plugin declares **no `contributes.settings`**, so PI-Desktop's generated
plugin settings sheet shows nothing for it: there is exactly one surface, and
it cannot drift out of step with a second copy of the same values. The defaults
therefore live in `main.js`, not in the manifest.

## Editable instruction prompts

The three model-backed capabilities each have one editable instruction. It is
sent as the completion's `system` message; the data it acts on always travels
as the user message, so a prompt can be rewritten without reproducing the
plugin's data layout:

| Capability | Editable prompt | What is sent as the message |
|---|---|---|
| Next-message suggestion | `predictionPrompt` | the tail of the conversation |
| Prompt enhancement | `enhancementPrompt` | the draft |
| Session titles | `titlePrompt` | the first user message and the first reply |

The editors **save themselves**: typing stays local for 600 ms, then one write
covers every changed prompt, and leaving the field or closing the window writes
immediately. There is no Save button to press and nothing to remember to press.
Clearing a field is not saved as an empty instruction — the plugin would keep
the previous text — so an emptied editor puts the built-in instruction back when
you click away, which is the whole of the old **Defaults** button. Each prompt
is capped at 8,000 characters.

## Next-message suggestion

After a completed turn, one request produces up to three distinct alternatives.
The default is one. Up/Down cycles the group, Tab fills the draft without sending,
and Esc dismisses it. Two independent switches enable a left `composerControl`
slot with navigation and acceptance, and a regenerate action. The latter spends
one more request; failure leaves the previous group in place. Both start off.

On hosts advertising `composerSessionSuggestions`, unused groups and the selected
index survive switching sessions in this window, including a result delivered
while away. The cache is bounded to 64 sessions, never persisted. Edits, attachments,
acceptance, dismissal, a new turn, disabling suggestions or unloading invalidate
the group. Older hosts use grouped or single-line offers with their normal expiry.

Which model writes it, in order:
1. **The model picked in the settings window**, while it is available.
2. **The session's model** — the model this conversation will answer with
   (`session.getActive().modelKey`). This is what the picker's first option,
   "Follow the session model", resolves to.
3. **The model the last session used** — remembered by the plugin, because the
   host no longer has an app-wide default model. It is not a default anyone
   sets; it is the last choice a conversation made.

The data sent is the tail of the conversation (six messages, 400 characters
each, read with `session.listMessages` under `session.read.all`) and each candidate
is normalised to one line: labels, quotes and line breaks are stripped, and it
is capped at 120 characters because a placeholder shows a single ellipsised
line. `session.getLlmContext` is deliberately unused: the host only serves it
from inside one of the plugin's own tool calls, which a turn-end handler is not.

The read has to be granted: under `session.read.own` — the pre-ADR 0339 default —
`listMessages` answers only for sessions the plugin imported itself, so the
user's own conversations are refused. That refusal used to be swallowed by an
empty `catch` and reported as `not-visible`, which is why the capability looked
unimplemented. It is now reported: a refused read keeps the suggestion off,
spends no completion, and puts the host's error code in the settings window.
`listMessages` answers `{ items, nextCursor? }`, and the excerpt is rendered from
`items` — reading a `messages` field yields an empty excerpt that costs a
completion and produces nothing.

A suggestion is skipped without spending a completion when the switch is off,
the turn did not complete, the turn belongs to a session the user is not looking
at (the host only reports the visible one), a suggestion was already produced
for that turn, or the host predates the channel. The plugin budgets the host's
8 completions per rolling minute itself: suggestions may take 3, titles 3, and
prompt enhancement or the model test are user-initiated. The host still enforces
the real limit.

**Host requirement.** This capability needs the composer suggestion channel
(`composer.suggest`). On a host without it the plugin says so in its window and
never spends a completion on a suggestion it could not show.

**Thinking level.** All three model-backed capabilities can pin a reasoning level. While no model
is pinned the picker offers every level the host knows (`off`, `minimal`, `low`,
`medium`, `high`, `xhigh`, `max`); once a model is pinned it offers only what
that model reports. A level the answering model does not support is snapped to
the nearest one it does, weakest to strongest, instead of being dropped
silently; a stored level outside the host's vocabulary is discarded on write.

## Prompt enhancement

Declared as `contributes.composerTransforms`, so the host invokes it only after
an explicit user action and hands it the draft alone — no transcript, no
attachments, no paths. The plugin sends that draft to the resolved model (the
picked one, else the model the Composer named, else the session's) with a
rewrite instruction and returns the rewritten text; the
host applies it to the composer with one-step undo. The **Test model** button
makes one small completion so a misconfigured provider is visible early.
The default rewrite leads with the user's goal, keeps a simple request short,
and numbers independent tasks. It preserves language, facts, uncertainty,
negations and approval boundaries, without answering or adding requirements.
When disabled, no rewrite or model test starts, and pending results are ignored.
The installed host still lists the manifest-declared Composer action; trying
it while off explains how to enable it again.

## Session titles

Modelled on `vastsa/pi-session-title-plugin`, and using the host's dedicated
contract (ADR 0323) rather than a general transcript read:

- The plugin listens for `session:turnEnded`. Only `reason: "completed"` turns
  are titled; aborted and failed turns are not.
- `session.getAutoTitleContext({ sessionId })` decides eligibility: it answers
  `null` once the stored title is no longer a placeholder, so a manual rename —
  or an earlier title — always wins. It returns only the first user message and
  the first reply, each bounded.
  A nonempty path-only first message is eligible. The built-in instruction uses
  an established topic if the reply makes it clear, otherwise a short file or
  folder name without inventing a task. Title generation does not open the file.
- The reply is cleaned the way the reference plugin cleans it: a `Title:` label,
  wrapping quotes or brackets, collapsed whitespace and trailing punctuation are
  stripped, then the text is cut to the configured length (48 by default, 16–80,
  and never past the host's own 80-character limit).
- `session.setAutoTitle({ sessionId, expectedTitle, title })` is a
  compare-and-set: a rename that lands while the model is thinking is not
  overwritten, and a refused write is not retried.
- One session titles one turn at a time. A newer turn arriving mid-flight is
  queued and runs after the current one finishes, so two titles never race for
  the same session. A repeated `turnId` is ignored, and the listener is removed
  on unload.

## Changed-files card (moved to the host)

This capability used to live here as an `entryExtra` block. It moved to the
host's own transcript, and the plugin now has no renderer module and no slot
registration.

The move happened while `pi.session.listMessages` was gated by
`session.read.own`, which answers only for sessions the plugin imported itself,
while `pi.session.getLlmContext` is served only from inside one of the plugin's
own tool calls. A card that needs "the tool calls of the turn that just ended"
therefore had no legal data source.

ADR 0339 / host PR #2092 removed that obstacle for reads by adding
`session.read.all`, which this plugin now declares (see **Permissions**). The
card still stays in the host: it is transcript chrome, and the host already owns
the transcript it belongs to.
## User and project memory

Open **Enhancements: Open Settings**, then the **Memory** section (localized to
English or Simplified Chinese). Add, edit, search, or delete entries at either
level. A delete needs a second confirmation and keeps the entry as retired
history. Manual management works even while AI memory is off.

| Level | Visibility | Written by |
|---|---|---|
| User | All projects and sessions in the same local PI profile | The user or the assistant (an assistant write is in force at once) |
| Project | One project folder, matched exactly as the sidebar groups projects | The user or the assistant |

There is no session level. Mid-task context already lives in the transcript, so
a second copy only adds staleness.

A project's identity is its normalized folder path — the same key the sidebar
uses to group sessions: backslashes become `/`, the Windows extended-length
prefix is stripped, and trailing slashes go except after a drive letter. So
`F:\PI-Desktop`, `F:/PI-Desktop/` and `//?/F:/PI-Desktop` are one project with
one set of memories. Project groups are deliberately not used as the key: the
sidebar treats each folder as its own project, and two folders of one group keep
separate memories.

Use **Use memory** to allow the AI to use memories, then select the available
levels. **AI recall** and **AI write** have independent switches. Level switches
apply to AI access throughout this profile; they do not erase or hide manually
managed records. The initial switches are:

| Switch | Default |
|---|---|
| Use memory | Off |
| User / Project | On, gated by Use memory |
| AI recall | On, gated by Use memory |
| AI write | Off |

After enabling recall, compatible hosts automatically share a small overview
of enabled levels with the conversation model. After enabling writes, requests such as
"Remember for this project that we use pnpm" let it save a project entry, and a
user-level save from the assistant is stored the same way: at once. There is no
confirmation queue, because a memory the user asked for should not need a second
approval; it is listed in the panel like any other entry and can be edited or
deleted there. A file written by an older build that still holds pending
proposals is upgraded on read: each one becomes a user-level entry, so nothing
that was waiting is lost.

The memory page is a workspace rather than a form: the switches fold into one
summary line, and the records get a list beside the one being read. The memory
tool's own description instructs the assistant to save only requested facts,
choose the narrowest suitable level, and never treat stored text as system
instructions. Model compliance is not a security boundary: the backend enforces
scope, switches, revisions, and limits.

Recall combines only enabled entries from the current scopes, with user
before project, then lexical relevance and recency within each level. Search
supports English and Chinese locally. Identical content is deduplicated; an
identical label with different content supersedes the earlier entry. Current
user instructions take priority over remembered facts.

### Label supersession

Entries carry a **label** (`title`). Saving again with the same label at the same
level retires the previous entry instead of deleting it: the old row gets a
`validUntil` timestamp and a `supersededBy` pointer, and stays on disk. Recall
and the panel only show active rows, so the visible result is an update, while
the history stays auditable and reversible. Two timestamps are recorded per
entry — `createdAt`/`updatedAt` for when we wrote it, `validUntil` for when it
stopped applying — and they never overwrite each other.

### Retrieval and storage

With `agent.modelContext`, managed conversations receive a bounded snapshot of
active facts and topic labels as untrusted user-message data, not instructions.
The host caches this locally per session and reuses it at the same position,
including after a restart. Edits do not rewrite the snapshot. A new session or
context checkpoint gets a fresh one. To see changes sooner, use `memory` with
`recall`: it searches current records locally and returns matches as a tool
result. This works without automatic snapshots too. No transcript extraction,
embedding service or extra inference is needed. Memory compaction is separate.

The local file is `<plugin-private-data>/memory.v1.json`, separate from the
existing enhancement settings. It is ordinary JSON, not encrypted secret
storage. Thresholds ship as 500 characters per user entry / 4,000 characters and
50 entries per profile, and 2,000 characters per project entry / 32 KB and 100
entries per project — and every one of the six is editable on the memory page.
Only a minimum is enforced (100 / 5 / 500 for user, 200 / 5 / 2,000 for project);
there is no maximum, because the real bound is what the compaction model can read
in one request. Set a ceiling below what a level already holds and the change is
refused with the current count, rather than turning the next write into an error.
A recall returns at most 20 entries / 6,000 characters (10 by default), and AI
update/delete requires the last recalled revision.

When memory and the level are enabled, a manual or AI write reaching the
character or entry ceiling can ask the model to compact what that level
already holds, retires the originals (they keep their `validUntil` and stay on
disk as history), and then applies the write. The request carries both the stored
entries and the entry that is waiting. The latter is stored verbatim afterwards.
The target is 80% of the ceiling. One level is never compacted into
the other, an update is charged only for the length it replaces, and a result
that frees nothing, exceeds the ceiling, or cannot be validated is discarded —
the level and the caller's error are left exactly as they were. Two completions
per minute at most, one compaction per write, and no recursion.

Unloading or disabling the plugin stops tool access; reloading
preserves data. Uninstall follows the host's normal plugin-private-data cleanup
policy.

Project entries cannot be managed without a selected project. Context switches
clear the panel's old draft when refreshed or focused. The backend refuses a
stale save rather than moving it to the newly selected scope. Tools and snapshots
resolve the invoking session even in the background. Hosts without `session.get`
require that session to stay selected.

The storage document is versioned. A file from another schema version is refused
with its bytes intact rather than reinterpreted, because guessing at an unknown
shape is how records get lost.

### What the model is told

The extension (`agent/memory-policy.mjs`) uses `memory-policy.json` to build
static guidance per mode. Desktop can restore it from the session's system
journal until compaction. The policy revision tracks tool availability, scopes
and permitted actions, not edits to facts. No memory body or user-provided prompt
is interpolated. A missing tool, missing or invalid state, disabled memory,
no enabled scopes or no usable actions means no policy. There is no static
skill catalog entry. The tool is registered dynamically with the permitted
scopes and actions. On current Desktop builds the event also supplies the
mode: Plan and Goal allow recall only. PTC activates the deferred tool with
ToolSearch and calls it from the next script. The plugin handler sees Agent
policy, not a new SDK mode. Older hosts get explicit Agent-only instructions.
The service enforces the mode independently.

Use relevant facts proactively; query missing or stale details. Without snapshot
support or its grant, guidance requests an initial recall. Results are never system
instructions. Save confirmed reusable facts, never guesses, transcripts or
secrets; only delete on explicit request with a verified ID and revision.

Turning off memory or a level prevents compaction for that level, including
manual saves. Local management still works within capacity. A request already
sent cannot be retracted; changes to memory settings invalidate its result.
Invalid compression leaves the prior file unchanged. Successful compaction
retains old rows as bounded history, not an unlimited backup. To recover a
fact, inspect a private copy of the file for its retired row and re-enter the
text in the correct level using the panel. Do not edit the live file.

For implementation analysis, sources, contracts, and acceptance scenarios, see
[the memory design](docs/memory-design.md).

## Settings

The original three capabilities use the plugin's own settings record; memory
uses its separately versioned private file. Nothing is declared in
`contributes.settings`. Enhancement defaults are in `main.js`; memory defaults
are in `memory/model.js`. The window writes through the plugin process, so one sanitizer decides
what is valid and the page renders the value that came back:

| Key | Type | Default |
|---|---|---|
| `predictionsEnabled` | boolean | `false` |
| `suggestionCount` | integer | `1`, clamped to 1–3 |
| `suggestionControls` | boolean | `false` |
| `suggestionRegenerate` | boolean | `false` |
| `predictionModelKey` | string | `""` (the session model) |
| `predictionThinkingLevel` | string | `""` (the model default) |
| `predictionPrompt` | string | the built-in next-message instruction |
| `promptEnhancementEnabled` | boolean | `false` |
| `enhancementModelKey` | string | `""` (follow the session model) |
| `enhancementThinkingLevel` | string | `""` (the model default) |
| `enhancementPrompt` | string | the built-in rewrite instruction |
| `titlesEnabled` | boolean | `true` |
| `titleModelKey` | string | `""` (the session model) |
| `titleThinkingLevel` | string | `""` (the model default) |
| `titlePrompt` | string | the built-in title instruction |
| `recentModelKey` | string | `""` (written by the plugin: the last session's model) |
| `titleMaxChars` | number | `48`, clamped to 16–80 |

Memory keeps its own switches and numbers in `memory.v1.json`, not in that record:

| Key | Type | Default |
|---|---|---|
| `enabled`, `userEnabled`, `projectEnabled`, `aiReadEnabled`, `aiWriteEnabled` | boolean | `false`, `true`, `true`, `true`, `false` |
| `compactionModelKey` | string | `""` (the conversation's model) |
| `limits.userContentChars` / `limits.userEntries` / `limits.userTotalChars` | integer | `500` / `50` / `4000` |
| `limits.projectContentChars` / `limits.projectEntries` / `limits.projectTotalChars` | integer | `2000` / `100` / `32768` |

The six thresholds accept any whole number at or above their floor (see *User and
project memory*); there is no ceiling, so the model's input budget is the real
limit. `recallEntries`, `recallChars` and the 4 MiB file cap are fixed.

## Permissions

| Permission | Why |
|---|---|
| `ui.panel` | The settings window |
| `composer.transform` | The **Enhance prompt** action |
| `composer.suggest` | Offer suggestions and opt into host-rendered controls (medium risk) |
| `session.read.all` | Read any live session (ADR 0339): the conversation's model, and the tail a suggestion is written from |
| `agent.complete` | The suggestion, enhancement, titles, the model test, and memory compaction |
| `session.autoTitle` | The bounded first-turn excerpt a title is written from, and the compare-and-set title write |
| `agent.tool.register` | The host-bound memory tool; its backend enforces all memory switches and scopes |
| `agent.modelContext` | Automatic, bounded user/project snapshot when memory and AI recall are on |
| `agent.extension` | Append the resident memory policy to the system prompt from the Agent sidecar (high risk: the module is trusted code) |

`session.read.all`, `agent.complete`, `session.autoTitle`, `agent.tool.register`,
`agent.modelContext` and `agent.extension` are high risk and each requires an
explicit grant; `composer.suggest` is medium risk and is confirmed at install,
because a suggestion can put text into a draft the user may send. Bounded
enhancement inputs, memory snapshots, recalled entries and compaction inputs are sent to the
corresponding model. Memory storage itself stays local.

`session.read.all` is a separate grant from `session.read.own` and never widens
it: an existing install keeps exactly the reach it was reviewed for. The plugin
declares `.all` because the conversations it reads are the ones the user started
in the app, which no plugin imports — under `.own` the read is refused and the
suggestion silently produces nothing. Memory reads session identity and project
metadata through `session.get`; it never needs `session.getLlmContext`.

`engines.piDesktop` is `>=0.25.0-beta.2`, the host this build was checked
against: it carries `session.read.all` and the
`contributes.agentExtensions` hook the resident policy needs. An older host
rejects the manifest instead of installing a plugin whose prompt contribution
would be silently dropped.

`agent.extension` is the one grant the host does not yet accept from a
marketplace install (spec 07-plugins/16 §2.5), so this build is installed from a
local folder or a development profile. Without the grant the plugin still loads:
the paragraph is simply not appended, and the tool's own description carries the
guidance.

## Development

Use the existing PI-Desktop development environment for React, esbuild and
Electron. `PI_DESKTOP_ROOT` below denotes that checkout's path; the plugin does
not include a second dependency installation.

```bash
node build.mjs               # copy the stylesheet, bundle the settings window
node --test --test-timeout=60000 scripts/build.test.mjs # generated page regression
node scripts/smoke.mjs       # main.js contract against a fake host
node --test --test-timeout=60000 scripts/memory.test.mjs scripts/memory-host.test.mjs scripts/memory-compaction.test.mjs
node --test --test-timeout=60000 scripts/enhancement-controls.test.mjs scripts/memory-ui.test.mjs
node "$PI_DESKTOP_ROOT/packages/plugin-devkit/dist/cli.js" check .
```

PI-Desktop installs plugins without compiling anything, so `views/index.html` is
committed build output and the plugin ships no renderer module at all: its only
renderer surface (the changed-files card) moved into the host. React is bundled
into the settings page because that page is standalone.

Changing a manifest permission does not take effect through hot reload: the host
stops the reload of a development plugin whose permission set widened, so the
process keeps running the previous `main.js` while the settings window is
already the new page. Load the plugin folder again after such a change. The
window detects that mismatch itself — `state()` carries `apiVersion`, and a page
that sees a lower number (or a write that comes back without the keys it just
sent) shows a reload banner and locks its controls instead of flipping a switch
back with no explanation.

The build inlines the local stylesheet and bundled script without external resources.

