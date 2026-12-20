# Compose a mode workflow

For copyable recipes and migration steps, see the [Mode YAML authoring guide](../../guide/mode-yaml-authoring.md).

## Built-in modes in local Desktop sessions

By default, new local turns use shipped Agent, PTC, Plan, and Goal recipes with English
prompts and descriptions. Agent finishes after a normal reply. Plan drafts
read-only, then approval of the exact proposal revision starts implementation
without a separate Start decision. Only the shipped Plan draft has a five-round
stage limit. Rejection re-enters drafting while that budget allows; approval
on round five can still enter implementation. A reply without submission waits
for the user instead of counting as rejection. Custom modes set their own limits.
Goal continues within its budget until the `check:evidence`
check passes. The default headings are `Objective`, `Acceptance criteria`, and
`Evidence`. Goal keeps its claim when the input preference resets to Agent. None
of these defaults changes tool permission policy or rewrites existing run snapshots.

A stage may set `execution: direct` or `execution: ptc`. Omission preserves the
existing tool policy. Direct execution strips `ptcBinding` from the launch
descriptors without changing the script catalog used by later PTC stages.
The shipped PTC recipe selects `ptc` on its work stage.
Execution is frozen with the stage, not taken from the current picker. A new
claim can change routing after settlement; appending input cannot. Script
children remain subject to the stage and session permissions.

## Background work at a stage boundary

Automatic continuation waits for running subagents and finite Bash commands
that yielded to the background, not for daemons or already queued reports.
Reports require an independent turn and cannot claim an open workflow.
When execution drains, Main rechecks the Host, session, run, stage and round
before resuming. A replaced run or pending decision is never resumed by a
late completion. Stop all also stops background work and suppresses delivery.

## Workflow rounds

A model/chat turn releases the execution claim and records usage. It does not
by itself complete a workflow round. For a new composed run, the Host counts
one round when the stage's outputs and required decisions have a verdict and
the run selects a pass, unmet, or terminal result.
A resolved unmet branch counts without implying success. A pending approval,
missing submission with no branch, blocked/error outcome, or a pause by itself
does not count. Approval closes the preceding round even when the destination
requires manual Start; Start only admits the destination and never counts again.
An unfinished logical round may span several model turns.

If starting an authorized continuation fails before `session.beginTurn` is
issued, Main retries after 1, 3 and 5 seconds, respectively. Each attempt
requires the same Host, session, run, stage and revision, still running with
no claim or pending decision. Busy admission yields to the active turn and
its settlement. Never replay a possibly dispatched turn, a tool call or an
approval. On exhaustion, stop the exact run by revision, notify the user and
wake the session queue. A stopped child does not auto-resume its parent.
This does not retry errors in an executing turn or change provider retries.

An explicit handoff with an interrupt target is different: keep queued input
held until the exact displaced turn settles. After an ambiguous abort, check
runtime ownership and repair failed accounting with the original turn ID and
usage. Retry after 1, 3 and 5 seconds, with a 30-second overall deadline.
On exhaustion, stop only the unchanged target by revision, without a recovery
prompt. Wake the queue through normal admission; live work still holds it.
A late settlement may account usage once, never restart the stopped task.
Waiting voluntarily for a turn to finish has no such interruption deadline.

A local session admits up to ten waiting messages across all modes. Normal
queue entries remember their selected mode ID and whether a route targets a
stage (including a self-transition). Selecting another mode cannot retarget
an admitted entry. Admission of one staged entry locks further staged sends
immediately, including Send now, until cancellation, skip, or child closure.
Refuse the send with a notice and keep the draft. Other sessions are independent.

At a settled turn boundary, yield to the next eligible queued entry only after
approval and any required manual Start. A staged child can run to completion
but cannot start another staged child. A single-stage insertion runs its own
recipe between turns of either workflow, then gives the interrupted workflow
one turn before taking another entry. Exactly one execution claim may be live.
Only normal completion can resume an automatically yielded parent. A manually
paused parent, failed child or stopped child requires manual recovery. Startup
preserves relationships and decisions without replaying work.

In a local chat, **Send now** for single-stage input appends to the exact live turn
without sending a mode, replacing the run, or interrupting it. The mode selected
at the click is separate and is used only if the previous workflow has settled
and a new turn can start. An accepted append cannot also start a turn. If the
reply ended but its workflow remains open, show a warning and leave the message
in the normal queue without promotion or repeated delivery. Artifact approval,
manual Start, and the normal queue drain remain unchanged.

