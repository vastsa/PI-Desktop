# Compose a mode workflow

## Built-in modes in local Desktop sessions

New local turns use the shipped Agent, Plan, and Goal recipes with English
prompts and descriptions. Agent finishes after a normal reply. Plan drafts
read-only, then approval of the exact proposal revision starts implementation
without a separate Start decision. Rejection returns to drafting and grants no
execution authority. Goal continues within its budget until the `artifact:evidence`
check passes. The default headings are `Objective`, `Acceptance criteria`, and
`Evidence`. Goal keeps its claim when the input preference resets to Agent. None
of these defaults changes tool permission policy or rewrites existing run snapshots.

In a local chat, **Send now** appends ordinary input to the exact live turn
without sending a mode, replacing the run, or interrupting it. The mode selected
at the click is separate and is used only if the previous workflow has settled
and a new turn can start. An accepted append cannot also start a turn. If the
reply ended but its workflow remains open, show a warning and leave the message
in the normal queue without promotion or repeated delivery. Artifact approval,
manual Start, and the normal queue drain remain unchanged.

Composer sending, normal queue submission and immediate delivery wait for an in-progress mode selection in the same session. A failed mode selection retains the draft or queue entry and does not send using the previous mode. If the active reply must settle before the selection is saved, waiting input does not change that reply. Once the Host acknowledges the selected mode, the send again follows ordinary queue and approval rules.

In **Settings → Modes**, Agent, Plan, and Goal have only an enable switch. The
application rejects edits to their definitions, prompts, subagents, and private
skills. Old builtin override files remain on disk but are not loaded. Choose
**New mode** and a starter to create an editable workflow under a different ID.

For a custom mode, **Mode prompts** edits the current YAML draft. **Add prompt
field** declares one name in the mode's top-level `prompts` map. Fill its text
before saving. Adding a field does not alter any stage or guidance reference:
leave it unused, or reference it explicitly in one or more stages in the YAML.
Renaming an existing field updates its references, and names such as `验收复核`
remain supported. This editor does not change **Settings → Instructions**.
Save to apply the changes to future runs. When returning to the mode list or
copying a saved mode would discard unsaved changes, Settings shows an in-app
confirmation. **Cancel** or Escape keeps the draft and restores focus to the
control that opened it. **Discard changes** continues without saving the draft.

Declare named text in the top-level `prompts` map. Use `prompt: [goal-1]` for ordered instructions and `guidance: [budgetInPrompt, local-check]` for optional guidance. A new local reference appears as an empty field; fill it before saving. Registered guidance such as `budgetInPrompt` needs no local text. Scalar prompts still work. Leaving an edited YAML field validates the same draft that Save would submit and shows a notification without writing to disk. Errors include a field path and block saving. Warnings describe inactive combinations without blocking them, including `hasHistory` without a history input, a history input without any history output, and `lastTurn` without a turn limit. Editing a draft or switching modes invalidates its old diagnostics. None of these fields grant tools or approve work.

The compact source has its own file limit. The expanded v2 snapshot, including the resolved bundle metadata, must also fit the Host's 256 KiB UTF-8 JSON limit. A definition one byte over that limit is rejected before saving, not first discovered on selection.

Use `prompt` for standing stage instructions and `inputs` for claim-bound material, not commands. Use a `guidance` map to bind each condition to one key from `prompts`, for example `guidance: {firstTurn: goal-start, hasHistory: goal-review, lastTurn: goal-final}`. Define all referenced keys. Matching entries contribute their text in declaration order; missing keys are errors, not literal instructions. The list form (including `{when: lastTurn, text: Verify the remaining criteria.}`) remains supported. `lastTurn` matches when exactly one budgeted turn remains. `hasHistory` requires a nonempty handoff list in the current claim. `firstTurn` matches zero completed rounds in the entire run, even with an unlimited budget. Entering a later stage does not reset it. A one-round run matches both `firstTurn` and `lastTurn`. Edit the condition or text in YAML. String references remain unconditional for compatibility. Reminders cannot alter budgets, permissions or decisions.

The mode's **Skills** tab manages its own `skills/` folder, not global skills. Enabled skills from the selected mode, current project and global catalog are available independently; switching projects does not expose the previous project's private skills. Skill discovery does not bypass tool permissions.

Each Settings → Modes row has an enable switch, initially on. Disabling a mode removes it from chat choices and blocks new input in stale sessions, including queued dispatch. Built-in Plan's switch also disables `EnterPlanMode`. Existing runs continue with their frozen definitions; switching off a mode does not stop, remove or rewrite its runs. Preferences live in `~/.pi/modes/.availability/mode-<id>.json`, not the recipe.

In Settings → Modes, choose **New mode**, enter an unused ID, and choose **Blank**, **Agent**, **Plan**, or **Goal**. The choice creates an editable draft. Saving writes a separate versioned bundle; neither choosing a template nor changing an icon grants authority or starts a run.

