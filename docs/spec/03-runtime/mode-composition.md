# Compose a mode workflow

## Built-in modes in local Desktop sessions

New local turns using the existing Agent, Plan, and Goal picker entries use
composed recipes with shipped workflow rules and editable prompt fields. Agent finishes after a normal reply, Plan
reviews a versioned proposal and needs a separate Start decision, and Goal
continues under its budget until its evidence gates pass. The session keeps
its built-in identity and tool permission policy. Goal retains its claim when
the input preference resets to Agent. Existing runs retain their saved snapshot.
In **Settings → Modes → Prompt**, edit one box per named field. To add a field, enter its name and select its stage; deleting a field removes its references. Add a replacement before deleting the last field used by a stage. Save to use the new text in new runs. To edit the workflow itself, copy it to a new custom mode ID.

Declare named text in a top-level `prompts` map, including at the end of the YAML. Use `prompt: [goal-1]` for ordered instructions and `guidance: [budgetInPrompt, local-check]` for optional guidance. A new local name in either list appears as an empty box in **Prompt**; fill it before saving. Registered guidance such as `budgetInPrompt` needs no local text. Scalar prompts still work. Invalid saves show a field path and reason below the YAML editor. None of these fields grant tools or approve work.

Use `prompt` for standing stage instructions and `inputs` for claim-bound material, not commands. Use a `guidance` map to bind each condition to one key from `prompts`, for example `guidance: {firstTurn: goal-start, hasHistory: goal-review, lastTurn: goal-final}`. Define all referenced keys. Matching entries contribute their text in declaration order; missing keys are errors, not literal instructions. The list form (including `{when: lastTurn, text: Verify the remaining criteria.}`) remains supported. `lastTurn` matches when exactly one budgeted turn remains. `hasHistory` requires a nonempty handoff list in the current claim. `firstTurn` matches zero completed rounds in the entire run, even with an unlimited budget. Entering a later stage does not reset it. A one-round run matches both `firstTurn` and `lastTurn`. Edit the condition or text in YAML. String references remain unconditional for compatibility. Reminders cannot alter budgets, permissions or decisions.

The mode's **Skills** tab manages its own `skills/` folder, not global skills. Enabled skills from the selected mode, current project and global catalog are available independently; switching projects does not expose the previous project's private skills. Skill discovery does not bypass tool permissions.

Each Settings → Modes row has its own enable switch, initially on. The preference lives in `~/.pi/modes/.availability/mode-<id>.json`, not in the recipe. Disabling a mode removes it from chat choices and blocks new user input in stale sessions, including queued dispatch. If all modes are off, choose one in Settings before sending. Switching off does not stop, remove, or rewrite an existing run; host continuations still use its saved snapshot.

In Settings → Modes, choose **New mode**, enter an unused ID, and choose **Blank**, **Agent**, **Plan**, or **Goal**. The choice creates an editable draft. Saving writes a separate versioned bundle; neither choosing a template nor changing an icon grants authority or starts a run.

- **Blank** starts with a single inspect stage and no output artifact or automatic rerun.
- **Agent** starts with one work stage that replies and finishes.
- **Plan** starts with read-only drafting, versioned approval, and a separate start decision.
- **Goal** binds the request as an objective, verifies evidence, and can continue under a shared budget.

Manifest version 1 is compiled to a v2 execution snapshot. Legacy Markdown and unversioned YAML keep their v1 execution rules. Open or duplicate them in their original format. To adopt the new syntax, save a separate ID; do not replace an existing manifest while migrating its private prompt, delegates, skills, templates, or related files.

Open a legacy mode to preview incompatible field paths. Shell gates need a registered check; a generic ask is not versioned artifact approval. Legacy loops and gate retries need separate repeat and unmet branches, and inspect has stricter tool permissions than contract. These are migration diagnostics, not errors in the original mode. If the workflow cannot be mapped safely, keep running the original. Use **New mode** and a different ID to save a reviewed workflow without converting either document in place.

## Example: bounded read-only review

```yaml
version: 1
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
```

The optional promptFile and private resource references use the existing mode bundle rules. Each stage selects its inputs: request is the original request; objective is the bound task; history contains only declared handoffs; approved:ID identifies the latest approved immutable submission. The Host retains the definition, scope, budgets and decisions across turns. It does not replay a running turn after restart.

## Approval and gates

1. Submit a snapshot artifact from the drafting stage. The Host records its exact content and revision. View that revision in the review panel before approving it.
2. Reject it to follow the authored unmet branch. In the review panel you may add up to 4,096 UTF-8 bytes of feedback. The revision stage receives the exact rejected bytes and that feedback as reference data. This does not authorize execution or modify the original request, objective, or history. A later submission has a new revision; a stale or expired decision cannot approve it.
3. With manual start, approval only unlocks the start decision for the exact approved artifact revision. Use **Start work on revision N** to continue. The Host rejects a missing or mismatched revision, even after a restart. Manual transitions without an artifact approval use **Start work**. With automatic start, a successful approval may schedule the next claim.
4. Work reads the approved bytes from its claim, not a workspace copy. Approval and start never override tool permissions.

Workspace artifact paths are relative and contain a {runId} directory. Snapshot paths also contain a {revision} segment. require checks the declared artifact and required headings. The registered artifact:nonempty check verifies that the artifact contains text. These checks do not establish whether the text is true. A composed inspect stage can use Read, Glob, Grep and CompleteStage; a work stage keeps session permissions. Legacy Bash gates are not silently translated into composed checks.

When a stage passes or submits an artifact for approval, its accepted `CompleteStage` summary becomes a chat reply only if the round produced no visible reply. The Runtime does not request another model response or append a second handoff. Set `roundReplyFallback: false` on a stage to suppress this fallback. An unmet check, blocked report, cancellation, or error is not a successful reply.

## View controls and budgets

The UI icon and overlays change presentation only. Goal progress, Todo and background work can be selected independently. Todo and background work share one dock and can coexist with Goal progress. Without a Goal overlay, an ordinary running workflow has no progress or control bar. A pending artifact approval or manual stage start shows its own inline card above the task dock, regardless of the mode ID or overlays. It disappears when the decision is resolved. With no turn limit, the round label has no denominator.

Use `repeat: whileIncomplete` to repeat an unfinished round, or `next.onUnmet` on a gated stage to handle a failed check or a normal turn without a submission. New definitions cannot declare both. Missing a submission never grants approval. Without an unmet branch, a failed check waits. Use `context.onEnter` and `context.onCompaction` to read back named working artifacts; approved inputs still require a Host-bound revision. Existing runs keep their frozen snapshot.

The turn/token budgets are shared across the run. An unmet result can enter the next stage or retry the current one with a fresh turn, without resetting accounting. A technical failure or blocked report is not an automatic retry. Edit budgets through the run controls. Once a composed run submits an immutable artifact, it cannot change its bound objective in place; create a new run for a different scope.

## Upgrade and verification

Schema 37 adds workflow tables and gate actions. The Host backs up schema 36 before upgrading and preserves existing runs and plans. Use the pre-upgrade backup when deliberately returning to an older Host. A mode bundle is not a copy of its run history, approvals or tool grants.

See the [design decision](../../adr/mode-definitions.md) and [offline workflow acceptance](../06-delivery/e2e/plans-goals-automation.md#e2e-mode-composition).

**Unreleased note:** Start a composed mode from an Agent, Plan, Goal or blank template, then combine stage permissions, explicit approvals, continuation and view overlays in its YAML.