The picker selects the mode for subsequent input only. An active Goal does not rename Plan or add insertion actions. Selecting Plan never schedules a pause, interrupts a turn or changes the workflow's stage order.

Composer sending, normal queue submission and immediate delivery wait for an in-progress mode selection in the same session. A failed mode selection retains the draft or queue entry and does not send using the previous mode. If the active reply must settle before the selection is saved, waiting input does not change that reply. Once the Host acknowledges the selected mode, the send again follows ordinary queue and approval rules.

### Existing built-in overrides

Each built-in ID has **one** entry and one effective definition. With no prior
override, the shipped recipe is read-only. Create an editable composition under
a different ID via **New mode**. A versioned user file cannot redefine a built-in,
even in its own directory. A present YAML manifest takes precedence over Markdown;
an invalid manifest never activates a neighboring Markdown file.

Valid official overrides in `~/.pi/modes/<id>/mode.yaml` without a top-level
`version`, or `mode.md` when YAML is absent, default to the original execution
path. The original ID, permission constraints and Goal budget apply. The legacy
editor may update the active override in its own format, never the shipped recipe.
An unreadable or invalid selected override is reported, not silently replaced.

Review the reminder in **Settings → Modes**. Keep the existing settings, defer
the decision, or compare and explicitly switch one ID to its shipped defaults.
Switching is **not** a conversion: customized prompts and budgets are not copied
into the shipped recipe. The original files remain available for switching back.
The choice survives restart, is independent of enablement, and applies to new
work. Existing claimed workflows retain their snapshots and pending approvals.
Changing reviewed files requires a fresh confirmation.

An unreadable enablement preference blocks new use of that mode. Settings distinguishes the read error from an intentional opt-out and allows an explicit switch change to repair it.

For example, a saved Goal with `maxTurns: 2` still starts with two rounds:

1. Open **Settings → Modes**. **Keep legacy** acknowledges the current files;
   **Later** dismisses the reminder for this visit without recording a choice.
2. Choose **Compare** to review workflow, permissions, prompt source and limits.
   **Use shipped builtin** → **Confirm switch** gives the next Goal the shipped
   20-round limit. It does not extend an existing two-round Goal.
3. To undo that choice, use **Compare** → **Use legacy override** and confirm.
   The next Goal uses the local limit again. No second Goal entry is created.
   To customize the new workflow instead, use **New mode** with a unique ID.

The per-ID choice and reviewed fingerprint live under
`~/.pi/modes/.builtin-overrides/`, not in the run database. A changed file
renews the reminder; review it again rather than confirming a stale comparison.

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

The seven ordered guidance conditions are `firstTurn` and `lastTurn` (run rounds), `firstStageTurn` and `lastStageTurn` (cumulative stage rounds), `hasHistory` (nonempty granted history), and `afterOnPass` and `afterOnUnmet` (the branch that led here). A last-round condition requires a finite round budget. A stage's first turn may occur well after the run's first turn.

The mode's **Skills** tab manages its own `skills/` folder, not global skills. Enabled skills from the selected mode, current project and global catalog are available independently; switching projects does not expose the previous project's private skills. Skill discovery does not bypass tool permissions.

Each Settings → Modes row has an enable switch, initially on. Disabling a mode removes it from chat choices and blocks new input in stale sessions, including queued dispatch. Built-in Plan's switch also disables `EnterPlanMode`. Existing runs continue with their frozen definitions; switching off a mode does not stop, remove or rewrite its runs. Preferences live in `~/.pi/modes/.availability/mode-<id>.json`, not the recipe.

In Settings → Modes, choose **New mode**, enter an unused ID, and choose **Blank**, **Agent**, **Plan**, or **Goal**. The choice creates an editable draft. Saving writes a separate versioned bundle; neither choosing a template nor changing an icon grants authority or starts a run.

- **Blank** starts with a single inspect stage and no output artifact or automatic rerun.
- **Agent** starts with one work stage that replies and finishes.
- **Plan** starts with read-only drafting. The approved revision moves directly to implementation (`approval: none` on the passing transition). A custom recipe can opt into a separate Start decision with `approval: manual`.
- **Goal** binds the request as an objective, verifies evidence, and can continue under a shared budget.

