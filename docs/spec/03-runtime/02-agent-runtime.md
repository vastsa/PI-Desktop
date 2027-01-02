# 02. Agent Runtime

Trusted-extension `setThinkingLevel` updates both the runtime's public value and
the Pi Agent state used by subsequent provider requests. Capability clamping
remains authoritative; a reported change must not leave request effort stale.

Consumed steering closes any pre-steering streaming reservation and separates
the next assistant reply, including during provider/overflow/silent/progress
recovery. Recovery stays within the durable turn but never replaces a reply
located before the steering user row (Refs #1699).

## 1. Goal

Applied decisions: **D002/D003/D008/D158/D189/D190/D193/D194/D278/D378**.


Wrap pi into a product runtime that desktop layers can consume safely.

Core packages:

- `@earendil-works/pi-ai`
- `@earendil-works/pi-agent-core`

## 2. Runtime placement

Agent loop runs in a **Node/TypeScript pi sidecar**, not in renderer.

```text
packages/agent-runtime/*
apps/desktop/electron/* (supervisor)
crates/host-core (tool execution + permissions)
```

## 3. Core objects

### 3.1 PiRuntime (Node)
- init models/providers
- create Agent
- bind tool bridge
- subscribe/normalize pi events

### 3.2 AgentHostFacade (Electron main)
- session routing
- process supervision
- IPC translation

### 3.3 Host Tool Bridge (Rust)
- receives tool call requests
- applies permission policy
- executes builtin/plugin tools
- returns normalized tool results

The Node runtime normalizes text and image content from host tool results,
including MCP `content` blocks and bare plugin content-block arrays. Well-formed
image blocks are passed to vision-capable models and retained when tool history
is restored; malformed image entries are ignored without failing the tool call.
Embedded MCP text resources contribute their `resource.text`, and MCP resource
links contribute a one-line `[resource link]` reference, to the model-visible
text alongside sibling text blocks; binary resources are not inlined. When no
text block is available, the JSON fallback likewise keeps image `data` and
resource `blob` bytes out of the model-visible text.

## 4. Runtime API (package-level)

```ts
interface AgentRuntime {
 prompt(input: PromptInput): Promise<{ turnId: string }>
 steer(input: RuntimePrompt, expectedTurnId: string, message: UiMessage): { accepted: boolean; turnId: string }
 requestGracefulStop(): { requested: boolean }
 abort(turnId?: string): Promise<void>
 getStatus(): RuntimeStatus
 dispose(): Promise<void>
 subscribe(handler: (event: NormalizedAgentEvent) => void): () => void
}
```

`requestGracefulStop()` is a one-shot request for the active runtime. The pi
loop evaluates it after `turn_end`, once the current assistant response and
tool batch have completed, and emits a normal `agent_end` before another model
request. It does not cancel an active provider stream or running tool. An idle
runtime returns `{ requested: false }`; immediate `abort()` remains the
separate cancellation path. `abort()` resolves only after the named active
operation has completed its cancellation cleanup, so the same runtime can
accept a follow-up prompt as soon as the abort request returns.
Cancellation remains busy until both the parent operation and all running
delegates have retired. Concurrent aborts join that same cleanup. A parent's
terminal event cannot make a new prompt admissible while a child is still
retiring. Graceful turn-boundary stop remains a separate operation.

On a headless Host, prompt and approved-plan admission share a per-session
operation queue with immediate abort and its durable settlement. An abort
received during launch resolution, turn creation, transcript append, or sidecar
history restoration waits for that admission before canceling its runtime.
The abort intent for an already-active turn is recorded before waiting, so a
racing terminal event cannot report completion instead. A delayed abort keeps
its original turn identity and cannot cancel a later turn. Other sessions can
continue admitting work independently.

### 4.0 Active-turn steering

`steer` validates the current turn identity before changing any state, then
queues user input through pi-agent-core's native steering queue in `all` mode.
Accept, echo, start persistence and invalidate pending calls immediately.
The next model request waits for both safe tool settlement and 2,000 ms of
silence since the last accepted immediate input in this session and turn.
The two waits overlap. A promoted prompt opening its own turn starts the same
window before the first model request. Further accepted corrections reset it;
ordinary FIFO entries do not. Keep IDs and attachments independent and include
the batch in acceptance order. Later arrivals after consumption use the next
window. Stop, terminal failure and disposal must not dispatch a stale batch.
A live provider request is not rewritten or aborted. Main owns
attachment validation and transcript persistence as for ordinary prompts.

Skip unstarted calls in the previous decision, including calls awaiting Host
admission. Pair each with one non-success result (`steeringSkipped` in UI
details), not a mutation failure or a Stop. Await already admitted operations,
including local shell, reads and external tools. Do not assume a remote or
uncertain external operation has stopped. Steering does not accelerate automatic
background execution. A new decision starts with fresh admission identities.

Queued input retains its renderer message id when pi consumes it, including
when another input arrives before the initial user message has been consumed.
An admission after pi's last queue poll suppresses the terminal event and
continues once pi has released the run, with the same turn identity and without
a second public `agent_start`. Existing context/provider recovery takes
precedence over that continuation. Steering takes precedence over a background
handoff and resets the parent's observation history. It delivers input into the
same durable turn without cancelling background delegates; later delegate
reports deliver in a separate automatic `TaskReport` continuation turn, with
pending reports preserved.

Abort, graceful stop, fatal errors and terminal settlement close admission.
Accepted but unconsumed input remains transcript/context history and is removed
from pi's steering queue so it cannot execute independently on a later turn.
An ordinary follow-up stays in the separate Host-owned FIFO until durable turn
finalization. A steering failure must not terminate the active run.

### 4.1 Session title generation

The core keeps new sessions readable without any model call. Sending the first
prompt into a session whose stored title is still a recognized placeholder asks
the host for a deterministic fallback title through `session/deriveTitle`. The
renderer collapses whitespace and caps its request at 48 characters; host-core
accepts it only while the stored title is still a placeholder with the `default`
source, so the fallback never replaces a manual rename or an earlier automatic
title, and the write does not change `updated_at`.

That fallback keeps the source `default`: the derived text is not a user choice,
so the session stays eligible for automatic replacement. An optional standalone
plugin may subscribe to `session:turnEnded`; with the dedicated
`session.autoTitle` permission it can read only the first user prompt and first
assistant reply for a session whose title is still default, then use
`agent.complete` with its configured prompt, model, and thinking level.

The plugin writes through a host compare-and-set that succeeds only while the
exact title it read is still current. Manual renames and another generated
title therefore win concurrent updates. Host-core owns the title source in
schema v23; this state survives renderer restart and does not expose a general
transcript-read API. The core runs no title completion of its own.

### 4.2 Output-token truncation (#2277)

A visible text answer ending with `stopReason: "length"` and no tool calls
retains its original content and records `UiMessage.outputTruncated: true`.
Host-core round-trips the optional flag through transcript record metadata;
legacy messages without the flag remain unchanged. No database migration is needed.
The transcript renders a localized output-token-limit warning below that answer,
including after history restoration. This annotation is not a terminal error,
does not enter model context, and does not automatically retry or continue the
answer. Subsequent prompts remain available. Normal replies, aborts, context
overflow recovery, empty-response recovery, and Pi's rejection/recovery of
truncated tool calls retain their existing behavior.

## 5. Prompt flow

1. load the durable session and reject a missing session
2. resolve that session's mode/provider/model and project binding (app/current
   workspace defaults are legacy fallback only)
3. resolve the complete Pi catalog metadata record for the exact provider/API
   URL and model and clamp the durable session thinking level to its nearest
   supported value; an ID absent from the snapshot uses the explicit generic
   fallback
4. validate model/secret availability
5. reject if session busy; the renderer queues a user-facing next prompt and
   does not call this path until the current session reaches `agent_end`
6. validate structured attachments at Electron main's session-bound path
   boundary, persist image bytes by SHA-256, and retain only attachment refs in
   the durable user message. Only an image that is within the 10 MB inline
   bound for a vision model is read into memory; larger images use streamed
   hashing/copying and the existing safe path fallback. An image whose header
   reports a longest edge above 8000 px (D675) also takes the path fallback
   A `pi-desktop://session/<id>` link in the draft is resolved in the same step
   into a bounded excerpt attachment. Same-project resolution is unchanged.
   Only targets explicitly submitted in the local desktop Composer can cross
   registered local groups (including a standalone session UUID). Admission
   checks the submitted draft against the prompt before command expansion.
   Only its live queued or promoted turn carries these targets. A restored
   queue reports a missing excerpt without restoring cross-project access.
   The system prompt forbids proactively searching or reading other chats
   without explicit user permission for the target and treats quoted links
   as data, not permission. Self-links are dropped before
   reading. The runtime quotes the excerpt as one `<session_reference name="…" session="…">` block after the user's
   own words. Unavailable explicit targets are reported only to the model.
   A validated File Manager `lineRange` travels as file attachment metadata.
   Inclusive line numbers are positive 32-bit signed integers and each range
   spans at most 4,000 lines, matching the Host Read line budget. Unsupported
   clipboard selections retain plain-text paste rather than changing the range.
   Main and runtime reject malformed references or more than four references
   with `INVALID_ARGUMENT` before any prefetch; neither silently drops a chip.
   The runtime executes one workspace-only Read per distinct range through
   the normal tool hooks and quotes its bounded result as file context for
   the provider turn. Permission blocks and read failures use a separate
   `file_reference_error` block with a `blocked` or `failed` status. The
   prefetch runs outside assistant tool batches and creates no tool transcript
   row. Restoring the reference preserves its path and range metadata.
7. snapshot the effective shell ID and dialect for the turn
8. start pi turn with the resolved session configuration and effective
   thinking level; HTTP 429 setup and stream failures use the runtime-owned
   silent ten-retry budget, while other transient transport/provider failures
   share a runtime-owned bounded ten-retry budget across the setup and stream
   phases (D127, D186, D245, D258, D378)
9. stream normalized answer and thinking events to UI
10. on tool calls, delegate to Rust host bridge with the durable `sessionId`;
    host resolves the session-bound workspace root
11. if pi finishes a message with `stopReason: "error"`, finalize any partial
    assistant bubble with a structured `UiMessage.error`, persist it in the
    transcript, and emit a normalized lifecycle `error` event carrying the
    same provider `AppError`; even a failure with no answer text remains a
    visible assistant error message
12. finalize and persist successful answer/thinking blocks independently

While an active turn has no new transcript row, the runtime emits a normalized
`status` event that names the quiet interval: `starting` for the prompt
handoff, `waiting-model` while a provider request waits for its first assistant
event, `preparing` after a tool batch and before the next request,
`compacting` during a context checkpoint, `recovering` during a silent-turn
re-run, `retrying` during a bounded provider backoff, and `waiting-subagents`
while the parent waits for delegated work (including each running target's
latest coarse child action). The renderer keeps the phase scoped to the session
and clears it when assistant or tool activity starts, or when the turn
terminates. This is observability only; it does not add a second agent loop or
a completion percentage.

The runtime constructs exactly one pi `Agent` per durable session. Plan does
not select a second model, planner service, permission implementation, or
runtime. The same Agent changes its planning state and tool registry after a
host-confirmed transition.

### 5d. Bounded provider recovery and diagnostics (D186, D245, D259, D378, ADR 0091, ADR 0128, ADR 0206)

Provider request setup and stream delivery are separate failure phases, but
throughput-limit HTTP 429s use one response-recovery policy. pi-ai's nested
adapter retry is disabled for this path so the runtime can share one budget
across both phases.

