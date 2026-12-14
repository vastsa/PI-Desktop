# PR #2732: YAML field combinations and author intent

This matrix specifies 158 compiler and Runtime cases and 25 additional catalog and Host cases. A Host wait, denied claim, or rejected tool request is an asserted outcome, not a YAML parse failure.

## Run and scope

From the candidate worktree, use its linked dependencies, matching built JS packages, Node 24 and its Rust Host. Set `PI_SCRATCH_DIR` to an existing scratch directory and `PI_DESKTOP_HOST_BIN` to the candidate executable. No install, provider, account or Desktop launch is needed.

```bash
export TMP="$PI_SCRATCH_DIR" TEMP="$PI_SCRATCH_DIR" TMPDIR="$PI_SCRATCH_DIR"
export pnpm_config_verify_deps_before_run=false
pnpm --filter @pi-desktop/agent-runtime exec vitest run src/mode-composition-matrix.test.ts
node --test scripts/e2e-mode-composition-matrix.mjs
```

- [Vitest matrix](../packages/agent-runtime/src/mode-composition-matrix.test.ts): every row goes through strict YAML reference reading and the real bundle parser. **112** also exercise the Runtime with validated, synthetic claim data; this checks what the Runtime accepts and shows, not who can issue that claim. The other **46** test compilation/diagnostics only.
- [Host matrix](../scripts/e2e-mode-composition-matrix.mjs): each named case saves a custom YAML bundle through the Desktop catalog, configures a session with its v2 snapshot, and starts a real Host claim. Each gets its own removable workspace, catalog, database, home and agents directory. Turns, submitted bytes, decisions and token charges are explicit RPC inputs. No model writes the responses.
- Exhaustive **within** the finite sets below, not across every YAML field at once. The input matrix uses one approved ID; arbitrary paths, texts, limits, graphs, and resource trees have representatives. No UI rendering, sidecar dispatch, builtin recipe acceptance or migration results are inferred here. The existing three builtin and five sidecar acceptance paths are separate, not included in the counts.

## Finite inventory: compiler and Runtime (158)

| ID | Dimensions | Cases | Expected outcome |
| --- | --- | ---: | --- |
| P | `inspect`, `work` × all subsets of `{goal,todo,background}` | 16 | All eight subsets survive each permission: empty, three singletons, three pairs, all three. No implicit objective, repeat, gate or tool grant. The live stage level is respectively `contract` (composed inspect) or `agent`; the custom mode never gets builtin-Agent-only tools. Omitted inputs/output become request/reply. |
| IO | `reply` or `artifact:notes` × with/without output `history` × all 16 subsets of `{request,objective,history,approved:scope}` | 64 | All compile after an approving producer. The rendered input block contains exactly the selected material, never the ungranted raw turn input. The primary output determines reply vs submission instructions. Only **output** history makes the visible reply eligible as a handoff. Each row also toggles the approved grant in the wire data: an undeclared or missing required approved input is rejected. These extra assertions are not extra cases. |
| G | `require`, `check: artifact:nonempty`, `approve` × working/snapshot × matching artifact output/reply output | 12 | 7 accepted, 5 rejected; truth table below. Gate normalization retains the named artifact/action. |
| T | With/without a working-file gate × with/without `repeat: whileIncomplete` × with/without `next.onUnmet: study` | 8 | 5 accepted, 3 rejected. With no unmet branch all four gate/repeat choices compile. An unmet branch requires a gate **and** absence of repeat. A gated unmet self-edge is a valid retry, not a forbidden pass cycle. |
| PGI | Literal `prompt: review`/ordered local prompt keys × no guidance/local + registered guidance × `inputs: []`/`[request]` | 8 | Only prompt selection changes standing text; only guidance selection adds reminders; only the grant adds request data. In `prompt: [second, review]`, local `review` is text. In `guidance: [helper, review]`, `review` remains the registered reminder. Neither form changes inspect permission. |
| C | Seven claim states for ordered conditional guidance | 7 | Map order is last/history/first. First of two → first; only turn → last, first; first unlimited → first. On entering a **later** stage: middle + history → history; last + history → last, history; last without handoff → last; unlimited without a history grant → none even though the prior stage declares history output. Standing text remains in every case. |
| B | Each field inside an explicit `budget` map: omitted, finite, or `null` | 9 | Both dimensions are independent. An omitted field in the map defaults to 20 turns or unlimited tokens; explicit `null` makes that axis unlimited. Finite limits (3 turns, 7 tokens) appear in budget guidance without a Goal overlay. Omitting the entire map is separate and defaults both axes to unlimited. |
| F | `roundReplyFallback` false/true × absent/present visible reply | 4 | Only true + no visible reply surfaces the **accepted** summary, once. Taking the fallback does not fabricate a handoff; an existing visible reply is not replaced. Does not simulate a model/tool round. |
| K | Working ID absent/present in `context.onEnter` × absent/present in `context.onCompaction` | 4 | With an event reader: missing on entry gives a notice, not a failed gate. Compaction reads current bytes only when selected; a later turn in the same compacted stage gets fresh bytes, not an entry replay. Neither selected → zero reads. |
| X | 25 individual declarations with conflicting fields, bad references or unsupported syntax | 25 | Each fails on the field and reason listed below; not a catch-all expectation of any exception. |
| R | Private triage role with `tools: Read, Hypothetical` in inspect | 1 | **Actual nonblocking parser warning:** `ignoring unknown tool "Hypothetical"`. The role keeps Read only, globals stay off, and the stage remains inspect. Fix the role's tool name; do not reject the mode. |