`EnterPlanMode` resolves the enabled Plan definition at invocation. When both
definitions are composed, the Host transfers the same live Agent turn to the
Plan draft with a planning `objective` derived from the request. The original
request remains available for approved implementation. Other calls in the
entry response do not execute. Drafting allows read-only inspection, `asktool`
for same-turn clarification, and `CompleteStage`; answers never grant approval.
Two legacy definitions use the legacy protocol. A mixed pair cannot transfer
the live turn: select Plan for the next turn instead. No fallback recipe runs.

Authored manifest versions 1, 2 and 3 compile to v2 execution snapshots. Newly compiled compositions carry a rules marker; only previously frozen runs use the earlier interpretation.

All versioned composition documents share ordered routing. The unversioned official legacy format remains separate. Do not mix legacy `loop`, `on` or `exit` into a composition. The preview-only `repeat` and `context` fields are no longer accepted. Previously frozen runs retain their original rules.

During editing, use syntax highlighting, completion and the compact diagnostics panel. Choose **Simulate** beside **Save** to step through the validated draft. The simulation uses symbolic artifacts and user-selected outcomes. It does not run tools, inspect files, consume tokens or alter the saved mode. It is not an independent evaluation of the model or its evidence.

The input box Stop button selects the frozen stage's `onInterrupt`: `pause` keeps the task resumable; `stop` closes it as stopped without granting approval, counting a successful workflow round, or deleting history. Plan draft and implementation explicitly stop; Goal and ordinary Agent explicitly pause. Only the user's Stop action invokes this branch. System aborts, errors and model blockers keep their existing behavior.

On a revision conflict, Main may retry the stage interrupt once with a newer
revision only if the original click explicitly identified the same live turn,
session, run and stage, still running without a pending decision or wait.
Never retarget Stop to a successor. A second conflict refreshes the displayed
run and remains visible; the cancellation itself is not replayed.

Open a legacy mode to preview incompatible fields. Replace a loop with an explicit gated retry destination and a registered check; a generic ask is not versioned approval. Legacy files are not rewritten.

## Example: bounded read-only review

```yaml
version: 3
id: evidence-review
label: Evidence review
ui: {icon: search, overlays: []}
entry: inspect
objective: fromRequest
budget: {maxTurns: 4}
artifacts:
  proof: {storage: working}
stages:
  inspect:
    permission: inspect
    prompt: Review the evidence and report findings.
    inputs: [objective, history]
    output: [reply, history, 'artifact:proof']
    gates: [{id: verify, check: {name: 'check:nonempty', artifact: proof}}]
    next: {onPass: finish, onUnmet: {verify: inspect}, onInterrupt: pause}
```

The optional promptFile and private resource references use the existing mode bundle rules. Each stage selects its inputs: request is the original request; objective is the bound task; history contains only declared handoffs; approved:ID identifies the latest approved immutable submission. The Host retains the definition, scope, budgets and decisions across turns. It does not replay a running turn after restart.

## Approval and gates

Evaluate gates in declaration order. A matching ID in `next.onPass` or `next.onUnmet` routes immediately. Otherwise continue, even after failure. Approval, if present, is last. While pending it has no verdict. Once all gates are evaluated, a scalar destination is equivalent to `all`. All successes select onPass; all failures select onUnmet. Mixed outcomes and unmatched branches end the run without dispatching another stage. An ungated stage follows onPass. No `default` key exists. IDs must be unique and references must belong to this stage. A route may name a stage or specify `{stage: work, start: manual}`; a manual start is not an artifact approval. Explicit cycles must have a reachable exit. Earlier ID branches cannot grant an approval that was never reached.

1. Submit a snapshot artifact from the drafting stage. The Host records its exact content and revision. View that revision in the review panel before approving it.
2. Reject it to follow the authored unmet branch. In the review panel you may add up to 4,096 UTF-8 bytes of feedback. The revision stage receives the exact rejected bytes and that feedback as reference data. This does not authorize execution or modify the original request, objective, or history. A later submission has a new revision; a stale or expired decision cannot approve it.
3. With manual start, approval only unlocks the start decision for the exact approved artifact revision. Use **Start work on revision N** to continue. The Host rejects a missing or mismatched revision, even after a restart. Manual transitions without an artifact approval use **Start work**. With automatic start, a successful approval may schedule the next claim.
4. Work reads the approved bytes from its claim, not a workspace copy. Approval and start never override tool permissions.

Pending artifact approval or manual Start blocks editing or resending sent messages, regeneration, deletion and version switching in the source session. Main checks before cancellation and the Host checks before mutation. Independent forks remain available.

