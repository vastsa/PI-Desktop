import { randomUUID } from "node:crypto";
import { ErrorCodes, IPC, type AgentEventEnvelope, type AppError, type AppNotification, type PlanExecution, type PlanExecutionFinishStatus, type UiMessage } from "@pi-desktop/shared";
import { executionFromResponse, executionListFromResponse, planExecutionFromUnknown } from "@pi-desktop/host-runtime";
import type { RuntimeState } from "./context";
import type { ModeTurnEnd } from "./mode-runs";
import type {
  SessionCoordination,
  TurnEndedPayload,
  TurnEndReason,
} from "./session-coordination";
import type { ScheduledRunsBySession } from "./scheduled-runner";
import { boundScheduledRuns, peekScheduledRun, releaseScheduledRun } from "./scheduled-runner";
import { hasActiveBackgroundSubagents } from "./background-subagent-registry";

/**
 * Identity and per-call switches of one turn finalization. `turnId` is
 * required: a terminal event, an abort, a crash or a failed start must name the
 * turn it belongs to, and the finalizer never infers it from whichever turn
 * happens to be active.
 */
export type FinishTurnOptions = {
  turnId: string;
  createNotification?: boolean;
  recoverInflight?: boolean;
  interruptionError?: AppError;
};

/**
 * The single entry point every terminal path funnels through, so exactly one
 * announcement is made per host turn and the turn's state is released once.
 */
export type FinishTurn = (
  sessionId: string,
  status: TurnEndReason,
  errorCode: string | undefined,
  options: FinishTurnOptions,
) => Promise<void>;

export type PlanRuntimeState = {
  approvedExecutionDrain: Promise<void> | null;
};

export type PlanRuntimeDependencies = {
  runtimeState: RuntimeState;
  planState: PlanRuntimeState;
  logger: { app: (...args: any[]) => void };
  sendToRenderer: (channel: string, payload: unknown) => void;
  /**
   * The single turn coordination instance: active turns, their usage, the
   * finalization records, the abort locks and the identity queries all come
   * from here, so this module never keeps a second copy of that state.
   */
  coordination: SessionCoordination;
  scheduledRunsBySession: ScheduledRunsBySession;
  activeToolCalls: Map<string, any>;
  planSubmissionTurnIds: Set<string>;
  approvedExecutionIdsBySession: Map<string, string>;
  claimedExecutionSessions: Map<string, string>;
  approvedExecutionTurns: Map<string, any>;
  startedApprovedExecutions: Set<string>;
  finishedApprovedExecutions: Set<string>;
  dispatchingApprovedExecutions: Set<string>;
  inFlightExecutionFinishes: Set<string>;
  pendingExecutionFinishes: Map<string, any>;
  /**
   * Announce a finished turn to the plugin surfaces. Composed by the plugin
   * services factory; this module never reaches a global plugin instance.
   */
  announceTurnEnded: (payload: TurnEndedPayload) => void;
  emitAgentEvent: (envelope: AgentEventEnvelope) => void;
  persistInterruptionMessage: (sessionId: string, turnId: string, message: UiMessage) => Promise<void>;
  acquireSessionOperation: (sessionId: string) => Promise<() => void>;
  resolveAgentRuntimeLaunch: (...args: any[]) => Promise<any>;
  isQuitting: () => boolean;
  onTurnSettled?: (sessionId: string, turnId: string) => Promise<void>;
  /**
   * Every finalized turn, whether or not its durable end persisted. Mode runs
   * release their claim here so a failed persistence cannot strand a run.
   */
  onTurnEnded?: (sessionId: string, turnId: string, end: ModeTurnEnd) => Promise<void>;
  /** Single-owner hooks keeping Expert turn tracking aligned with every turn start/finalization. */
  onTurnStarted?: (sessionId: string, turnId: string) => void;
  onTurnFinalized?: (sessionId: string, turnId: string) => void;
  hasPendingBackgroundWork?: (sessionId: string, sources?: Set<string>) => Promise<boolean>;
  /** Bounded wait for the session's queued transcript rows to reach the host. */
  settleTranscript?: (sessionId: string) => Promise<void>;
};