- **Blank** starts with a single inspect stage and no output artifact or automatic rerun.
- **Agent** starts with one work stage that replies and finishes.
- **Plan** starts with read-only drafting. The approved revision moves directly to implementation (`approval: none` on the passing transition). A custom recipe can opt into a separate Start decision with `approval: manual`.
- **Goal** binds the request as an objective, verifies evidence, and can continue under a shared budget.

In a local composed Agent turn, `EnterPlanMode` takes a planning `objective` derived from the user's request. The Host transfers the same live turn to the built-in Plan draft; the original request remains available to approved implementation. Other tool calls in the entry response do not execute. The draft exposes only its read-only tools and `CompleteStage`; implementation still requires approval. This does not change manual mode selection or the legacy Plan protocol.

Authored manifest versions 1, 2 and 3 compile to v2 execution snapshots. Versions 1 and 2 retain their previous syntax. New built-ins and editable custom starters use strict `version: 3`. An existing authored YAML file opts in by explicitly changing its version and filling the required fields. Reading, copying, editing other fields or updating the app does not convert it. Legacy Markdown, unversioned YAML and previously frozen snapshots are unchanged.

Every version 3 stage has a `next` map and explicitly declares `onPass`, `onUnmet` and `onInterrupt`. No key is inferred. `onPass: finish` is normal completion. Use `onUnmet: none` for a stage without gates or with `repeat: whileIncomplete`; this does not create a branch. Otherwise declare `onUnmet: wait` to leave an unfulfilled run open, or an explicit destination. Missing keys or unsupported choices report the exact stage field path and block saving without overwriting the previous file.

The input box Stop button selects the frozen stage's `onInterrupt`: `pause` keeps the task resumable; `stop` closes it as stopped without granting approval, counting a successful workflow round, or deleting history. Plan draft and implementation explicitly stop; Goal and ordinary Agent explicitly pause. Only the user's Stop action invokes this branch. System aborts, errors and model blockers keep their existing behavior.

Open a legacy mode to preview incompatible field paths. Shell gates need a registered check; a generic ask is not versioned artifact approval. Legacy loops and gate retries need separate repeat and unmet branches, and inspect has stricter tool permissions than contract. These are migration diagnostics, not errors in the original mode. If the workflow cannot be mapped safely, keep running the original. Use **New mode** and a different ID to save a reviewed workflow without converting either document in place.

## Example: bounded read-only review

```yaml
version: 3
id: evidence-review
label: Evidence review
ui: {icon: search, overlays: []}
entry: inspect
objective: fromRequest
budget: {maxTurns: 4}
stages:
  inspect:
    permission: inspect
    prompt: Review the evidence and report findings.
    inputs: [objective, history]
    output: [reply, history]
    repeat: whileIncomplete
    next: {onPass: finish, onUnmet: none, onInterrupt: pause}
```

The optional promptFile and private resource references use the existing mode bundle rules. Each stage selects its inputs: request is the original request; objective is the bound task; history contains only declared handoffs; approved:ID identifies the latest approved immutable submission. The Host retains the definition, scope, budgets and decisions across turns. It does not replay a running turn after restart.

## Approval and gates

1. Submit a snapshot artifact from the drafting stage. The Host records its exact content and revision. View that revision in the review panel before approving it.
2. Reject it to follow the authored unmet branch. In the review panel you may add up to 4,096 UTF-8 bytes of feedback. The revision stage receives the exact rejected bytes and that feedback as reference data. This does not authorize execution or modify the original request, objective, or history. A later submission has a new revision; a stale or expired decision cannot approve it.
3. With manual start, approval only unlocks the start decision for the exact approved artifact revision. Use **Start work on revision N** to continue. The Host rejects a missing or mismatched revision, even after a restart. Manual transitions without an artifact approval use **Start work**. With automatic start, a successful approval may schedule the next claim.
4. Work reads the approved bytes from its claim, not a workspace copy. Approval and start never override tool permissions.

While an artifact approval or manual Start is pending, editing/resending or regenerating an earlier message cannot truncate the active transcript. Main checks before cancelling a turn; the Host rechecks at the cut. This protects pending decisions, not unrelated failures later in a launch.

Changing the Composer mode while a foreground composed run awaits a decision does not invalidate that decision. Approve, Reject, and Start operate on the exact run and revision shown on the card. If the decision authorizes another stage, that continuation uses the run's frozen mode and stage permissions without changing the Composer selection. A competing active turn or stale revision still prevents the decision from starting work.

Ordinary Desktop input queued during a composed workflow with a stage destination stays queued through artifact approval and any required manual Start. When a branch actually authorizes a stage (including a self-transition), eligible queue-head messages get separate, tool-free replies before the destination claims a turn. The same rule applies to built-in and custom recipes. The replies do not spend the run's budget or modify its decision, context or revision. Without eligible input the authorized stage starts directly. A terminal result or repeat without a stage destination does not create this interlude.

