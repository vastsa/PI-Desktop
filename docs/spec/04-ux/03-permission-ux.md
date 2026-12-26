# 03. Permission UX

## 1. Goal

Make high-risk local actions visible, interruptible, and predictable.

## 2. Mode matrix

| Mode | Read/Glob/Grep | BrowserPreview | Write/Edit | Bash | Plugins |
|---|---|---|---|---|---|
| Agent | allow | allow | permission policy | permission policy | registered risk policy |
| PTC | allow | allow | permission policy | permission policy | registered risk policy |
| Plan | allow | allow | deny | `ask`/`accept-edits`: confirm; `auto`: allow | declared plan-safe actions only |
| Goal | allow | allow | stage policy | stage policy | stage policy |

The Read/Glob/Grep `allow` cells apply to paths inside the session workspace
and scratch roots. An explicit path outside both roots is an exception:
`auto` allows it, while `ask` and `accept-edits` show the same inline card as
other permission-gated tools. The card's argument preview includes the
requested path, and the external result remains absolute in the transcript.

Agent, PTC and Plan expose the effective permission choice. PTC routes
ordinary work through a script. Each nested call goes through the normal
permission checks; approving a tool does not approve the program.
Plan is not strictly read-only: Bash can mutate
workspace or scratch state under Auto. Auto cannot remove Plan's hard denies.

Goal shows a disabled Auto label. The Host checks the current stage and the
session permission, not the label. The shipped `work` stage uses Agent
policy; a contract stage retains Plan restrictions. See the
[Host policy matrix](../03-runtime/03-tools-and-permissions.md) and
[mode definitions](../../adr/mode-definitions.md).

Decision sources: D003/D189/D190/D195 (ADR 0057), D694 and
[PTC mode](../../adr/ptc-mode.md).

## 3. Decision types

- `allow-once`
- `allow-session` (scoped by toolName, **D006**)
- `deny`

No `allow-always` in MVP.

## 4. Permission card states

```text
pending → allowed_once
pending → allowed_session
pending → denied
```

- A request is keyed by both `sessionId` and `requestId`.
- A session without subagents has at most one pending request, because its
  agent loop is paused. Parallel delegates (§6a) can put more than one in
  flight; different sessions still wait for independent approvals.
- Replacing or resolving one request never removes another session's request
  or a newer request in the same session.