Changing the Composer mode while a foreground composed run awaits a decision does not invalidate that decision. Approve, Reject, and Start operate on the exact run and revision shown on the card. If the decision authorizes another stage, that continuation uses the run's frozen mode and stage permissions without changing the Composer selection. A competing active turn or stale revision still prevents the decision from starting work.

A pending decision belongs to the frozen run, not the selected input mode.
Bound queued recipes have separate claims, tools, budgets and outputs. An
immediate append instead inherits the live turn and supplies no new mode.
Legacy unbound queue entries retain the earlier tool-free interlude at an
authorized stage boundary; failure there still requires an explicit Start.

Mode selection and turn finalization are session-local. Before dispatch, skip an unavailable queued mode with a notice and continue to the next item. Do not substitute another mode. A background completion belongs to its source turn and run and cannot resume a different task. Restart pauses interrupted work and withdraws old wakeups without reconstructing usage for unfinished turns. Pending decisions survive.

A skipped entry is removed from the persisted queue without execution or
substitution. The warning identifies the session and mode, explains removal,
and suggests trying Up in that chat's empty composer. Recall uses bounded,
best-effort local input history; it is not a restored draft or a retry guarantee.
The notice contains neither the queued text nor attachment paths.

Settings must identify unreadable bundle files and refuse a whole-bundle save until the user resolves the error. First save must report an existing mode ID instead of replacing its bundle.

A mode bundle save or removal is one recoverable operation. Before changing managed files, the catalog stages replacements and records file identities and digests in a private journal beside the mode directory. Publication requires same-volume hard links. On removal, retire the legacy entry before the YAML manifest so a shadow definition cannot become active. Before the next catalog read or write, roll back a pending operation or clean up a settled one. If a file was externally replaced or edited, preserve the conflicting files and backups and report the affected bundle as unavailable rather than load a mixed definition. Never remove unrelated files. This recovery is separate from a running workflow's output publication and does not rewrite its frozen snapshot.

Copy stages all referenced files, templates, skills and the renamed manifest in a private sibling journal. A single directory rename publishes the verified tree. Before publication, interruption leaves the requested mode name free; the next catalog load or same-name retry rolls back the private copy. After publication, recovery cleans only the journal. Never merge into an existing destination or infer ownership from a missing manifest.

Workspace artifact paths are relative and contain a `{runId}` directory. Snapshot
paths also contain a `{revision}` segment. Gates run in the declared order.
The registered `check:nonempty` check verifies that the artifact contains text.
Use `gates: [{check: {name: 'check:evidence', artifact: evidence}}]` to check
all declared headings and require at least one nonempty Markdown list item under
`Acceptance criteria`, with at least as many non-placeholder lines under `Evidence`
as there are criteria. Here `name` selects the checker and `artifact` names the
output to inspect. Checks test structure, not whether claims are true.

A composed inspect stage can use Read, Glob, Grep and CompleteStage. A live
ordered inspect stage with an approval gate can also ask a clarifying question
using `asktool` and receive the answer in the same turn. This interaction does
not approve artifacts, grant tool permissions or advance the stage. A work
stage keeps session permissions. Legacy Bash gates are not silently translated
into composed checks.

Only `output: reply` or a list containing `reply` requests and publishes ordinary assistant prose, including the accepted summary fallback. Without it, ordinary prose is not shown even while streaming. Decisions, questions, tool permissions and errors are not prose. Include `history` separately for handoffs. Multiple `artifact:ID` outputs may be submitted together. The Host retains rejection feedback and submission summaries internally; neither is a public YAML field.

## View controls and budgets

The UI icon and overlays change presentation only. Goal progress, Todo and background work can be selected independently. Todo and background work share one dock and can coexist with Goal progress. Without a Goal overlay, an ordinary running workflow has no progress or control bar. A pending artifact approval or manual stage start shows its own inline card above the task dock, regardless of the mode ID or overlays. It disappears when the decision is resolved. With no turn limit, the round label has no denominator.

The Goal overlay offers a separate **Stop run** confirmation that closes the run and interrupts an active reply directly, without consulting `onInterrupt`. **Remove** allows the active reply to wrap up without automatic continuation. Neither action records successful goal completion.

The Staged badge in Settings means a `next` branch targets a declared stage. A self-transition counts, even when only one stage is declared. `finish`, a repeated round without a stage destination, and the number of declarations do not count. For the existing same-session Goal-to-Plan handoff, the Host checks the same rule against both frozen definitions before admitting a new pair. A badge does not authorize a handoff or replace approval or Start.

