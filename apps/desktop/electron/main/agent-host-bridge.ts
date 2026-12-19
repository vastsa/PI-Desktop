import {
  AgentHost,
  RacpError,
  TRUSTED_MODE_ORIGIN,
  TRUSTED_MODE_RESUME,
  QUEUED_MODE_INTERLUDE,
  DESKTOP_PRINCIPAL_SUBJECT,
  isOrdinaryDesktopQueuedTurn,
  TRUSTED_BACKGROUND_CONTINUATION,
  type TrustedBackgroundContinuation,
  type TrustedModeOrigin,
  type TrustedModeResume,
  type ApprovalPort,
  type Principal,
  type QueueEntryView,
  type QueuePromotion,
  type QueuedTurnRecord,
  type QueuedTurnSkipped,
  type RuntimePort,
  type SubscriptionSink,
  type TurnStartRequest,
  type TurnSteerRequest,
} from "@pi-desktop/agent-host";
import {
  createHostQueueStore,
  createHostSessionPort,
  listPendingToolRequests,
  sessionMessageIdForPrompt,
} from "@pi-desktop/host-runtime";
import type {
  AgentEventEnvelope,
  AgentQueueChangedEvent,
  AgentQueuePushRequest,
  AskToolResolution,
  PendingInteractiveRequests,
  QueuedTurnSummary,
  RacpApprovalResult,
  RacpEventEnvelope,
  RacpPermissionMode,
} from "@pi-desktop/shared";
import { IPC, isGlobalPermissionMode } from "@pi-desktop/shared";
import { publishLanAgentEvent } from "./lan-webui/agent-tap";
import { backgroundContinuationRequest } from "./runtime/background-continuations";
import { admitModePromptRequest, modeContinuationRequest, queuedPlanInterludeRequest, type ModeRunCoordinator } from "./runtime/mode-runs";
import { goalPromptMode } from "./runtime/goal-start";

type IpcInvoke = (channel: string, args: readonly unknown[]) => Promise<unknown>;

/**
 * Rank the three permission modes on a permissive scale so a "narrower"
 * per-turn ceiling can be recognised. `ask` (0) is most restrictive; `auto`
 * (2) is most permissive. A ceiling that lowers rank narrows; one that
 * raises rank widens (an escalation the runtime must refuse).
 */
const PERMISSION_MODE_RANK: Record<RacpPermissionMode, number> = {
  ask: 0,
  "accept-edits": 1,
  auto: 2,
};

function isWidening(session: RacpPermissionMode, effective: RacpPermissionMode): boolean {
  return PERMISSION_MODE_RANK[effective] > PERMISSION_MODE_RANK[session];
}

type HostLike = {
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
};

/** Interactive cards one read may restore; a session never has many open. */
const MAX_PENDING_INTERACTIVE = 8;

type QueuedModeKind = "ordinary" | "goal" | "interlude";
const MODE_UNAVAILABLE_CODES = new Set([
  "MODE_DISABLED", "MODE_NOT_FOUND", "MODE_DEFINITION_INVALID", "MODE_BUNDLE_UNREADABLE",
  "MODE_PREFERENCE_INVALID", "MODE_ID_INVALID",
]);

export type AgentHostBridgeOptions = {
  invoke: IpcInvoke;
  channels: typeof IPC.invoke;
  getHost: () => HostLike | null;
  /** Runtime-side busy state the event stream cannot see (active turn map,
   * manual compaction). */
  isSessionBusy?: (sessionId: string) => boolean;
  queuedTurnDisposition?: ModeRunCoordinator["queuedTurnDisposition"];
  /** Verify the effective prompt mode, not the session's renderer selection. */
  assertQueuedModeAvailable?: (modeId: string, kind: QueuedModeKind) => Promise<unknown>;
  /** Localized presentation belongs to the renderer. No prompt text is sent here. */
  onQueuedTurnSkipped?: (event: QueuedTurnSkipped) => void;
  /** Renderer fan-out for queue changes (`agent/event/queueChanged`). */
  onQueueChange?: (event: AgentQueueChangedEvent) => void;
  log: (level: "info" | "warn", message: string, data?: Record<string, unknown>) => void;
};

/** The local desktop: the SSH-paired owner device of its own Host. */
export const DESKTOP_PRINCIPAL: Principal = {
  subject: DESKTOP_PRINCIPAL_SUBJECT,
  roles: ["owner"],
  pairedDevice: true,
};

