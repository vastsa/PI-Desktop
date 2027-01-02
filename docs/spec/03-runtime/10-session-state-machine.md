# 10. Session, Plan, and Goal State Machine

## 0. Durable operating mode versus live planning state

Each session persists one operating mode: `agent | ptc | plan | goal` or a
custom id. There is one pi Agent. PTC has inactive planning state, needs no
mode snapshot, and may enter Plan by the same controls as Agent. An inactive
planning update alone must not switch it to Agent. Approving a plan continues
in Agent. Live planning state and execution status are host/runtime projections.
Only Plan negotiates a new proposal. Legacy Goal approvals retain their `kind`
for history. Neither Agent nor PTC offers `EnterGoalMode` or `SubmitGoal`.

```text
Agent or PTC / inactive
  -- user selects Plan while idle OR Agent calls EnterPlanMode --> Plan / planning
  -- user selects Goal while idle --> Goal / inactive (staged run on send)
Plan / planning
  -- SubmitPlan (title, markdown, question) --> awaiting_approval
Plan / awaiting_approval
  -- approve(permission mode) --> Agent / queued, same Agent continues
  -- reject | expiry | abort | crash | persistence failure
       --> Plan / planning
Agent / queued
  -- dispatcher starts --> Agent / running
Agent / running
  -- complete | fail | abort --> Agent / inactive
```

Plan retains the permission selector. Bash requires confirmation in `ask` and
`accept-edits`, but not in `auto`. Host denies Write/Edit and limits plugin
tools to declared plan-safe actions. See the [policy matrix](03-tools-and-permissions.md).