### Gate table (G)

Columns refer to the **gate target**, not the stage permission. A “reply” stage has no artifact output; it can still check an existing working file. `check` below means the registered `artifact:nonempty` check.

| Gate | Working, matching output | Working, reply | Snapshot, matching output | Snapshot, reply |
| --- | --- | --- | --- | --- |
| `require` | Accept | Accept | Accept | Reject: not this stage's snapshot output |
| `check` | Accept | Accept | Accept | Reject: not this stage's snapshot output |
| `approve` | Reject: not snapshot storage | Reject: wrong storage **and** no matching output | Accept | Reject: not this stage's snapshot output |

## Finite inventory: actual catalog and Host (25)

**U (10):** one inspect stage with a versioned `scope` output, required `Decision` heading, nonempty check and last `approve`. The first column is a normally settled turn with **no `CompleteStage`**. The second is an explicit submission missing the heading. Neither is reviewable; neither grants an approved input.

| Authored policy | No submission | Failed `require` on submitted bytes |
| --- | --- | --- |
| No repeat or unmet branch | Wait `turn_end`; no continuation | `blocked`, wait `turn_end`; no continuation |
| `repeat: whileIncomplete` | Another draft turn; next valid submission is r1 | `blocked`, wait `turn_end`; **no** automatic retry |
| `next.onUnmet: draft` | Another draft turn; next valid submission is r1 | `goto` draft; next valid submission is r2 |
| `next.onUnmet: finish` | Finish without a review or continuation | `finished` **with `unmetReason`**; not a successful review |
| `next.onUnmet: {stage: triage, approval: manual}` | Wait for Start, not artifact approval | `awaiting_approval` **with `unmetReason`**; decision is Start, not artifact approval |

Both manual-triage rows start without a revision and get `{}` in the triage claim. A failed check is not a user rejection with revision feedback. Count: 2 triggers × 5 policies, not the number of internal RPC calls.

