# ADR: Decoupled Cross-Turn Background Task and Subagent Scheduling

- Status: Accepted (supersedes the within-turn subagent lifetime in ADR 0089, parent-error delegate abort in ADR 0189, and [opt-in background job continuation](opt-in-background-job-continuation.md))
- Date: 2026-12-19
- Related: ADR 0089, ADR 0166, ADR 0189, ADR 0279, ADR 0329, opt-in-background-job-continuation

## Context

Background Bash commands and delegated Subagents were previously coupled through a
shared `TaskWait` / `TaskList` / `TaskStop` tool wrapper while having divergent
lifetimes:

1. Background Bash outlived turns in Rust `host-core`, but required an opt-in
   `notifyOnExit` flag and manual settings toggle before completing back to the AI,
   while exposing a blocking `TaskWait` path that encouraged busy waiting.
2. Subagents were scoped to a single `DesktopAgentRuntime` turn (`keepTurnOpenForDelegates`
   and `resumeAfterDelegations`), blocking the main turn and getting killed on main
   turn abort, runtime config rebuild, or idle runtime sweep.
3. The UI mixed manual continuation cancellation controls with live process stop
   controls and did not surface running subagents, live auto-scrolling command logs,
   and synced session todos in one clean, flat surface.

## Decision

1. **Decouple tool domains and remove blocking `Wait` tools from the model**:
   - Bash background domain exposes `Bash`, `BashOutput` (0ms non-blocking snapshot),
     `BashList`, and `BashStop`. Neither `BashWait` nor `TaskWait` is declared to the
     model; historical `TaskWait`/`BashWait` transcript rows remain read-only renderable.
   - Subagent domain exposes `Task`, `TaskSend`, `TaskList`, and `TaskStop`.
2. **Automatic push-based delivery with user-only Cancel/Stop authority**:
   - Ordinary foreground Bash yields to the background at 10s, automatically extends its
     default timeout from 60s to 30m (explicit timeout cap raised to 24h). A registered
     continuation delivers its terminal outcome (`exited`, `failed`, or single-item
     user `stopped`) to the main AI. Registration, not the job kind or launch request,
     determines whether the runtime can rely on that handoff.
   - Explicit daemon Bash (`runInBackground: true`) auto-delivers only on abnormal
     failure (`failed`).
   - Subagents are owned by a process-level `SubagentScheduler` in the sidecar (keyed
     by `sessionId`) that survives main turn completion, main turn abort, and
     `DesktopAgentRuntime` rebuilds. Settled subagents automatically deliver their
     reports to the main AI via Electron Main's `SubagentContinuationCoordinator`,
     merging concurrent completions in a ~350ms window into a single continuation turn.
   - A shared continuation budget cut off legitimate reports (#3074). Neither
     successful turns nor automatic deliveries consume a budget. Only Bash
     retains a receive-side repeated-error guard. A subagent's terminal failure
     is a result to deliver, not a reason to suppress that or a sibling result.
     After three identical specific failures in one explicit resume chain, ask
     before its next dispatch instead. This also keeps ordinary tool errors,
     business findings and delivery failures out of the retry decision.
   - Keep the report body in the tool result. Freeze membership and message
     identity on first attempt because Host deduplicates, not overwrites,
     existing messages. Track prompt acceptance separately from item ACKs.
     A surviving Main can recover trusted sidecar settlements or report a
     confirmed interruption. Ambiguous results are visible, not replayed as
     new tasks. Ordinary settlement no longer emits per-batch alerts; see
     [request boundaries](request-lifecycle-across-automatic-turns.md).
   - Users never click manual handoff ("send to AI") or "cancel continuation" controls;
     they only stop individual items or stop everything.
3. **Dual Stop semantics**:
   - `agent.abort({ scope: "turn" })` (default): stops only the main agent turn; running
     subagents and background Bash keep running and still auto-deliver when settled.
   - Single-item Stop: stops that subagent or Bash task and reports `stopped by user`
     to the main AI.
   - `agent.abort({ scope: "all" })`: aborts the main turn, stops all running subagents
     and background Bash tasks for the session, and suppresses all pending deliveries.
4. **Unified flat TaskDock and synced SessionContextCard Todo**:
   - `TaskDock` is a single-column 3-tab top tray (`Todo`, `Subagents`, `Tasks`) with
     zero nested cards, a shared monochrome vertical `TodoTimeline`, direct WorkPanel
     navigation for subagents, and an inline `184px` auto-scrolling incremental log
     viewport for expanded Bash tasks.
   - `SessionContextCard` includes a collapsible `Todo` group sharing `TodoTimeline`
     without triggering `hasNewContext` auto-reveal.

## Consequences

- Launch does not force the main turn to end: independent work can continue. Delivery
  requires an idle session, so the parent should yield when blocked. The runtime ends
  repeated observation-only batches for pending automatic results at a normal turn
  boundary. This trades one repeated snapshot for preserving one-off diagnostics,
  terminal output and steering without treating a handoff as cancellation.
- Cross-turn subagent token usage is emitted via independent `subagent_usage` events
  attributed to `originTurnId` so accounting survives parent turn completion.
- Scheduled runs and staged Goal/Mode runs defer premature finalization while active
  subagents or yielded finite Bash commands remain pending for the session.
- Repeated fresh tasks and successful but unproductive work are not detected
  by this policy. Users retain stop authority. Receipts live in Main; this
  does not promise exactly-once recovery after application or machine exit.