`PROVIDER_RATE_LIMITED` receives at most ten retries after the initial
attempt, for eleven provider attempts total. A setup 429 is retried inside the
provider stream adapter. A mid-stream 429 removes the failed assistant from
the next model context and calls `continue()` in the same turn. Both phases
claim the same counter, so a setup 429 followed by a stream 429 cannot reset or
multiply the budget. The captured response status is applied before classifying
the provider message in both phases, so a generic 429 body still enters the
429 budget while known non-retryable classifications remain terminal. Explicit
billing/account exhaustion (including `insufficient_quota`, spend-limit
codes, Zhipu/Z.ai usage-limit code `1308`, Anthropic "credit balance is too
low", DashScope `Arrearage` / "access denied … account is in good
standing", and Volcengine Ark `AccountOverdueError` / `overdue balance`)
is terminal `PROVIDER_ERROR` even with HTTP 429. The main session and
builtin subagents use the same controller and policy.

429 retries are silent at the transcript lifecycle: no intermediate assistant
error, lifecycle `error`, `turn_end`, `agent_end`, or duplicate assistant
bubble reaches the UI. A normalized `status` event identifies the retry
backoff so the user can tell that the turn is still active. The visible
assistant message id is reused when a retry starts, replacing any partial
content in one bubble. End events are emitted once by the final successful or
exhausted attempt. An abort during the wait cancels the timer and prevents the
next provider request.

The delay follows the OpenCode-style order `retry-after-ms`, `retry-after`
seconds, `retry-after` HTTP-date, then exponential backoff. The fallback starts
at 2 seconds and grows exponentially with up to 25% positive jitter; every
server or calculated value is capped at 30 seconds. The runtime captures the
failed response status and headers from fetch because pi-ai's ordinary response
callback only covers an established response.

The main turn's idle watchdog measures each active provider attempt separately;
retry backoff is outside that clock. Its default is 180 seconds with no provider
events. `PI_DESKTOP_STREAM_IDLE_TIMEOUT_MS` keeps the 30-second positive minimum,
and `0` disables the watchdog. A genuine stall aborts that attempt before recovery
starts another one. It does not abort the retry loop's user-owned signal or spend
an additional retry merely because a requested backoff elapsed.

Non-429 transient failures share their own bounded response-recovery budget of ten
retries after the initial attempt, for eleven provider attempts total. The budget
is shared by request setup and stream delivery, so a fault that moves between
phases cannot reset or multiply it, and it is separate from the 429 budget. It
admits exactly `NETWORK_ERROR`, `TIMEOUT`, `STREAM_FAILED`, and retryable
`PROVIDER_ERROR` — including a gateway `502`/`503`/`504` that arrives before
headers or mid-stream. Authentication, model-selection, malformed-request,
context, and other non-retryable errors do not enter either provider replay
path, and a non-retryable `PROVIDER_ERROR` from a malformed 400/422 request
stays terminal.

Both budgets reset after a complete, non-error, non-aborted model response,
including a response that requests tools. The next model request starts with
fresh counters and backoff, even within the same user turn. Receiving HTTP
headers, partial text, or changing failure phase does not reset either budget.
This rule applies to the main session and builtin subagents: a long task with
independent recovered outages must not eventually stop because earlier tool
rounds consumed the budget. One-shot completions still use one bounded budget
for their single response. Persistent failures remain bounded and abortable.

When compaction has already replaced a failed assistant with a summary or
retained user message, a retry uses that current compacted transcript. It
removes any trailing assistant rows if present, but does not require an
assistant message at the transcript tail before calling `continue()` (issue
#1768).

Complete assistant responses are checked for malformed tool calls before any
call in that response can execute. Missing or blank names/IDs, an empty
Responses wire ID, and non-JSON-object arguments produce the existing terminal
local `context-validation` error. The unexecuted batch is excluded from model
context; visible text/thinking and the error remain available in the transcript.
This does not guess a tool identity, repair arguments into an executable call,
or spend the transport retry budget. Ordinary tool-schema failures still return
tool feedback through Pi's existing validation path.

Continue must also recover a runtime retained from an earlier failure. Model
context projection removes malformed tool calls and their associated results,
including retained compaction tails and resumed delegates, while preserving
valid sibling calls/results, system updates, user messages and useful assistant
content. The durable transcript is unchanged and completed tools are not
re-executed. Other malformed context remains subject to strict validation.
Tool token estimates are optional telemetry: an invalid call identity must not
prevent the corresponding terminal tool event from being delivered.

Complete Qwen-style `<tool_call><function=Name><parameter=...>...</parameter>
</function></tool_call>` blocks emitted as assistant text for a known tool
receive a visible `TOOL_CALL_NOT_EXECUTED` diagnostic on that response. This
also applies when normal text precedes the block or structured sibling calls
execute successfully. The original text is preserved; the affected message
has error status, while valid structured calls and normal continuation remain
unchanged. Text is never parsed into executable arguments, tools are never
silently activated, and no provider retry is spent. Fenced, inline, quoted and
indented examples, unknown tool names and incomplete blocks are not diagnosed.
This is a conservative format diagnostic, not a general XML parser or proof
that the model intended an action.

Before surfacing a pre-stream `PROVIDER_ERROR` for HTTP 400/422 whose message
ends in `(no body)`, the runtime makes at most one silent repair attempt with
the generated output-limit fields removed: `max_tokens`,
`max_completion_tokens`, and `max_output_tokens`. The same one attempt clamps
those fields down to the ceiling when the body states one (`at most N
completion tokens`, `max_tokens: N > M, which is the maximum allowed number of
output tokens`, `expected a value <= N`, a `max_tokens` range such as
DeepSeek's `valid range of max_tokens is [1, N]` or DashScope's `Range of
max_tokens should be [1, N]`, or Groq's `max_tokens must be less than or equal
to N`) instead of deleting them.
Anthropic rejects a request that omits `max_tokens`. A field that is absent or
already within the ceiling is left unchanged. Credit exhaustion and context
overflow stay on their existing terminal paths. This repair does not consume
the transient retry budget or add backoff, and the caller's `onPayload` rewrite
remains active. A second failure of the same kind is terminal, and an abort
before the repair starts prevents the repair request.

The non-429 delay honors the server first: `retry-after-ms`, `retry-after`
seconds, then `retry-after` HTTP-date, capped at 8 seconds. Captured headers are
retained for every status that can carry a usable delay (429, 408, 409, and
5xx), not for 429 alone. Without a usable header the wait is a plain doubling
schedule of 1, 2, 4, then remains at the 8-second cap for later retries. The
schedule is identical in the request and stream phases so a fault that moves
between them keeps one predictable rhythm. It is deterministic — no jitter —
because it paces one failed request rather than a synchronized rate-limit burst.
A server-stated delay wins outright, including one shorter than the scheduled
wait.

Only the failed request is replayed. The session, its transcript, and its tool
state are untouched: the failed assistant is removed from the next model context
and the same visible message id is reused, so a retry never restarts the turn or
re-runs a completed tool call.

The application setting `infiniteProviderRetry` is off by default. When enabled,
the main session and its builtin subagents skip only the ten-retry ceiling for
`NETWORK_ERROR`, `TIMEOUT`, `STREAM_FAILED`, retryable `PROVIDER_ERROR`
(including 5xx gateway failures), and `PROVIDER_RATE_LIMITED`. The same backoff,
`Retry-After` precedence, visible retry status, and abort/Stop path remain in
force. Non-retryable errors, context recovery, compaction, and tool execution
keep their existing behavior. The setting can keep billing requests alive
indefinitely until the user stops the turn.

`providerRetryRules` supplements the default policy without changing its
budgets, pacing or cancellation. An absent or empty list enables no additional
retries. Each of up to 32 rules selects an exact provider ID and at least one
of an HTTP error status (integer 400–599) and a literal, case-insensitive
substring of the provider error message. Both conditions must match if given;
any matching rule suffices. Provider IDs and keywords are trimmed and limited
to 256 and 200 UTF-16 code units respectively. Invalid lists are rejected on
write and treated as empty on read. Rules cannot retry local failures or aborts.
Changing rules applies to the next turn, including on a reused runtime.

`infiniteProviderRetry` remains an independent boolean, normalized to `false`
when absent. A custom rule does not by itself enable infinite retries.
Main-session and subagent retries are abortable and report their backoff through
the normalized status event. The `retrying` activity carries the classified
error code, bounded/redacted provider message, and HTTP status when known.

When the retry budget is exhausted, the final assistant error and lifecycle
`error` are emitted once. Provider failures carry bounded diagnostics in
`AppError.details` when available: `phase` (`request` or `stream`),
`providerStatus`, `providerCode`, `providerWaitMs`, `streamMs`,
`retryAttempt`, the network diagnosis (`networkCategory`, `networkCode`,
`networkSyscall`, `networkHost`, `networkRoute`) and the request correlation
(`requestMessages`, `requestBytes`, `compactionGeneration`). For a persistent
429 or non-429 transient failure,
`retryAttempt` is `10`, derived from the exhausted error class's budget rather
than temporary retry activity state. Credentials and unrestricted response bodies never
enter the event or log. The active-turn status shows the remaining backoff and
the retry budget as `Retrying in 0s · attempt 9/10` in English.

Each retry builds a new request, stream, and `AbortController`; the one piece of
state a retry shares is the process-wide undici dispatcher. When the same origin
fails twice in a row without any response and no fresh attempt reaches it, the
transport is rebuilt once (throttled to one rebuild every 30 seconds, never for
`dns`) before the next attempt, so the retry does not replay into a pool whose
connection is already dead. The rebuild installs the replacement before closing
the previous dispatcher and closes it gracefully, and it reproduces the
configured route, so another session's in-flight request finishes on the pool it
started on and a proxy is never silently dropped.

### 5e. Silent-turn recovery

An ordinary turn that ends with no tool call and no visible assistant text is invisible
to the user: reasoning is never rendered, so a conclusion written only there
did not arrive. 15 of 255 recorded sessions ended a turn that way, and the
user's only recourse was typing "继续".

The runtime detects it at `message_end`: the stop was neither an error nor an
abort, the message requested no tools (no `toolCall` content part), and the
visible text is blank after trimming. Reasoning content does not exempt a turn
— a thinking-only turn is exactly the case that needs recovery.

Recovery mirrors §5d and is bounded the same way: at most one re-run per run.
The silent assistant is dropped from the model context (`continue()`
refuses a transcript ending in an assistant message, and an empty one is not
worth resending), a short no-output instruction is appended to the system
prompt for that one continuation, and the bubble id is reused so a recovered
turn leaves no empty row behind. The silent attempt's `turn_end` and
`agent_end` are suppressed; the re-run emits the single terminal lifecycle.

Recovery is armed inside `message_end` and carried out once the loop is idle,
so it belongs to every entry point that drives the loop — a user prompt and an
approved plan or goal execution alike. Each entry point clears the recovery
state before it starts and runs the pending recovery after `waitForIdle`,
through one shared implementation of each half. The shared drain also handles
recoveries armed by a recovery attempt before it returns, so a chained failure
cannot leave lifecycle suppression active with no recovery or terminal event.
Skipping either half ends the run with its lifecycle still suppressed and no
recovery attempted, which reaches the user as a session that stopped mid-work
with no error and no retry action. §5d overflow and provider-stream retry ride
the same contract, and a suppression flag left behind would swallow the
*next* run's terminal events.

The one-shot instruction rides on the agent's system prompt rather than the
`prepareNextTurn` hook, because that hook only shapes turns inside a live run
and this run has already ended. It is removed afterwards unless a path-scoped
instruction reload rewrote the prompt meanwhile, in which case the newer
rebuild wins.

If the re-run is silent too, the turn ends as a visible assistant error with
retriable `EMPTY_MODEL_RESPONSE`, which gives the transcript its normal retry
action. No empty assistant message is persisted in either case.

A Host-ledger completion notice (ADR 0239, D446) is one narrow exception:
its prompt already permits no acknowledgement. `session.beginTurn` verifies
the queued dispatch and returns frozen text and provenance from the Host ledger.
The runtime accepts silence only for `kind: completion` targeting the current
session with nonempty message and reply-to IDs. A silent notice reply emits its
normal completed message and terminal lifecycle without a recovery request or
`EMPTY_MODEL_RESPONSE`. Provider errors and aborts retain their normal handling,
and a provider retry of the same attempt keeps the exception. The original
task/result is not rewritten, and completion notices never request another
callback.

The exception covers exactly the notice's own reply: the first settled
assistant response of the run spends it, whether that response is silent,
textual, or a tool batch. A reply that follows tool results is therefore
ordinary work under this section, and the exception is revoked as soon as an
accepted steering message enters the model context, so a reply to the user
keeps its full re-run and error path. Every new run recomputes it from the
prompt's provenance. Ordinary user input, task/message deliveries, copied
source framing, and restored history cannot enable it.

Separately, the reply immediately following a successful Agent batch consisting
only of automatic launches (`Task` or running `Bash` with `delivery=on_settle`)
may end silently or with a progress update. Neither silence recovery nor the
autonomous progress nudge should restart work blocked on a future result.
Another tool batch, accepted steering or a new run re-evaluates this exception.

An accepted silent reply is still not worth resending. Main persists it as an
empty completed row (the transcript hides it and the host stores no text), but
the runtime keeps it out of its entries and out of pi's transcript state, and
the context projection drops any assistant with no content blocks, exactly as
a restored transcript already did. The next provider request therefore carries
no empty assistant message.

Decision D193 and D446 (ADR 0239 amendment); see E2E-146 and
E2E-SESSION-completion-notice-allows-silence.

### 5e.1. Progress-only recovery for approved Plan and legacy Goal execution

An approved Plan or legacy Goal can still stop after a visible progress update when
the model puts its narration in a text-only assistant message and emits the
tool call in a later message. Ordinary Agent prompts do not use this recovery.
The runtime only arms it for a successful, non-aborted message with no tool
call whose visible text has a clear forward-looking action signal such as
"Writing the remaining note" or "the next step is ...". A normal completion
report such as "Implemented the approved plan" is terminal and is not nudged.

The recovery is bounded to one attempt per approved execution. The progress
text remains in the current assistant bubble, while its assistant message is
removed from model context before `continue()` so the provider never receives
an invalid assistant-to-assistant transcript. The first attempt's
`agent_start`, `turn_start`, `turn_end`, and `agent_end` are suppressed; the
continuation reuses the same bubble id and emits the single terminal lifecycle.
The progress nudge is attached to the system prompt for that continuation and
removed afterwards. If the continuation produces a tool call, the normal
autonomous loop proceeds; if it produces another text-only response, that
response is terminal and cannot trigger a second progress nudge. A silent
recovery that already ran in the same execution also prevents the recovered
final report from being misclassified as progress.

See E2E-146a.

### 5.1 Context checkpoint protection (D158/D203, ADR 0030/0049/0061/0064)

Trusted `session_instructions` use reserved `plugin-instructions:` sections
in the existing hidden system journal. Resolve them before checking the budget;
defer reconciliation until the trusted registrations are known on cold restore.
Reusing a section must not append a remove/add pair. A removal invalidates
the old value on restore. Only the latest active section for the current
mode is projected, even for adapters that retain intermediate system updates.
Switching back to a cached mode also restores its authorization owners.
A checkpoint excludes these sections and the next window resolves them
again. Only the outgoing
copy uses stable plugin/mode labels without local scope digests. Main checks
live ownership on every dispatch, retry and warming refresh. Managed sections
require a positive check; a missing verifier, transport failure or revoked
owner blocks the provider request. Optional reference data without managed
sections may still be omitted when a reader is unavailable.
Desktop policy, tools and per-turn prompt hooks remain independently mutable.

Managed model requests may include [frozen plugin references](../../adr/frozen-plugin-session-context.md).
The runtime sends the active checkpoint ID
and last user ordinal to Main, never user text. Main resolves registered
snapshots through Host Core. The runtime attaches quoted, low-trust data to
copies of the original anchor messages, not the journal or system instructions.
Missing anchors and optional blocks over budget are skipped. Tool pairs keep
their order. Only a still-valid provider lease permits warming a frozen request;
per-turn context and opaque extension hooks retain their existing restrictions.
Snapshot dispatch requires a live turn. A read-only warming check can run
after settlement, but cannot carry a window or anchor, invoke providers,
return references or access the snapshot store.

The complete visible transcript and the model context are separate views of
the same session. A durable checkpoint summarizes older model context while
the renderer continues to show every original user, assistant, and tool row.

Responses text explicitly marked `commentary` is progress, not a subagent
report, one-shot result, or final answer. Signed transcript rows retain the
provider's original text for replay. Unmarked text is treated as before.

When restoring a checkpoint, tool-call reconstruction respects its
`throughMessageId` boundary. A surviving tool row must not attach its call to
an assistant that the checkpoint removes. Legacy checkpoints can cut through
a tool batch; the surviving rows reconstruct a carrier after the boundary from
their stored call ids, names, and arguments, retaining the original carrier's
provider/model identity and function-call signatures. A call-only assistant
with no remaining content still anchors the checkpoint. This changes only the
model projection: stored history is not rewritten, results are not discarded,
and historical tools are not executed again (issue #2306).

When projecting tool calls into model requests, order each JSON object's keys
deterministically, including objects inside arrays. Equivalent arguments from
live and restored history then serialize identically, preserving that part of
the provider's request prefix. Array order, argument values and the stored
transcript are preserved.

PI-Desktop uses pi-agent-core for the agent loop and stable agent/event/tool
types, and pi-ai for provider-facing requests and message estimation. The
runtime owns its context projection, LLM-message conversion, token-estimation
adapter, compaction cut-point selection, and summary generation because the
older experimental pi-agent-core harness APIs have been removed. These helpers
preserve the existing session/checkpoint behavior while keeping the Rust host
as the only durable session owner; OpenCode DCP remains an AGPL-3.0 behavioral
reference only, not a linked or copied dependency.

**Global strategy.** `AppSettings.contextStrategy` is the only selection.
Absent means `pi-desktop`; `codex` and `plugin:<pluginId>/<id>` are explicit
choices. The runtime coordinator resolves it at acquisition. A changed choice
or extension set retires the previous runtime at the next safe boundary, not
halfway through a turn. If selection or permission changes while a plugin
is projecting, the next host validation rejects the stale plan. A plugin
outside its activation scope or absent from a headless launch with no trusted
extensions is unavailable, not an invitation to fall back. The headless
resolver rejects non-native selections with `CONTEXT_COMPACTION_FAILED`
before it looks up provider credentials. There is no session or project override.

Native strategies are internal policies, not bundled plugin packages. Both use
inline automatic checkpoints at their policy-specific threshold (below the host
`hardLimit`) and accept `new_context` requests. Neither speculates in the
background. A plugin strategy
instead projects each logical request, including the first and tool follow-ups,
using the plan contract in `07-plugins/16-trusted-extensions.md` §5.1. The host
journals originals, validates the projection and checks the effective budget
again after dynamic context contributions. A plan that changes the prefix is
recounted without the original replies' usage anchors, which measured a different
request. Stored usage and billing records are unchanged. Transport retries reuse the projection;
plugin projections do not participate in idle cache warming. Explicit manual
compaction goes through the same coordinator and host checkpoint writer.

**Native checkpoint lifecycle.**

pi 0.84.4+ invokes `prepareNextTurn` only when the loop will start another
assistant turn in the same run — including between a completed tool batch and
the follow-up model request. A new user prompt is checked before its first
provider request through `automaticCompactionNeeded` in `prompt()`, including
the pending user message.

For every pi loop turn:

1. pi emits and awaits `turn_end` after the assistant message and all tool
   results for that turn are complete
2. PI-Desktop rebuilds the context from the full transcript plus the newest
   valid checkpoint and estimates the next request budget. The estimate also
   accounts for instruction and tool-schema history as projected for the
   selected adapter, including chronological updates when it retains them and
   updates that are still waiting to be journaled at dispatch.
3. below the active strategy's automatic compaction threshold, and with no
   pending model request, the next turn proceeds unchanged (a budget reminder
   may be added to that request)
4. at or above the active strategy's automatic compaction threshold, or when
   the model called `new_context`,
   compaction runs synchronously before the next provider request. In the
   summary family, generation is mandatory; the runtime preflights the summary
   input against the model window, reduces it once, and then splits a range that
   still does not fit into chunks that each do, so a prompt too large for one
   request is summarized by several (ADR 0302). A failed compaction stops the
   request even below the hard limit. No fallback checkpoint or unchanged
   request is substituted.
5. successful generation first appends the
   checkpoint through host-core, then installs its summary plus the applicable
   retained tail as the runtime context for the next provider request; every
   checkpoint is re-estimated before persistence and continuation, and cannot
   authorize a request at or above the hard budget

Checkpoint generation and installation are separate operations.
`buildCheckpoint` runs the preparation, budget preflight, and summary request
without persisting anything or changing the active checkpoint; installation
re-estimates, appends through host-core, updates the active checkpoint, and
emits `compaction_end`. The blocking path composes the two back to back.

**What survives a checkpoint.** The default pi-desktop policy leaves model context
as the summary plus, at most, one **user** message; assistant and tool messages
are dropped from model context and remain in the visible transcript. The
runtime-owned preparation chooses the cut point and preserves turn-boundary
and split-turn handling, then folds the split-turn prefix and recent tail back
into the summary input so the summary covers the whole compacted range.

**Codex-style compression** retains a bounded suffix of user messages in
chronological order before the summary in both lifecycle modes. Non-text parts
become omission markers. The newest messages take priority; the oldest included
message may be truncated. `details.retainedTailShape = "codex-users-v1"` makes
this shape replayable even if the global choice subsequently changes. This is
local compression with the current provider, not a remote Codex endpoint.

The default pi-desktop policy uses the following task boundary:

- An `active_turn` checkpoint is created while the provider must continue the
  current task after a tool result, a `toolUse` turn, or overflow recovery. It
  carries only the latest user message from the compacted range, up to the
  retention limit below; if that message crosses the limit it is truncated
  rather than dropped (`[checkpoint truncated: this message crossed the
  retained context budget]`).
  When the summary is nonempty and there is no reasoning to replay, the model
  receives the retained request before the checkpoint and any newer messages
  after it. The checkpoint describes the current state of the original goal
  (issue #2512). Reasoning replay stays between the summary and the user tail.
- A `completed_turn` checkpoint is created at a terminal turn boundary, before
  a new user prompt, or for manual compaction. It carries no naked historical
  user messages. The summary is authoritative for completed work, and the next
  user prompt is the only new task after the checkpoint.

The mode is stored in `details.retainedTailMode`. Unmarked old tails normalize
to at most the latest user message and none for completed turns. Older recovery
records marked `recent_window` continue to replay their bounded window, dropping
orphan tool results and errored, aborted or deferred assistants. The recovery
notice is not used as source material for a later summary. No new recovery
windows are written. An oversized checkpoint is rejected before persistence.

The legacy construction-only `fresh_window` test mechanism remains separate
from the settings picker. An explicit global choice takes precedence over
`PI_DESKTOP_COMPACTION_STRATEGY`; neither native picker option clears history
without generating a summary.

**Model-facing surface.** `new_context` takes no parameters and starts a new
context window at the next turn boundary; it never clears or resets environment
state. Two budget reminders are appended to the tail of the current turn's
request, each at most once per checkpoint window and reset when a checkpoint is
installed: one when the remaining budget falls to
`clamp(hardLimit * 0.15, 8k, 32k)`, asking the model to start closing out, and
one at 2,000 tokens remaining, telling it to write down whatever must survive.
A reminder never rewrites the request prefix (issue #2458): where the model
keeps mid-conversation system messages in place it is a `context_budget` system
section that expires at the next checkpoint; elsewhere, because pi-ai folds
every system update into the leading system message, it is a request-only user
message that is neither persisted nor carried into the next run. Neither
reminder is shown in the transcript.

Cancellation before checkpoint submission prevents the append. Once the host
confirms an append, the runtime adopts that boundary even if the turn was
cancelled while awaiting confirmation. Cancellation still stops the turn.

Context budgets are separated into five responsibilities (issue #3114), evaluated
on the model's effective context window (clamped by `catalogContextWindow` when
known) and effective input limit `W` (further bounded by any independent
`limit.input < limit.context` or `inputLimit`):

1. **Automatic compaction threshold (`autoCompactAt`)** — owned by the active
   built-in policy and independent of `model.maxTokens`:
   - `pi-desktop` (default): `W - min(max(16,000, floor(W * 0.15)), floor(W * 0.25))`
     (85% on 128K–1M windows; 75% on 32K–64K small windows).
   - `codex`: `floor(W * 0.90)` (90% of `W`).
   Always clamped to `<= hardLimit`. None of these thresholds are user-configurable.
2. **Host hard request boundary (`hardLimit`)** — `W - requestHeadroom`, where
   `requestHeadroom = min(W - 1, min(max(4,096, ceil(W * 0.05)), floor(W * 0.08)))`.
   Decoupled from `model.maxTokens` so high output capabilities never reject safe
   requests ahead of `autoCompactAt`.
3. **Dynamic output budget (`clampOutputToContext`)** — caps actual wire output
   tokens against `model.maxTokens` (defaulting to 8,192 when absent/invalid)
   and remaining window space (`contextWindow - inputTokens - min(max(4,096, 1%), 5%)`).
4. **Summary budget** — derives its output allowance independently from
   `min(floor(contextWindow * 0.20), model.maxTokens)` before applying the #3099
   convergence caps, and bounds summary prompt input by both total window and
   any independent `inputLimit`.
5. **Retained context budget** — the cut-point target used by runtime-owned
   preparation is 20% of `hardLimit` clamped to 8,000–64,000 tokens (capped at
   half `hardLimit`); the active-user / Codex user retention limit is 20,000
   tokens capped at half `hardLimit`. None of these values are configurable.

**Estimate calibration (D606).** Every threshold above is compared against one
number, corrected against observed request usage. The runtime estimator anchors
on the last assistant usage and delegates provider-message estimation to
pi-ai, whose 1.1.0 text estimate is 3.5 characters per token; text truncation
starts from that ratio, then shrinks the cut until the output-cap estimate
(chars/4 plus the CJK correction) fits the same token budget. Retained tails,
checkpoint user messages, and a delegate's retained task brief share that
bound. Desktop-only rows keep the existing
character heuristic. With no usage
anchor, the budget also computes the output-cap estimator
over non-system conversation messages plus the current system prompt and active
tool schemas. System-transcript rows are chronological updates, already covered by that
folded prompt/tool floor, and are excluded from this component, so the request estimate counts the prompt
and schemas exactly once. The budget uses the larger of this full-request
estimate and the calibrated message estimate. This is a hard floor before the
first calibration sample and prevents counting overhead twice after an
unanchored residual has learned it.

For a usage anchor, the runtime takes the larger of the reported total and the
request's input, output, cache-read and cache-write buckets. The inspector
shows the bucket sum; reasoning is already included in output. This prevents a
gateway's total that omits cached input from delaying compaction, while keeping
the total-based guard when bucket details are incomplete. Billing totals remain
unchanged.

Pi usage conversion retains explicitly supplied finite, nonnegative cache-read
and cache-write counts, including zero, through physical-request observation,
history replay and operation deduplication. Missing or invalid cache counts
remain absent, so consumers can distinguish a known zero from unavailable
usage. Previously stored missing fields are not backfilled as zero.

The physical stream observer measures elapsed monotonic time from dispatch to
the terminal message. Only a nonempty text or thinking delta establishes first
token latency; starting a response, tool arguments and completion alone do not.
The final provider stop reason is retained on that request's usage. Iteration
and `result()` must not report twice or re-time a completed request.

The calibration still measures the two errors separately — per-character bias
as a scale-free ratio over the guessed tail, and an unanchored residual as a
ratio only for observations taken at a comparable scale (0.5×–2× of the
message estimate), otherwise as the observed overhead capped at 32,000 tokens.

The correction is asymmetric because this number gates compaction: upward
applies once three observations exist, downward needs three agreeing samples,
is capped at 15 % per step and can never take the value below 85 % of the raw
estimate, so a projection at 1.18× the hard limit (`1 / 0.85`) still compacts.
A report outside 0.5×–3× of what the calibration predicted is treated as a
misreport, and two consecutive misreports freeze the downward direction until a
usable report arrives.


The provider request layer also caps the concrete output budget before every
parent, subagent, and one-shot request. It estimates the serialized input with
the pi-ai chars/4 baseline plus a CJK correction, then reserves the larger of
4,096 tokens or 1% of the effective window. The effective window is the smaller
of the configured value and the published catalog window when both are known;
this prevents an oversized user override from bypassing compaction and output
protection. Unknown windows preserve the configured output budget. The estimate
measures the transcript the adapter sends: unless the bound model declares
mid-conversation system support, later system-transcript updates are folded
into one leading message carrying the current instructions and tools, and the
parent and subagent paths hand that folded transcript to pi-ai as well, so its
own `streamSimple` clamp agrees. Superseded instruction snapshots are never
charged against the output budget.

The incoming user prompt participates in budgeting before the first provider
request. The automatic summary request retries transient provider failures
under a bounded pi-ai retry policy (3 retries, 2s/4s/8s backoff, cancelled by
Stop); deterministic failures such as quota or auth return at once. The
preflight guard sizes the prompt pi actually serializes — tool results already
capped — rather than the raw messages, with the CJK correction the output-cap
estimator carries (Han, kana, and Hangul run ~1 token per character, not the
1/3.5 the chars-per-token baseline bills), and when that prompt still exceeds the
window it tries exactly one reduced input (tool results cut to a short prefix,
thinking dropped, no message removed). If even that input does not fit, the range
is split into contiguous chunks that each do: at most 16 requests, each carrying
the previous chunk's running summary through the update prompt, with the
range's file list appended on the last one, and the checkpoint reports the summed
usage of the requests that produced it. A budget therefore decides how many
requests a summary takes, not whether the model is asked at all (ADR 0302); only
an empty range, or one past that request bound, still gives up on the summary
(ADR 0282). After bounded attempts, a failed automatic compaction ends the
turn with a local `CONTEXT_COMPACTION_FAILED` error. No next provider request
starts. The user row and error remain visible, and the most recent valid
checkpoint stays in effect. A rejected plugin projection is a local,
non-retryable `CONTEXT_COMPACTION_FAILED` on both ordinary and manual requests.
The message directs the user to Conversation settings, never exposing plugin
exceptions. Plugin strategies do not invoke native overflow recovery. The
hard-limit guard thrown when automatic compaction is disabled
(`CONTEXT_TOO_LARGE: …`) reaches the runtime on three request surfaces: the
first-prompt preflight, the approved-plan first-request preflight, and the
in-loop preparation of a follow-up request after tool results. All three
classify it as terminal and local, so the transient retry budget cannot
re-send a prompt that cannot shrink (issue #2879). Local origin comes from
the thrown `LocalContextLimitError` marker, captured at the throw site for
the in-loop path because pi-agent-core forwards only the error message text;
message wording never grants it, so provider text that repeats the guard
message stays a provider failure.

**Summary size and convergence (issue #3099).** Each checkpoint summary is a
handoff rewritten from scratch, not the previous summary plus new progress: the
update prompt treats the previous summary as reference, lets newer messages and
the user's latest direction win, and drops stale plans, answered questions,
resolved blockers, and intermediate attempts. Only the previous summary's
model-written body is passed back; the host strips its trailing file appendix
and Expert reminder and appends them afresh (the same markers quoted inside the
body are kept). Checkpoint preparation removes host text once, at the recorded
`fileAppendixOffset` and `expertReminderOffset` UTF-16 positions. Missing or
invalid boundaries preserve ambiguous text. One budget covers every request of a logical
compaction — single, chunked, and delegate — and every intermediate running
summary: the visible summary is at most `min(legacy output allowance,
clamp(5% of hardLimit, 2,048, 8,192))` tokens including a file appendix of at
most `min(1,024, 12.5%)` of that; the prompt targets `min(4,096, 60%)` of the
remaining body, and an active Expert reminder counts against the cap. The
summary request asks for at most `low` reasoning and, where reasoning shares the
output ceiling, reserves room for it above the body — shrinking the body, then
stepping reasoning down to `minimal` and off, when the model's own output limit
cannot hold both; a correction for an empty or cut-off reply is sent without
reasoning. A
reply that is empty, cut at the output limit, or over the body cap is rejected;
one logical compaction may ask once more, shorter, and a cancelled request is
never retried. The file appendix admits whole paths — modified by the compacted
range, modified earlier, then read — and checkpoint details keep the complete
lists. Before anything is persisted, the checkpoint is re-estimated with the
same model, tool declarations, system messages, and reasoning replay as the
context it replaces: it must be smaller than that context, below the hard limit,
and only for threshold-triggered compaction below the automatic threshold (overflow recovery
takes the provider's overflow verdict as the size before). When only the
optional Codex user-message tail stops it, the tail is shrunk — the newest
message always kept whole — without regenerating the summary. A plugin
strategy's new summary follows the previous body under the same cap, the oldest
previous paragraphs dropped first; only a new summary that alone exceeds the cap
is rejected, without committing it or its staged state. Because a plugin
strategy's model context is its own projection, its checkpoint is held to the
hard limit only. Automatic compaction pauses, without
sending a request, after three consecutive checkpoints that each followed the
previous one within three model rounds (the streak is stored in checkpoint
details, so it survives a restart; the first automatic compaction after a new
user prompt still runs) and after three consecutive automatic failures on one
model binding (reset by a manual compaction or another model). A long turn may
otherwise compact as often as it needs; manual compaction is never paused.

For the native strategies, provider-reported context overflow is the last recovery layer: omit the failed
assistant from model context, compact once, and retry once. A second overflow
remains terminal and is reported as `CONTEXT_TOO_LARGE`: the error classifier
recognizes every overflow wording pi-ai's `isContextOverflow` recognizes, so a
provider such as DashScope/Qwen or z.ai is not recovered as an overflow and then
reported as a generic `PROVIDER_ERROR`. Bedrock's
`prompt is too long: N tokens > M maximum` form maps to this path.

Users can select a global strategy, but cannot disable automatic protection
or configure its thresholds. The runtime still accepts a construction-time
override that disables protection, used by
tests; persisted `contextCompaction` settings are ignored so a session cannot
be left with the guard off and no way to restore it. Manual `/compact` remains
available while the session is idle. Checkpoint generation is abortable and
counts as running state until durable persistence completes.

The file list a checkpoint carries is read out of the summarized range by pi's
own collector, which recognizes the lowercase spellings `read` / `write` /
`edit` — the names pi's tools carry. PI-Desktop registers `Read` / `Write` /
`Edit`, so the runtime converts exactly those three on the way into pi's
preparation (`withPiFileOpToolNames`): nothing stored changes, and every other
tool name is left spelled the way we register it. Without that conversion a
checkpoint's `readFiles` / `modifiedFiles` and the `<read-files>` section of a
summary were always empty (D618). Codex-shaped compaction folds pi's retained
tail into that same summary, and the runtime records file operations from the
folded tail as well, so a file touched only inside the recent-token window
still appears in the checkpoint lists and summary tags. The stored tool call keeps
the argument spelling the model sent, because `normalizeToolParams` folds
alias names only when the call executes (D273). The collector therefore reads
the path from `path` or from the same aliases (`file_path`, `filepath`,
`filePath`, `filename`, `fileName`, `file`), with the same precedence.
Calls on an assistant that stopped with `error`, `aborted`, or `deferred` are
not counted: pi returns before executing them, and the rebuilt context drops
the same turns, so they never read or changed a file.

A delegate (§5f) runs the same derivation against its own resolved model and
compacts at its own turn boundaries, without a durable checkpoint chain of
its own (ADR 0299).

## 5b. Operating mode and planning state

- Default product mode: **Agent**
- The product selector is **Agent | PTC | Plan | Goal**; the internal conversation page
  may still use `page = "chat"`
- Mode is session-scoped and persisted with session metadata
- Thinking level is session-scoped and persisted with session metadata
- Generic Host configuration retains its idle and approval/execution gates.
  The renderer stages mode and permission choices for the next turn.
- Desktop-owned runtimes support a model-only save during an admitted active
  turn. The latest accepted provider, model and thinking level apply at the
  next normal request. Current requests, recovery retries and existing children
  retain their bindings. Other runtime owners keep their existing configuration
  capabilities. See [Model Catalog and Selection](13-model-catalog-and-selection.md#4-session-model-binding).
- The live planning indicator follows the turn that is actually running. A
  mode choice staged while a turn runs never flips the projected
  `planning`/`inactive` state mid-turn: the renderer keeps the state of the
  in-flight turn and only moves it to the staged contract mode after the
  terminal event flushes the configuration, so `Plan / planning` surfaces
  when the next prompt starts under the new mode. The Composer mode chip
  pulse and the compact transcript Planning row are that same live
  projection: the chip label may already show the staged mode, but it does
  not pulse until the in-flight turn projects `planning`.

The builtin Agent's user prompt override is sent as the current turn's mode
definition and is parsed by the production sidecar before runtime admission.
Because the builtin Agent is a simple mode whose normal return target is itself,
the sidecar accepts that self-return only for an Agent definition with Agent
permission and no stages. It does not relax self-return validation for Plan, a
custom mode, or any staged workflow. Restoring the builtin removes the override
from the next prompt; a failed definition never becomes a model request.

PTC requires `builtinOverride: ptc` in the top-level `mode.yaml` map or the
`mode.md` frontmatter of its own folder. An unmarked document there is a
reserved user entry with rename guidance, not an override. Block file access
through the builtin editor until the conflict is resolved. Duplication removes
the override marker. A valid override retains the routing prompt exactly once
when the user appends instructions to the shipped template.

For a pre-upgrade `ptc` session, Main requests the saved definition alongside
the open run. A matching snapshot or run, not the current catalog, identifies a
legacy user mode. Pass `legacyPtc: true` only on that turn's user definition;
this dispatch marker is not a YAML key or a database migration field. Preserve
direct task calls under its original policy, with no builtin-only controls,
Jev, or PTC routing prompt. Pre-PTC Desktop forwarded `codemodeEnabled` only
for Agent. Do not give a saved custom `ptc` the new script tool for either
preference value. Claim staged turns against the Host revision;
never run a refused claim as the builtin. A new PTC session has no snapshot.
Resolve this identity before reading Jev credentials or constructing launch
parameters. Withhold Jev, Computer and script enablement from legacy sessions,
but keep registration bindings on their direct plugin and MCP calls.
At launch, role validation, menu lookup and skill load, only a unique, valid,
unmarked YAML definition matching the saved definition can supply its bundle.
Apply the union of saved and current disabled skill ids. Never substitute
global roles for an unavailable bundle or accept a builtin override in its
place. A historical Markdown definition without a bundle keeps its existing
global role policy and owns no private skills.

An extension calling `newSession` from a legacy `ptc` definition gets Plan,
not an unsnapshotted session with the same id. For staged user documents,
`returnTo: ptc` warns and resolves to Plan; `returnTo: builtin:ptc` compiles
to the ordinary `ptc` id. Removal releases the live turn to the target from
the claimed Host snapshot, never the source mode's current file.

The live planning state is derived and projected as:

```ts
type OperatingMode = "agent" | "ptc" | "plan" | "goal";
type ProposalKind = "plan" | "goal";
type PlanningState =
  | "inactive"
  | "planning"
  | "awaiting_approval";
type PlanExecutionState = "queued" | "running" | "completed" | "interrupted";
```

Only Plan negotiates new proposals. The `goal` proposal kind is retained for
legacy records. New Goal sessions run a user-selected staged definition.
Agent and PTC have no proposal kind and share the Agent permission policy.
An inactive planning projection does not identify the session's durable mode.

`Agent / inactive` or `PTC / inactive` enters `Plan / planning` either when the user selects Plan
while idle or when the Agent calls `EnterPlanMode`. In Plan, the Agent can
inspect, use context controls, run Bash through the selected permission mode,
and call `SubmitPlan(title, markdown, question)`. Host-core writes the exact
Markdown bytes to the task's `.pi/plan/*.md` file, creating it on first
submission and revising it in place. Each submission records its own snapshot,
relative path/hash/size and structured title/question in `plan_approvals`,
and moves the live state to `awaiting_approval`.

Contract requests retain Write/Edit and TaskList/TaskStop declarations,
plus Task when subagents are configured. They are marked
unavailable in the active mode. The execution allowlist remains unchanged:
prohibited calls are blocked before extension call hooks and handlers, and a
handler retained across a mode change rechecks that mode before executing.
The model receives an ordinary error tool result with the original call id;
no editing, delegation, fake user message or transcript deletion occurs.
Other deferred/plugin tools keep their existing visibility rules. See
[the declaration/permission decision](../../adr/plan-tool-declarations-and-execution-denials.md).

Plan entry remains available without a project workspace. A submission
requires a persisted session workspace for its approval artifact.
`PLAN_WORKSPACE_REQUIRED` from submission is a recoverable tool error: it
explains how to bind a workspace and directs the agent to present the proposal
in chat without retrying until a workspace is bound. It does not terminate the
model loop, create an approval, or authorize execution. Successful submission
still terminates for approval; other submission failures retain their existing
termination behavior.

Approval has only `approve` and `reject`. Approval releases the Plan slot and preserves
the session's Agent or PTC Base Mode. It commits the
explicit permission mode, an execution ID, and `execution_state = queued` on
the same `plan_approvals` row in one host transaction. The
session then receives a fresh model turn with its Base Mode tool set. Reject,
absolute expiry, a pending interruption, stale response, or persistence
failure closes the approval row and returns the live state to editable
`Plan / planning` without granting execution tools. A later accepted Plan prompt
is a new turn: earlier `SubmitPlan` calls remain historical immutable
checkpoints, and the Agent must call `SubmitPlan` once with a new complete
Markdown snapshot. Reusing the file does not reuse the approval. If approval
already committed and a queued/running execution is interrupted, the session
retains its Base Mode and the execution is not replayed.


Historical SubmitPlan/SubmitGoal rows render read-only contract cards with an
expandable exact Markdown snapshot, authoritative approval status, an artifact
opener, and a superseded badge when a later submission of the same kind exists.
The live approval bar remains the only approval surface. Host history metadata
and planning events reconcile by proposal identity/revision, so delayed pending
tool echoes cannot undo approval. Plans remain readable after continued chat,
compaction, session reselection, and host restart; deleting an artifact does not
remove the stored Markdown. Hosts without approval metadata show snapshot text
with unavailable status rather than presenting a stale pending result as truth.

Manual mode and configuration selection may be staged by the renderer while a
turn runs, but host persistence remains idle-only. Selecting Agent is an
intentional user override and does not synthesize a plan or approval. Each
session has one active turn, one pending approval, and one queued/running
execution; a second prompt or execution is rejected, while staged
configuration is submitted only after the session is idle.

Neither Agent nor PTC offers `EnterGoalMode` or `SubmitGoal`. See the
[session state machine](10-session-state-machine.md) for staged Goal runs.

## 5c. Thinking capability and stream contract

- Canonical levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`,
  and `max`. Session (and subagent) selectors also accept `omit`, which is
  not a catalog/binding capability: the runtime keeps agent bookkeeping at
  `off` and uses the low-level provider stream so no thinking override is
  synthesized (ADR 0194 / ADR 0295).
- The bundled Pi catalog release snapshot is authoritative for published
  reasoning support, thinking-level mapping, limits, input/output modalities,
  pricing, and other model metadata. pi-ai remains responsible for request
  serialization and adapter compatibility.
- Provider configuration cannot override published reasoning, thinking,
  limits, or other model metadata. The explicit attachment capability fields
  are the exception: `supportsImages` and `supportsDocuments` are effective
  binding overrides for the endpoint.
- Unsupported requested levels use the selected Pi catalog model's
  nearest-supported-level rule: scan upward first, then downward. A
  non-reasoning provider always resolves to `off`.
- Vision support starts from the same published model record. An absent or
  `null` `supportsImages` follows its image input; `true` or `false` explicitly
  enables or disables image transport for the configured binding. Unknown or
  custom ids remain conservative text/path models unless their binding
  explicitly enables image input.
- A model binding's optional `supportsReasoningEffort` controls the Chat
  Completions `reasoning_effort` parameter only. An absent or `null` value keeps
  existing catalog/provider compatibility; an explicit boolean takes precedence
  over automatic compatibility detection, including DeepSeek-family defaults.
  This does not enable reasoning, select a level, or change Responses/Anthropic
  request serialization. Published compatibility alone is not an explicit opt-in.
- The effective level is passed to the pi `Agent`; provider-specific request
  serialization remains pi-ai's responsibility.
- Pi `thinking` blocks become `UiMessage.thinking` and
  `message_update.deltaThinking`. They never append to `content` or
  `deltaText`.
- Append-only `message_update` events set `stream: \"delta\"` and carry only the
  new chunk. The runtime keeps the full `currentAssistant` in memory, coalesces
  deltas every 16ms, and flushes before tool/terminal/abort/error/retry
  boundaries. `message_end` is the authoritative snapshot (D412).
- Restored assistant history reconstructs separate text and thinking blocks
  before the next turn. Assistant transport identity is `model.provider` /
  `model.id` (same as live requests), not the account row id — including when
  `seedDelegateMessages` rebuilds a Task(resume) history — so same-model
  Completions reasoning stays in `reasoning_content` under a vendorKey binding.
- Restored history also reconstructs tool call/result pairs from persisted
  tool rows (`toolCallId`/`toolArgs`/`toolResult`), so a recreated runtime
  keeps its full working context — file contents read, command output —
  instead of collapsing to bare chat text (D127). An interrupted tool row
  restores as an errored result; a tool row whose assistant row was lost
  gets a synthesized call-only assistant carrier so call/result pairs stay
  well-formed for every provider API. A model system record saved while a
  call ran restores between that call and its result without ending the
  assistant's calls, so the call stays on the assistant that made it, as in
  the live request.
Vision runtimes hydrate persisted image refs only from the session-bound
attachment, scratch, and project roots. Each image remains subject to the 10 MB
safety bound, and restored history has a 30 MB aggregate raw-byte budget.
The newest refs are considered first; all eligible images remain image blocks
when the history fits, while over-budget or oversized images become safe
`@path` fallbacks; so do images whose header reports a longest edge above
8000 px (D675). A pixel-limit rejection does not consume the aggregate byte
budget, so an older image that still fits is inlined. Every provider request also replaces any image block past that
pixel limit, in user prompts and tool results alike, with a text notice naming
its size, so a session that already holds one recovers. For `anthropic-messages`
requests with more than 20 remaining user and tool-result images combined,
the final request uses a 3000 px longest-edge limit instead. This projection
leaves stored images unchanged. An image whose message names it inline (`inlinePath`) is
spliced back into the prompt at that position, so a restored turn keeps the
order the user wrote. Reads are bounded by the admitted file size. Base64 is
transient and never restored into durable UI messages or transcript records.
- Failed assistant messages remain durable diagnostic transcript entries but
  are never restored into pi model context on a later turn.
- Tool-call ids remain unique in each provider request. Before Pi executes a
  streamed response, the parent runtime and each delegate assign fresh local
  ids to calls that reuse an earlier wire-visible id (the part before `|`).
  Each runtime retains its identity set across context compaction; the parent
  seeds it from the full restored transcript, and delegates keep it across
  model fallback. This prevents reused provider ids from losing real results
  when the runtime journals entries by id (issue #1815).
- The final request guard drops a repeated call only while the earlier call is
  still waiting for its result, and drops a repeated result only without a
  pending call. An independently completed same-id pair is retained under a
  fresh request-local id with its result remapped to match. A renamed Responses
  call does not reuse its old item id. No source messages are mutated; unchanged
  requests retain their identity. Drops are logged with the session and ids
  (D608). Composite result ids are aligned even without a duplicate drop.
- For Responses requests, the final transcript projection also aliases a wire
  `call_id` longer than 64 characters (issue #3239), using a deterministic
  short id that cannot collide with another call in the request. The tool
  result uses the same alias and the renamed call omits its original server
  item id. A valid wire id is preserved regardless of composite item length;
  the durable transcript and tool execution's real id stay unchanged. This
  allows both live continuation and restored history without replaying tools.
  The stateless plugin-agent tool loop uses the same request-only projection.
  Compaction summaries and one-shot completions serialize history as user text;
  they do not replay structured call ids.
- A replayed assistant snapshot whose calls are all pending elsewhere is
  removed whole: retaining its text would separate the call from its result
  and make pi-ai synthesize a second output (D620). A partial snapshot retains
  its new calls in place; the guard does not reorder messages.
- The agent loop owns its context array. `prepareNextTurn` hands pi a copy of
  the live state — for a delegate turn boundary too — exactly as pi's own
  `createContextSnapshot()` does for `prompt()` and `continue()`: pi's loop
  appends each streamed assistant message and each tool result to the array it
  was given, while its `message_end` listener appends the same message to
  `state.messages`, so handing over the live array stored every message of a
  run's later iterations twice. The next turn's first request was built from
  that array, and the duplicate of an assistant message carrying text plus a
  tool call survived as a text-only clone between the call and its result —
  pi-ai then closed the still-pending call with a synthesized output next to the
  real one, and the endpoint rejected the turn with
  `Duplicate tool output for call_id`. In a delegate the same doubling doubled
  the estimate at the following boundary and left the trailing row a fallback
  carries onto a model it cannot resume from (D620).
- Restored checkpoints clear provider usage from retained assistant messages
  for budgeting. That usage measured the pre-compacted request and must not
  make the summary + tail appear as large as the discarded context.
- Runtime recreation and model changes restore the newest valid checkpoint.
  Truncation keeps it only when its boundary remains in the live transcript;
  a fork copies/remaps it only when the child includes that boundary.
- A forked session receives a new session id and no shared runtime. Its first
  prompt creates a fresh pi runtime and restores context only from the child
  transcript, including the remapped tool call/result pairs.
- Message-scoped assistant Fork/Edit follows the same rule: the child
  transcript may stop at or replace the selected assistant response, but its
  next prompt cannot reuse the source session's runtime/provider cache because
  the session id and remapped transcript identities are independent (D134).

## 5f. Subagent delegation (D201, ADR 0062, ADR 0089)

The session Agent can hand separable pieces of work to delegates that run in
their own context, in the background, and report back on demand.
The parent prompt follows the user's instructions on whether and how to
delegate, then compatible project instructions. Neither the prompt nor the
`Task` description prescribes a default strategy or minimum task size.

**Catalog.** Definitions are Markdown documents from two sources: the five
builtins shipped inline in `agent-runtime` (`explorer`, `code-reviewer`,
`test-runner`, `fixer`, `ui-designer`) and the global user documents under
`~/.agents/subagents/*.md`. There is no project-level subagent directory and
`.pi/agents` is not scanned for capabilities. User documents are filtered by
the app-local enabled state before they reach the loader, and the shipped
builtins are filtered by that same app-local state inside it (ADR 0270).
Electron main loads
`subagentProviders` in the sidecar params, so editing a definition takes effect
on the next prompt. The catalog is capped at `MAX_SUBAGENT_DEFINITIONS` (16);
a malformed or unreadable document becomes a launch diagnostic and never fails
the launch.

Custom subagents can override extension loading independently of the built-in
file and shell tool selection (ADR 0353). The optional `extensionLoading` map
has keys `skills`, `mcp` and `plugins`. Each entry specifies a `mode` and at most
one list of stable skill, server or plugin IDs. A fixed `include` list selects
only those IDs (`[]` selects none). An `exclude` list selects all eligible
sources except those IDs, including future additions. Neither list means
dynamic selection of all eligible sources, the initial editor selection.
Turning automatic inclusion on records the unchecked IDs across the whole
catalog; turning it off freezes the current selection. Neither action changes
existing checkboxes. Search, pagination and bulk selection do not change the switch.

The editor saves new categories as `follow` when inheriting, otherwise `off`.
For existing definitions, omitted categories retain legacy inheritance:
selected public skills load on demand and public MCP and plugin tools are
declared up front when inheriting; otherwise the category is off.
Selection never grants access to unavailable sources. On update, omitting
`extensionLoading` preserves it; `{}` clears it. Empty maps are absent from
saved documents and returned records. Built-ins and definitions without
overrides keep their original behavior.

In the custom role's Skill tab, **Import** previews one Markdown file or a
folder with `SKILL.md` and its resources. Saving the role stores a local copy;
canceling either draft does not install the package. The new ID is selected
without changing other choices, automatic inclusion or the loading mode.
Discarding a pending preview removes its ID and lets the user import the same
name again after expiry without losing the editor draft. Deselecting a saved
item disables access without deleting the copy. Private imports
are not published to global/project skills or copied with a Markdown role.

A private role rename records both document fingerprints. After interruption,
the owner marker selects the committed side; the registry preserves any
externally edited document and moves an unchanged duplicate out of discovery.
An unreadable ownership marker blocks destructive changes, not other roles.
Deletion stages the private directory before removing the definition. A later
scan restores an uncommitted deletion or retries cleanup after commit.

Only the owning registry definition contributes `subagent:` skills. An
explicit, active Skill rule and the existing mode and scope gates are required.
The parent, other delegates, built-ins and mode-owned namesakes receive no
private catalog. The guarded delegate can load its package even when the
parent has no Skill tool. The runtime supplies the owner outside model
arguments. Main checks the running session, turn, delegation and role before
and after the Host read. A rejected ID never falls through to public lookup.

For a configured user definition, native tools are limited to its explicit
assignable names, or the seven editor tools for bare `inherit`. Neither
unrelated host helpers nor mode/expert private catalogs enter that set.
Normal plugin registrations and trusted plugin tools require a known owner;
MCP servers use their registered IDs. Tool names do not establish ownership.
The three categories are independent: selecting a plugin does not also select
its skills. A write scope can further reduce the grant.

- `off` excludes the category without discarding its selection.
- For `skills`, `follow` is equivalent to `auto`: list selected descriptions and
  load the body only on request.
- For `mcp` servers and `plugins`, `follow` snapshots the parent's deferred and
  active tools at launch. Selected non-deferred and already active tools are
  declared immediately. Only remaining deferred tools need discovery; omit
  the directory and `ToolSearch` if none remain at launch or resume.
- `auto` advertises skill descriptions or tool summaries and loads the selected
  instructions or tool schemas on demand. Tool activation is local to the delegate.
- `all` loads selected skill instructions or tool definitions up front.

Frontmatter adds `permission: inherit | ask | accept-edits | auto` (default
`inherit`), which controls the scope the delegate's tool calls resolve under
instead of the session mode (§5f.1). `tools: inherit` (alone or with assignable
extras) opts a definition into the parent session's live tool catalog minus a
deny list (ADR 0246 / D415); builtins stay on today's whitelist. `idle-timeout`
and `max-duration` still parse for compatibility but no longer kill a run
(D328). Only builtin and user definitions may declare a permission scope —
both express a choice the user already made, whereas a project definition
arrives with the repository, so honoring its scope would let cloned code grant
itself `auto`. A project document that declares a non-`inherit` scope keeps
loading with a warning and its delegates run under the session's effective
mode; a user who wants the scope copies the document into their own agents
directory. Builtins, including the write-capable `fixer` and `ui-designer`, do
not override the parent session by default: they follow `auto` completely
(including explicit external paths) while `ask` and `accept-edits` retain
their normal approval behavior. An explicit builtin or user scope remains an
intentional override.

**Tools (ADR 0089).** Task requires a non-empty effective role catalog. Its
job controls belong to the core set, not the on-demand catalog of §7.1.
Execution requires an agent-level mode or stage:

- `Task(agent, task, description?, model?, thinkingLevel?, resume?, userRequest?, scope?)` — validates its arguments (an
  unknown `agent`, an empty `task`, an unresolvable model pin and a definition
  whose tools are all unavailable each return a tool error explaining the
  failure rather than throwing), starts the delegate **in the background**, and
  returns immediately with a `delegationId`. Starting fails with a tool error
  when the session already runs `MAX_SUBAGENT_CONCURRENCY` (64) delegates.

  The `Task` tool accepts an optional `model` parameter
  (`"provider/modelId"`) that overrides the delegate's model for that run.
  Resolution priority: Task.model parameter → definition frontmatter pin →
  session model. The parent agent sees a model summary in the system prompt
  listing all models marked `availableForSubagents` in provider settings. The
  empty-catalog system summary, Task description and rejected-override error
  point to Settings → Models → edit service/account → model Advanced →
  "Available for AI delegation" → save, and require an exact catalog key
  rather than guessed provider/model keys. If
  the delegation catalog is empty, the prompt tells the model to omit `model`
  and use the definition pin, or inherit the session model when unpinned; an
  explicit key that exactly names the current session provider/model is treated as the same inheritance case. Other
  explicit model keys must be configured and enabled for delegation. Electron
  sends `subagentModelKeys` separately from `subagentProviders`: the latter may
  include definition-only pins, while only the former authorizes cached
  overrides and the model summary. Missing keys default to an empty list;
  successful on-demand resolution is cached separately from launch opt-in and
  does not rewrite definition pins or runtime reuse matching. Grants expire at
  each new parent prompt or approved plan/goal execution; late responses from
  an older turn cannot repopulate the cache. On-demand
  provider matching uses the same unique id/vendor/name rule as pin resolution.
  A changed opt-in list retires the idle runtime on the next launch. Pins remain usable
  by their own definitions when `model` is omitted or when `Task.model` repeats
  that definition's own pin key, even without an opt-in.
  The Task definition catalog displays each default model and treats omitting
  or repeating that key as keeping the default. See
  [ADR subagent-model-opt-in](../../adr/subagent-model-opt-in.md).
  For a YAML mode bundle, the private role list is the entire default catalog.
  Explicit global inclusion adds only active, project-authorized definitions;
  private names win. A role pin is not a dispatcher permission: switching away
  from a private role's primary pin requires explicit approval for that task,
  in addition to model availability. A `Task.model` key in the launch catalog
  resolves to that catalog's exact provider binding, not a host lookup by
  vendor alias, for private and global roles alike. The approval covers only
  the exact resolved binding: for a `Task.model` override, the runtime
  reconfirms the host's current grant for the recorded `providerId/modelId`
  after the dialog closes, not the turn's launch snapshot, so an opt-in
  revoked while the dialog was open starts no work. Resuming keeps the
  recorded binding resolved from the launch catalog without asking again.
  Neither the bundle nor a task can change the parent session model.
  `Task.thinkingLevel` accepts the canonical levels and `omit`. Resolution is
  `Task.thinkingLevel` → selected model pin level → definition level → parent
  session level, followed by clamping against the resolved model. `omit` sends
  no provider override and stays in force across fallback models; otherwise a
  fallback may select its own pin level. A resume cannot change the thinking
  level.
  Electron Main keeps the bundle in the catalog and complete Host snapshots.
  The sidecar receives the mode's execution definition without bundle metadata
  on prompt dispatch and run release; resolved skill and subagent catalogs
  travel separately on launch.
  When a model key is not pre-resolved, the runtime asks Electron main to resolve it
  on-demand via the `provider.resolveSubagentModel` RPC. If the Task call is
  cancelled while the request is pending, a late reply cannot populate the
  parent turn's model grant cache. The started `Task`
  result details record the effective `modelId` and resolved `thinkingLevel`
  used for that run. The level is resolved after inheritance and target-model
  capability clamping; `omit` records that no provider thinking override was
  sent.
  When the user names an expert, `userRequest` contains only the original words
  addressed to that expert. `task` supplies the coordinator's separate context.
  A quote does not grant permission. In a local project session, a new task may
  set `scope.write` to workspace paths and explicit absolute paths in the
  current session's scratch directory. To collect a report, pass the absolute
  report filename in the scope and brief, then `Read` it after `TaskReport`.
  Relative entries and `.` cover only the delegate's workspace. Omission
  preserves existing access, an empty list denies all writes, and tools such
  as Bash are withheld when their writes cannot be checked.
  A resume cannot change the original role, model selection or write boundary.
- `TaskSend(delegationId, instruction)` queues a correction for the same running
  child in this conversation. `TaskList` distinguishes queued,
  delivered at a child boundary, and undelivered at cancellation or settlement.
  Sending a correction never replaces the role, its model, or its permissions.
- `TaskReport` is automatic tool data, not a callable wait tool. Reports are
  delivered in a later Agent turn when the session is idle.
- `TaskList()` — reports every delegation of the session with status and a
  running heartbeat, plus the resumable chains (`details.resumable`) the parent
  can continue with `Task(resume: ...)`; this is the only read path for that
  list (ADR 0337).
- `TaskStop(delegationIds?)` — stops running delegations (defaults to all);
  waits for each abort to settle, then persists `status: "stopped"` with
  `completedAt` on `details.stopped[]`. Stopped delegations read as `stopped`.

**Explicit desktop cancellation.** A running delegate can be stopped from its
card or detail panel. The subagent group header also offers session-wide stop-all.
These controls call the same cancellation routine as `TaskStop` without a model
round trip. Cancellation is cooperative: the UI shows a pending state until
termination is confirmed, preserving partial output and existing parent Stop
semantics. A completed delegate is not relabeled by a late stop request.

**Live settlement.** When a delegate settles, the runtime refreshes its original
`Task` transcript row with the terminal delegation summary (`status`,
`completedAt`, counters, and failure details when present), using the existing
full `message_end` snapshot. This does not depend on the parent calling
`TaskList` / `TaskStop` or on other delegates finishing. The
snapshot retains the Task call's identity, arguments, tool timing, and token
usage; it does not execute the tool again or add usage to the parent turn.
The initial Task result is emitted first even if the delegate settles before
that result arrives. Electron persists the refreshed row through the normal
message outbox so session switching and history reload preserve the outcome.
An outbox write acknowledges only the snapshot sent to the host; a newer
snapshot replacing the same message ID during that write remains queued.
No new event type or storage schema is required.

**Delegate loop.** A `SubagentRun` is a second pi `Agent` in the same sidecar
process with the definition's system prompt, its (possibly pinned)
provider/model, its declared tools, and the same host connection. A pinned or
explicitly selected delegation model uses the exact provider/model binding
saved in Settings for its effective thinking capability; Pi catalog supplies
the baseline only. It runs under
the same bounded provider retry policy as the parent. A delegate has no turn
limit: it ends when it finishes, fails, or is cancelled. A turn-scoped Stop
does not cancel background delegates. A document that
still declares `maxTurns` loads normally and the key is ignored like any other
unrecognized frontmatter key. `maxTokens` is an optional per-definition
output cap (maximum 200000); omitted, `none`, or `0` follows the model's
published limit. It overrides `maxTokens` on the model built for that delegate,
so the adapter's derived `max_tokens` / `max_completion_tokens` /
`max_output_tokens` carry it, and it binds that delegate's own responses only —
the session's requests keep the model binding. A value past the ceiling is a
typo and is clamped rather than forwarded to the provider.
The built-in `explorer` declares `Read`,
`Glob`, `Grep`, and `Bash`, while `code-reviewer` remains read-only;
`fixer` and `ui-designer` write inside the workspace, and `ui-designer` adds
`BrowserPreview` so it can open and inspect its rendered result before reporting.
`BrowserPreview` only opens a live-reloading workspace HTML page; responsive,
keyboard-focus, and reduced-motion checks require project-provided browser
tests or other tooling. Its statuses are `completed`, `failed`,
`aborted`, `timed_out` and the registry-only `stopped`;
terminal reports surface through `TaskReport` (bounded to `MAX_SUBAGENT_REPORT_CHARS`,
12k; only unscoped delegates can automatically spill a longer report to scratch
per ADR 0062). Delegation lifecycle details
carry `delegationId`, `agent`, `modelId`, `thinkingLevel`, `status`, `startedAt`,
`completedAt` when settled, `turns`, `toolCalls`, and `scratchReportPath` when
the full report was spilled to scratch; on failure or timeout they carry
`error` (including resume ID hints on `SUBAGENT_OUTPUT_TRUNCATED`). The same effective model and thinking fields are included in the
immediate `Task` result and in lifecycle snapshots so live and restored
delegation views do not re-derive them from definitions or parent settings.
`startedAt` and `completedAt` are runtime timestamps in milliseconds and are the source of
truth for renderer delegation duration; the immediate `Task` tool-call
duration only covers starting the background work.

**One settlement per started delegation.** `Task` returns a running receipt or
a synchronous tool error (text and `details.error`, optionally `errorCode`).
Initialization failure does not schedule another report. The settled `Task`
snapshot and `TaskReport` project the same terminal result. Only current-run
assistant text can be a report: ignore prior resume history, commentary,
reasoning and tool output; a tool-only message does not erase prior text.
Recovered tool/model errors and negative test or review findings are not
terminal failure. A normal long report stays successful after shortening.
No usable output means `SUBAGENT_NO_REPORT`; unrecovered model truncation means
`SUBAGENT_OUTPUT_TRUNCATED`. An interrupted fragment is at most partial.

`TaskReport` carries one object or `{ reports: [...] }`. `toolStatus: success`
describes the envelope, not the items. New items distinguish `reportKind`
(`final`, `partial`, `diagnostic`); old messages without it remain readable.
`failed` and `timed_out` include nonempty `report` and `error` with a code
and safe message (at most 512 characters, never raw provider errors, stderr
or stacks). Unclassified errors use `SUBAGENT_UNKNOWN_FAILURE`. A `resumeId`
is a hint, not authorization. A successful result carries no terminal error.

**Delegate lifetime (D328).** The runtime does not idle-timeout or
duration-timeout a delegate. `idle-timeout` / `max-duration` frontmatter still
parses so old documents load, but those values are not armed. A delegate runs
until it finishes, fails, is `TaskStop`'d, or the user stops it or disposes
the session. The parent agent judges whether to cancel via `TaskStop`; a one-line
heartbeat (who, status, elapsed, turns, last tool) is what it has to go on while
the delegate is running.

The parent can finish without waiting. A process-level scheduler keeps
delegates alive across parent completion, parent errors, turn-scoped aborts
and runtime rebuilds. Their reports can start a later turn. Settlement
resolves the worker's completion before best-effort transcript publication.
An initialization error does not leave a running record behind.

An exhausted provider retry (including HTTP 429) is a failure of the affected
run, not of its siblings. `SUBAGENT_PARENT_FAILED` is reserved for an actual
parent-caused interruption, not inferred from the parent's status. Explicit
delegate stops and session disposal remain non-resumable. An unrecovered
output-token limit (`stopReason: "length"` or `"max_tokens"`) sets
`outputTruncated: true` and keeps bounded partial output separate from the
diagnosis. A later clean response can clear this marker before settlement.

**Resumable delegations (ADR 0279).** `Task` accepts an optional `resume`
parameter carrying the `delegationId` of a settled delegation in the same
conversation. The resumed delegate is a new `SubagentRun` seeded with the
chain's prior messages — the original `task` brief plus every row the chain
produced — and then prompted with the new `task`, so a delegate that already
read or changed a file continues from that context instead of starting cold.
Seeding is transcript-backed: the chain's rows are exactly those carrying
`parentToolCallId` for one of the chain's `Task` calls, and they are converted
into provider messages with the delegate's own binding (a pinned delegation
model is not the session model). Nothing is kept warm in memory and no new
event type, storage schema, or tool parameter is introduced.

A chain is the sequence of `Task` calls that share one delegate session: the
first call, plus every later call that passed the earlier `delegationId` as
`resume`. The runtime rebuilds the chain index from the persisted transcript at
launch — each `Task` row carries its own `delegationId` and settled status in
`toolResult.details` and the resumed id in `toolArgs.resume`, with the agent
name normalized on rebuild — so resumability survives a sidecar restart.
Chain identity (`delegateSessionId`) stays internal; the parent only
ever passes a `delegationId`, and the reverse map resolves it.

Only `completed`, `failed` and `timed_out` chains are resumable; `stopped` and `aborted` runs
are terminal and revive only by starting a new delegation, and a run the app
closed while it still worked rebuilds as `interrupted`, which is not resumable
either. A chain whose read-only tool output exceeds `MAX_RESUMABLE_READ_LINES`
(50000) leaves the reusable list without an in-chain trim, so a resume never
silently drops history. The registry keeps at most
`MAX_RESUMABLE_CHAINS_PER_AGENT` (2) reusable chains per definition name and
evicts least-recently-active ones whenever a delegation settles; a chain that is
still working is never evicted, so the bound counts reusable chains and a live
chain may sit above it until it settles.

Resume is strictly same-session and never queues: resuming a running
delegation is a tool error directing the parent to the automatic report,
and a chain has at most one live record at a time. `model` and `resume`
together are rejected, and a resumed run keeps the chain's recorded binding:
the recorded key is resolved through the current turn's launch catalog, which
binds it by exact provider id, so several enabled accounts sharing one vendor
key cannot make a resume fail the way an alias lookup would (#2926). A key the
catalog does not offer is authorized on demand through the host, and an opt-in
revoked after the run is re-checked on the next turn because the catalog is
rebuilt every turn. The resolved binding must still equal the recorded provider
id and model id, so a key that now names another account is refused instead of
continuing on that account. A chain rebuilt from the transcript is matched by
model id only among the current definition pin/fallbacks, the session binding,
and currently authorized overrides. Other definitions' private pins are excluded.
A known key never falls through to another account just because its model id
matches. When nothing authorized resolves it the run
continues on the definition's current binding and records the previous model id
as `modelChangedFrom` in its lifecycle details. Changing models on purpose means
starting a new delegation. An unknown id, an id belonging to another definition,
a non-resumable status, an over-budget chain, and a chain whose rows are gone
each return a tool error naming the reason and, for an unknown id, the reusable
ids when there are any.

The parent discovers reusable chains through `TaskList`, whose result lists
each chain's latest `delegationId`, its objective, and up to
`MAX_RESUMABLE_LISTED_FILES` (8) of the files it read (with a `(+N more)`
suffix past that). The list never enters the system prompt: it changes on every
settlement, and rewriting instructions mid-session invalidates the request
prefix providers cache on (ADR 0337). A resumed run is an ordinary delegation for
`MAX_SUBAGENT_CONCURRENCY`, `TaskList`, `TaskStop`, and lifecycle
snapshots. The immediate `Task` result and the lifecycle details add
`resumedFrom` for audit; the transcript renders a chain as one continuous
multi-turn conversation under its latest `Task` card, with no separate
"resumed" marker.

**Model pins.** `model: <provider>/<model>` in the frontmatter is resolved once
per launch in Electron main, where credentials and the Pi catalog snapshot live, against
provider id, vendor key or display name, and capped at
`MAX_SUBAGENT_PROVIDERS` (8) distinct providers. An unresolvable pin is omitted
from the binding map on purpose; the runtime turns the missing entry into a tool
error naming the pin, and never falls back to the session model. A definition's
`thinkingLevel` is clamped against the resolved model with the same
nearest-supported rule as §5c, except that the special `omit` value deliberately
sends no thinking override and leaves the provider adapter's own default in
control.
`agents.create` and `agents.update` accept the pin only in that
`<provider>/<model>` shape; a value without a provider half is rejected with
`SUBAGENT_INVALID` rather than written, because the runtime could never resolve
it. Only the slash is structural — the provider half is matched by a normalized
alias, so a display name containing spaces is valid.


**Ordered model fallback.** A definition may declare `fallbackModels` as an
inline list (`fallbackModels: [provider/model, other/model]`) or a block list.
The managed host `agents.create` / `agents.update` inputs and records expose
`fallbackModels?: string[]`; omission preserves a list on update and `[]`
clears it. Existing `model` pins and Task override priority remain unchanged.
A missing primary pin still fails before launch. Alternatives are resolved in
Electron with the definition pins and count toward the existing eight-provider
ceiling. They authorize only that definition, including when Task overrides
its primary, and do not enter the independent `Task.model` opt-in catalog.

After a provider failure exhausts that model's retries, or is non-retryable,
the same child Agent advances through these alternatives in order. Actual
provider-id/model-id duplicates are skipped; an unresolved alternative is
reported and skipped. The runtime removes only the terminal failed assistant
from model context, preserving the original user task and completed tools,
then continues with the next provider's adapter, credentials, request headers,
output cap, and re-clamped original thinking selection. `omit` stays omitted.
The completed tool history is never replayed by the fallback controller.
Host/tool failures, unexpected thrown errors, no-report outcomes, and Stop do
not trigger fallback. The run's original owner and abort signal govern every
attempt, and usage/counters include all attempts. No configured alternatives
means the existing single-model behavior.

Failure diagnostics remain in the child transcript, bounded parent report,
and additive `modelFailures` lifecycle detail. Lifecycle model/thinking fields
track the effective alternative, including after settlement and reload. If all
alternatives fail, the result remains `failed` with the final provider error.
See [ADR subagent-model-fallback](../../adr/subagent-model-fallback.md).

**Context budget and compaction (ADR 0299, D623, issue #3114).** A delegate has
the same window protection and strategy threshold rules the session has,
evaluated against the model the run actually resolved — a `Task.model` override,
a definition pin, or the inherited session model — through the shared
derivation of §5.1. The delegate inherits the session's built-in strategy rule
(`codex` vs `pi-desktop`; third-party plugin selections inherit `pi-desktop` for
in-memory delegate compaction) on its own model window and never reuses the
parent's absolute token threshold. Per-definition `maxTokens` caps constrain
the delegate's wire output via `clampOutputToContext` without pulling the
automatic compaction trigger earlier. At a delegate turn boundary the run
re-estimates its own context and starts compaction at its strategy's
`autoCompactAt` before the next provider request. A compaction result must still
fit below `hardLimit`; that remains the non-negotiable provider-request guard.
The retention mode follows the same lifecycle rule as the session, and there is
no pre-computation.

When a summary cannot be generated or installed below the hard limit, the run
degrades: it keeps the original task brief plus the most recent message(s),
discards the rest of its history, continues, and records that it was degraded,
so the report and lifecycle details say the delegate lost history rather than
presenting a complete answer. Empty or whitespace-only extracted summary text
(including a thinking-only or output-limited reply with no text blocks) counts
as "cannot be generated" — it must not install an empty successful checkpoint. When even that does not fit, the run fails with
`SUBAGENT_CONTEXT_OVERFLOW` (not retriable) naming what the parent can change —
narrow the task, delegate to a model with a larger window, read less at once —
instead of forwarding the provider's overflow text.

An ordered alternative (**Ordered model fallback**, above) is re-evaluated
against its own window before it is attempted: an alternative whose budget
cannot hold the carried context is skipped and recorded in `modelFailures`
with that reason rather than retried into the same failure. A resumed chain
is seeded within the budget — `seedDelegateMessages` preserves the original
task brief and the recent turns and drops the oldest tool results first — so
a resume starts below `hardLimit` instead of overflowing on its first
request.

Delegate compaction affects the delegate's model context only. It rewrites no
persisted transcript row, writes no host-core checkpoint, and adds no
compaction row, warning toast, or context-inspector line; the delegate keeps
its complete visible rows and the parent still sees only reports. Compaction
is entirely automatic: `new_context` remains denied to delegates, because
executing it would set the parent runtime's pending-compaction flag.

**Events and context.** Every event a delegate emits carries
`parentToolCallId` and `agentName` on its envelope, and Electron main copies both
onto the persisted row. When the runtime rebuilds model context it skips every
row with `parentToolCallId`: the parent sees reports through
`TaskReport`, and replaying delegate
rows would both contradict that and reintroduce the context cost delegation
exists to avoid.

**Turn ownership.** The parent may keep working or talk to the user after
`Task`. The sidecar scheduler owns the delegate independently of the parent
turn. Ending the turn allows automatic delivery; it does not abort the delegate.

**Isolated worktrees (ADR 0329).** In an isolated session, a delegate whose
tools include `Write` or `Edit` gets its own worktree before its first turn
(`worktree.delegate.create`, keyed by the delegation chain id, so a resumed
delegate reuses it), and its `tools.execute` calls carry that id as
`delegationId`. When the run ends the runtime calls
`worktree.delegate.settle` before publishing the report: a completed run is
merged back into the session worktree, a failed or stopped run keeps its
changes, and the outcome (merged, no changes, conflict with files, not merged
with reason, or kept) is appended to the report so the parent knows whether to
resume the delegate. Host-core briefly holds the session's own tools while it
commits and merges in the session worktree, waiting at most a few seconds for
tools already running. Read-only and Bash-only delegates, and every delegate
of a non-isolated session, are unchanged.

### 5f.1 Delegate permission scope (ADR 0089)

A delegate's tool calls flow through the same host `tools.execute` path as the
parent's. When the definition declares a non-`inherit` `permission` **and its
source is `builtin` or `user`**, the sidecar attaches the scope to the
delegate's tool RPCs and host-core resolves the call under that mode instead of
the session's effective permission mode. With no declared scope — the default,
and the policy used by the builtins — no override is attached, so the delegate
inherits the parent's effective permission mode, including `auto` for explicit
external paths. A `project` definition's declared scope is dropped at parse
time with a warning, so opening an untrusted repository cannot escalate its
own delegates past the session mode. Two gates stay above any explicit scope,
exactly as they stay above the session mode: the contract modes' hard deny
(delegation requires Agent-level permission) and the external-path gate. An explicit
`accept-edits` still means "Write/Edit inside the workspace resolve without a
prompt; external paths and other tools keep their normal approval behavior";
an explicit scope remains an intentional override.

The surrounding contracts live in `03-tools-and-permissions.md` §10.2 (what a
delegate may call), `04-data-storage.md` §4.7a (persisted attribution),
`04-ux/03-permission-ux.md` §6a (more than one pending request) and
`04-ux/08-component-spec.md` §9.9 (how a delegation reads).

### 5f.2 No in-process sibling or parent-to-parent Task channel (D326, ADR 0165)

Concurrent `Task` delegates do not message each other, and the parent Task
runtime does not address other conversations. The in-process `Peer` mailbox
(ADR 0138 / ADR 0140) and the host-core A2A broker (ADR 0147 / ADR 0162 /
ADR 0164) are withdrawn.

Coordination stays on the existing delegation contract: the parent writes
independent briefs, starts `Task`s, and collects self-contained reports through
`TaskReport`. A later round of work, if needed, is a
new `Task` whose brief includes earlier reports. `A2A` and `Peer` are not
assignable tools; a definition that names either is treated as an unknown
tool name and dropped with a parse warning.

### 5f.3 Plugin-mediated session collaboration (D409, ADR 0239)

The official `pi.session-orchestrator` plugin is the reviewed exception for
durable cross-session communication. Its `desktop.control` calls are composed
outside the `Task` runtime and are admitted only from the plugin's active
Agent tool invocation. Host-core owns the source/target Session IDs, durable
delivery ledger, permission ceiling, actual target turn, completion callback,
cancellation, restart fence, and transcript provenance. Existing sessions keep
their own project, model, context, and permission configuration; a newly
spawned worker inherits the initiating session's project and permission
ceiling. The plugin may explicitly request a canonical thinking level for the
selected model; host-core validates model capability and persists the effective
level before the first task is admitted. An omitted level preserves the
initiating session's existing thinking setting.

Session messages are framed as agent-provided task data and never become new
human authorization. Completion callbacks are durable and at-most-once per
originating delivery. Live prompts and restored history carry their readable
report text inside the same agent-data frame; receipt IDs stay in provenance.
Compatible queued callbacks may share one actual turn, never a running human
turn via steering, and do not trigger another callback. This path does not restore
the withdrawn `A2A` or `Peer` tools and does not change `Task`,
`TaskList`, or `TaskStop` semantics.

## 6. Providers & models

> Full policy: `11-provider-model-system.md`, `12-provider-config-schema.md`, `13-model-catalog-and-selection.md`.

Coverage strategy:

1. **Native providers** exposed by pi-ai (OpenAI, Anthropic, Google, and others available at pin version)
2. **OpenAI-compatible** first-class path for gateways and long-tail vendors
3. **Custom providers** with protocol profiles
4. **Refreshable model catalog** + **free-form model IDs** (no closed allowlist)

MVP UI always includes at least:
- OpenAI
- Anthropic
- Google Gemini
- OpenAI-Compatible (generic)
- Custom provider entry

Runtime responsibilities:
- resolve `(providerId, modelId)`
- resolve and serialize the complete Pi catalog record, or label an absent ID
  with the unknown generic fallback
- resolve model reasoning capability and effective thinking level from the
  Pi catalog record
- fetch secrets via host (never cache raw secrets in logs)
- translate vendor failures into provider AppError codes
- stream tokens/events to orchestrator
- support abort/cancel mid-stream

Local models are supported through OpenAI-compatible endpoints (Ollama, LM Studio, vLLM, etc.).

### 6.1 Plugin-owned Composer transforms

Composer text transforms are contributed by explicitly installed plugins
through the permission-gated `composer.transform` capability. The host sends
the selected draft and optional model key to the plugin, without transcript
history or attachment data. A plugin may use the generic `agent.complete`
capability to request a one-shot completion; that path creates a separate
completion context and does not instantiate a session agent, expose tools, or
persist a turn. API keys and vendor refresh credentials remain in Electron
main. OpenCode Go one-shots reuse the conversation id as `x-opencode-session`
when a session is present; otherwise the runtime synthesizes a per-call id.

### 6.2 OpenCode session routing headers

Chat, subagent, context-compaction summary, plugin-owned prompt-enhancement,
and other plugin one-shot completions whose provider is `apiStyle: opencode_go`, whose
`vendorKey` is `opencode` or `opencode-go`, whose pi-ai provider id is one of
those values, or whose base URL host is `opencode.ai` send:

- `x-opencode-session`: the durable conversation id, or a per-call UUID when
  the caller has no session
- `x-opencode-client: pi-desktop`
- `User-Agent: pi-desktop/<APP_VERSION>`

Caller-supplied headers override the client and User-Agent defaults. An empty
session header is restored from the conversation id so OpenCode Go cannot
return `MissingSessionID`. A provider-row `headers` map is applied after this
merge (headers plus a fetch wrapper) so custom values win over the OpenCode
default and over adapter last-writes. The Google adapters take the merged
`headers` without the wrapper, because they reject any other `fetch`
(issue #1072). Reserved keys cannot smash
`x-opencode-session`. This is an agent-runtime concern, matching the
official Pi coding-agent attribution layer; pi-ai's `sessionId` stream option
does not emit `x-opencode-session`.

The context-compaction summary is a provider request of the same kind, but the
harness assembles its own stream options and never passes the session's stream
function, so agent-runtime applies the header merge to the model collection it
hands to compaction. That request carries the session's conversation id rather
than the per-call id the harness would otherwise mint, so a summary reaches the
same gateway backend as the conversation it summarizes.

The same seam restores the conversation key itself. pi-agent-core asks for
`cacheRetention: "none"` on a summary, and the Responses-shaped adapters read
that as "no `prompt_cache_key`", so the summary alone drops the identity every
other turn sends; a gateway fronting a Codex backend rejects such a request with
400 `invalid_responses_request`. For `openai-responses` and
`openai-codex-responses` the summary payload therefore carries the session id as
`prompt_cache_key` (clamped to the adapter's 64-character limit) unless the
adapter or a caller already set one. Every other wire API keeps its payload
exactly as the adapter built it, apart from the unrecognized-endpoint key of
§6.3, and the key is added on a copy, so a caller's
payload hook keeps its own object and its return value still wins.

### 6.3 Session identity for endpoints the adapters leave anonymous (issue #1634)

pi-ai supplies a conversation id by itself only where a vendor published one:
the Responses adapters send `session_id` and `x-client-request-id` on each
request, and the Chat Completions and Anthropic Messages adapters send their
session headers only while `compat.sendSessionAffinityHeaders` is set, which
defaults to OpenRouter. The Chat Completions body key is narrower still,
gated on `api.openai.com`. A provider row the user pointed at their own gateway
or relay would therefore send every session of one credential with nothing
reliable to tell them apart: reverse proxies commonly discard `session_id`
because its name contains an underscore, while many gateways do not recognize
`x-client-request-id` as a stable session key.

Agent-runtime stamps that identity itself for a row whose base URL host is not
a published vendor host (`NAMED_ENDPOINT_PRESETS`), on the
`openai-completions`, `anthropic-messages`, and `openai-responses` wire APIs,
and not on the OpenCode path that already carries its own session header
(§6.2):

- For Completions, the built model's `compat` gains
  `sendSessionAffinityHeaders: true` with
  `sessionAffinityFormat: "openai-nosession"`, so the adapter writes
  `x-session-affinity` and `x-client-request-id` without `session_id`. Strict
  gateways can reject the underscore header before authentication (issue
  #2278); the two hyphenated headers preserve session routing. Anthropic keeps
  `sendSessionAffinityHeaders: true` with `sessionAffinityFormat: "openai"`,
  which emits only `x-session-affinity` on that adapter. These defaults are
  spread under the row's own `compat`, so an explicit catalog entry still wins,
  including an explicit Completions `openai` format requiring `session_id`.
- A custom Responses endpoint keeps the adapter's existing `session_id`,
  `x-client-request-id`, and `prompt_cache_key`; agent-runtime adds the stable
  `x-session-affinity` alias through stream options so a reverse proxy can
  route the session after dropping underscore headers.
- A Chat Completions request body that carries no `prompt_cache_key` gains the
  session id as one, clamped to the adapter's 64-character limit. The key rides
  a copy of the payload and is appended after every other payload hook, so an
  extension that rewrites the payload cannot drop it.

The identity reaches session turns, subagent turns, context-compaction
summaries, and plugin one-shots that were handed a session id. A published
vendor host keeps its current request bytes, and a caller with no session id
gains no affinity header or body key.


## 7. System prompt composition

```text
[base product prompt in English]
+ [operating-state prompt: agent/ptc/plan/goal]
+ [workspace info]
+ [tool instructions]
+ [project instruction chain, when present]
+ [optional user custom instructions]
```

### 7.0.0 Chronological system state (issue #1285)

The Pi agent loop owns `toolsAdded` / `toolsRemoved` declarations, including
same-name schema replacement. Desktop never moves an update ahead of the user
or ToolSearch result that preceded it. Instruction composition uses independent
`runtime`, `skills` (loading instructions), `skill:<exact-id>` (one catalog
entry each), and `context` sections. Refreshing an idle skill catalog appends only
changed entries, uses null to revoke removed entries, and updates the executable
catalog. Unchanged entries and loading instructions are not repeated. Restoring
an older aggregate `skills` section upgrades it once at the continuation
boundary; checkpoints retain the effective per-entry state. Bodies remain
on-demand and permission-checked. Different plugin tool schemas/permissions
invalidate idle reuse even when their names are unchanged.

For a local Agent using a remote workspace, the prompt, slash commands and
send-time resolver use the selected project's remote Skill metadata. Local
per-project overrides of global Skills apply to the opaque project identity.
Remote project Skills cannot be disabled from Desktop yet: Settings lists them
read-only and every listed document is active. Project records shadow
matching global IDs or names even when disabled. A legacy remote session whose
project path is the remote directory itself, not an opaque project identity,
sees only the locally activated global Skills; that path is never scanned as a
local project root, including when the `Skill` tool lists available IDs after a
failed load. A session retains the source
of its published entries separately from menu refreshes; `Skill` fetches a
remote body by ID only on demand and reports a remote resource location.
A changed session binding or stale document invalidates the read. Source
records are not shared between sessions or reused after sidecar restart.
A launch keeps its catalog private until the Host admits its turn; a refused
prompt, a plugin completion or a voice classifier never replaces the sources
of a running turn. The voice classifier borrows a work session's ID without
re-registering that session's project. An admitted turn publishes its sources
before session observers hear that it started. The prompt resolves Skill
mentions against that admitted snapshot. Steering a running turn refuses
(`SKILL_SOURCE_CHANGED`) a selected user Skill whose current source differs
from the one that turn published, including one the turn published that has
since been removed or disabled. Only a remote project session expands
`/skill:` mentions in a steer; a local session's steer stays literal text, as
before remote project Skills.

The host-owned activation state for bundled skills is read when a session
catalog is built. A disabled built-in is omitted from the prompt and slash
catalog, and a stale direct load through `Skill` is refused. This switch governs
the skill document only; associated agent tools keep their independent
registration and activation behavior.

Before model dispatch, Desktop acknowledges new system records through Host's
existing transcript writer. Restart replays these provider-neutral records in
order. An old history without records receives the current declaration at its
continuation boundary; Desktop does not invent historical instructions. Explicit
compaction saves the effective system state once before summary and retained
tail; it does not replay old tool deltas or preserve removed tools.

Mid-conversation instructions, tool additions and full tool changes are separate
capabilities. Desktop accepts catalog opt-ins only for the same published model,
wire API and effective endpoint (including path and port). Unknown models,
changed bindings and unverified relays use Pi's conservative request projection.
Partial support keeps instruction updates but folds tools as required; removals
and redefinitions use the adapter's supported fallback. Model switching never
rewrites the canonical journal. Cache savings depend on the actual provider;
unsupported routes may still rebuild the request prefix.

Published model limits, prices and modalities remain owned by models.dev. Its
runtime projection separately carries Pi's exact published transcript capability
flags and original binding. An enriched metadata source does not grant native
support by itself, and account overrides never replace that original binding.

The pinned Pi catalog declares mid-conversation system support for
`deepseek-flash` on its published `openai-completions` binding at
`https://api.deepseek.com` (upstream since Pi 1.8; earlier releases carried it
in Desktop's Pi patch). Skill changes on this binding append system updates
without rewriting the previous request prefix. This does not enable native tool
additions or changes, and does not apply to unverified gateways, aliases or APIs.
The declaration comes from the pinned Pi catalog, not provider settings or a
second Desktop model catalog.

When restoring assistant history, map the current local account ID to the Pi
model's provider identity and retain recorded model IDs. A different recorded
account or model remains distinct. Legacy rows without identity retain the
current-model fallback. Same-model Completions reasoning stays in its native
reasoning field, never appended to visible answer text because of an account
UUID/vendor-name mismatch. The same rule applies when `seedDelegateMessages`
rebuilds a Task(resume) history: tag restored assistants and synthetic
tool-call carriers with `model.provider` / `model.id`, not the account row id.

### 7.0.1 User custom system prompt files (issue #542)

The `[optional user custom instructions]` layer is the pi-compatible file pair
`SYSTEM.md` / `APPEND_SYSTEM.md`, discovered per session launch from
`<workspace>/.pi/` (project) and `~/.pi/agent/` (global), each kind picking a
single winner with project over global, exactly like pi CLI. A change to the
resolved content retires the runtime through the reuse match, so the next
prompt recomposes; the files are not re-read per tool call like the project
instruction chain. Native-pi sessions keep resolving them through the upstream
`DefaultResourceLoader` as before.

Two deliberate deviations from pi CLI's semantics:

- `SYSTEM.md` replaces only the base product persona line, not the whole
  prompt: the operational rules below (collaboration, search, edit contract,
  scratch, delegation, skills) are desktop mechanics a persona file must not
  remove.
- `APPEND_SYSTEM.md` is appended after the composed base prompt and before
  the project instruction chain, matching pi's ordering, so the user's own
  `AGENTS.md` keeps the last word.

Both files are capped at 64 KiB, and a whitespace-only file counts as absent.
Native `SYSTEM.md` / `APPEND_SYSTEM.md` resolution in a native-pi session is
unaffected: it stays with the upstream loader.

The base prompt states collaboration rules explicitly, because omitting them
is what produced silent sessions: "prefer concise, actionable answers" was the
only relevant line, and a reasoning model executed it as saying nothing at all.
Required behaviours, each one an observed failure inverted:

- answer in the language the user writes in
- one sentence before each tool batch in the same assistant message as the
  tool calls, and no silence longer than one tool batch or 60 seconds of work
- anything the user asked is answered in visible text; reasoning is not shown
  to them and does not count as an answer
- the final message is self-contained
- work is carried through end to end rather than stopping at analysis
- tool calls go through the native tool-call interface; a call written as prose
  (notably an OpenAI-style `multi_tool_use.parallel` wrapper) does not run, and
  the runtime logs it when a model emits one

It also states a search preference that matches the host-side budgets in
[16-tool-result-limits](16-tool-result-limits.md): scope `Read`, `Grep`, and
`Glob` with their own parameters instead of hand-rolling `cat`/`sed`/`grep`/
`find`. `Read` accepts only an existing regular text file. When a file name is
uncertain or a directory must be listed, an Agent activates `Glob` for the
current prompt through `ToolSearch` instead of guessing a name or reading the
directory. `Glob.path` is a directory, while `Grep.path` may be one file or a
directory tree. Calls use `Read.offset/limit`, `Glob.path/limit`, and
`Grep.path/include/outputMode/headLimit`; `filesWithMatches` or `count` avoids
unneeded content. Workspace-relative paths remain the portable default, with a
bounded command in the active shell only when native tools are insufficient.
Grep uses a system `rg` when one is installed and an in-process searcher
otherwise; the agent calls Grep rather than shelling out to `rg`. Bash must
still not assume `rg` is present. The agent must not repeat a search whose
answer is already in context.

The edit-discipline block carries the line-anchored `Edit` contract of
[18-line-anchored-edit-contract](18-line-anchored-edit-contract.md): the op
table, the `+`-only body rule, "ranges name changed lines only", "re-ground on
the tag returned by every successful write", and the worked anti-patterns. The
sidecar's `Edit` schema is `{ path, tag, ops }`; `old_string` and `new_string` no
longer exist, and the sidecar's tool description must stay byte-identical in
substance to host-core's `builtin_tool_defs()` entry, because a model taught one
grammar and validated against another fails every call.

### 7.1 Active tool context and on-demand loading (D185, ADR 0048)

The sidecar builds one complete tool registry. By default, each provider request
declares the mode's core set plus activated deferred tools. The verified Flash
binding uses the fixed-declaration policy below, while preserving the same
execution activation rules:

- Agent: `Read`, `Glob`, `Grep`, `Bash`, `Edit`, and `Write`
- PTC: `codemode` and applicable control functions only. See [the routing matrix](03-tools-and-permissions.md) §2.3.
- Agent and PTC: `Skill` whenever the skill catalog is non-empty (D404, ADR 0230) — the
  `# Skills` section and a user-typed `/skill:<skill-id>` both ask the model to call
  it, and a tool that is missing from the schema cannot be called at all
- Agent and PTC: `TaskList` and `TaskStop` for subagents, plus
  `Task` and `TaskSend` when the subagent catalog is non-empty (§5f). In PTC
  these are direct controls; a delegate does not inherit PTC routing.
- Plan: `Read`, `Glob`, `Grep`, `BrowserPreview`, and `Bash`
- all modes: `ToolSearch` when at least one deferred capability exists

In Agent mode, `BrowserPreview`, plugin tools and plugin-development helpers
are deferred. In PTC, filter declarations before applying provider count and
context budgets. Preserve the complete schema fingerprint for activation
replay, including hidden tools. Without matching evidence, do not infer PTC
activation from another mode's declarations. ToolSearch changes the activation
section and result, not the tool array. Keep nested results out of model replay.
No prompt transformation guarantees a provider cache hit. Contract stages keep
their inspection core. Only Plan offers `SubmitPlan`; a claimed staged run
offers `CompleteStage` instead. Deferred tools are registered but their names and compact
one-line descriptions appear in an `# On-demand tools` catalog; parameter
schemas do not. The catalog is bounded so a plugin with many tools cannot
recreate the original prompt bloat.
The model calls `ToolSearch` with an exact name or a short capability query.
The sidecar activates up to four matches, records their names in the canonical
`details.addedToolNames` field, and updates the next script's SDK in PTC.
Outside PTC, providers with native deferred-tool search receive the definitions
at that load point; other providers receive the active definitions normally.

Deferred activation is sticky for the live runtime. At restoration, recorded
system messages (including a compaction checkpoint) define the active baseline
for ordinary on-demand histories. Only successful results after the latest
system record can add activation; older results must not resurrect removed
tools. Legacy histories without system records use successful results throughout
their effective context. ToolSearch accepts canonical `details.addedToolNames`
and historical `details.activated` / top-level `addedToolNames`; successful
results from deferred tools also restore their names. Failed results,
missing-result placeholders and assistant/user prose never activate tools.
Only names in the current mode's deferred catalog are eligible.

For the exact official `deepseek-flash` Chat Completions binding with verified
mid-conversation system support, the runtime instead declares the complete
catalog in deterministic name order on the first request. ToolSearch changes
activation without changing the declared schemas. A visible schema does not
permit execution: inactive deferred calls are rejected before extension hooks
and the Host; activated calls still require the existing mode and Host checks.
ToolSearch remains local and never grants approval or bypasses permissions.

Fixed declarations persist separately from activation. A version-1
`tool_activation` section records active names and a fingerprint of the account,
model, API, endpoint, schema catalog and deferred set. Activation changes append
at the continuation boundary, and the existing system journal/checkpoint saves
both declarations and activation. Restore only validated activation for a
matching fingerprint, plus successful ToolSearch results newer than that state;
never activate tools merely because the full snapshot declared them. Malformed,
unknown-version and mismatched activation state fail closed. A catalog/schema,
mode, account, model or route change creates a new epoch and requires new
activation. Removal immediately removes the tool from executable registration.

If the full catalog exceeds 128 functions or its prompt/schema estimate cannot
leave the normal retained-tail budget below the compaction threshold, retain
on-demand declarations and emit a diagnostic explaining that ToolSearch cache
stability is not guaranteed. Do not truncate tools. Other models and unverified
routes retain the existing Pi projection. First-request schema overhead increases;
cache stability does not imply that short conversations become cheaper.

For user-visible HTML deliverables, the default system prompt asks the agent to
activate `BrowserPreview` once after creating the page or making its first
meaningful visual edit, using a workspace-relative path. The agent reuses the
live-reloading preview while iterating instead of issuing repeated preview
calls. Generated, test-only, and non-visual HTML files are excluded. When the
tool is deferred, `ToolSearch` must activate it before the preview call.

The default prompt's file-reference rule, which survives a custom `SYSTEM.md`,
also tells the agent that the conversation renders Markdown images inline:
the same absolute-path link prefixed with `!` and without a line suffix
displays a local image, while a plain link stays a file chip. It states the
renderer's real limits so the agent saves or copies an image there before
embedding it. PNG, JPEG, GIF, WebP, SVG, BMP, ICO, and AVIF images display
from the workspace or session scratch up to 5 MB (`MAX_IMAGE_BYTES`).
Readable attachments and `https:` image URLs can also display. The agent shows an image when the user asks about or to see one, and
otherwise only when seeing it helps, next to the text it illustrates. Images
returned by `GenerateImages` are excluded: the renderer already previews them,
so its tool description tells the agent not to embed them again.

### 7.2 Plan prompt requirements

The Plan prompt tells the same Agent to understand the request, inspect the
relevant repository/specification/test context, identify impacted files and
risks, include focused validation and migration/recovery implications, surface
open questions. When any initial or revised plan is ready, it must call
`SubmitPlan` immediately exactly once in the current turn with one complete
Markdown snapshot. An accepted new Plan prompt has no prior pending approval;
earlier submissions in the transcript are historical immutable checkpoints.
After reject, expiry, or interruption, the Agent may revise in the new turn and
must follow the same one-SubmitPlan rule. It must not claim that changes were
made. The host writes the task's `.pi/plan/*.md` artifact; the Agent does
not write or edit it itself and does not receive a request-changes flow.

The prompt may describe Bash as permission-gated and potentially mutating. It
must not describe Plan as a strict read-only security boundary.

### 7.2a Goal prompt requirements

The shipped Goal prompt follows the user-selected staged run. Without a run
section, answer directly rather than reporting progress. During the `work`
stage, pursue the objective in the run input, clarify genuine ambiguities and
record the objective, checkable acceptance criteria and evidence in the
declared `.pi/goals/<run-id>.md` artifact. Use `CompleteStage` to report
completion or a blocker. The Host enforces the run budget, checks the artifact
and decides whether to continue. A report is not independent verification.
Legacy proposal history does not instruct the model to submit a new Goal.

### 7.2b Subagent prompt composition (D201, ADR 0062)

A delegate's system prompt is composed in the sidecar from three parts, in this
order: the delegation framing, the definition's Markdown body, and the tool
guidance its resolved tools earn. The body sits ahead of the workspace guidance
so a project's own instructions still have the last word.

The framing states the shape of the delegate's situation, which is not
inferable from the body: it is one delegated task, the delegate cannot see the
user, ask a question, or delegate further, it has exactly the listed tools, and
its final message is the only thing the main agent receives. Listed names are
the spawn-time resolved set when `tools: inherit` is on. A read-only
definition is additionally told never to report an edit it could not have made;
a write-capable one is told to touch only the files the task is about.
Mutation framing uses the resolved set, not the raw frontmatter extras.

Configured custom workers receive guidance only for their admitted tools.
The first request contains one current baseline, not the parent's system
messages, project memory, or any archived system declarations. After compaction
the current prompt and active tool set replace the previous baseline. On resume
only successful, still-eligible ToolSearch records can restore local activation.

For legacy workers, guidance blocks follow the session prompt, included only when
the resolved tools include the matching name: search/read scoping for
Read/Grep/Glob, edit discipline for Edit/Write, the command shell contract for
Bash, the `# Skills` catalog when `Skill` is present, and the scratch-directory
rule when the session has a scratch directory and the delegate can write
without a scope. A scoped delegate receives its explicit list instead. The
project instruction chain (§7.3) is appended last, so a delegate follows the
same project rules as its session.

### 7.3 Project instruction chain

The Electron main process first resolves the global
`~/.pi/agent/AGENTS.md`, then project instruction files inside the
session-bound project root when a runtime starts. For each project directory it
uses at most one non-empty file in this order: `AGENTS.override.md`, `AGENTS.md`,
`CLAUDE.md`, then `.claude/CLAUDE.md`. Entries are concatenated from project
root to the target directory, so the closest file appears last and takes
precedence. The initial chain targets the project root. Before a `Read`,
`Write`, `Edit`, or `BrowserPreview` call, the sidecar asks Electron main to
resolve the target path's complete chain before the tool executes. This keeps
rules lazy. A delegate replaces its instruction section with that chain. The
parent keeps its system prompt, so the cached request prefix survives, and
receives the chain's new or changed entries with the next tool result; the
block names the directories they apply to.

The session-bound project root is passed with the runtime launch metadata and
registered by Electron main before each prompt or compaction request. The
sidecar cannot select a different root. During one prompt, path-resolution
claims are cached by project root and target directory, so repeated file tools
in the same directory do not perform another IPC request. Claims are discarded
at the next prompt, allowing edits and newly created instruction files to take
effect without a stale cross-message cache.

Path-specific resolution is best-effort and has a 2-second deadline. If the
resolver or its host RPC is unavailable or exceeds that deadline, the file
tool continues with the runtime's base/root chain rather than waiting for the
general host RPC timeout. A failed resolution delivers nothing new, and a
delegate never keeps a previously resolved sibling-directory chain active.

All discovery stays within the session project root. A target path outside the
project root, or the root path itself, resolves to the root's own chain instead
of an empty result. File tools on attachments or other locations therefore
keep the root chain (which may itself be empty). Empty, unreadable, and
out-of-root files are skipped. The global file and the combined project
entries have independent 32 KiB UTF-8 budgets, so an oversized global file
never removes project instructions. A file that exceeds its remaining budget is
cut on a UTF-8 character boundary and followed by a
`[PI-Desktop truncated <source>: loaded the first <n> of <total> bytes; ...]`
notice; project files after a truncated one are not loaded. Source paths are
labelled under `# Project instructions`.
The sidecar never reads workspace instructions directly. A changed root chain
recreates an idle runtime on its next prompt; nested instructions are resolved
again when a relevant file tool runs. The parent's system prompt keeps the chain
it started with: entries of a resolved chain that are new or changed reach the
model once, in a `<project-instructions>` block appended to the next tool
result, and compaction makes them eligible again (ADR
project-instruction-updates, #2795). Delegates still switch their own prompt to
the chain of the path they touch. The resolver's timeout and fallback
are operational safeguards; they do not emit a separate timing log record.

Settings provides dedicated management for the fixed global path. The Projects
view project-list menu provides an `AGENTS.md` editor for its corresponding
registered project root. Its IPC does not accept arbitrary renderer file paths.
Saves affect the next prompt without restarting the application.

For an isolated session (ADR 0329) the launch metadata carries a separate
`workspaceRoot`, its git worktree: the instruction chain and its path
resolution are rooted there, so the agent follows the worktree's own
`AGENTS.md` files. `projectPath` stays the project identity for memory,
skills, plugins, MCP servers, subagent definitions, the custom system prompt,
and group context. The system prompt adds a short isolated-workspace note
(work only in the worktree, use the `PI_PORT` block, leave branch changes and
merging to the user, and how to resolve a merge conflict).

## 8. Concurrency

| Scope | MVP policy |
|---|---|
| same session | single turn serial |
| different sessions | limited parallel |
| tools | sequential by default |
| `Task` calls in one assistant message | parallel; 64 running delegates per session across batches (ADR 0089) |

Tool concurrency uses pi's ordered preparation and source-order result contract.
Read/Glob/Grep remain parallel; Write/Edit join only after the local Host
file-batch capability handshake. Legacy and remote Hosts keep write batches
sequential. Eligible batches register calls in source order and seal before
execution. Host permission checks precede identity resolution; Host orders
conflicting same-batch calls by source ordinal and atomically grants resources
with capacity. Native file identities cover aliases across parent/delegate and
session calls. Unknown identities and namespace changes fence conservatively.
The actual blocking task retains its permit after transport cancellation.
Supported calls bypass sidecar PathMutex; legacy calls retain it. Existing
mutation-recovery rules remain in force. See `03-tools-and-permissions.md` §0
and ADR `host-file-batch-admission` for identity, lifecycle and scope limits.
Task-only fan-out and Task/file mixed-batch completion barriers are unchanged;
parent and child path instruction preparation only updates their own prompt.

Selecting another project tab affects only the visible shell workspace. It
does not dispose, abort, or re-root a runtime belonging to another session.

### 8.1 Idle runtime release (#2798)

The sidecar keeps a runtime for each session it serves, and a runtime holds the
session's model context in memory: messages, inlined images, and delegation
records. Runtimes that sit idle are released. A sweep runs every minute and
releases a runtime idle for 30 minutes, the age at which cache warming stops, so
a released session had nothing left to keep warm. There is no count limit: the
live runtimes are those of sessions used in the last 30 minutes. A runtime is
never released while it runs a turn, compacts, or waits for delegates; while an
`agent.prompt`, `agent.executeApprovedPlan`, or `agent.compact` request for its
session is in flight; while it is the foreground cache-warming session; or while
it holds trusted extensions or a plugin agent, whose in-memory state and
commands a rebuild would lose.

A released session rebuilds from its transcript on its next request, the
restore an app restart performs, so that request extends the session's previous
request byte for byte and the provider's prompt cache still applies. Release
keeps pi-ai's per-session provider state (message-thread continuation,
strict-tool fallback); `agent.disposeSession` clears it whether or not a runtime
is live. Until it rebuilds, a released session reports the idle status, and
requests that need a live turn (`agent.steer`, `asktool.resolve`,
`agent.stopSubagents`) behave as for a session that has not run since launch.

## 9. Abort semantics

- stop model stream
- attempt cancel interruptible tools
- do not auto-rollback completed writes
- mark turn aborted in UI/storage
- preserve elapsed response duration; when provider final usage is unavailable,
  estimate visible thinking plus answer output at four Unicode code points per
  token and persist it as `responseOutputTokens` so stopped-turn throughput is
  still available and visibly approximate
- preserve request-to-first-response wait and streamed thinking/answer duration
  on assistant messages when available; stopped streams retain the elapsed
  streamed duration captured before cancellation
- renderer smart-stop transcript undo and structured Composer restoration are
  reconciliation after abort; they do not change runtime cancellation or roll
  back completed tool effects

### Durable Goal round lifecycle

The Host owns the persisted Goal status, budget and the staged Goal run state.
One Goal round covers a root request and all its trusted automatic TaskReport
and BashOutput continuations, including nested handoffs. A new user prompt or
the Host's next autonomous iteration starts a separate round. Each physical
turn releases its claim and charges its own token usage exactly once. A normal
end with running or undelivered work for that root settles as `handoff`: no
round is charged and no autonomous iteration starts. The token cap still
applies. A normal end after the last automatic result charges one round.
An abort, failure or idle notification alone never charges a round.

Main uses the request lifecycle's pending snapshot, including pending delivery,
in-flight admission and recovery. A failed probe is not proof of completion.
An acknowledged prompt awaiting receipt cleanup, a healthy persistent service
and a historical task requiring manual resume do not hold a round open.
While results are outstanding, `CompleteStage` and `GoalCheckpoint` end the
physical turn without committing a report, changing status or setting a timer.
Only the original running Goal can claim its trusted background returns.

A completed but unmet Goal may continue only when Host settlement allows
it and the budget remains. Blocked, approval-waiting, paused, aborted, failed,
stopped and budget-exhausted runs do not dispatch automatically. Null token
budget means unlimited; zero is a strict zero cap.

The Host returns the persisted acceptance text and its dedicated acceptance
revision in the same transaction as each successful claim. Main forwards this
frozen contract in the validated `ModeTurnContext`; a completion must present
the matching acceptance revision. Changing acceptance increments that revision,
invalidating an in-flight report even if the text is later restored. Pause and
Resume do not change the contract revision. The Goal row presents durable Goal
identity and the active Goal run's state together, while other staged modes keep
their normal status controls.

## 10. Explicit non-goals

- no DOM knowledge
- no direct FS access bypassing Rust host
- no secret leakage into events/logs

## 11. Implementation status (M5)

Implemented: streaming turns over the OpenAI-compatible protocol path
(universal escape hatch, D024); one active turn per session enforced with
`AGENT_BUSY`; real `turnId` returned per accepted prompt; provider failures
mapped to `PROVIDER_UNAUTHORIZED` / `PROVIDER_RATE_LIMITED` /
`MODEL_NOT_CONFIGURED` / `STREAM_FAILED` / `TURN_ABORTED` where detectable.
The desktop development lifecycle rebuilds `packages/agent-runtime/dist`
before Electron starts so the spawned sidecar always executes the current
normalization and error-mapping source.

Tracked gaps (post-MVP backlog): richer system prompt composition (§7) and
provider/model catalog discovery beyond the currently wired paths.

## 12. Native Pi continuation runtime (ADR 0254)

The sidecar selects runtime by session source. Desktop-owned ids continue to use
`DesktopAgentRuntime`, host turn rows, and the host persistence outbox unchanged.
Opaque `native-pi:` ids use a dedicated coding-agent `AgentSession` constructed
with the original v3 `SessionManager`, Pi `ModelRuntime`, `SettingsManager`, and
`DefaultResourceLoader`. Native context is built by the SDK from the active tree
leaf, compaction, model/thinking changes, and context-bearing custom messages;
it is never reconstructed from renderer `UiMessage` rows.

The Pi 1.1.0 SDK also applies append-only `context_edit` entries to this model
projection. An edit can omit or replace an earlier message for later provider
requests without rewriting its raw JSONL entry or the visible native history.
Native Pi extensions use the SDK's boundary hooks; all entries they append,
including context edits, pass through the sidecar's lease and parent-chain
guard. This native extension lifecycle is separate from the Desktop Agent
extension adapter described in [trusted extensions](../07-plugins/16-trusted-extensions.md).

The first native slice supports text prompt **without model tools**, stop/abort,
and explicit refresh. `createAgentSession` receives `noTools: "all"`; neither
built-in nor extension tools may bypass Desktop permissions. Tool parity awaits
an explicit permission bridge. Native extension startup/resource discovery binds
with the SDK headless UI and unsupported session-control actions; guards and
listeners are installed before startup appends. Binding failure disposes the
session and releases ownership. Pi extensions remain trusted local code, not
Desktop plugins.

A native fork (`native.session.fork`) branches the parent snapshot in memory:
the SDK extracts the anchored branch using its native label/compaction
re-chaining rules, drops later and sibling entries, and never touches the parent
file or its manager. When the anchored branch recorded no model, the child
records the parent session's saved provider/model; when it recorded no
thinking-level change, it records the parent's saved level, while an explicit
branch value (including off) wins. The child is published as a complete new
file whose staged and published bytes must still match the captured
device/inode/size/hash before it is projected or registered; an altered file
fails closed without returning a child. A fork is a data-only copy: it executes
no model and loads no project resources, so it stays available while the parent
is provider-unavailable or project-untrusted, without granting prompt

ModelRuntime performs its public offline initialization to restore the local
catalog and auth snapshot. Native Composer readiness uses native `canPrompt`,
not Desktop provider or secret availability. Owned idle leases remain usable;
active turns stay stoppable through retries/compaction, reject overlap without
disposal, and publish exactly one terminal event after SDK prompt settlement
and final persistence (including `agent_settled` hooks). An error rejection
uses the error terminal path instead.

The native dispatcher carries the optimistic `userMessageId`; a
`user_message_persisted` event acknowledges the SDK-assigned durable entry ID
after the guarded append. No caller ID is written into native JSONL. The
renderer reconciles active, retained, and cached rows by identity, never text.
Native abort refreshes the original transcript instead of smart-stop rewrite.

The saved provider/model and configured Pi auth must resolve exactly; there is
no Desktop provider fallback. Missing cwd, required project trust, unsupported
format, repair-needing newline, unavailable provider/auth, active lease, or
external byte change makes continuation fail closed while detail remains
browseable.

### Provider certificate trust (issue #714)

The desktop sidecar's effective trust set is the union of Node's bundled
roots, the inherited `NODE_EXTRA_CA_CERTS` set, and non-expired entries from
the OS trust store, with chain and hostname validation on. Expired entries in
the OS store are omitted because platform stores may retain stale certificates;
bundled and `NODE_EXTRA_CA_CERTS` entries are unchanged. On Windows and Linux
the launcher passes Node's `--use-system-ca` to obtain the system roots. On macOS the Electron
build applies that flag by replacing the bundled roots instead of adding them
and its system enumeration misses public anchors (issue #1187), so the
launcher omits the flag and the sidecar merges the three sets into the default
CA set itself at startup (`agent-runtime system-ca`). Restart after updating
local trust or the extra-CA startup environment. Headless aiuo-host launch
behavior and System/Direct/Custom proxy routing are unchanged.

Explicit certificate verification errors are terminal for both setup and
stream recovery in main sessions and built-in delegates. Their structured
cause survives adapter message flattening, remains on the final error row,
and never triggers a provider transport rebuild. Protocol errors such as
`EPROTO` keep their existing retry behavior. See
[certificate trust ADR](../../adr/provider-system-certificates.md).

## Pi 1.1.0 execution boundary

Published model metadata and account entitlement come from one account-scoped
Pi Models collection. Effective binding projection is shared by launch, delegates
and compaction. Dispatch thinking normalization uses the resolved physical Pi
model; native null/unsupported mappings remain unavailable without mutating
saved preferences. Agent bookkeeping and omitted request reasoning are distinct.

For a repeated operation ID with equal total tokens, a partial snapshot
preserves observed cache and reasoning counts when it omits those fields.
Known pricing can still be filled in without charging the operation twice.

Every physical stream attempt has an operation identity before dispatch. Usage
survives stream/result projection and events through Host/remote/renderer paths;
retries and images retain physical account/model attribution. Nested immediate
parent and owning Task remain distinct. The migration does not add coding-agent
AgentSession, Codemode or virtual routing. See the coding-agent design review for
future adoption conditions.


### Session job controls

Agent and PTC decouple background Bash controls from subagent controls and expose
no blocking `Wait` tool to the model:

- **Bash background domain:** `Bash`, `BashOutput` (0ms non-blocking snapshot),
  `BashList`, and `BashStop`. `BashWait` is never declared to the model.
- **Subagent domain:** `Task`, `TaskSend`, `TaskList`, and `TaskStop` (require a
  subagent catalog for spawning/messaging). `TaskWait` is removed from the model
  surface; historical `TaskWait`/`BashWait` transcript rows remain read-only
  renderable for compatibility.

Contract-level modes and stages retain tool declarations for conversation
compatibility but reject execution. The shipped Goal `work` stage uses Agent
policy.

Bash background startup and Task startup return an additive `job: {kind, id}`
reference, where kind is `bash` or `delegation`; their original identifiers
remain available. `BashList` returns session-owned Bash job summaries without
logs (1 KiB UTF-8 command preview; `commandTruncated` tracks shortening
independently of output truncation). `TaskList` preserves `delegations` and
`resumable`; it does not list Bash jobs.

`BashOutput` and `BashStop` accept `{id}` (and legacy `{job: {kind: "bash", id}}`).
For Bash, `BashOutput` returns an immediate, repeatable snapshot with `state`,
nullable `exitCode`, `stopRequested`, separate `stdout`/`stderr` tails, and
`truncated` (each stream bounded to 8 KiB at UTF-8 boundaries; truncation also
reflects Host ring loss). Reads do not consume desktop output or block the turn.
`BashStop` returns `completed` or `stop_requested` based on the actual snapshot;
cancelling the caller releases only the wait while Host finishes the stop.
`TaskStop` targets subagent delegations (model-initiated `TaskStop` suppresses
redundant self-delivery back to the AI) and never implicitly stops Bash jobs.

Bash is owned by Host and does not keep the parent turn open. Subagents are
owned by a process-level `SubagentScheduler` in the agent sidecar and outlive
main turn completion, fatal parent errors, turn-scoped aborts, and runtime
rebuilds. Runtime capability probing is connection-scoped; older Hosts and
remote workspaces explicitly report Bash controls unavailable while delegation
controls remain usable. Transport and Host failures propagate.

### Shared prefix and scratch identity (#1926)

The base runtime system section keeps shell dialect, scratch-variable syntax and temporary-file policy stable across sessions. The exact scratch directory is appended after project/memory context rather than embedded twice in the leading runtime rules. Bash tool descriptions retain their exact path guidance. This preserves a shared system-text prefix, without promising provider cache hits or changing history reconstruction.


### Automatic background continuation (supersedes opt-in #2143)

`backgroundJobContinuationEnabled` now defaults to `true` (including absent
legacy settings); only an explicit `false` disables automatic background Bash
continuation. Legacy `notifyOnExit` is removed from the model `Bash` schema.

Agent instructions choose Bash mode by command lifetime, not the word
"background". Omit `runInBackground` for finite tests, builds and staggered
jobs; reserve it for persistent services. Use the returned `delivery` to
identify which outcomes can resume the session.

- **Yielded finite Bash (`BackgroundTaskKind::Yielded`):** Foreground commands
  start with a 60s budget (explicit cap raised to 24h / `86_400`s). If a finite
  command yields to the background at 10s without an explicit timeout, its
  default timeout auto-extends to 30m (`1_800_000`ms), and its terminal outcome
  (`exited`, `failed`, or single-item user `stopped`) auto-delivers to the main
  AI when the Host registered `delivery=on_settle`.
- **Explicit daemon Bash (`runInBackground: true`, `BackgroundTaskKind::Daemon`):**
  Auto-delivers only on abnormal failure (`failed`); clean exits (`exit 0`) stay
  quiet.
- **Cross-turn subagents:** Settled subagents (`completed`, `failed`,
  `timed_out`, or single-item user `stopped`) auto-deliver via Main's
  `SubagentContinuationCoordinator` (~350ms batch debounce) in Agent and PTC
  sessions. Model-initiated `TaskStop` suppresses redundant self-delivery.
  Delegated tool calls carry `backgroundSubagent` and the scheduler's
  `backgroundDelegationId`. Main checks the live sidecar's registration for
  that session, origin turn, delegation and (for Expert tools) role. Parent
  turn completion does not stop a delegate. A stop request revokes dispatch
  before waiting for the worker to settle, without revoking its siblings.

**Parent handoff.** Agent-backed Goals use the same finite Bash yield policy
as Agent. A Goal does not widen the base mode's delivery or tool permissions.
Launch does not terminate the turn. Continue independent
work or give one short progress update and end the turn, without declaring
success or asking the user to resume it. Inspect once for a user request,
diagnosis or job ID; never loop or alternate status tools to wait. The Agent and Goal
runtime records successful status-only batches by tool and job identity or
list membership/state (not elapsed time or log text). When all observations in
a batch repeat earlier ones and still indicate automatic delivery, finish
normally after recording the results, without cancelling or consuming work.
This covers running `on_settle` Bash jobs and running or undelivered delegate
reports. New IDs, changed lists, terminal Bash output, missing delivery metadata,
`none` and `on_failure` snapshots do not trigger this stop. Independent work,
errors, steering and new turns reset observation history. The cross-turn circuit
breaker is separate.

Host retains pending Bash intents (at most 64 per Host) and supports atomic
batched claiming via `backgroundContinuations.claimBatch` (returning terminal
`state` and `exitCode`). Main uses trusted in-process identity through
AgentHost admission. Occupied turns, approval gates, held queues and explicit
promotions retain priority. Ordinary FIFO entries wait for finite work, pending
or claimed results, recovery and the final automatic turn. Only trusted
continuations can pass that FIFO. Group deliveries by session and source turn;
carry the originating turn and root request through subsequent handoffs.
Neither coordinator
counts normal continuations or imposes a frequency budget. Three consecutive
identical Bash failures stop only further Bash delivery until user input.
Bash results enter the transcript as `BashOutput` tool results; subagent reports
enter as structured JSON `TaskReport` tool results (never synthetic user
instructions). Output remains untrusted tool data and grants no new authority.
On `anthropic-messages` providers with thinking enabled, the model projection
of these host-synthesized rows is a user message carrying the fixed untrusted-data
framing instead of a fabricated `tool_use`/`tool_result` carrier pair (#3102):
that protocol has no signature sentinel for unsigned calls, and strict endpoints
reject the synthesized carrier; history rebuild also leaves the previous signed
assistant row unmutated. Only rows whose tool name, call-id prefix, and matching
result marker all identify a Host-produced completion take this path; the
framing header is rebuilt from shared constants at the projection boundary, and
plugin or MCP tool results that copy a marker stay ordinary tool results. Other
providers keep the tool pair projection. The projection follows the provider and
thinking binding of each outgoing request rather than the one that was active
when history entries were built: a queued model, thinking-level, or provider
switch applies it to already-restored and live completion rows before the next
request, while stored entries and the original signed assistant messages stay
unmutated.

Only explicit `Task(resume)` links runs. Fold specific terminal failure codes
once per delegation in the session's delegate chain, also when rebuilding from
Task snapshots. Success, an unknown cause or a missing link breaks the streak;
a different specific failure starts at one. After three consecutive identical
failures the next resume requires one affirmative answer for that call and
latest chain state, followed by the normal admission checks. Refusal, expiry,
stop or a stale answer never starts work. Confirmation does not clear the
streak. All three reports are delivered without waiting for confirmation.
Do not repeatedly prompt for an unchanged chain in response to the same
instruction, even if admission fails after approval. A new user instruction,
including steering once consumed by the parent, permits a fresh question;
it never grants consent. Stop alone does not reopen the question.

Main freezes ordered membership on first attempt. Retry the same `TaskReport`
identity separately from newer results. A claim is a lease, not acceptance.
After acceptance retry only outstanding item ACKs, not the prompt or the task.
An ambiguous prompt waits for evidence from its original turn and sidecar.
An idle confirmation without a receipt leaves an unconfirmed report and
releases the gate without replay or success. Missing configuration and other
permanent rejections are visible failures; bound retries of other non-busy
pre-admission errors. Busy deferrals are not failures.
Confirmed exit of that sidecar retires the outstanding dispatch and preserves
its report as delivery unconfirmed, without admitting a duplicate prompt.
For TaskReport prompts the sidecar marks explicit pre-dispatch RPC errors
with `data.promptAccepted: false`. Only this negative receipt (not a local
timeout) permits retry after an ambiguous transport boundary. Stop all,
history rewrite and disposal revoke pending restores before model dispatch.
Recheck scheduled work on both final ACK and turn settlement, including a
second active-turn check after querying pending work. Only settle runs still
bound to their original turn on the same Host. A pending launch in the same
session must remain available for its own admission.
Neither acceptance nor ACK proves that the model understood the output.
While Main survives, a trusted lifecycle record plus confirmed worker exit and
a matching running Task can establish `SUBAGENT_RUNTIME_INTERRUPTED`; prefer a
known settlement. Transport loss or a stale snapshot alone cannot. The live
list and notifications expose `outcome_unconfirmed`, `delivery_unconfirmed`,
`report_missing` or `delivery_rejected` separately from execution status.
Explicit admission refusals retain the report and a known `deliveryErrorCode`,
not the raw exception or a replacement execution error. Do not retry a refusal.
Stopping all, removing the session or rewriting history invalidates handoffs.

`agent.abort({ scope: "turn" })` (default) stops only the main turn while
preserving running subagents, background Bash, and subagent permission prompts.
`agent.abort({ scope: "all" })` aborts the main turn, stops all running
subagents and background Bash tasks for the session (`backgroundTasks.stopSession`
with `suppressDelivery: true`), and suppresses all pending deliveries.
Explicit `backgroundJobContinuationEnabled: false` or transcript truncation
withdraws pending intents without killing daemon processes. Deferred Goal/Mode
and scheduled runs reconcile cleanly when background work drains via Stop all,
circuit breaker, or fatal dispatch failure.