| ID | Cases | Expected and observed |
| --- | ---: | --- |
| A: reviewed pass × `none`/`manual` start | 2 | Goal + background visibility, no Todo; Host denies Write in inspect. Pre-approval host claim refused. Approval of r1 continues for `none`; for `manual` it only unlocks Start(r1). A host claim or unversioned Start cannot substitute. Work receives exact approved bytes, no undeclared handoff. Under session Ask a **separate** Write permission request is denied, no file is created, and a plain reply finishes. |
| N: ungated reply/artifact × missing `CompleteStage` | 2 | Same manual `onPass`, no repeat: reply reaches `record`, waiting for Start; artifact-only remains in `draft`, waiting for submission without a decision. Neither continues automatically. |
| B: per-run turn cap, token cap, neither cap | 3 | Two stages, 2 + 3 tokens. `(2,null)` and `(null,5)` each exhaust after round 2 and refuse the next claim. `(null,null)` continues, then explicitly finishes on round 3. The next stage receives the declared draft handoff, not a later reply from a stage without history output. |
| R: private team, skills, shared prompt and working template | 1 | Catalog reads the private prompt; private-only returns `triage`. Opting into globals adds `peer` without shadowing private `triage`. Only enabled, mode-scoped `glossary` is loadable; a stale `retired` selection is refused. Host seeds the working file. The inspect/reply stage gets no workflow inputs, cannot Write or submit `notes`, but can pass require/check on the existing file. |
| V: no headings, whitespace-only submission × working/snapshot × require/nonempty | 4 | Both `require` rows finish: the artifact exists and no headings were requested. Both `check` rows report empty, wait and do not continue. A snapshot without an approval gate does not itself request review. |
| M: 1 turn + approved r1 + manual start + budget edit | 1 | Start(r1) hits `MODE_BUDGET_EXHAUSTED`. Editing **this run** to `(null,null)` leaves the catalog budget at 1, preserves the pending Start(r1), and dispatches nothing. Explicit Start(r1) then succeeds, without resetting accounting. |
| E: blocked report / technical error on a gated retry edge | 2 | Neither takes `onUnmet`. A completed turn with a blocked report waits `blocked` (one round); a failed turn waits `error` (zero completed rounds). No decision or host claim. |

## Reading a conflict report

**Informational** means the combination works; no new diagnostic is implied. **Caution** means a legal combination may not do what the author expects, not that the parser warned. **Warning** in R above was actually emitted. **Blocking** below means no new executable definition; it does not mean that an already running Host is waiting. Distinguish a contradictory data/authority/flow declaration from a perfectly reasonable request that v1 simply cannot express.

### Accepted combinations sometimes mistaken for errors

| User example | Actual outcome and what to do if a different result is needed |
| --- | --- |
| “Show background work during read-only review” or “work without a Goal panel” (P/A) | **Info:** overlays are views, not grants, repeat or decisions. Keep the combination. Use a work stage for authorized edits, not an overlay. |
| “Read history but don't publish this round” / “publish a handoff without replaying history” (IO/B) | **Info:** reading and writing history are independent. Select `[reply, history]` or `[artifact:notes, history]` on the **producer**, `[history]` on the **consumer** if both are wanted. Empty history need not be present in a claim. |
| “A fixed checklist needs no request” / “use approved scope only” (IO/PGI) | **Info:** `inputs: []` and `[approved:scope]` can both be useful. Approval does not broadcast bytes to every other stage. Declare only the material the stage needs. |
| “My local `review` guidance should override the built-in” (PGI) | **Caution:** lists keep the registered guidance; scalar prompts are literal even when they look like a key. Use a distinct local guidance key or `prompt: [review]` for the local instruction. |
| “Remind me on the final unlimited round” / “use `firstTurn` on every stage entry” (C/B) | **Caution:** unlimited has no last turn; first means first round of the run. No matches is legal. Use a finite turn limit for a last-turn reminder or standing instructions on the new stage. |
| “Silence summary fallback but retain a reviewer handoff” (F/IO) | **Info:** fallback controls only the substitute chat reply. Use `roundReplyFallback: false` and history output; do not disable handoff collection just to suppress that reply. |
| “Restore a working note after compaction without requiring it for completion” (K/R) | **Info:** missing content is a notice; an inject isn't a gate. Add `require` if completion depends on existence/headings. Shipping a role, skill or template doesn't grant Write. |
| “No gates: just chat and advance, but also produce a file” (N) | **Caution / brief mismatch:** for an artifact output the generated brief says “it completes when this turn ends”; the Host actually stays in the stage. Submit the declared file with `CompleteStage`, or choose reply output if a normal turn should advance. The test pins Host behavior, not the misleading wording. |
| “Retry an explicitly failed evidence check” (T/U/E) | **Caution:** repeat handles an incomplete normal turn, not an explicit failed gate. Use a gated `next.onUnmet` self-edge **instead** of repeat. Neither option makes technical errors or blocker reports retry automatically. |
| “Stop if evidence is inadequate” (U) | **Info:** `onUnmet: finish` is a legitimate terminal non-success, not approval. Use a repair or manual triage branch instead if the run should remain open. |
| “Verify this existing report without owning its output” / “empty evidence should fail” (G/R/V) | **Caution:** a reply stage can check a working file. `require` without headings proves existence, not nonempty text. Even a seeded template can pass both structural checks. Use `artifact:nonempty` for nonblank text, and human review or a separate verification process for truth. |
| “Approve this exact plan but don't start work or switch to Auto” (A/M) | **Info:** use snapshot approval **and** `onPass: {stage: record, approval: manual}`. `none` omits only the second decision. Edit the run budget if exhausted, then Start the approved revision. Neither approval, Start, prompts nor a larger budget substitutes for tool permission. |