/**
 * Electron Main's adapter around the headless Agent Host module (rollout R1,
 * D374/D375). The module wraps the existing registered IPC handlers through
 * `invokeIpc` rather than the renderer, `host.proxy`, or host-core RPC, so the
 * local permission and persistence behavior is reused unchanged. Later steps
 * move handler logic into the module; the wire contract does not change.
 */
export function createAgentHostBridge(options: AgentHostBridgeOptions) {
  const abortingSessions = new Set<string>();
  const resolvingViaModule = new Set<string>();

  /**
   * Ask answers already travelling through the Host input path, keyed by
   * `sessionId:requestId`. The Host's runtime port answers through this same
   * registered IPC handler, so resolving an open input re-enters
   * `resolveAskByRequestId` while the outer frame still holds the pending
   * input (it is deleted only after `respondInput` returns). Without this
   * guard the re-entrant frame matches that same input again and the two
   * frames recurse until the stack overflows, leaving the question pending
   * forever. The re-entrant frame returns `null`, so its caller takes the
   * direct sidecar resolve instead.
   */
  const resolvingInputs = new Set<string>();

  const requireHost = (): HostLike => {
    const host = options.getHost();
    if (!host) throw new RacpError("AGENT_UNAVAILABLE", "host is not running", { retriable: true });
    return host;
  };

  const runtime: RuntimePort = {
    async queuedTurnDisposition(record) {
      const { sessionId } = record;
      const ordinaryDesktopInput = isOrdinaryDesktopQueuedTurn(record);
      const readBoundary = async () => await options.queuedTurnDisposition?.(sessionId, ordinaryDesktopInput, record.queuedStaged) ?? "dispatch";
      try {
        const boundary = await readBoundary();
        // Collaboration receipts have their own transactional claim/failure path.
        if (boundary === "hold" || !options.assertQueuedModeAvailable || record.sessionMessageId) return boundary;
        // The public session summary collapses custom modes to Agent. Read the
        // same raw Host selection as agentPrompt, using the queued Goal marker.
        const { session } = await requireHost().call<{ session?: { mode?: string; title?: string } }>(
          "session.get", { id: sessionId, messageLimit: 1, contentLimit: 1 },
        );
        if (!session) return "hold";
        const modeId = record.queuedModeId ?? goalPromptMode(session.mode ?? "agent", record.startGoal === true);
        const kind = boundary === "interlude" ? "interlude" : record.startGoal ? "goal" : "ordinary";
        let failure: string | undefined;
        try {
          await options.assertQueuedModeAvailable(modeId, kind);
        } catch (error) {
          const problem = error as { errorCode?: unknown; data?: { errorCode?: unknown } } | null;
          const code = problem?.data?.errorCode ?? problem?.errorCode;
          if (typeof code !== "string" || !MODE_UNAVAILABLE_CODES.has(code)) throw error;
          failure = code;
        }
        // Availability I/O can overlap a workflow transition. Its admission
        // boundary still owns the decision to take the entry out of the queue.
        if (await readBoundary() !== boundary) return "hold";
        return failure ? { skip: { modeId, sessionTitle: session.title, errorCode: failure } } : boundary;
      } catch (error) {
        options.log("warn", "could not check queued turn admission", { sessionId, error: String(error) });
        return "hold";
      }
    },
    async prompt(request: TurnStartRequest) {
      const dispatchId = sessionMessageIdForPrompt(request);
      try {
        // Host-core clamps ceiling-bound turns against the live session mode.
        // Their queued effectivePermissionMode is only an admission snapshot.
        const summary = request.permissionCeiling ? null : await sessions.get(request.sessionId);
        if (
          summary &&
          summary.permissionMode !== request.effectivePermissionMode &&
          isWidening(summary.permissionMode, request.effectivePermissionMode)
        ) {
          throw new RacpError(
            "FORBIDDEN",
            "the local runtime cannot widen the per-turn permission ceiling",
            {
              details: {
                sessionPermissionMode: summary.permissionMode,
                effectivePermissionMode: request.effectivePermissionMode,
              },
            },
          );
        }
        // Host-core records the ceiling on the durable turn and applies it
        // to each tool decision, including decisions for delegates.
        const promptRequest = {
          sessionId: request.sessionId,
          content: request.content,
          ...(request.startGoal === undefined ? {} : { startGoal: request.startGoal }),
          ...(dispatchId ? { sessionMessageId: dispatchId } : {}),
          ...(request.userMessageId ? { messageId: request.userMessageId } : {}),
          ...(request.voiceOrigin ? { voiceOrigin: request.voiceOrigin } : {}),
          ...(request.attachments ? { attachments: request.attachments } : {}),
          ...(request.permissionCeiling ? { permissionMode: request.permissionCeiling } : {}),
        };
        // The in-process invoke keeps object identity, so the mode run origin
        // reaches the prompt handler without any serializable field.
        const modeOrigin = request[TRUSTED_MODE_ORIGIN];
        const background = request[TRUSTED_BACKGROUND_CONTINUATION];
        if (background) backgroundContinuationRequest(promptRequest, background);
        if (request[QUEUED_MODE_INTERLUDE]) queuedPlanInterludeRequest(promptRequest);
        admitModePromptRequest(promptRequest, request.queuedModeId ? {
          queuedModeId: request.queuedModeId, queuedStaged: request.queuedStaged === true,
        } : undefined);
        const result = (await options.invoke(options.channels.agentPrompt, [
          modeOrigin ? modeContinuationRequest(promptRequest, modeOrigin, request[TRUSTED_MODE_RESUME]) : promptRequest,
        ])) as { accepted?: boolean; turnId: string };
        return { turnId: result.turnId };
      } catch (error) {
        if (dispatchId) {
          try {
            await requireHost().call("session.collaboration.fail", {
              sessionId: request.sessionId,
              messageId: dispatchId,
              error: error instanceof Error ? error.message : String(error),
            });
          } catch (persistenceError) {
            options.log("warn", "collaboration dispatch failure persistence failed", {
              sessionId: request.sessionId,
              messageId: request.sessionMessageId,
              error: String(persistenceError),
            });
          }
        }
        throw error;
      }
    },
    /**
     * Deliver one more user message into a running turn (`send now` keeps the
     * promoted messages adjacent). This is the same channel the Composer's
     * Alt+Enter uses, so admission, attachments, and persistence are unchanged.
     */
    async steer(request: TurnSteerRequest) {
      if (request.sessionMessageId !== undefined) return { accepted: false };
      try {
        const result = (await options.invoke(options.channels.agentSteer, [
          {
            sessionId: request.sessionId,
            expectedTurnId: request.turnId,
            content: request.content,
            ...(request.userMessageId ? { messageId: request.userMessageId } : {}),
            ...(request.voiceOrigin ? { voiceOrigin: request.voiceOrigin } : {}),
            ...(request.attachments ? { attachments: request.attachments } : {}),
          },
        ])) as { accepted?: boolean } | undefined;
        return { accepted: result?.accepted !== false };
      } catch (error) {
        options.log("warn", "agent host steer failed", {
          sessionId: request.sessionId,
          turnId: request.turnId,
          error: String(error),
        });
        return { accepted: false };
      }
    },
    async stop(sessionId: string) {
      const result = (await options.invoke(options.channels.agentStop, [{ sessionId }])) as
        | { requested?: boolean }
        | undefined;
      return { requested: result?.requested ?? true };
    },
    async abort(sessionId: string, turnId?: string) {
      abortingSessions.add(sessionId);
      try {
        await options.invoke(options.channels.agentAbort, [{ sessionId, ...(turnId ? { turnId } : {}) }]);
      } catch (error) {
        abortingSessions.delete(sessionId);
        throw error;
      }
    },
    async respondInput(resolution: AskToolResolution) {
      await options.invoke(options.channels.askToolResolve, [resolution]);
    },
    isBusy(sessionId: string) {
      return options.isSessionBusy?.(sessionId) ?? false;
    },
  };

  const approvals: ApprovalPort = {
    async resolveTool(requestId, decision) {
      resolvingViaModule.add(requestId);
      try {
        await options.invoke(options.channels.toolResolvePermission, [{ requestId, decision }]);
      } finally {
        resolvingViaModule.delete(requestId);
      }
    },
    async resolveContract(input) {
      // The plans.resolve handler needs the submitting turn and tool call,
      // which only the host's pending proposal row carries.
      const host = requireHost();
      const pending = await host.call<{ plans?: Array<{ id: string; turnId?: string; toolCallId?: string }> }>(
        "plans.pending",
        { sessionId: input.sessionId },
      );
      const proposal = (pending.plans ?? []).find((candidate) => candidate.id === input.proposalId);
      if (!proposal) throw new RacpError("NOT_FOUND", `proposal ${input.proposalId} is not pending`);
      resolvingViaModule.add(input.proposalId);
      try {
        await options.invoke(options.channels.plansResolve, [
          {
            proposalId: input.proposalId,
            sessionId: input.sessionId,
            turnId: proposal.turnId ?? "",
            toolCallId: proposal.toolCallId ?? "",
            action: input.action,
            ...(input.version !== undefined ? { version: input.version } : {}),
            ...(input.permissionMode ? { targetPermissionMode: input.permissionMode } : {}),
          },
        ]);
      } finally {
        resolvingViaModule.delete(input.proposalId);
      }
    },
    listPendingTools: (sessionId) => listPendingToolRequests(options.getHost, sessionId),
  };

  // Session reads and the persisted turn queue (schema v15, ADR 0213) go
  // straight to host-core; the same ports serve the headless Host.
  const sessions = createHostSessionPort(options.getHost);
  const queueStore = createHostQueueStore(options.getHost);

  const agentHost = new AgentHost({
    runtime,
    sessions,
    approvals,
    queueStore,
    onQueueChange: (sessionId, entries) => {
      options.onQueueChange?.({ sessionId, entries: entries.map(toQueueSummary) });
    },
    onQueuedTurnSkipped: (event) => {
      try {
        options.onQueuedTurnSkipped?.(event);
      } catch (error) {
        options.log("warn", "could not notify about a skipped queued turn", { sessionId: event.sessionId, error: String(error) });
      }
    },
  });

  /** The desktop's queue operations, all under the owner principal. */
  const queue = {
    async push(request: AgentQueuePushRequest, onAccepted?: () => Promise<void>, prioritize = false): Promise<QueuedTurnSummary> {
      const params = {
        sessionId: request.sessionId,
        admission: "queue" as const,
        ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
        input: {
          text: request.content,
          startGoal: request.startGoal === true,
          ...(request.queuedModeId ? { queuedModeId: request.queuedModeId, queuedStaged: request.queuedStaged === true } : {}),
          ...(request.sessionMessageId ? { sessionMessageId: request.sessionMessageId } : {}),
          ...(request.userMessageId ? { userMessageId: request.userMessageId } : {}),
          ...(request.voiceOrigin ? { voiceOrigin: request.voiceOrigin } : {}),
          ...(request.attachments ? { attachments: request.attachments } : {}),
        },
        context: { requestId: `desktop-queue-${Date.now().toString(36)}` },
      };
      const result = await forIpc(() => agentHost.enqueueTurn(DESKTOP_PRINCIPAL, params, onAccepted && (async (promote) => {
        try {
          if (prioritize) await promote();
          await onAccepted();
        } catch (error) {
          // Acceptance is already durable. Keep the input queued on interruption failure.
          options.log("warn", "accepted input could not interrupt its predecessor", { sessionId: request.sessionId, error: String(error) });
        }
      })));
      const entry = agentHost.queueEntries(request.sessionId).find((candidate) => candidate.turn.id === result.turn.id);
      return entry ? toQueueSummary(entry) : {
        id: result.turn.id,
        sessionId: request.sessionId,
        content: request.content,
        ...(request.startGoal ? { startGoal: true } : {}),
        ...(request.queuedModeId ? { queuedModeId: request.queuedModeId, queuedStaged: request.queuedStaged === true } : {}),
        ...(request.sessionMessageId ? { sessionMessageId: request.sessionMessageId } : {}),
        ...(request.userMessageId ? { userMessageId: request.userMessageId } : {}),
        ...(request.voiceOrigin ? { voiceOrigin: request.voiceOrigin } : {}),
        ...(request.attachments ? { attachments: request.attachments } : {}),
        position: 0,
        createdAt: new Date().toISOString(),
      };
    },
    list(sessionId: string): QueuedTurnSummary[] {
      return agentHost.queueEntries(sessionId).map(toQueueSummary);
    },
    async remove(turnId: string): Promise<void> {
      // Host queue removal cancels every remaining receipt in the same transaction.
      await forIpc(() => agentHost.cancelTurn(DESKTOP_PRINCIPAL, turnId));
    },
    async cancelSessionMessage(sessionId: string, messageId: string): Promise<boolean> {
      return forIpc(() => agentHost.cancelSessionMessage(DESKTOP_PRINCIPAL, sessionId, messageId));
    },
    deliverNow<T extends { accepted: boolean; turnId: string }>(sessionId: string, turnId: string, deliver: (entry: QueuedTurnRecord) => Promise<T>): Promise<T> {
      return forIpc(() => agentHost.deliverQueuedTurn(DESKTOP_PRINCIPAL, sessionId, turnId, deliver));
    },
    async prioritize(turnId: string, prepare?: (entry: { sessionId: string; startGoal?: boolean }) => Promise<QueuePromotion | undefined>): Promise<void> {
      await forIpc(() => agentHost.prioritizeTurn(DESKTOP_PRINCIPAL, turnId, prepare));
    },
    async reorder(
      turnId: string,
      direction: "up" | "down",
    ): Promise<{ moved: boolean }> {
      return forIpc(() => agentHost.reorderTurn(DESKTOP_PRINCIPAL, turnId, direction));
    },
  };

  return {
    agentHost,
    /**
     * Start a Host-requested mode run turn through the same admission as user
     * turns. It never queues: a busy session or queued user input wins, and
     * that turn's settlement continues the run.
     */
    startBackgroundContinuation(sessionId: string, continuation: TrustedBackgroundContinuation) {
      return agentHost.startTurn(DESKTOP_PRINCIPAL, {
        [TRUSTED_BACKGROUND_CONTINUATION]: continuation,
        sessionId, admission: "reject_if_busy",
        input: { text: "Background job result ready" },
        context: { requestId: `background-continuation-${continuation.id}` },
      });
    },
    startModeContinuation(sessionId: string, origin: TrustedModeOrigin, content: string, afterQueuedInterlude = false, resume?: TrustedModeResume, resumeAfterSingle = false) {
      return forIpc(() => agentHost.startTurn(DESKTOP_PRINCIPAL, {
        [TRUSTED_MODE_ORIGIN]: origin,
        ...(resume ? { [TRUSTED_MODE_RESUME]: resume } : {}),
        afterQueuedInterlude,
        ...(resumeAfterSingle ? { resumeAfterSingle } : {}),
        sessionId,
        admission: "reject_if_busy",
        input: { text: content },
        context: { requestId: `mode-continuation-${Date.now()}` },
      }));
    },
    observeWorkTarget(sessionId: string): string | null {
      return agentHost.observeWorkTarget(sessionId).activeTurnId;
    },
    /**
     * Every interactive request this session is waiting on: the ask questions
     * this sidecar generation still holds plus Host-owned permission requests.
     * A renderer that reloaded reads this instead of keeping a card that no
     * longer exists; both lists are bounded.
     */
    async pendingInteractiveRequests(sessionId: string): Promise<PendingInteractiveRequests> {
      const asks = agentHost.pendingInputRequests(sessionId)
        .slice(0, MAX_PENDING_INTERACTIVE)
        .map((entry) => entry.original);
      const pending = await listPendingToolRequests(options.getHost, sessionId);
      return {
        asks,
        permissions: pending.slice(0, MAX_PENDING_INTERACTIVE).map(
          ({ createdAt: _createdAt, expiresAt: _expiresAt, ...request }) => request,
        ),
      };
    },
    /**
     * The single open ask of a session, or `null` when none or several are
     * open: an answer that cannot be attributed to exactly one question must
     * fail closed rather than guess.
     */
    openAsk(sessionId: string) {
      const open = agentHost.pendingInputRequests(sessionId);
      if (open.length !== 1) return null;
      const [entry] = open;
      return {
        inputId: entry.input.id,
        turnId: entry.input.turnId,
        requestId: entry.original.requestId,
        toolCallId: entry.original.toolCallId,
        questions: entry.original.questions,
      };
    },
    /** Resolve one open ask through the Host-owned input path. */
    async resolveOpenAsk(input: { sessionId: string; inputId: string; answers: Array<string[] | null> }) {
      return forIpc(() => agentHost.respondInput(DESKTOP_PRINCIPAL, {
        inputId: input.inputId,
        answers: input.answers,
        context: { requestId: `live-voice:${input.sessionId}` },
      }));
    },
    /**
     * Resolve a Composer ask card through the Host-owned input path, matched
     * by the runtime request id the card carries. Returns `null` when this
     * Host holds no matching open input — including the re-entrant call the
     * Host's own runtime port makes while this frame is still in flight — so
     * the caller falls back to the direct sidecar resolve; otherwise the
     * pending input is deleted before the sidecar settles, so a later
     * `pendingInteractiveRequests` read (for example after switching windows
     * back to the session) no longer resurrects the already answered card.
     */
    async resolveAskByRequestId(resolution: AskToolResolution): Promise<{ ok: boolean } | null> {
      const sessionId = String(resolution?.sessionId ?? "").trim();
      const requestId = String(resolution?.requestId ?? "").trim();
      if (!sessionId || !requestId) return null;
      const key = `${sessionId}:${requestId}`;
      if (resolvingInputs.has(key)) return null;
      const entry = agentHost.pendingInputRequests(sessionId)
        .find((candidate) => candidate.original.requestId === requestId);
      if (!entry) return null;
      resolvingInputs.add(key);
      try {
        await forIpc(() => agentHost.respondInput(DESKTOP_PRINCIPAL, {
          inputId: entry.input.id,
          answers: resolution.answers,
          context: { requestId },
        }));
      } finally {
        resolvingInputs.delete(key);
      }
      return { ok: true };
    },
    lookupWorkAdmission(request: {
      sessionId: string;
      idempotencyKey: string;
      userMessageId: string;
      voiceOrigin: import("@pi-desktop/shared").VoiceOrigin;
    }) {
      return agentHost.lookupTurnByIdempotency(DESKTOP_PRINCIPAL, request);
    },
    queue,
    async steerWorkSession(input: { sessionId: string; expectedTurnId: string; content: string; userMessageId: string; voiceOrigin: import("@pi-desktop/shared").VoiceOrigin }): Promise<boolean> {
      const result = await options.invoke(options.channels.agentSteer, [{
        sessionId: input.sessionId,
        expectedTurnId: input.expectedTurnId,
        content: input.content,
        messageId: input.userMessageId,
        voiceOrigin: input.voiceOrigin,
      }]) as { accepted?: boolean } | undefined;
      return result?.accepted === true;
    },
    async stopWorkSession(input: { sessionId: string; expectedTurnId: string; urgency: "graceful" | "immediate" }): Promise<{ status: "requested" | "stale-target" | "already-terminal" }> {
      const channel = input.urgency === "graceful" ? options.channels.agentStop : options.channels.agentAbort;
      const result = await options.invoke(channel, [{ sessionId: input.sessionId, turnId: input.expectedTurnId }]) as { requested?: boolean; aborted?: boolean; ok?: boolean } | undefined;
      const accepted = input.urgency === "graceful" ? result?.requested === true : result?.aborted === true || result?.ok === true;
      return accepted ? { status: "requested" } : { status: "stale-target" };
    },
    /** A ledger stores the actual durable turn, which can differ from a queue ID. */
    async interruptSessionMessage(sessionId: string, turnId: string): Promise<boolean> {
      const result = await options.invoke(options.channels.agentAbort, [{ sessionId, turnId }]) as { aborted?: boolean } | undefined;
      return result?.aborted !== false;
    },
    /** Feed one normalized runtime event; `agent_end` after an abort is `turn.interrupted`. */
    ingest(envelope: AgentEventEnvelope): void {
      const interrupted =
        envelope.event.type === "agent_end" && abortingSessions.has(envelope.sessionId);
      if (envelope.event.type === "agent_end" || envelope.event.type === "error") {
        abortingSessions.delete(envelope.sessionId);
      }
      try {
        agentHost.ingest(envelope, { interrupted });
      } catch (error) {
        options.log("warn", "agent host ingest failed", {
          sessionId: envelope.sessionId,
          type: envelope.event.type,
          error: String(error),
        });
      }
    },
    /** The desktop card or an IPC caller settled an approval outside the module. */
    settleApproval(
      approvalId: string,
      outcome: { decision?: RacpApprovalResult["decision"]; permissionMode?: string },
    ): void {
      if (resolvingViaModule.has(approvalId)) return;
      const permissionMode = isGlobalPermissionMode(outcome.permissionMode)
        ? (outcome.permissionMode as RacpPermissionMode)
        : undefined;
      try {
        const request = agentHost.approvals.get(approvalId);
        agentHost.settleApprovalExternally(approvalId, {
          ...(outcome.decision ? { decision: outcome.decision } : {}),
          ...(permissionMode ? { permissionMode } : {}),
        });
        if (request?.kind === "tool") publishLanAgentEvent({ sessionId: request.sessionId, approvalResolved: true });
      } catch (error) {
        options.log("warn", "agent host settle failed", { approvalId, error: String(error) });
      }
    },
    /**
     * The runtime settled one turn. Main is authoritative here: a real abort can
     * lose its terminal event (`isStaleTerminalEvent` drops a terminal event for
     * a turn main no longer owns, and the runtime need not emit one), and a turn
     * left active in the Host would hold the queue forever.
     */
    endTurn(
      sessionId: string,
      turnId: string,
      status: "completed" | "failed" | "interrupted" | "canceled",
      error?: { code: string; message: string; retriable: boolean; traceId: string },
    ): void {
      abortingSessions.delete(sessionId);
      try {
        agentHost.endTurn(sessionId, turnId, status, error ? { error } : {});
      } catch (error_) {
        options.log("warn", "agent host end turn failed", {
          sessionId,
          turnId,
          status,
          error: String(error_),
        });
      }
    },
    onSessionEvent(sessionId: string, listener: (event: RacpEventEnvelope) => void): () => void {
      let subscriptionId: string | null = null;
      const sink: SubscriptionSink = {
        deliver(envelope) {
          try {
            listener(envelope);
          } catch (error) {
            options.log("warn", "agent host session event listener failed", {
              sessionId,
              eventKind: envelope.kind,
              error: String(error),
            });
          } finally {
            if (subscriptionId && envelope.sequence !== undefined) {
              agentHost.ack(subscriptionId, envelope.sequence);
            }
          }
        },
        close(error) {
          options.log("warn", "agent host session event subscription closed", {
            sessionId,
            errorCode: error.code,
          });
        },
      };
      const subscription = agentHost.subscribe(DESKTOP_PRINCIPAL, {
        scope: "session",
        sessionId,
      }, sink);
      subscriptionId = subscription.subscriptionId;
      return () => {
        if (subscriptionId) agentHost.unsubscribe(subscriptionId, sessionId);
        subscriptionId = null;
      };
    },
    markAborting(sessionId: string): void {
      abortingSessions.add(sessionId);
    },
  };
}

