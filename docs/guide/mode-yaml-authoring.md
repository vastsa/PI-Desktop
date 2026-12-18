---
title: Mode YAML authoring guide
description: Write, validate, and migrate composed PI-Desktop mode recipes.
---

# Mode YAML authoring guide

For local PI-Desktop builds that support composed modes. Older previews may
interpret the same manifest version differently. [简体中文](../zh-CN/guide/mode-yaml-authoring.md)

**Use a new ID for custom modes.** Shipped Agent, Plan, and Goal recipes are
read-only. Declare `output: reply` where users need an ordinary answer. Bound
retry loops, and use `approved:ID` to read the exact revision a user approved.

## Create and run a mode

1. Open **Settings → Modes → New mode**. Pick a unique ID and a template.
2. Paste the YAML into the mode editor. Fix validation errors before saving.
   Simulate to trace branches without running tools, reading real artifacts,
   or changing the saved mode. A simulated pass is not a real test result.
3. Select the saved mode in the Composer and send a short request. To check a
   change, use a fresh conversation or select the mode again before starting a
   new run. Running workflows and pending decisions keep their frozen snapshot.

A minimal [read-only mode](../public/examples/modes/human-review.yaml) answers
once, makes no changes, and finishes:

```yaml
version: 3
id: human-review
label: Read-only review
ui: {icon: search, overlays: []}
entry: inspect
stages:
  inspect:
    permission: inspect
    prompt: Inspect only the requested material. Report findings and sources without modifying files.
    output: reply
    next: finish
```

When installing manually, use the root shown in Settings (usually
`~/.pi/modes`) and save as `human-review/mode.yaml`. Keep referenced prompt,
role, skill, and template files inside that mode's directory. Copying a mode
bundle does not copy tool grants, approvals, or run history.

## Choose the format and migrate legacy files

| Source | Behavior |
| --- | --- |
| Numeric `version: 1`, `2`, or `3` | Uses the same composed grammar and produces a v2 execution snapshot. Use `version: 3` for new files. |
| Unversioned official `mode.yaml` or eligible `mode.md` | Uses the legacy parser and workflow. An existing YAML manifest takes precedence; a broken YAML manifest does not fall back to Markdown. |
| Quoted, null, or unknown version | Not a supported manifest; never treated as a versionless legacy file. |
| A versioned file claiming `agent`, `plan`, or `goal` | Cannot replace the shipped mode. Create a custom ID instead. |

An existing valid official override stays active by default. In Settings →
Modes, compare it with the shipped recipe, keep it, or switch explicitly. For
example, a saved two-round Goal keeps its limit. After switching, a **new**
Goal uses the shipped 20-round limit; switching back restores the local limit.
The decision neither rewrites the old file nor changes an active run. An invalid
selected legacy override must be fixed or explicitly deselected. Enablement and
source selection are separate.