### Blocking combinations in the finite products (G and T)

| User example | Observed authoring error | Workaround |
| --- | --- | --- |
| G: approve a mutable working draft that **is** the output | `approve: approval requires snapshot storage` | Submit a snapshot to a `{runId}/{revision}` path and approve those immutable bytes. |
| G: reply only, but approve an existing working file | Wrong storage **and** `must refer to this stage's snapshot output` | For a decision on bytes, make the snapshot the stage output. For simple pacing, use a manual next stage; no artifact approval is then claimed. |
| G: `require` an earlier snapshot while replying | `require: must refer to this stage's snapshot output` | Require headings on its producing stage. Consume the approved bytes later via `approved:ID` if review is required. |
| G: `check` an earlier snapshot while replying | Same output mismatch on `check` | Run the check on submission. If checking mutable workspace state is the intent, declare a working artifact. |
| G: approve an earlier snapshot while replying | Same output mismatch on `approve` | Place approval last on the producer; use manual Start later if only a separate go-ahead is needed. |
| T: onUnmet self-edge with no gate, no repeat | `next.onUnmet: requires a gate` | Declare a real check, or use repeat for an unfinished turn. |
| T: onUnmet self-edge with no gate **and** repeat | Requires a gate **and** `repeat: cannot combine with next.onUnmet` | Keep repeat alone, or add a gate **and remove repeat** to route failures. |
| T: gated self-retry **and** repeat | `repeat: cannot combine with next.onUnmet` | Choose the gated unmet branch for a fresh retry after failure; retain the run-wide limit. |

### Individual blocked witnesses (X, 25)

Field fragments below stand for YAML in the relevant stage unless marked as root fields. **Constraint** is a supported feature used outside its validation rules. **Unsupported** means no such expression or spelling exists in composed manifest v1, not that the author's intent is wrong.