Workspace artifact paths are relative and contain a `{runId}` directory. Snapshot
paths also contain a `{revision}` segment. Gates run in the declared order.
`require` checks that the artifact exists and has all its declared headings.
The registered `artifact:nonempty` check verifies that the artifact contains text.
Use `gates: [{check: {name: 'artifact:evidence', artifact: evidence}}]` to check
all declared headings and require at least one nonempty Markdown list item under
`Acceptance criteria`, with at least as many non-placeholder lines under `Evidence`
as there are criteria. The Host records the check result and follows `next.onUnmet`
on failure. This checks structure, not whether the evidence is true or proves the criteria.
A composed inspect stage can use Read, Glob, Grep and CompleteStage; a work
stage keeps session permissions. Legacy Bash gates are not silently translated
into composed checks.

When a stage passes or submits an artifact for approval, its accepted `CompleteStage` summary becomes a chat reply only if the round produced no visible reply. The Runtime does not request another model response or append a second handoff. Set `roundReplyFallback: false` on a stage to suppress this fallback. An unmet check, blocked report, cancellation, or error is not a successful reply.

## View controls and budgets

The UI icon and overlays change presentation only. Goal progress, Todo and background work can be selected independently. Todo and background work share one dock and can coexist with Goal progress. Without a Goal overlay, an ordinary running workflow has no progress or control bar. A pending artifact approval or manual stage start shows its own inline card above the task dock, regardless of the mode ID or overlays. It disappears when the decision is resolved. With no turn limit, the round label has no denominator.

The Goal overlay offers a separate **Stop run** confirmation that closes the run and interrupts an active reply directly, without consulting `onInterrupt`. **Remove** allows the active reply to wrap up without automatic continuation. Neither action records successful goal completion.

The Staged badge in Settings means a `next` branch targets a declared stage. A self-transition counts, even when only one stage is declared. `finish`, a repeated round without a stage destination, and the number of declarations do not count. For the existing same-session Goal-to-Plan handoff, the Host checks the same rule against both frozen definitions before admitting a new pair. A badge does not authorize a handoff or replace approval or Start.

Use `repeat: whileIncomplete` to repeat an unfinished round, or a real `next.onUnmet` destination on a gated stage to handle a failed check or a normal turn without a submission. A repeating stage cannot have a destination on failure. In strict v3 it declares `onUnmet: none` to make this explicit. Missing a submission never grants approval. Use `context.onEnter` and `context.onCompaction` to read back named working artifacts; approved inputs still require a Host-bound revision. Existing runs keep their frozen snapshot.

Omitting the entire `budget` field in a versioned composition sets both limits to unlimited. An explicit budget map keeps its existing field defaults; legacy modes and previously frozen runs are unchanged.

The turn/token budgets are shared across the run. An unmet result can enter the next stage or retry the current one with a fresh turn, without resetting accounting. A technical failure or blocked report is not an automatic retry. Edit budgets through the run controls. Once a composed run submits an immutable artifact, it cannot change its bound objective in place; create a new run for a different scope.

## Bound objectives, checkpoints and run details

`objective: fromRequest` binds the run input as its durable objective. Composed runs do not create a second session Goal record. Runs without the binding may show a request and progress when the Goal overlay is selected; they still persist their execution and decisions as ordinary workflows. Frozen legacy Goal runs and existing session Goal records retain their own compatibility path.

Only a currently claimed work stage of an objective-bound multi-round composition may call `GoalCheckpoint`. A last allowed round keeps working or closes out rather than scheduling a round it cannot run. The Host stores the optional appointment against that run. A registered completion notification is not replaced by a timer. At settlement either exhausted limit cancels the appointment; raising a limit does not start work. Manual control, stopping, replacement and closure invalidate the old appointment. An idle scheduler uses the exact run and revision, never interrupts another run, and consumes the appointment only with a new Host claim. Approval and manual Start are independent.

The existing Goal-overlay bar is the only composed Goal surface. Its inline details show the frozen current gates and run budget/usage. A workflow that can advance to another round can edit its budget even when its current limit is one; a single-round workflow cannot enable continuation by raising a limit. Objective edit locks and versioned approvals still apply.

## Upgrade and verification

Schema 37 adds workflow tables and gate actions; schema 38 allows a parked Goal to coexist with a foreground Plan without sharing an execution claim. The Host backs up each previous schema before migrating and preserves existing runs and plans. Use a compatible pre-upgrade backup when returning to an older Host. A mode bundle is not a copy of its run history, approvals or tool grants.

See the [design decision](../../adr/mode-definitions.md) and [offline workflow acceptance](../06-delivery/e2e/plans-goals-automation.md#e2e-mode-composition).

**Unreleased note:** Start a composed mode from an Agent, Plan, Goal or blank template, then combine stage permissions, explicit approvals, continuation and view overlays in its YAML.