Use `inputs: [request, objective, history, 'approved:plan', 'artifact:notes']` or the equivalent singleton mappings `{approved: plan}` and `{artifact: notes}`. Ordinary files do not authorize approved scope. If no path is given, the compiler allocates a run-specific path, with a revision segment for snapshots. Custom paths must satisfy the same isolation rules. The author chooses which inputs to request; approval does not automatically inject a plan.

Stage `objective` can bind the original request, a working artifact, an approved snapshot, or `{text: ...}`. Bind at initial entry or on a change of stage, not on a self-transition or resume. No declaration inherits the current objective. The original request stays immutable.

For composed file outputs the Host records a private publication intent before changing files. The commit marker shares the stage transaction. At startup and before reuse, undo uncommitted outputs and retain committed outputs. Only recover recorded destinations in the original workspace, checked against the frozen definition. Do not scan for orphan backups. If ownership is uncertain or the workspace is unavailable, keep the intent for retry and block the affected run rather than overwrite edits or fail startup. Publication requires same-directory hard links; unsupported volumes fail the submission. This is process-crash recovery, not isolation from concurrent readers or a guarantee against storage failure.

If the output directory cannot be verified during recovery, identify the workspace-relative directory and ask the user to restore it before retrying.

Permanent session deletion discards pending publication rather than rolling
back user-visible files. After the deletion commits, silently remove the
registered private temporary and backup names, including an original backup.
Do not change the public output, scan the directory, or remove replacements.
Retry verified private cleanup at startup if the workspace was offline. A
failed deletion retains the original recovery intent.

Global and stage budgets apply together. Omitted composition limits are unlimited. Revisiting a stage retains its cumulative usage. Tokens belong to the stage that executed the turn, even when a later stage is already selected. A technical failure or blocked report is not an automatic retry.
Run controls edit the global budget. A submitted immutable artifact still restricts user changes to scope; a declared stage transition can bind the approved objective.

## Bound objectives, checkpoints and run details

`objective: fromRequest` binds the run input as its durable objective. Composed runs do not create a second session Goal record. Runs without the binding may show a request and progress when the Goal overlay is selected; they still persist their execution and decisions as ordinary workflows. Frozen legacy Goal runs and existing session Goal records retain their own compatibility path.

Only a currently claimed work stage of an objective-bound multi-round composition may call `GoalCheckpoint`. A last allowed round keeps working or closes out rather than scheduling a round it cannot run. The Host stores the optional appointment against that run. A registered completion notification is not replaced by a timer. At settlement either exhausted limit cancels the appointment; raising a limit does not start work. Manual control, stopping, replacement and closure invalidate the old appointment. An idle scheduler uses the exact run and revision, never interrupts another run, and consumes the appointment only with a new Host claim. Approval and manual Start are independent.

The existing Goal-overlay bar is the only composed Goal surface. Its inline details show the frozen current gates and run budget/usage. A workflow that can advance to another round can edit its budget even when its current limit is one; a single-round workflow cannot enable continuation by raising a limit. Objective edit locks and versioned approvals still apply.

## Upgrade and verification

A composed objective stores its acceptance text separately from artifact checks. Only the initial live claim of a newly created run can initialize it through `InitializeGoalAcceptance`. The Host consumes that one-time authority on initialization or a user edit. Later claims read the stored text; existing runs without text remain editable only by the user. Details are read-only; acceptance, objective and budget edits use the run editor and its revision check.

Schema 37 adds workflow tables and gate actions; schema 38 allows a parked Goal to coexist with a foreground Plan without sharing an execution claim. The Host backs up each previous schema before migrating and preserves existing runs and plans. Use a compatible pre-upgrade backup when returning to an older Host. A mode bundle is not a copy of its run history, approvals or tool grants.

Schema 41 records which accounting policy each workflow uses. Existing counts
and in-flight decisions are preserved; existing runs retain their previous
accounting policy. New composed runs count logical workflow rounds. Decision
and queue protection apply to both policies.

See the [design decision](../../adr/mode-definitions.md) and [offline workflow acceptance](../06-delivery/e2e/plans-goals-automation.md#e2e-mode-composition).

**Unreleased note:** Start a composed mode from an Agent, Plan, Goal or blank template, then combine stage permissions, explicit approvals, continuation and view overlays in its YAML.