| User example | Why it blocks (field/reason) | Workaround |
| --- | --- | --- |
| “No output channels”: `output: []` | Constraint: `output` needs one primary | Omit it for default reply; turn off summary fallback if appropriate. |
| “Just keep a handoff”: `output: [history]` | Constraint: history is an optional addition, not a primary | Use `[reply, history]` or `[artifact:notes, history]`. |
| “Both reply and file are primary”: `output: [reply, artifact:notes]` | Constraint: two primaries | Select the artifact; use an ordinary visible reply or the accepted-summary fallback for chat. |
| “Submit two different artifacts in this stage” | Unsupported multi-output: `output` needs one primary | Split submissions across stages, or use sections of a single artifact. |
| `inputs: [objective]` without objective binding | Contradiction: `inputs[0]: objective has no binding` | Bind `objective: fromRequest` at the root, or select `request`. |
| `inputs: [approved:notes]` for working storage | Contradiction: `inputs[0]: expected a snapshot artifact` | Bind an approved snapshot; if current working notes are wanted, use context. |
| Both approval and rejection lead to the stage requiring `approved:scope`, even with manual Start | Contradiction: `approved:scope can be reached without approval` | Route rejection to a revision/triage stage without that grant. Only the pass path supplies approved bytes. |
| `gates: [{approve: scope}, {require: scope}]` | Constraint: `approve` must be last | Check content first, then request review. |
| `require: absent` with no such artifact | Contradiction: `gates[0].require: unknown artifact absent` | Declare it with a valid path, or correct the reference. |
| `check.name: all-tests-pass` | Unsupported check: `unknown registered check` | Keep CI verification external and review its evidence; `artifact:nonempty` checks text, not test success. |
| “Ask before continuing”: `gates: [{ask: user}]` | Unsupported composed gate: `gates[0].ask: unknown key` | Use manual Start to pace the transition, or `approve: ID` for versioned review. |
| `onPass: {stage: end, approval: auto}` | Unsupported spelling: `.approval: expected manual or none` | Use `none` or the scalar `end`; session Auto is a separate policy. |
| “Pass back to this stage, but stop for a click” | Constraint: `.next.onPass: cycle` even for a manual start | Model unfinished work with repeat or a gated unmet self-edge; for a fixed second pass use another stage. |
| “Branch when history exists”: `next: {if: hasHistory, onPass: finish}` | Unsupported expression: `next.if: unknown key` | Use conditional **guidance** for reminders. For an actual transition, use the result of a supported gate. |
| `guidance: [{when: 'tokensUsed > 2', text: Wrap up}]` | Unsupported predicate: `.when: unknown condition` | Select a supported condition or `budgetInPrompt`; use `maxTokens` for a hard limit. No arbitrary token-threshold reminder. |
| “Insert raw input in the last-turn rule”: `{{run.input}}` in conditional text | Constraint: `.guidance[0]: {{run.input}} is not allowed here` | Select request/objective via `inputs`; keep the reminder as instructions referring to that data. |
| Only `guidance: [review]`, no prompt | Constraint: `prompt: expected nonempty text` or list of keys | Add standing stage instructions; a conditional reminder may never match. |
| `prompt: [typo]` with no such local key | Invalid reference: `.prompt: unknown prompt key typo` | Define the key, fix its spelling, or use a scalar for literal text. |
| `guidance: {firstTurn: typo}` with no local key | Invalid reference: `.guidance.firstTurn: unknown prompt key typo` | Define the key or use inline `{when: firstTurn, text: ...}` in the list form. |
| `context.onCompaction: [scope]` for an immutable snapshot | Contradiction: `read immutable snapshots through approved inputs` | Use `inputs: [approved:scope]` after review; use context IDs for working artifacts. |
| “Pre-fill revision one”: snapshot plus `template` | Contradiction: `artifacts.scope.template: snapshots are created by submission, not seeded` | Seed a working artifact. Submit the actual reviewed bytes as a snapshot. |
| `storage: snapshot` with `path: notes/{runId}/working.md` | Constraint: `artifacts.scope.path` needs a distinct revision segment | Use e.g. `scope/{runId}/{revision}.md`. |
| Put `budget: {maxTurns: 1}` **inside** a stage | Unsupported stage-local limit: `.budget: unknown key` | Set a root/shared budget. Use separate runs for independent limits; changing stages is not a reset. |
| Root `budget: {maxTurns: 0}` to disable continuation | Constraint: `budget.maxTurns` must be an integer from 1 to 10000 when not null | Use a single non-repeating reply stage, a manual next stage, or a positive run cap. Null means unlimited, not zero. |
| Declare `agents/triage.md` but don't supply the role document | Contradiction: `subagents[0] (agents/triage.md): was not read` | Supply the named private file or remove the reference. An empty private team is valid; do not substitute a global role by accident. |

## Strict branches and user interruption

| ID | Scenario | Required result |
| --- | --- | --- |
| I1 | Strict Agent; remove `onPass` or `onInterrupt` | Exact missing-field error; the valid no-gate version runs without `onUnmet`. |
| I2 | Strict gated stage with or without `repeat` | Require `onUnmet` only without repeat; `wait` preserves the existing unmet waiting behavior. |
| I3 | Existing manifest v1 and frozen snapshot | Preserve validation, shorthand, and ordinary abort semantics. |
| I4 | Built-in or custom Plan: approve or reject, then Composer Stop | Hold the actual model reply; stop the exact Plan without another reply or a new approval. Switch to Goal in the same chat. |
| I5 | Stop after settlement or while the target changes | Retire the same eligible stage after its reply settles; do not interrupt a new run, stage or turn. |
| I6 | Goal: Composer Stop, then resume and remove | Preserve run identity and round count until deliberate Remove; no automatic continuation after removal. |
| I7 | Goal overlay: confirm Stop run | Interrupt its active reply and close the run without presenting it as successful. |
| I8 | Pending approval or manual Start; change mode, queue a message and use Send now | Retain the exact decision revision; no out-of-order dispatch or implicit authorization. |