Goal is carried by **a staged run plus one persisted session goal** (issue
#1995). A Goal send starts the staged run as it always did, and then records
that run's objective as the session's goal record: an existing open goal is
edited to the new objective, a paused one is resumed, and a final one is
replaced — so there is never a second "start goal" entry point. Once a Goal
occupies the Task Slot, an ordinary user prompt starts a Goal run bound to that
existing Goal and preserves its objective, acceptance criteria, revision, and
remaining budget instead of replacing it. The run state
machine stays authoritative for execution; the goal record owns the
longer-lived contract — status (`active | paused | achieved | abandoned`, the
last two final), the budget, the usage counters, the last run that carried it,
and the next resumption deadline. Every goal mutation is a revision
compare-and-swap, so a stale window can never overwrite a newer decision.
Completion evidence is model-reported: the Host audits the structure of a
checkpoint, it does not independently verify that the work was done.

After Agent Host accepts a due goal's continuation, Desktop clears its
resumption deadline. If the clear fails, Desktop reports the error without
pausing the goal or writing a replacement deadline. The run claim guards
against a duplicate turn if the deadline is still due on the next tick.

Mode and permission changes through the generic UI/session API remain idle-only.
Desktop model-only configuration is the narrow exception in spec 13 §4: it
preserves the durable turn/execution and applies at the next normal request.
Approval is not a generic tool permission: it is a separate
host-owned state transition. A host restart interrupts every pending approval
and queued/running execution field without replay; an already-approved
interruption keeps the durable session in Agent.

## 1. Session status

```text
idle <-> running <-> waiting_permission
           \/ aborted
           \/ error
```

| status | meaning |
|---|---|
| `idle` | no active turn |
| `running` | model/tool turn active |
| `waiting_permission` | blocked on user permission decision |
| `aborted` | terminal for current turn (then returns idle) |
| `error` | terminal for current turn (then returns idle) |

## 2. Turn lifecycle

```text
accept_prompt
 -> turn_start
 -> streaming
 -> (optional tool_loop)
   -> permission_maybe
   -> tool_exec
 -> turn_end
```

A turn reaches one of three terminal reasons — `completed`, `aborted`, or
`error` — matching the `aborted` / `error` rows in section 1. The terminal
reason is decided once: an abort records its decision before the cancel request
is issued, so a later `agent_end` cannot restate an aborted turn as completed.
Terminal events are attributed by turn identity, not by session: a terminal
event whose turn no longer owns the session changes neither the current turn's
state nor its resources, and late message and tool rows are still recorded as
history. The host announces the terminal state once per started turn through
the `session:turnEnded` plugin event (see ADR 0252,
`docs/adr/0252-plugin-host-turn-end-event.md`).

A steering input is judged by the same identity: one that names a turn which was
cancelled, has started finalizing, or no longer owns the session is refused as a
turn that has ended.

## 3. Transition rules

1. Only one active turn per session
2. A direct host prompt is rejected with `AGENT_BUSY` while
   running/waiting_permission. The renderer's Send-while-running path pushes
   the next prompt into the Host-owned turn queue (schema v15, D375 / D386 /
   ADR 0213) through `agent/queue/push` and mirrors the durable entries from
   `agent/event/queueChanged`; the Agent Host module releases one ordinary
   entry after request settlement, holds a restored queue until the owner attaches, and appends an
   entry to the priority block on `agent/queue/prioritize`, so normal user sends do not
   surface `AGENT_BUSY`.
3. A graceful stop completes the current assistant/tool boundary as a normal
   `completed` turn before the renderer releases a queued prompt.
4. Abort from running or waiting_permission is allowed. Renderer smart Stop
   removes an unanswered root user row and restores its session/turn-scoped
   pre-serialization composer snapshot; once assistant text, thinking, or any
   tool row begins, abort preserves the partial transcript and restores no
   draft. The snapshot keeps structured file/image references and is never
   reconstructed by parsing model-facing `@path` text.
5. A local permission remains in `waiting_permission` until explicit allow,
   deny, cancellation, or host shutdown; an explicit deny then moves to tool
   denied and the agent may continue or end based on runtime handling
6. A session stays busy across finite background work, recovery, result
   handoff and automatic turns. A physical terminal with `requestPending`
   keeps the session running and retains delegate permissions. `requestTurnIds`
   identifies active groups on start, terminal and session-list bootstrap.
   `request_idle` releases a drained wait without inferring a successful reply.
   For a Goal, only a normal terminal with no automatic work left for its
   request counts a round. Each physical turn still accounts for its tokens.
   A trusted result retains its root's run identity; it cannot start, replace
   or unpause a Goal. Stop All pauses a matching Goal waiting between turns.
   Stopping the foreground alone does not revoke workers. Stop All suppresses
   delivery; a late receipt must not create another completion.
   A circuit breaker warning remains visible in the focused session even when
   a success notification would be suppressed. A rejected intent retries only
   the terminal write on transient Host failure, never the model prompt.
7. Changing the renderer's active project/session does not transition or abort
   any background session
8. A tool transition retains the originating session's persisted project root,
   or that session's own scratch root when it is temporary; it never adopts the
   newly active project's root
9. `session.endTurn` moves only a `running` turn to terminal. In that same
   transaction, an eligible unseen final `completed` inserts `task.completed`, unseen `error`
   inserts `task.failed`, and a result already visible in the focused current
   chat or any `aborted` turn inserts no notification (D117). Repeated terminal
   calls are no-ops. Renderer terminal lifecycle events update the transcript
   and turn result card; the sidebar terminal mark is derived only from the
   corresponding unread notification, never from `agent_end` alone.
10. Whole-session fork is idle-only. A Desktop message-scoped fork may copy
   a completed assistant prefix during a later turn, provided no indexed row in
   the prefix belongs to a running turn. The source continues; the child begins
   idle with no turn or waiting-permission state. Other busy forks return host
   `CONFLICT` / IPC `AGENT_BUSY`; native Pi keeps its ownership/idle guard.
   No refused fork produces a partial child.
11. Supplying `throughMessageId` changes only the snapshot boundary. Assistant
    Fork/Edit still creates a new idle session id with no shared turn,
    permission wait, runtime, or provider-cache state (D134).
12. `EnterPlanMode` and `SubmitPlan` each require a single-call assistant
    batch. `SubmitPlan` creates a `.pi/plan/*.md` artifact on initial
    submission (reusing and updating that file in place on subsequent revisions
    of the same Plan) and creates one pending `plan_approvals` row retaining
    the immutable Markdown snapshot and hash for that revision. Attempts to
    enter or submit the retired Goal proposal flow fail with
    `PLAN_GOAL_ACTIVATION_DISABLED`.
13. Only a matching `plans.resolve` can settle a pending proposal. Approval
    atomically transitions the Plan task to `executing` while preserving the
    session's Base Mode (`Agent` or `PTC`), stores the selected explicit
    permission mode, assigns an execution ID, and changes the row's
    `execution_state` to `queued`.
14. Approve and reject are the only resolution actions. Rejection and expiry
    close the pending row, then return the live state to editable `writing`
    planning while preserving Base Mode (`Agent` or `PTC`) and granting no
    execution tools. A pending interruption does the same; a queued/running
    interruption after approval preserves the session's Base Mode (`Agent` or
    `PTC`) and releases the task slot to `none`.
15. A competing direct prompt, Plan submission, configuration change or
    execution is rejected while the session has an active turn, pending
    approval or queued/running execution. Generic configuration is accepted only
    while idle; model-only changes during an actually running approved execution
    require the matching durable turn/execution and cannot alter its permission
    ceiling. Desktop model-only selection applies at the next normal request
    (spec 13 §4). While running, the renderer refuses entry into or exit from
    PTC without staging the mode change or altering the draft. Queue admission
    is not execution.
16. A later Plan turn may revise a rejected/expired/interrupted checkpoint by
    reusing and updating the session's single `.pi/plan/*.md` file in place,
    while recording a new immutable approval snapshot/hash per submission.
17. A terminal parent provider/stream error aborts leftover delegates and
    returns the session to idle so Continue is accepted. Parent idle with
    running delegates still keeps the turn open (D328 / D352). System-interrupted
    delegates settle as failed and remain manually resumable; explicit Stop and
    dispose remain non-resumable cancellations.