export function createPlanRuntime({
  runtimeState,
  planState,
  logger,
  sendToRenderer,
  coordination,
  scheduledRunsBySession,
  activeToolCalls,
  planSubmissionTurnIds,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  approvedExecutionTurns,
  startedApprovedExecutions,
  finishedApprovedExecutions,
  dispatchingApprovedExecutions,
  inFlightExecutionFinishes,
  pendingExecutionFinishes,
  announceTurnEnded,
  emitAgentEvent,
  persistInterruptionMessage,
  acquireSessionOperation,
  resolveAgentRuntimeLaunch,
  isQuitting,
  onTurnSettled,
  onTurnEnded,
  onTurnStarted,
  onTurnFinalized,
  hasPendingBackgroundWork,
  settleTranscript,
}: PlanRuntimeDependencies): {
  finishTurn: FinishTurn;
  finishApprovedExecution: (executionId: string, status: PlanExecutionFinishStatus, errorCode?: string) => Promise<void>;
  dispatchApprovedPlan: (rawExecution: unknown) => Promise<void>;
  drainApprovedPlanExecutions: () => Promise<void>;
  dispatchExecutionForProposal: (proposalId: string) => Promise<void>;
  reconcileScheduledRun: (sessionId: string) => Promise<void>;
} {
// Read the shared turn state once, by the names the finalizer below uses. The
// instance is owned by the coordination factory; this module only reads it.
const {
  activeTurns,
  activeTurnUsages,
  turnFinalizations,
  turnSettlements,
  waitForTurnSettlement,
  planSubmissionTurnKey,
  shouldCreateTaskNotification,
  isActiveTurn,
  peekAbortReason,
  clearAbortReason,
  releaseTurnClaims,
} = coordination;
/** The Agent Host turn state for one settled turn. */
function hostTurnStatus(
  reason: TurnEndReason,
): "completed" | "failed" | "interrupted" {
  if (reason === "aborted") return "interrupted";
  return reason === "error" ? "failed" : "completed";
}

/**
 * The error carried by Agent Host settlement when a runtime terminal event
 * could not deliver it.
 */
function hostTurnError(
  reason: TurnEndReason,
  errorCode: string | undefined,
  interruptionError: AppError | undefined,
): { code: string; message: string; retriable: boolean; traceId: string } | undefined {
  if (interruptionError) {
    return {
      code: interruptionError.code,
      message: interruptionError.message,
      retriable: interruptionError.retriable ?? false,
      traceId: interruptionError.traceId ?? "",
    };
  }
  if (reason !== "error") return undefined;
  const code = errorCode ?? "TURN_ERROR";
  return { code, message: code, retriable: false, traceId: "" };
}

/**
 * Settle one host turn: attempt its durable end, release its local state,
 * announce it to the plugin surfaces, then release the claim.
 *
 * The order is part of the contract. Ownership is claimed and the terminal
 * reason frozen synchronously, before any await, so that a concurrent terminal
 * event joins this finalization instead of starting a second one, and so that a
 * cancellation recorded earlier cannot be restated as a completion later.
 */
function finishTurn(
  sessionId: string,
  status: TurnEndReason,
  errorCode: string | undefined,
  options: FinishTurnOptions,
): Promise<void> {
  const id = sessionId.trim();
  // A missing identity cannot be attributed to any turn, so it settles nothing:
  // inferring it from whichever turn is active would let a late event close a
  // turn it does not own. Callers still persist the event as history.
  const turnId = String(options?.turnId ?? "").trim();
  if (!id || !turnId) return Promise.resolve();

  const finalizationKey = planSubmissionTurnKey(id, turnId);
  // A second call joins the first claim. That is what stops a late abort from
  // restating a completion, and what makes the announcement fire once per turn
  // when both agent_end and error arrive.
  const existing = turnFinalizations.get(finalizationKey);
  if (existing) return existing;
  // A turn that no longer owns its session was already settled by whoever took
  // it over. Recreating a record here would release the newer turn's queue, so
  // the settlement is refused — but this turn can no longer finalize itself
  // either, so its records are dropped rather than left behind: its settlement
  // waiters would never resolve, and a later turn on this session would inherit
  // its cancellation lock.
  if (!isActiveTurn(id, turnId)) {
    planSubmissionTurnIds.delete(finalizationKey);
    releaseTurnClaims(id, turnId);
    onTurnFinalized?.(id, turnId);
    return Promise.resolve();
  }

  // Set once the durable end settled, so the collaboration hook below only runs
  // for a turn whose durable row really was closed.
  let settledTurnId: string | undefined;

  // Freeze the reason and snapshot the session-keyed data synchronously.
  // Nothing below may read or delete state by session id again: a newer turn can
  // start while this one unwinds, and everything keyed by the session alone is
  // then its data.
  const reason = peekAbortReason(id, turnId) ?? status;
  const turnUsage = activeTurnUsages.get(id);
  activeTurnUsages.delete(id);
  // Keyed by this turn, not just the session: a second task may already have
  // dispatched into the same session, and its run must survive this finish.
  const runId = peekScheduledRun(scheduledRunsBySession, id, turnId);
  const wasPlanSubmission = planSubmissionTurnIds.has(finalizationKey);
  const recoverInflight = options.recoverInflight === true;
  // A user Stop locked before the crash owns the outcome: the turn ends as an
  // ordinary abort, without a crash card or a crash code in Agent Host.
  const interruptionError = peekAbortReason(id, turnId) === undefined
    ? options.interruptionError
    : undefined;
  const ownsLiveTurn = () => !isQuitting() && isActiveTurn(id, turnId);

  const runFinalization = async (): Promise<void> => {
    let terminal: AgentEventEnvelope | undefined;
    let background: ModeTurnEnd["background"];
    try {
      // Readers treat the end of a turn as "the reply is stored" (ADR 0041).
      await settleTranscript?.(id).catch((error: unknown) => {
        logger.app("persistence", "warn", "transcript settlement before turn end failed", { sessionId: id, data: String(error) });
      });
      const bridge = runtimeState.agentHostBridge;
      const sources = new Set<string>();
      const pending = hasPendingBackgroundWork ? await hasPendingBackgroundWork(id, sources).catch((error: unknown) => {
        logger.app("session", "warn", "Request work check failed", { sessionId: id, data: String(error) });
        sources.clear();
        return true;
      }) : false;
      if (hasPendingBackgroundWork) {
        background = { session: pending, request: pending && (bridge?.requests?.ownsPending(id, turnId, sources) ?? true) };
      }
      const current = ownsLiveTurn() && bridge === runtimeState.agentHostBridge;
      const announce = bridge?.requests?.canAnnounce(id, turnId) ?? true;
      if (current) {
        terminal = bridge?.requests?.settle(id, turnId, pending, hasPendingBackgroundWork, sources);
      }
      const canNotify = options.createNotification ?? (!wasPlanSubmission && shouldCreateTaskNotification(id) &&
        (reason !== "completed" || !!hasPendingBackgroundWork || !hasActiveBackgroundSubagents(runtimeState, id)));
      const createNotification = canNotify && (reason !== "completed" ||
        (current && announce && !pending && !bridge?.queue?.list(id).length));
      if (runtimeState.host) {
        try {
          const host = runtimeState.host;
          const persist = () => host.call<{
            ok: boolean;
            notification?: AppNotification;
            recovered?: UiMessage;
          }>("session.endTurn", {
            turnId,
            status: reason,
            errorCode,
            createNotification,
            ...(turnUsage ? { usage: turnUsage } : {}),
            // The reply can no longer finish on its own: promote its last
            // checkpoint instead of waiting for a final row that never comes.
            ...(recoverInflight ? { recoverInflight: true } : {}),
          });
          const result = await persist().catch(async (error: unknown) => {
            if (!pending || !ownsLiveTurn() || host !== runtimeState.host) throw error;
            logger.app("persistence", "warn", "Retrying background source settlement", { sessionId: id, data: String(error) });
            try {
              return await persist();
            } catch (retryError) {
              bridge?.requests?.retrySettlement(id, turnId, async () => {
                if (!runtimeState.host) throw new Error("Settlement host unavailable");
                return runtimeState.host.call("session.endTurn", {
                  turnId, status: reason, errorCode, createNotification: false, usage: turnUsage, recoverInflight,
                });
              });
              throw retryError;
            }
          });
          settledTurnId = turnId;
          if (result.notification) {
            sendToRenderer(IPC.event.notificationChanged, {
              notification: result.notification,
            });
          }
          if (result.recovered && (!interruptionError || ownsLiveTurn())) {
            // Settle the renderer's streaming row the same way a final
            // message_end would have, so it does not stay "streaming" forever.
            emitAgentEvent({
              sessionId: id,
              turnId,
              ts: Date.now(),
              event: { type: "message_end", message: result.recovered },
            } satisfies AgentEventEnvelope);
          }
        } catch (e) {
          logger.app("persistence", "warn", "endTurn failed", {
            sessionId: id,
            data: String(e),
          });
        }
      }

      if (interruptionError && ownsLiveTurn()) {
        const ts = Date.now();
        const identity = { sessionId: id, turnId, ts };
        const message: UiMessage = {
          id: randomUUID(),
          role: "assistant",
          turnId,
          content: "",
          createdAt: new Date(ts).toISOString(),
          status: "error",
          isError: true,
          error: interruptionError,
        };
        await persistInterruptionMessage(id, turnId, message).catch((error: unknown) => {
          logger.app("persistence", "warn", "interruption message enqueue failed", {
            sessionId: id, data: String(error),
          });
        });
        if (ownsLiveTurn()) {
          emitAgentEvent({ ...identity, event: { type: "message_end", message } });
          // Agent Host gets the interrupted outcome when finalization releases.
          sendToRenderer(IPC.event.agentMessage, {
            ...identity, requestPending: pending, requestTurnIds: bridge?.requests?.active(id),
            event: { type: "error", error: interruptionError },
          } satisfies AgentEventEnvelope);
        }
      }

      if (runId && runtimeState.host) {
        const keepRunOpen = reason === "completed" && pending;
        if (!keepRunOpen) {
          releaseScheduledRun(scheduledRunsBySession, id, turnId, runId);
          await runtimeState.host
            .call("scheduled.finishRun", { runId, status: reason, errorCode })
            .catch((e) =>
              logger.app("persistence", "warn", "finishRun failed", {
                sessionId: id,
                data: String(e),
              }),
            );
        }
      }
    } finally {
      // Do not release local ownership until the durable endTurn request above
      // has settled. Ownership is checked by identity, so this teardown can
      // never release a newer turn.
      const owned = activeTurns.get(id) === turnId;
      if (owned) activeTurns.delete(id);
      if (terminal && owned) sendToRenderer(IPC.event.agentMessage, terminal);
      onTurnFinalized?.(id, turnId);
      planSubmissionTurnIds.delete(finalizationKey);
      // A host tool can finish shortly after the turn is aborted. Keep metadata
      // long enough for a late tool_end to persist a readable historical row,
      // but never clear a newer turn's long-running tools (TaskWait may span
      // this window).
      const toolPrefix = `${id}:`;
      setTimeout(() => {
        for (const [key, call] of activeToolCalls) {
          if (key.startsWith(toolPrefix) && call.turnId === turnId) {
            activeToolCalls.delete(key);
          }
        }
      }, 5 * 60 * 1000).unref();
    }

    if (!isQuitting() && typeof onTurnEnded === "function") {
      try {
        await onTurnEnded(id, turnId, {
          reason,
          ...(background ? { background } : {}),
          ...(turnUsage ? { usage: turnUsage } : {}),
          ...(errorCode ? { errorCode } : {}),
        });
      } catch (error) {
        logger.app("session", "warn", "mode run settlement failed", { sessionId: id, data: String(error) });
      }
    }
    // The turn can no longer start a plugin tool, and its finalization record
    // still holds the queue, so the announcement observes a settled turn. Every
    // delivery failure is isolated inside the announcement itself.
    announceTurnEnded({ sessionId: id, turnId, reason });
  };

  let record: Promise<void> | undefined;
  /**
   * Release the claim last, so that a failed persistence attempt or a throwing
   * announcement cannot leave the queue held forever. Only the record this call
   * registered may be removed.
   */
  const releaseFinalization = (): void => {
    if (!record || turnFinalizations.get(finalizationKey) !== record) return;
    turnFinalizations.delete(finalizationKey);
    // The turn is over: its cancellation lock must not outlive it, or a later
    // turn on this session would inherit a stale cancellation.
    clearAbortReason(id, turnId);
    const waiters = turnSettlements.get(finalizationKey);
    if (waiters) {
      turnSettlements.delete(finalizationKey);
      for (const resolve of waiters) resolve();
    }
    // Main is authoritative about the turn's end: the terminal event may have
    // been dropped as stale (`isStaleTerminalEvent`) or never emitted at all, and
    // a turn left active in Agent Host holds that session's queue forever. So the
    // settlement closes the turn in the module, which also releases the queue it
    // was holding. `kick` stays as the belt-and-braces retry for a turn the module
    // never saw.
    if (!isQuitting()) {
      runtimeState.agentHostBridge?.endTurn(
        id,
        turnId,
        hostTurnStatus(reason),
        hostTurnError(reason, errorCode, interruptionError),
      );
      runtimeState.agentHostBridge?.agentHost.kick(id);
    }
    // Settlement of the durable turn is the trigger for the collaborators that
    // follow it; a turn with no durable end has nothing to settle.
    // The final report ACK may already have arrived while this turn was active.
    if (!isQuitting() && settledTurnId && scheduledRunsBySession.has(id)) {
      void reconcileScheduledRun(id);
    }
    if (!isQuitting() && settledTurnId && typeof onTurnSettled === "function") {
      void onTurnSettled(id, settledTurnId).catch((error: unknown) => {
        logger.app("persistence", "warn", "session collaboration settlement failed", {
          sessionId: id,
          data: String(error),
        });
      });
    }
  };
  // Register the record before the body runs, so a concurrent caller observes
  // the same promise even when this turn had no persistence step to await.
  // `finally` releases the claim after the body settles without swallowing a
  // rejected body: a caller that awaits this promise still sees the failure.
  const finalization = Promise.resolve()
    .then(runFinalization)
    .finally(releaseFinalization);
  record = finalization;
  turnFinalizations.set(finalizationKey, finalization);
  return finalization;
}

async function finishApprovedExecution(
  executionId: string,
  status: PlanExecutionFinishStatus,
  errorCode?: string,
): Promise<void> {
  if (finishedApprovedExecutions.has(executionId)) return;
  if (inFlightExecutionFinishes.has(executionId)) return;
  if (!pendingExecutionFinishes.has(executionId)) {
    pendingExecutionFinishes.set(executionId, { status, errorCode });
  }
  inFlightExecutionFinishes.add(executionId);
  if (!runtimeState.host) {
    inFlightExecutionFinishes.delete(executionId);
    return;
  }
  try {
    const pending = pendingExecutionFinishes.get(executionId) ?? {
      status,
      errorCode,
    };
    await runtimeState.host.call("plans.finishExecution", {
      executionId,
      status: pending.status,
      ...(pending.errorCode ? { errorCode: pending.errorCode } : {}),
    });
    finishedApprovedExecutions.add(executionId);
    startedApprovedExecutions.delete(executionId);
    pendingExecutionFinishes.delete(executionId);
    const turn = approvedExecutionTurns.get(executionId);
    const sessionId = turn?.sessionId ?? claimedExecutionSessions.get(executionId);
    if (sessionId && approvedExecutionIdsBySession.get(sessionId) === executionId) {
      approvedExecutionIdsBySession.delete(sessionId);
    }
    approvedExecutionTurns.delete(executionId);
    claimedExecutionSessions.delete(executionId);
  } catch (error) {
    logger.app("runtime", "warn", "approved plan execution finalization failed", {
      data: { executionId, error: String(error) },
    });
  } finally {
    inFlightExecutionFinishes.delete(executionId);
  }
}

async function dispatchApprovedPlan(rawExecution: unknown): Promise<void> {
  const initial = planExecutionFromUnknown(rawExecution);
  if (!initial) {
    logger.app("runtime", "warn", "approved plan execution descriptor was invalid");
    return;
  }
  const releaseSessionOperation = await acquireSessionOperation(initial.sessionId);
  try {
  if (
    initial.state === "running" ||
    initial.state === "interrupted" ||
    initial.state === "completed" ||
    startedApprovedExecutions.has(initial.id) ||
    finishedApprovedExecutions.has(initial.id) ||
    dispatchingApprovedExecutions.has(initial.id)
  ) {
    return;
  }
  if (!runtimeState.host || !runtimeState.sidecar) return;
  dispatchingApprovedExecutions.add(initial.id);
  let claimed = false;
  let turnId: string | undefined;
  try {
    const activeTurnId = activeTurns.get(initial.sessionId);
    if (
      activeTurnId &&
      planSubmissionTurnIds.has(
        planSubmissionTurnKey(initial.sessionId, activeTurnId),
      )
    ) {
      await waitForTurnSettlement(initial.sessionId, activeTurnId);
    }
    if (activeTurns.has(initial.sessionId)) {
      const retry = setTimeout(() => {
        void dispatchApprovedPlan(initial);
      }, 250);
      retry.unref();
      return;
    }
    const claimResponse = await runtimeState.host.call("plans.claimExecution", {
      executionId: initial.id,
    });
    const claimedExecution = executionFromResponse(claimResponse);
    if (
      claimedExecution?.state === "interrupted" ||
      claimedExecution?.state === "completed" ||
      claimedExecution?.state === "running"
    ) {
      // A running descriptor is the host's durable ownership signal. It may
      // belong to a previous process and must never be replayed here.
      if (claimedExecution.state !== "running") return;
    }
    const execution: PlanExecution = {
      ...(claimedExecution ?? initial),
      state: "running",
    };
    claimed = true;
    claimedExecutionSessions.set(execution.id, execution.sessionId);

    const [settings, sessionResult] = await Promise.all([
      runtimeState.host.call("settings.get"),
      runtimeState.host.call<{ session?: any }>("session.get", { id: execution.sessionId, messageLimit: 1 }),
    ]);
    if (!sessionResult.session) {
      throw Object.assign(new Error("Session not found"), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    const launch = await resolveAgentRuntimeLaunch(
      execution.sessionId,
      sessionResult.session,
      settings,
      { mode: (sessionResult.session.baseMode ?? sessionResult.session.mode) === "ptc" ? "ptc" : "agent" },
    );
    const turn = await runtimeState.host.call<{ turnId: string }>("session.beginTurn", {
      sessionId: execution.sessionId,
      providerId: launch.providerId,
      modelId: launch.modelId,
      executionId: execution.id,
    });
    turnId = String(turn.turnId || "").trim();
    if (!turnId) throw new Error("execution turn was not created");
    activeTurns.set(execution.sessionId, turnId);
    runtimeState.agentHostBridge?.requests?.bind(execution.sessionId, turnId);
    // Publish before observers hear of the turn: it registers the session's
    // project, which session-scoped plugin events require.
    launch.publishSkillSources?.(turnId);
    coordination.recordTurnStart(execution.sessionId, turnId);
    onTurnStarted?.(execution.sessionId, turnId);
    activeTurnUsages.delete(execution.sessionId);
    approvedExecutionIdsBySession.set(execution.sessionId, execution.id);
    approvedExecutionTurns.set(execution.id, {
      sessionId: execution.sessionId,
      turnId,
    });
    startedApprovedExecutions.add(execution.id);
    const accepted = await runtimeState.sidecar.call<{ accepted: boolean }>(
      "agent.executeApprovedPlan",
      {
        ...launch.sidecarParams,
        turnId,
        execution,
      },
    );
    if (accepted?.accepted !== true) {
      throw new Error("approved plan execution was not accepted");
    }
    logger.app("runtime", "info", "approved plan execution started", {
      sessionId: execution.sessionId,
      data: { executionId: execution.id, turnId },
    });
  } catch (error: any) {
    const errorCode =
      error?.data?.errorCode || error?.errorCode || ErrorCodes.PLAN_EXECUTION_INTERRUPTED;
    // The identity captured before the awaits is the one this turn owns; the
    // finalizer refuses it when the session has moved on.
    if (turnId) {
      await finishTurn(initial.sessionId, "error", errorCode, { turnId });
    }
    if (claimed) {
      await finishApprovedExecution(initial.id, "interrupted", errorCode);
    }
    logger.app("runtime", "warn", "approved plan execution failed to start", {
      sessionId: initial.sessionId,
      data: { executionId: initial.id, error: String(error) },
    });
  } finally {
      dispatchingApprovedExecutions.delete(initial.id);
    }  } finally {
    releaseSessionOperation();
  }

}

async function drainApprovedPlanExecutions(): Promise<void> {
  if (planState.approvedExecutionDrain) return planState.approvedExecutionDrain;
  planState.approvedExecutionDrain = (async () => {
    if (!runtimeState.host || !runtimeState.sidecar) return;
    for (const [executionId, finish] of pendingExecutionFinishes) {
      await finishApprovedExecution(executionId, finish.status, finish.errorCode);
    }
    const response = await runtimeState.host.call("plans.queuedExecutions");
    for (const execution of executionListFromResponse(response)) {
      // Only queued rows are dispatchable. Running/interrupted rows are durable
      // recovery outcomes and must remain untouched on startup.
      if (execution.state !== "queued") continue;
      await dispatchApprovedPlan(execution);
    }
  })();
  try {
    await planState.approvedExecutionDrain;
  } finally {
    planState.approvedExecutionDrain = null;
  }
}

async function dispatchExecutionForProposal(proposalId: string): Promise<void> {
  if (!runtimeState.host) return;
  try {
    const response = await runtimeState.host.call("plans.queuedExecutions");
    const execution = executionListFromResponse(response).find(
      (candidate) => candidate.proposalId === proposalId,
    );
    if (execution?.state === "queued") {
      await dispatchApprovedPlan(execution);
    }
  } catch (error) {
    logger.app("runtime", "warn", "approved plan lookup after resolution failed", {
      data: String(error),
    });
  }
}
  async function reconcileScheduledRun(sessionId: string): Promise<void> {
    const host = runtimeState.host;
    if (!host || activeTurns.has(sessionId)) return;
    const runs = boundScheduledRuns(scheduledRunsBySession, sessionId);
    if (!runs.length) return;
    if (await hasPendingBackgroundWork?.(sessionId).catch((error: unknown) => {
      logger.app("persistence", "warn", "scheduled background check failed", { sessionId, data: String(error) });
      return true;
    })) return;
    for (const [turnId, runId] of runs) {
      if (activeTurns.has(sessionId) || runtimeState.host !== host) return;
      if (peekScheduledRun(scheduledRunsBySession, sessionId, turnId) !== runId) continue;
      releaseScheduledRun(scheduledRunsBySession, sessionId, turnId, runId);
      await host
        .call("scheduled.finishRun", { runId, status: "completed" })
        .catch((e) =>
          logger.app("persistence", "warn", "finishRun failed during background drain", {
            sessionId,
            data: String(e),
          }),
        );
    }
  }

  return {
    finishTurn,
    finishApprovedExecution,
    dispatchApprovedPlan,
    drainApprovedPlanExecutions,
    dispatchExecutionForProposal,
    reconcileScheduledRun,
  };
}