export type AgentHostBridge = ReturnType<typeof createAgentHostBridge>;

function queueErrorCode({ code, details }: RacpError): string {
  if (code === "AGENT_BUSY" && details && typeof details === "object") {
    if ("stagedQueued" in details && details.stagedQueued === true) return "MODE_NESTED_STAGED_LOCKED";
    if ("queueFull" in details && details.queueFull === true) return "MODE_QUEUE_FULL";
  }
  return code;
}

/** Surface a module error through the IPC error contract (`errorCode`). */
async function forIpc<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof RacpError) {
      throw Object.assign(new Error(error.message), {
        errorCode: queueErrorCode(error),
        details: error.details,
      });
    }
    throw error;
  }
}

function toQueueSummary(entry: QueueEntryView): QueuedTurnSummary {
  return {
    id: entry.turn.id,
    sessionId: entry.turn.sessionId,
    content: entry.content,
    ...(entry.startGoal ? { startGoal: true } : {}),
    ...(entry.queuedModeId ? { queuedModeId: entry.queuedModeId, queuedStaged: entry.queuedStaged === true } : {}),
    ...(entry.sessionMessageId ? { sessionMessageId: entry.sessionMessageId } : {}),
    ...(entry.userMessageId ? { userMessageId: entry.userMessageId } : {}),
    ...(entry.voiceOrigin ? { voiceOrigin: entry.voiceOrigin } : {}),
    ...(entry.attachments ? { attachments: entry.attachments } : {}),
    position: entry.turn.queuePosition ?? 0,
    ...(entry.priority !== undefined ? { priority: entry.priority } : {}),
    createdAt: new Date(entry.createdAt).toISOString(),
  };
}