## 4. Persistence points

Message persistence is two-step per 04-data-storage §5 (D119): fsync'd
transcript-file line first, index transaction second.

- user message: on accept, including attachment kind/name/MIME/size and a
  content-addressed image ref when applicable; transient base64 is never a
  persistence field
- turn run row: on start + terminal `session.endTurn` update
- notification row: same transaction as an unseen completed/error terminal
  update; never for a visible-current result or abort
- assistant/tool messages: on message_end/tool_end. Electron retains each
  in-flight tool's metadata with its owning turn until the terminal event is
  persisted; delayed cleanup is scoped to that turn so a later turn's long
  `TaskWait` cannot lose its name, args, or duration. A completed tool row is
  replayed through `message_end` as a renderer recovery path, allowing a
  reload that dropped the running row to append the terminal message.
  The finished assistant snapshot is checkpointed before the outbox append;
  handshake awaits that drain before a cold `session.get` (D327). Renderer
  revalidation of a running or just-completed session stitches the
  bounded durable page onto the live snapshot in chronological order so older
  live rows stay before that page and the in-flight or not-yet-flushed tail
  stays after it (D317, D324). Live provenance is cleared only once that page
  already contains every live row.
- orphaned session restore: a live JSONL whose sessions row is gone is
  reinserted at host boot and on `session.appendMessage`; a queued outbox
  drains after that restore, and `session.delete` drops that session's
  outbox entries (D318)
- unanswered smart Stop: mark the turn aborted through the existing lifecycle,
  then atomically rewrite the transcript to the prefix before its root user row;
  the structured composer snapshot remains renderer-memory-only
- mode/project fields: on change
- temporary-session tool binding: a path-less session uses its own
  `<data_dir>/scratch/<sessionId>` root while keeping `projectPath` absent;
  Plan/Goal workspace validation continues to require a persisted project
- Plan submission: create or update the session's single `.pi/plan/*.md` file
  in place, record path plus an immutable per-approval snapshot/hash/size and
  the kind and structured title/question, and insert a `pending`
  `plan_approvals` row before the approval event
- Plan or legacy Goal approval: approval outcome, mode transition, permission mode,
  execution
  ID, and `queued` state in one transaction; reject/expiry/interruption retain
  the contract mode and return live planning to editable state
- startup recovery: transactionally interrupt pending approvals and
  queued/running execution states before serving RPC; abort associated running
  turns and never replay work
- fork snapshot: new transcript file plus one child session/index transaction;
  source persistence remains untouched; a message-scoped snapshot ends
  inclusively at the selected message

## 5. Acceptance

1. Busy session cannot start second concurrent turn
2. Abort is idempotent
3. waiting_permission is visible in UI status
4. sessions in two retained project tabs may run independently without
   transcript-event or workspace-root crossover
5. each unseen successful request produces at most one completion notification;
   suppress intermediate successes while ordinary queued work follows, retain errors,
   while a visible-current result or aborted turn produces none
6. a fork starts as an independent idle session; a busy Desktop source can
   fork only a completed assistant prefix outside its running turn
7. a message-scoped fork excludes later rows and begins with no source runtime
   or provider-cache state
8. a running session can queue removable FIFO prompts per session; Send now
   attempts steering without ending the turn, deferring delivery during
   compaction, while immediate Abort leaves the queue intact
9. Agent, PTC, Plan and Goal share one pi Agent. Selecting Plan and calling
   `EnterPlanMode` from Agent or PTC converge on planning. Approval resumes
   in the session's preserved Base Mode (`Agent` or `PTC`). Selecting Goal and
   sending input starts a staged run, not planning.
10. Contract policy gates Bash by permission mode and denies Write/Edit and
    non-plan-safe plugin actions even with `auto` or session grants. A Goal
    claim uses the frozen stage policy even after the input resets to the
    session's Base Mode (`Agent` or `PTC`).
11. `SubmitPlan` writes or updates the session's single `.pi/plan/*.md` file in
    place while recording an immutable per-approval snapshot/hash/size, keeps
    title/question structured, and only approve/reject can resolve its
    `plan_approvals` row
12. Expiry uses `PLAN_APPROVAL_TIMEOUT`; startup interruption, shell failure,
    and process recovery are fail closed, and restart does not replay pending,
    queued, or running work
13. The shipped Goal run requires evidence for completion through `CompleteStage`.
    A stored blocked completion report is replaced only by a new report; a
    report-less completion cannot finish that run.
    Scheduled Plan and Goal dispatch are rejected with
    `PLAN_REQUIRES_INTERACTIVE_SESSION`. While this request has automatic
    results outstanding, a completion or checkpoint attempt hands off without
    committing either transition. Otherwise a checkpoint (`goals.checkpoint`)
    can park a run:
    with `resumeInMinutes` the goal resumes on its own after that delay,
    without it the goal waits for the user, and a closed goal never resumes.