For a manual migration, keep the original bundle. Use `id` and `entry` instead
of legacy `name` and implicit stage order. Choose `inspect` or `work` per
stage instead of mapping legacy `contract` blindly. Replace `loop`, legacy
`on`/`exit`, and preview-only `repeat`/`context` with destinations, gates, and
explicit inputs. Recheck artifact paths and use `headings`, not
`requiredHeadings`. Do not copy a legacy shell gate or generic approval prompt
into the composed format. Manifest versions are distinct from the execution
snapshot and [database schema](../spec/03-runtime/04-data-storage.md#schema-migration-history).

## Describe a stage

| Field | What to write |
| --- | --- |
| `id`, `entry`, `ui.icon`, `stages` | Use a unique mode ID and a declared entry stage. Use lowercase letters, digits, and hyphens for IDs, starting with a letter. Icons: `terminal`, `clipboard`, `target`, `search`, `workflow`. |
| `ui.overlays` | Choose `goal`, `todo`, `background`. The default is `[todo, background]`; `[]` hides those overlays, not approval or Start. UI settings grant no authority. |
| `permission` | `inspect` is read-only; a live inspect stage with an approval gate can also clarify using `asktool`. `work` uses the applicable tool policy and session approvals, not unrestricted execution. |
| `execution` | Optional. `direct` uses ordinary tool calls. `ptc` routes ordinary work through a sandboxed script. Omit to retain existing behavior, including the legacy Agent script preference. Neither option changes `permission`. |
| `prompt`, `prompts`, `promptFile` | `prompt: Review` is literal text; `prompt: [review]` references the named prompt. Optional `promptFile` supplements stage prompts. |
| `inputs` | Defaults to `[request]`. Choose `request`, `objective`, `history`, `'artifact:notes'`, or `'approved:plan'`. One item or a list is accepted; the singleton maps `{artifact: notes}` and `{approved: plan}` are equivalent references. |
| `output` | List `reply`, `history`, and any `'artifact:ID'` outputs. Omit `reply` to suppress ordinary prose, not questions, approval, tools, or errors. `roundReplyFallback: false` disables the successful submission-summary fallback. |
| `objective` | Top level: `fromRequest`. Per stage: `fromRequest`, a working artifact, an approved snapshot, or `{text: Fixed objective}`. Binding changes on first entry or stage change, not self-transition or resume. Add the `objective` input when a stage needs it. The original `request` never changes. |
| `guidance` | Map a condition to a named prompt. Use `firstTurn`/`lastTurn`, `firstStageTurn`/`lastStageTurn`, `hasHistory`, `afterOnPass`, or `afterOnUnmet`. Last-round guidance needs a finite round budget, not just a token limit. `history` contains explicit handoffs, not the whole transcript. |

Use spaces for indentation. Quote colon references, for example
`'approved:plan'`. Duplicate keys, aliases, anchors, tags, and merge keys are
not accepted. Mode bundles may reference `subagents` and set
`includeGlobalSubagents` and `disabledSkills`; these change availability, not
permission. The manifest is limited to 64 KiB and the compiled snapshot to
256 KiB. Link to resources by safe mode-relative paths. Do not substitute
the prompt-text variable below for `{runId}` (artifact path).

```text
{{run.id}}
```

## Submit, route, and approve

Use `storage: working` for a file a later stage reads as `'artifact:ID'`. Use
`storage: snapshot` for an immutable reviewed revision. Let the compiler pick
paths unless customization is needed. A custom path must be workspace-relative
and contain a separate `{runId}` directory; snapshot paths also need a
`{revision}` segment. Submit declared artifact bodies through `CompleteStage`.
Writing a file, giving a chat answer, and answering `asktool` do not approve it.
The implementation stage explicitly requests `'approved:plan'` so it sees the
approved snapshot, not a workspace copy or the last draft.

- Gates run in order. `require` checks existence and headings; registered
  `check:nonempty` and `check:evidence` check content or structure. These
  checks do not establish that a claim is true. Put `approve` last and target
  an output snapshot. In this stage fragment, `name` selects the checker and
  `artifact` identifies the declared output it checks:

  ```yaml
  output: [reply, {artifact: evidence}, history]
  gates: [{check: {name: 'check:evidence', artifact: evidence}}]
  ```
- A matching gate `id` branch applies first. Without one, check further gates
  even after a failure. `all` means all pass or all fail respectively, not
  any; mixed outcomes with no matching branch end without another stage.
  No `default` branch exists. Route a failed prerequisite by its own ID if
  it must halt before the approval gate.
- **No submission:** choose `onUnmet: {all: wait}` so a normal answer does not
  cause a retry. **Rejected submission:** give the approval gate `id: review`
  and use `onUnmet: {review: draft, all: wait}`. This routes a rejection to
  redrafting without treating a missing proposal as rejection. **Clarification:**
  ask via `asktool` in the live draft turn. It does not advance the stage.
- Use `onPass: {stage: implement, start: manual}` for a separate Start after
  approval. `start: automatic` (or just the stage name) does not skip any gate.
  If a submission is revised, approve the new revision; a stale decision does
  not carry over. Pending review or Start protects the source transcript from
  history edits and regeneration.
- `next: finish` is a success shorthand. An ungated stage can omit `onUnmet`
  or use `none`. All stages must be reachable from `entry`, and a cycle needs
  a path to a normal exit. `onInterrupt: pause` or `stop` controls the
  Composer stop action, not technical errors or host recovery.

## Set budgets and test the paths

A root `budget` limits the run; a stage budget is cumulative for that stage,
even after revisiting it. An omitted budget, `{}`, or a missing limit is
unlimited for that dimension. Use finite `maxTurns` and/or `maxTokens` for
automatic retries; reserve enough global budget to reach implementation.
A workflow round is not a provider request. Waiting for clarification or
approval does not itself close a round, and manual Start does not count again.
Token usage is tracked separately. The shipped Plan limits **draft** to five
rounds, not execution; approval at the fifth round can still start work.
Budget exhaustion, blocked results, and pauses are not proof of completion.

| Example | What to check |
| --- | --- |
| [Read-only review](../public/examples/modes/human-review.yaml) | One visible reply and no file changes. |
| [Review, then start](../public/examples/modes/review-start.yaml) | Missing submission waits; invalid headings and rejection return to draft; approval still waits for Start. |
| [Two separate reviews](../public/examples/modes/double-review.yaml) | Each artifact keeps its own revision, and the final stage reads both approved bodies. |
| [Bounded evidence review](../public/examples/modes/verify-work.yaml) | Evidence structure, visible progress, and a finite retry budget. |
| [Plan then work in rounds](../public/examples/modes/plan-then-goal.yaml) | Retain the original objective and execute against the approved revision. |
| [Approved delivery](../public/examples/modes/approved-delivery.yaml) | Bind the work-stage objective to approved text and apply both stage and run budgets. |

Each local chat can queue ten messages. Normal sends keep the selected mode.
A stage transition (including a self-transition) makes a recipe staged. One
queued staged request reserves the only child slot until removed, skipped or
finished. Single-stage messages can still queue. **Send now** appends plain
input to the live turn under its existing permissions, not a new recipe.

A staged child takes over between turns after any required review and Start.
Single-stage recipes may run between turns of the parent or child under their
own budgets. Only normal completion resumes a parent that yielded automatically.
After a manual pause, error or stop, resume explicitly.

In a test conversation, reject revision 1, approve revision 2, check the
exact implementation input, and exercise Stop and the last budgeted round.
Verify that a queued message does not bypass review or Start, and do not treat
an old appointment as a new claim after restart. If a workflow has no visible
reply, inspect `output` first. If editing fails, inspect the reported file and
field before changing IDs or versions. Do not manually remove historical files
or alter the database to bypass an error.

See the [runtime specification](../spec/03-runtime/mode-composition.md) and
[acceptance scenarios](../spec/06-delivery/e2e/plans-goals-automation.md#e2e-mode-builtin-source-selection)
for the behavior contract and verification commands.