For a paired [LAN WebUI device](../01-product/03-lan-webui-mvp.md#4-conversation-w04),
the Desktop session's permission mode determines when tools need approval.
The device can allow once or deny supported requests in its own live turn
after pairing. Desktop handles all other decisions and can turn off browser
tool approvals per device.

## 5. Waiting behavior

- A local permission card has no automatic deadline or countdown.
- The request remains pending until Allow once, Allow for session, Deny,
  cancellation, or host/process shutdown.
- Tool-specific execution timeouts still apply after approval.
- The agent receives a denied result only for an explicit denial, cancellation,
  or host/process failure.

## 6. Card content requirements

Must show:

1. tool name
2. risk level
3. short reason
4. args preview (redacted if needed)
5. workspace context
6. actions: Allow once / Allow for session / Deny

The card is rendered inline only in its originating session's transcript.
Background requests remain pending without opening an overlay, changing the
active page/project/session, or moving keyboard focus. Opening that session
reveals its still-pending card.

Resolving a request never initiates navigation. Any resulting tool artifact is
recorded in the same session's retained work-panel context. If that session is
backgrounded before completion, the artifact must not open or resize the
visible panel; explicitly returning to the session restores its retained panel
open state, tabs, active tab, and Browser resource without a transient panel
open/close cycle in the intervening conversation.

## 6a. Queued requests from parallel delegates (D201, ADR 0062)

Parallel subagents can each stop on a gated tool at the same moment, so a
session holds a **queue** of pending requests, oldest first, not a single slot.
The alternative — a stack of cards for calls the user cannot tell apart — is not
answerable.

- Only the head of the queue is rendered and answerable. The rest wait
  invisibly; their delegates stay blocked, which is the intended back-pressure.
- Answers are matched by `requestId`, never by position, so a late answer can
  only clear the request it answered and can never resolve a successor.
- A request the host closed itself (cancelled tool call) is removed by
  `toolCallId` from anywhere in the queue, so a card that was never shown still
  leaves. Queued requests do not expire while waiting.
- Abort denies the **whole** queue, not just the visible card: a queued delegate
  would otherwise keep its tool call alive behind a stop the user already asked
  for.
- A session with nothing pending has no queue at all, so "does this session need
  attention" stays a presence check and the sidebar indicator is unchanged.

The card adds two lines of provenance when they apply, on top of §6:

- who asked — "Asked by the `<agent>` subagent" — present only for a delegate's
  request, so a parent's own request looks exactly as it does today;
- how many wait behind it — "N more request(s) are waiting" — so answering does
  not look like it finished the session's questions.

Session grants are unchanged and still per `toolName` per session: a delegate's
"Allow for session" also covers the parent and the other delegates
(`03-runtime/03-tools-and-permissions.md` §10.2).

## 7. Composer interaction while pending

- user may continue editing text
- sending another prompt or changing active-session mode/provider/model/permission
  is blocked while a `pending` Plan or legacy Goal approval exists
- A local Plan keeps the draft editable for the revision flow in §9. For legacy
  Goal and remote proposals the draft stays read-only. Mode, thinking, permission,
  and model controls stay disabled while the card offers Approve and Reject.
- the left-of-input Composer Agent/PTC/Plan/Goal chip and Composer model × reasoning
  picker re-enable when the
  host closes the approval as rejected, expired, or interrupted; terminal
  proposal snapshots are not gates
- Abort concurrently cancels the turn and explicitly denies the matching host
  permission request; late cleanup cannot clear a replacement request
- another session remains independently editable/runnable and its own pending
  request is unaffected

## 8. Session grants surface

Active session grants (toolName, grantedAt, clear action) remain runtime-owned.
A durable grants-management surface is deferred until a host-backed settings
schema exists; Settings must not render a control that cannot persist or affect
the permission runtime.

## 9. Plan and legacy Goal approval card

Only Plan creates new proposals. After `SubmitPlan(...)`, host-core preserves
the exact Markdown snapshot and updates the task's `.pi/plan/*.md` file. The
originating session shows a proposal card, not a generic tool permission.
Existing Goal approvals can still refer to `.pi/goal/*.md`; new Goal input
starts a staged run without `SubmitGoal` or a proposal. The card sits in the
transparent composer dock, so it paints `--ds-bg-composer` with `--ds-shadow-composer`
rather than the in-flow `--ds-tile` wash.

The card shows only the structured title and an opener for the exact artifact
path. It does not render the submitted question/description, status, or
approval validity/deadline. It offers only:

- **Approve** with an explicit target permission mode (`Ask`, `Accept edits`,
  or `Auto`). The default follows the proposal's owning Session, resolving
  `inherit` through the global permission default and falling back to Ask.
  Device-wide approval history is ignored. Clicking the main button preserves
  that effective permission; choosing a mode from the menu explicitly changes
  the Session's execution permission when approval succeeds. If the file has
  changed on disk, approval requires explicit confirmation of the latest file.
- **Reject**, which stops the run and leaves the contract state active; a later
  turn must submit a new complete snapshot for approval.
- **Exit Plan and keep the file**, which releases the task slot without execution.

For a pending local Plan, the existing chat input accepts revision instructions.
Typing preserves the pending approval. Send revision request (or the configured
send shortcut) rejects that exact proposal, then submits the draft as a new
planning turn in the same session. If rejection or delivery fails, the draft
remains available. Only explicit approval can start execution.

The card has distinct `pending`, `resolving`, `approved`, `queued`, `running`,
`rejected`, `expired`, and `interrupted` states. Approval is enabled only for a
matching live proposal/session/turn/tool-call/version request and the deadline
is exactly 30 minutes from creation. Renderer state retains the latest
proposal/execution snapshot per session only for the current renderer lifetime,
driven by live Host events; only `pending` is actionable or a Composer gate.
Renderer reload may restore a still-pending row without resetting its deadline
while the same Host remains alive, but does not rehydrate rejected, expired,
approved/completed, or interrupted terminal cards. Such a card may remain
visible and non-actionable only until reload. Startup interruption marks pending
and queued/running work interrupted
before RPC service, offers no stale action, and never replays it. Expiry uses
`PLAN_APPROVAL_TIMEOUT`. An already-approved interrupted run preserves the
session's active Base Mode (`Agent` or `PTC`) and clears the task slot; the UI
is not required to present its interrupted terminal snapshot after a full
Host/app restart.

## 10. Acceptance

1. Plan and contract stages deny Write/Edit and plugin actions outside the
   declared plan-safe set in every permission mode
2. Plan prompts for Bash under Ask and Accept edits and runs it without
   confirmation under Auto, with the mutation tradeoff visible
3. Agent and each PTC tool invocation use the normal risk policy. Goal
   follows its stage and session policy, without a new approval card.
4. unanswered local permissions remain pending until an explicit decision or
   cancellation; execution timeouts remain enforced after approval
5. allow-session suppresses repeat prompts for same toolName only
6. concurrent session requests remain isolated and never take over the visible
   conversation or its work panel; post-approval artifacts remain assigned to
   the request's originating session
7. Plan or legacy Goal approval displays only the title and artifact opener,
   defaults to its owning Session's effective permission mode, and sends that
   mode only on approval; no question/description, validity/deadline, status,
   inline Markdown/hash/byte-size, or revision/feedback action is rendered
8. reject, expiry, abort, crash, stale response, and persistence failure close
   a pending Plan or legacy Goal approval without granting execution; a
   later Plan prompt may revise the same file and submit a new approval snapshot
9. host restart interrupts pending/queued/running work without replay or stale
   action, preserves the session's Base Mode (`Agent` or `PTC`), and releases
   the task slot to `none`; no terminal card restoration is required after
   restart
