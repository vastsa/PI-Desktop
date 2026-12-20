import {
  backgroundContinuationOrigin,
  backgroundBatchCompletionMessage,
  subagentBatchCompletionMessage,
  type ContinuationCircuitBreaker,
} from "../runtime/background-continuations";
import { stopBackgroundWorkOrThrow } from "../runtime/background-stop";
import { expandMcpInvocation } from "../composer-mcp";
import { IPC, ErrorCodes, compactionRecordId, composeMentionPrompt, findSkillMentions, isGlobalPermissionMode, isRpcTimeoutError, type AgentEventEnvelope, type AgentPromptRequest, type AgentSteerRequest, type UiMessage, type AgentQueuePushRequest, type AgentStopRequest, type AgentStopSubagentsRequest, type AskToolResolution, type GlobalPermissionMode, type MessageUsage, type PendingInteractiveRequests, type PlanExecutionFinishStatus, type PlanResolutionResult, type PlanResolveRequest, type VoiceOrigin } from "@pi-desktop/shared";
import type { AgentPromptResponse, ModeInterruptTarget } from "@pi-desktop/shared";
import { isModeId, modePermissionFor, type ModeRunResult } from "@pi-desktop/shared";
import type { FinishTurn } from "../runtime/plans";
import { isAdmittedModePrompt, queuedModeSelection, isQueuedPlanInterlude, modeContinuationOrigin, modeDeferredResume, type ModeRunCoordinator, type PreparedModeTurn } from "../runtime/mode-runs";
import { applyStageExecution, isolateShippedResources, toSidecarModeDefinition } from "../runtime/mode-sidecar-definition";
import { markContinuationDispatch } from "../runtime/mode-continuation-retry";
import { goalPromptMode, goalStartRequested } from "../runtime/goal-start";
import { expandSlashInvocation, visionFromModelConfig, type ComposerTemplate } from "@pi-desktop/agent-runtime";
import { appendPromptFallbackPaths, durableUserMessageId, preparePromptAttachments, type PreparedPromptAttachment } from "../prompt-attachments";
import { resolveSessionReferences } from "../session-references";
import { resolvePromptAgentMentions } from "../agent-mentions";
import { PERMISSION_CEILING_UNAVAILABLE, assertTurnCeilingRecorded, executionFromResponse, isPermissionCeiling, resolveSessionMessageInput, sessionMessageIdForPrompt, turnCeilingParams, type TurnClaim } from "@pi-desktop/host-runtime";
import type { AgentExtensionBridge } from "../agent-extensions";
import type { AgentHostBridge } from "../agent-host-bridge";
import type { AgentSidecar } from "../agent-sidecar";
import type { HostProcess } from "../host-process";
import type { Logger } from "../logger";
import type { PersistenceOutbox } from "../persistence-outbox";
import type { ComposerCommandService } from "./composer-ipc";
import type { IpcRegistrar } from "./types";
import { isAutomationRequest } from "../runtime/user-message-provenance";
import type { PluginSessionUserMessagePersisted } from "@pi-desktop/plugin-sdk";

export type AgentIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  getSidecar: () => AgentSidecar | null;
  getAgentHostBridge: () => AgentHostBridge | null;
  logger: Pick<Logger, "app">;
  agentExtensions: AgentExtensionBridge;
  cancelSessionTools: (sessionId: string, reason?: string) => void;
  persistenceOutbox: PersistenceOutbox;
  dataDir: string;
  activeTurns: Map<string, string>;
  completionNoticeTurns: Set<string>;
  recordTurnStart: (sessionId: string, turnId: string) => void;
  observePersistedUserMessage?: (input: PluginSessionUserMessagePersisted) => void;
  scheduledRunsBySession?: ReadonlyMap<string, string>;
  /** Whether the named turn can still start or steer host work. */
  isTurnDispatchable: (sessionId: string, turnId: string | null | undefined) => boolean;
  activeTurnUsages: Map<string, MessageUsage>;
  approvedExecutionIdsBySession: Map<string, string>;
  claimedExecutionSessions: Map<string, string>;
  resolveAgentRuntimeLaunch: (...args: any[]) => Promise<any>;
  acquireSessionOperation: (sessionId: string) => Promise<() => void>;
  finishTurn: FinishTurn;
  /**
   * Record a cancellation before the cancel request is issued, so a terminal
   * event arriving while it is in flight cannot restate the abort as a
   * completion. A session without a live turn locks nothing.
   */
  lockAbortReason: (sessionId: string, turnId: string | null | undefined) => void;
  finishApprovedExecution: (executionId: string, status: PlanExecutionFinishStatus, errorCode?: string) => Promise<void>;
  dispatchApprovedPlan: (execution: unknown) => Promise<void>;
  dispatchExecutionForProposal: (proposalId: string) => Promise<void>;
  emitAgentEvent: (envelope: AgentEventEnvelope) => void;
  setNotificationViewingSessionId: (sessionId: string | null) => void;
  optionalWorkspaceRoot: () => Promise<string | null>;
  composerCommandService: Pick<ComposerCommandService, "buildComposerCommands">;
  loadComposerTemplatesCached: (root: string | null) => Promise<ComposerTemplate[]>;
  /** Staged mode runs: claim before the sidecar starts a turn (ADR mode-definitions). */
  modeRuns: Pick<ModeRunCoordinator, "queueSelection" | "assertEnabled" | "hasPendingDecision" | "snapshotFor" | "waitForTurnSettlement" | "definitionForPrompt" | "canContinue" | "prepareTurn" | "abandonTurn" | "replaceGoal" | "resetGoalInput" | "registerPlanInterlude" | "isInterlude">;
  continuationCircuitBreaker?: ContinuationCircuitBreaker;
  onBackgroundWorkDrained?: (sessionId: string) => void;
};

function rejectNativeAgentOperation(sessionId: string): void {
  if (sessionId.startsWith("native-pi:")) {
    throw Object.assign(new Error("Operation is unsupported for native Pi sessions"), { errorCode: "NATIVE_PI_UNSUPPORTED" });
  }
}

// This preflight protects the live turn; session.truncateFrom independently
// checks the persisted decision under the Host lock before changing history.
async function assertNoPendingWorkflowDecision(host: HostProcess, sessionId: string): Promise<void> {
  const { run } = await host.call<ModeRunResult>("modes.get", { sessionId });
  if (run?.workflowDecision) {
    throw Object.assign(new Error("Resolve the pending workflow decision before editing or regenerating a message"), {
      errorCode: "MODE_CLAIM_REJECTED",
    });
  }
}

function parseVoiceOrigin(value: unknown): VoiceOrigin | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Object.assign(new Error("voiceOrigin is invalid"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
  }
  const origin = value as Record<string, unknown>;
  const keys = Object.keys(origin);
  if (
    keys.length !== 2 ||
    !keys.includes("callId") ||
    !keys.includes("operationId") ||
    typeof origin.callId !== "string" || !origin.callId.trim() || origin.callId.length > 128 ||
    typeof origin.operationId !== "string" || !origin.operationId.trim() || origin.operationId.length > 128
  ) {
    throw Object.assign(new Error("voiceOrigin is invalid"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
  }
  return { callId: origin.callId, operationId: origin.operationId };
}

/** Register prompt, agent lifecycle, queue, approval and plan channels. */
export function registerAgentIpc({
  registrar,
  getHost,
  getSidecar,
  getAgentHostBridge,
  logger,
  agentExtensions,
  cancelSessionTools,
  persistenceOutbox,
  dataDir,
  activeTurns,
  completionNoticeTurns,
  recordTurnStart,
  observePersistedUserMessage,
  scheduledRunsBySession,
  isTurnDispatchable,
  activeTurnUsages,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  resolveAgentRuntimeLaunch,
  acquireSessionOperation,
  finishTurn,
  lockAbortReason,
  finishApprovedExecution,
  dispatchApprovedPlan,
  dispatchExecutionForProposal,
  emitAgentEvent,
  setNotificationViewingSessionId,
  optionalWorkspaceRoot,
  composerCommandService,
  loadComposerTemplatesCached,
  modeRuns,
  continuationCircuitBreaker,
  onBackgroundWorkDrained,
}: AgentIpcDependencies): void {
  // Sessions with a manual compaction request in flight. The session
  // operation is released before the sidecar call so Stop stays live; this
  // mark is what keeps a queued prompt from starting against a compacting
  // runtime (issue #2289).
  const compactingSessions = new Set<string>();
  let host: HostProcess | null = null;
  let sidecar: AgentSidecar | null = null;
  let agentHostBridge: AgentHostBridge | null = null;
  const handle = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    registrar.handle(channel, async (...args) => {
      host = getHost();
      sidecar = getSidecar();
      agentHostBridge = getAgentHostBridge();
      return fn(...args);
    });
  };
  async function steerToLiveTurn(req: AgentSteerRequest): Promise<AgentPromptResponse> {
    if (!host || !sidecar) throw new Error("backend unavailable");
    if (
      !req?.sessionId || typeof req.content !== "string" || !req.expectedTurnId ||
      (!req.content.trim() && !req.attachments?.length)
    ) {
      throw Object.assign(new Error("Steering input and expectedTurnId required"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    const voiceOrigin = parseVoiceOrigin(req.voiceOrigin);
    // A steering input belongs to the turn it names: it is refused once that
    // turn was cancelled, has started finalizing, or no longer owns the session.
    if (!isTurnDispatchable(req.sessionId, req.expectedTurnId)) {
      throw Object.assign(new Error("The target turn has ended"), {
        errorCode: ErrorCodes.TURN_NOT_FOUND,
      });
    }
    const context = await sidecar.call<{ mode: string; projectPath?: string; remoteWorkspace?: unknown; supportsVision: boolean }>(
      "agent.steeringContext", { sessionId: req.sessionId, expectedTurnId: req.expectedTurnId },
    );
    const localProjectPath = context.remoteWorkspace ? undefined : context.projectPath;
    const mcpExpansion = /^\/mcp:\S/.test(req.content)
      ? expandMcpInvocation(
          req.content,
          await composerCommandService.buildComposerCommands(localProjectPath ?? null, {
            remote: Boolean(context.remoteWorkspace),
          }),
          Boolean(req.attachments?.length),
        )
      : null;
    // The inline text the user's draft carried decides both what the message
    // shows and where each image block sits in the prompt.
    const steerContent = mcpExpansion?.expanded ?? req.content;
    const prepared = await preparePromptAttachments(
      dataDir, req.sessionId, localProjectPath, req.attachments ?? [],
      context.supportsVision, steerContent,
    );
    const session = await host.call<{ session?: { messages?: UiMessage[] } }>("session.get", {
      id: req.sessionId, messageLimit: 1, contentLimit: 1,
    });
    const message: UiMessage = {
      id: durableUserMessageId(req.messageId, session.session?.messages ?? []),
      role: "user",
      content: steerContent,
      ...(mcpExpansion ? { command: mcpExpansion.command } : {}),
      status: "complete",
      createdAt: new Date().toISOString(),
      steering: true,
      ...(prepared.length ? { attachments: prepared.map((attachment) => attachment.message) } : {}),
      ...(voiceOrigin ? { voiceOrigin } : {}),
    };
    // Revalidate inside the runtime after all file/host IO. A stale target must
    // never turn into a normal prompt or alter the next turn's configuration.
    await modeRuns.assertEnabled(context.mode);
    if (await modeRuns.hasPendingDecision(req.sessionId)) {
      throw Object.assign(new Error("The workflow is waiting for a decision"), { errorCode: ErrorCodes.TURN_NOT_FOUND });
    }
    return sidecar.call<{ accepted: boolean; turnId: string }>("agent.steer", {
      sessionId: req.sessionId, expectedTurnId: req.expectedTurnId, message,
      content: appendPromptFallbackPaths(steerContent, prepared),
      ...(mcpExpansion ? { mcpServerIds: mcpExpansion.mcpServerIds, mcpToolNames: mcpExpansion.mcpToolNames } : {}),
      attachments: prepared.filter((attachment) => attachment.inlineData || attachment.message.lineRange).map((attachment) => ({
        path: attachment.message.ref, name: attachment.message.name, kind: attachment.message.kind,
        mimeType: attachment.message.mimeType, size: attachment.message.size, data: attachment.inlineData,
        ...(attachment.message.lineRange ? { lineRange: attachment.message.lineRange } : {}),
        ...(attachment.message.inlinePath ? { inlinePath: attachment.message.inlinePath } : {}),
      })),
    });
  }

  const waiting = (turnId: string): AgentPromptResponse => ({ accepted: false, turnId, immediate: "waiting" });

  async function sendImmediately(req: AgentSteerRequest, entryId?: string): Promise<AgentPromptResponse> {
    const currentHost = host;
    const currentSidecar = sidecar;
    const bridge = agentHostBridge;
    const mode = req.composerMode;
    if (!currentHost || !currentSidecar || !bridge || !mode) return steerToLiveTurn(req);
    const selection = await modeRuns.queueSelection(req.sessionId, mode);
    if (selection.queuedStaged && !entryId) {
      const entry = await bridge.queue.push({
        sessionId: req.sessionId, content: req.content, userMessageId: req.messageId, attachments: req.attachments,
        ...selection, startGoal: mode === "goal",
      });
      return { ...waiting(entry.id), accepted: true, queued: true };
    }
    const hold = async () => {
      if (getHost() !== currentHost) throw new Error("Desktop Host changed during immediate delivery");
      if (entryId) return waiting(entryId);
      const entry = await bridge.queue.push({
        sessionId: req.sessionId, content: req.content, userMessageId: req.messageId, attachments: req.attachments, ...selection,
      });
      return { ...waiting(entry.id), accepted: true, queued: true as const };
    };
    if (await modeRuns.hasPendingDecision(req.sessionId)) return hold();
    if (req.expectedTurnId) {
      try {
        const result = await steerToLiveTurn(req);
        if (result.accepted) return { ...result, immediate: "appended" };
      } catch (error) {
        if ((error as { errorCode?: string })?.errorCode !== ErrorCodes.TURN_NOT_FOUND) throw error;
      }
    }
    const { session } = await currentHost.call<{ session?: { remoteWorkspace?: unknown } }>("session.getMetadata", { id: req.sessionId });
    if (!session || session.remoteWorkspace || req.sessionId.startsWith("native-pi:")) {
      throw Object.assign(new Error("The target turn is not accepting input"), { errorCode: ErrorCodes.TURN_NOT_FOUND });
    }
    const previous = req.expectedTurnId || activeTurns.get(req.sessionId);
    if (previous && isTurnDispatchable(req.sessionId, previous)) {
      // A live runtime may refuse steering for a pending decision. That is not
      // a terminal signal and must not wait indefinitely or start a new turn.
      const { status } = await currentSidecar.call<{ status?: { isRunning: boolean } }>("agent.getStatus", { sessionId: req.sessionId });
      if (status?.isRunning && isTurnDispatchable(req.sessionId, previous)) return hold();
    }
    if (previous) await modeRuns.waitForTurnSettlement(req.sessionId, previous);
    if (getHost() !== currentHost) throw new Error("Desktop Host changed during immediate delivery");
    const result = await submitPrompt({
      sessionId: req.sessionId, content: req.content, messageId: req.messageId, attachments: req.attachments,
      startGoal: mode === "goal",
    }, { mode, host: currentHost });
    return result.immediate === "waiting" ? hold() : { ...result, immediate: "started" };
  }

  handle(IPC.invoke.agentSteer, async (req: AgentSteerRequest) => {
    if (!req?.sessionId || typeof req.content !== "string" || !req.expectedTurnId ||
      (!req.content.trim() && !req.attachments?.length)) return steerToLiveTurn(req);
    return req.composerMode && !req.voiceOrigin && !req.sessionId.startsWith("native-pi:")
      ? sendImmediately(req) : steerToLiveTurn(req);
  });

  async function queueGoal(request: AgentQueuePushRequest) {
    if (!agentHostBridge) throw new Error("agent host unavailable");
    const selection = await modeRuns.queueSelection(request.sessionId, "goal");
    if (selection.queuedStaged) {
      return agentHostBridge.queue.push({ ...request, ...selection }, async () => {
        await modeRuns.resetGoalInput(request.sessionId);
      });
    }
    await modeRuns.definitionForPrompt("goal");
    return agentHostBridge.queue.push(request, async () => {
      await modeRuns.assertEnabled("goal");
      await modeRuns.replaceGoal(request.sessionId);
      await modeRuns.resetGoalInput(request.sessionId);
    });
  }

  async function submitPrompt(req: AgentPromptRequest, immediate?: { mode: string; host: HostProcess }): Promise<AgentPromptResponse> {
    // Set only on an in-process request built by the Agent Host bridge for a
    // Host-started mode run turn; a renderer or plugin request never has it.
    const modeOrigin = modeContinuationOrigin(req);
    const deferredResume = modeDeferredResume(req);
    const planInterlude = isQueuedPlanInterlude(req);
    const queued = queuedModeSelection(req);
    const background = backgroundContinuationOrigin(req);
    const sessionMessageId = sessionMessageIdForPrompt(req);
    const startGoal = goalStartRequested(req);
    if (!sidecar) throw new Error("sidecar unavailable");
    const voiceOrigin = parseVoiceOrigin(req.voiceOrigin);
    // The per-turn ceiling (spec §7.3) only ever narrows, and only host-core
    // can enforce it. A malformed one, or one on a path host-core does not
    // authorize, refuses the prompt instead of running under the stored mode.
    if (req.permissionMode !== undefined && !isPermissionCeiling(req.permissionMode)) {
      throw Object.assign(new Error("Invalid per-turn permission ceiling"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    }
    const permissionCeiling = req.permissionMode;
    if (req.sessionId.startsWith("native-pi:")) {
      if (startGoal) rejectNativeAgentOperation(req.sessionId);
      if (permissionCeiling) {
        throw Object.assign(new Error("Native Pi sessions cannot enforce a per-turn permission ceiling"), {
          errorCode: PERMISSION_CEILING_UNAVAILABLE,
        });
      }
      // Desktop-managed MCP servers are not installed in native Pi sessions.
      if (!sessionMessageId && /^\/mcp:\S/.test(req.content)) expandMcpInvocation(req.content, []);
      if (voiceOrigin) {
        throw Object.assign(new Error("Live Voice work is unsupported for native Pi sessions"), {
          errorCode: "NATIVE_PI_UNSUPPORTED",
        });
      }
      if (sessionMessageId || req.truncateFromMessageId || req.truncateBefore !== undefined || req.attachments?.length) {
        throw Object.assign(new Error("Native Pi continuation currently supports text prompts only"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      await modeRuns.assertEnabled("agent");
      setNotificationViewingSessionId(req.sessionId);
      return sidecar.call("agent.prompt", {
        sessionId: req.sessionId,
        content: req.content,
        userMessageId: req.messageId,
      });
    }
    if (!host) throw new Error("host unavailable");
    if (background && background.host !== host) throw new Error("Background continuation belongs to an expired Host");
    const truncateFromMessageId =
      typeof req.truncateFromMessageId === "string"
        ? req.truncateFromMessageId.trim()
        : "";
    const truncateBefore =
      typeof req.truncateBefore === "number" &&
      Number.isFinite(req.truncateBefore) &&
      req.truncateBefore >= 0
        ? Math.floor(req.truncateBefore)
        : undefined;
    const rewritesHistory = !!truncateFromMessageId || truncateBefore !== undefined;
    if (!immediate && !queued && startGoal && activeTurns.has(req.sessionId)) {
      // Re-queueing under the Desktop principal would drop the ceiling.
      if (permissionCeiling) {
        throw Object.assign(new Error("Session already has an active turn"), { errorCode: ErrorCodes.AGENT_BUSY });
      }
      if (rewritesHistory) await assertNoPendingWorkflowDecision(host, req.sessionId);
      const entry = await queueGoal({ ...req, userMessageId: req.messageId });
      return { accepted: true, turnId: entry.id };
    }
    const releaseSessionOperation = await acquireSessionOperation(req.sessionId);
    try {
    // The mark is added while the compaction still holds the operation and
    // cleared only when the sidecar call settles, so a prompt that acquires
    // the operation after a compaction started always sees it here — checking
    // before the acquire would race the compaction's own setup window.
    if (compactingSessions.has(req.sessionId)) {
      throw Object.assign(new Error("Session is compacting"), {
        errorCode: ErrorCodes.AGENT_BUSY,
      });
    }
    if (background && (await host.call<ModeRunResult>("modes.get", { sessionId: req.sessionId })).run) {
      throw Object.assign(new Error("A workflow owns this session"), { errorCode: ErrorCodes.AGENT_BUSY });
    }
    if (immediate) {
      if (getHost() !== immediate.host || host !== immediate.host) throw new Error("Desktop Host changed during immediate delivery");
      const { run } = await host.call<ModeRunResult>("modes.get", { sessionId: req.sessionId });
      if (run || activeTurns.has(req.sessionId)) return waiting(run?.id ?? req.sessionId);
      const { session: current } = await host.call<{ session?: { mode: string; remoteWorkspace?: unknown } }>("session.getMetadata", { id: req.sessionId });
      if (!current || current.remoteWorkspace) throw new Error("Immediate delivery requires a local session");
      await modeRuns.assertEnabled(immediate.mode);
      if (immediate.mode !== current.mode) {
        const snapshot = await modeRuns.snapshotFor(immediate.mode);
        await host.call("session.configure", { id: req.sessionId, mode: immediate.mode, ...(snapshot ? { modeSnapshot: snapshot } : {}) });
      }
    }
    if (rewritesHistory) await assertNoPendingWorkflowDecision(host, req.sessionId);
    if (!immediate && !modeOrigin && !background && !planInterlude && await modeRuns.hasPendingDecision(req.sessionId)) {
      if (permissionCeiling || voiceOrigin || sessionMessageId || isAdmittedModePrompt(req)) {
        throw Object.assign(new Error("The workflow is waiting for a decision"), { errorCode: "MODE_CLAIM_REJECTED" });
      }
      return waiting(req.sessionId);
    }
    // Install the renderer's prompt-time snapshot before asynchronous turn
    // setup. This closes the gap where a fast completion could beat the
    // effect that reports the active chat session. Missing or mismatched
    // context is deliberately fail-safe.
    const requestedViewingSessionId =
      typeof req.viewingSessionId === "string" ? req.viewingSessionId.trim() : "";
    setNotificationViewingSessionId(
      requestedViewingSessionId && requestedViewingSessionId === req.sessionId
        ? requestedViewingSessionId
        : null,
    );
    if (modeOrigin && !deferredResume && !(await modeRuns.canContinue(req.sessionId))) {
      // The run was paused, stopped or claimed meanwhile: open no durable turn.
      throw Object.assign(new Error("mode run cannot continue"), { errorCode: "MODE_CONTINUATION_SKIPPED" });
    }
    const settings = await host.call<any>("settings.get");
    const sessionResult = await host.call<{ session?: any }>("session.get", {
      id: req.sessionId,
      messageLimit: 1, contentLimit: 1,
    });
    let session = sessionResult.session;
    if (!session) {
      throw Object.assign(new Error("Session not found"), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    const queuedModeId = session.remoteWorkspace ? undefined : queued?.queuedModeId;
    if (planInterlude && (session.remoteWorkspace || startGoal || sessionMessageId || voiceOrigin || rewritesHistory)) {
      throw Object.assign(new Error("Stage queue interlude is no longer available"), { errorCode: "MODE_CONTINUATION_SKIPPED" });
    }
    // Reject stale selections before regenerate can abort a turn or truncate its history.
    if (!modeOrigin) await modeRuns.assertEnabled(goalPromptMode(queuedModeId ?? session.mode ?? "agent", req.startGoal));
    if (!background && !modeOrigin) {
      continuationCircuitBreaker?.recordUserPrompt(req.sessionId);
    }
    if (background) {
      if (background.kind === "subagent") {
        if (session.mode !== "agent") {
          throw Object.assign(new Error("Subagent continuation is no longer allowed"), { errorCode: "PERMISSION_DENIED" });
        }
      } else if (session.mode !== "agent" || settings.backgroundJobContinuationEnabled === false || session.remoteWorkspace) {
        throw Object.assign(new Error("Background continuation is no longer allowed"), { errorCode: "PERMISSION_DENIED" });
      }
    }
    // Validate explicit MCP selection before a turn or history replacement.
    // Use the session's project, never the currently focused renderer project.
    const mcpExpansion = !planInterlude && !sessionMessageId && /^\/mcp:\S/.test(req.content)
      ? expandMcpInvocation(
          req.content,
          await composerCommandService.buildComposerCommands(
            !session.remoteWorkspace && typeof session.projectPath === "string" ? session.projectPath.trim() || null : null,
            { remote: Boolean(session.remoteWorkspace) },
          ),
          Boolean(req.attachments?.length),
        )
      : null;

    let revisionMeta: { rootUserId: string; revisionCount: number; activeRevision: number } | undefined;
    if (rewritesHistory) {
      cancelSessionTools(req.sessionId, "Session turn was replaced");
      // Fail closed: never truncate while background work may still append.
      await stopBackgroundWorkOrThrow({ sidecar, host, sessionId: req.sessionId, onFailure: (reason) => logger.app("session", "warn", "background work stop before transcript rewrite failed", { sessionId: req.sessionId, data: String(reason) }) });
      // Host-owned cut: the kept prefix never crosses the JSON-RPC pipe
      // (issue #211). Abort any leftover running turn first so beginTurn
      // cannot see AGENT_BUSY after a timed-out retry.
      //
      // Capture the target turn and lock the abort reason before the cancel
      // request, as the plain abort path does: a terminal event arriving while
      // the request is in flight must not restate this abort as a completion.
      const regenerateTurnId = activeTurns.get(req.sessionId);
      lockAbortReason(req.sessionId, regenerateTurnId);
      if (sidecar) {
        await sidecar
          .call("agent.abort", { sessionId: req.sessionId })
          .catch(() => undefined);
      }
      if (regenerateTurnId) {
        await finishTurn(req.sessionId, "aborted", "TURN_ABORTED", {
          turnId: regenerateTurnId,
        });
      }

      try {
        await persistenceOutbox.flush(() => host);
        const truncated = await host.call<{
          revision?: {
            rootUserId?: string;
            revisionCount?: number;
            activeRevision?: number;
          } | null;
        }>("session.truncateFrom", {
          sessionId: req.sessionId,
          ...(truncateFromMessageId ? { fromMessageId: truncateFromMessageId } : {}),
          ...(truncateBefore !== undefined ? { truncateBefore } : {}),
        });
        const revision = truncated.revision;
        if (
          revision?.rootUserId &&
          typeof revision.revisionCount === "number" &&
          typeof revision.activeRevision === "number"
        ) {
          revisionMeta = {
            rootUserId: revision.rootUserId,
            revisionCount: revision.revisionCount,
            activeRevision: revision.activeRevision,
          };
        }
      } catch (error) {
        logger.app("persistence", "warn", "truncate regenerate transcript failed", {
          sessionId: req.sessionId,
          data: String(error),
        });
        throw error;
      }
      if (sidecar) {
        sidecar.clearProjectInstructionRoot(req.sessionId);
        sidecar.clearVendorAuthBindings(req.sessionId);
        await sidecar
          .call("agent.disposeSession", { sessionId: req.sessionId })
          .catch(() => undefined);
      }
      const refreshed = await host.call<{ session?: any }>("session.get", {
        id: req.sessionId,
        messageLimit: 1, contentLimit: 1,
      });
      session = refreshed.session ?? session;
    }

    const launch = await resolveAgentRuntimeLaunch(
      req.sessionId,
      session,
      settings,
      queuedModeId ? { mode: queuedModeId } : undefined,
    );
    sidecar.setProjectInstructionRoot(req.sessionId, launch.workspaceRoot ?? launch.projectPath);

    // beginTurn atomically claims the stable queue key and freezes its surviving receipts.
    if (modeOrigin) markContinuationDispatch(req.sessionId);
    const turn = await host.call<TurnClaim>("session.beginTurn", {
      sessionId: req.sessionId,
      providerId: launch.providerId,
      modelId: launch.modelId,
      ...(sessionMessageId ? { sessionMessageId } : {}),
      ...turnCeilingParams(permissionCeiling),
    });
    const durableTurnId = String(turn?.turnId ?? "").trim();
    if (!durableTurnId) {
      throw new Error("session.beginTurn returned no turn");
    }
    activeTurns.set(req.sessionId, durableTurnId);
    recordTurnStart(req.sessionId, durableTurnId);
    activeTurnUsages.delete(req.sessionId);
    let sessionMessage: TurnClaim["sessionMessage"];
    try {
      assertTurnCeilingRecorded(permissionCeiling, turn, sessionMessageId !== undefined);
      sessionMessage = resolveSessionMessageInput(req.sessionId, sessionMessageId, turn);
    } catch (error) {
      await finishTurn(req.sessionId, "error", (error as { errorCode?: string })?.errorCode, { turnId: durableTurnId });
      throw error;
    }

    // A staged mode claims its run for this durable turn before anything runs;
    // the sidecar then executes the run's own definition snapshot.
    const promptMode = goalPromptMode(launch.sidecarParams.mode ?? "agent", req.startGoal);
    let preparedMode: PreparedModeTurn | undefined;
    let modeDefinition: PreparedModeTurn["definition"] | undefined;
    try {
      if (!modeOrigin) await modeRuns.assertEnabled(promptMode);
      if (planInterlude) {
        await modeRuns.registerPlanInterlude(req.sessionId, durableTurnId);
      } else {
        preparedMode = await modeRuns.prepareTurn({
          sessionId: req.sessionId,
          turnId: durableTurnId,
          sessionMode: typeof session.mode === "string" ? session.mode : "agent",
          content: sessionMessage?.content ?? req.content,
          origin: modeOrigin ?? "user",
          ...(background ? { background: true } : {}),
          ...(deferredResume ? { deferredResume } : {}),
          startGoal: req.startGoal,
          ...(queued ? { queuedModeId, queuedStaged: queued.queuedStaged } : {}),
          remoteWorkspace: Boolean(session.remoteWorkspace),
        });
        modeDefinition = preparedMode?.definition ?? await modeRuns.definitionForPrompt(promptMode);
        if (preparedMode?.modeTurn) applyStageExecution(launch, preparedMode.definition, preparedMode.modeTurn.stageId);
        if (modeDefinition?.source === "builtin" && modeDefinition.composition) {
          isolateShippedResources(launch.sidecarParams);
        }
      }
    } catch (error) {
      await finishTurn(req.sessionId, modeOrigin ? "aborted" : "error", (error as any)?.errorCode, {
        turnId: durableTurnId,
      });
      throw error;
    }

    // Slash expansion (D123, ADR 0024): templates expand before persistence
    // so reseed replays exactly what the model saw; the typed form rides along
    // as `command` for transcript display. Skill aliases are converted into a
    // short model instruction that makes the existing Skill tool call
    // explicit, while the typed form remains the visible transcript chip.
    // `@agent` mentions (ADR 0346) take the same shape with the `Task` tool.
    // Builtin/plugin slash aliases never reach this channel, and unknown
    // /names stay literal text.
    let promptContent = sessionMessage?.content ?? mcpExpansion?.expanded ?? req.content;
    let slashCommand: string | undefined = mcpExpansion?.command;
    let skillMentions: UiMessage["skillMentions"];
    let agentMentions: UiMessage["agentMentions"];
    const hasSlashToken = !sessionMessage && /(^|\s)\/\S/.test(req.content);
    if (!planInterlude && !sessionMessage && !mcpExpansion && (hasSlashToken || req.content.includes("@"))) {
      try {
        const foundAgents = await resolvePromptAgentMentions({
          content: req.content,
          mode: modeDefinition?.legacyPtc ? undefined : modeDefinition?.id ?? promptMode,
          bundleDelegation: !!modeDefinition?.bundle && modeDefinition.id === promptMode &&
            modePermissionFor(modeDefinition, preparedMode?.modeTurn?.stageId) === "agent",
          subagentNames: Array.isArray(launch.sidecarParams?.subagents)
            ? launch.sidecarParams.subagents.map((definition: { name: string }) => definition.name)
            : [],
          workspaceRoot: session.remoteWorkspace
            ? null
            : (launch.workspaceRoot ?? launch.projectPath ?? null),
        });
        if (!hasSlashToken) {
          if (foundAgents.length > 0) {
            promptContent = composeMentionPrompt(req.content, [], foundAgents);
            slashCommand = req.content;
            agentMentions = foundAgents;
          }
        } else {
          const root = await optionalWorkspaceRoot();
          const commandEnd = req.content.search(/\s/);
          const commandName = req.content.startsWith("/")
            ? req.content.slice(1, commandEnd === -1 ? undefined : commandEnd)
            : "";
          const commands = await composerCommandService.buildComposerCommands(
            session.remoteWorkspace ? null : launch.projectPath ?? root,
            // The run's own definition wins over the session mode: a staged run
            // keeps offering the skills of the mode it is executing.
            { remote: Boolean(session.remoteWorkspace), mode: modeDefinition?.id ?? promptMode,
              ...(session.mode === "ptc" ? { sessionId: req.sessionId } : {}) },
          );
          const command = commands.find((item) => item.name === commandName);
          const activeSkills = new Map(
            commands.flatMap((item) => item.kind === "skill" && item.skillId
              ? [[item.name, item.skillId] as const]
              : []),
          );
          const mentions = findSkillMentions(req.content, activeSkills);
          // A leading template keeps its expansion; agent mentions ride along
          // only on a draft whose first token is no app or template command.
          const mentionable = !command || command.kind === "skill";
          if (mentionable && (mentions.length > 0 || foundAgents.length > 0)) {
            promptContent = composeMentionPrompt(req.content, mentions, foundAgents);
            slashCommand = req.content;
            if (mentions.length > 0) skillMentions = mentions;
            if (foundAgents.length > 0) agentMentions = foundAgents;
          } else if (req.content.startsWith("/")) {
            const templates = await loadComposerTemplatesCached(root);
            const expansion = expandSlashInvocation(req.content, templates);
            if (expansion) {
              promptContent = expansion.expanded;
              slashCommand = expansion.command;
            }
          }
        }
      } catch (error) {
        logger.app("session", "warn", "slash expansion failed; sending literal text", {
          sessionId: req.sessionId,
          data: String(error),
        });
      }
    }

    // The binding's image override already shaped this modelConfig, so the
    // transport gate and the settings switch cannot disagree.
    const supportsVision = visionFromModelConfig(
      launch.sidecarParams.provider.modelConfig,
    );
    let preparedAttachments: PreparedPromptAttachment[];
    try {
      preparedAttachments = sessionMessage ? [] : await preparePromptAttachments(
        dataDir,
        req.sessionId,
        !session.remoteWorkspace && typeof session.projectPath === "string" && session.projectPath.trim()
          ? session.projectPath.trim()
          : undefined,
        req.attachments ?? [],
        supportsVision,
        // The text the durable message will hold: an image chip the Composer
        // left inline keeps its place in the prompt and in the transcript.
        promptContent,
      );
    } catch (error) {
      await finishTurn(req.sessionId, "error", (error as any)?.errorCode, {
        turnId: durableTurnId,
      });
      throw error;
    }
    // A `pi-desktop://session/<id>` link in the draft becomes a bounded excerpt
    // that travels with this message from now on (issue #1324). A skipped link
    // stays plain text; nothing else about the prompt changes.
    const sessionReferences = sessionMessage ? [] : await resolveSessionReferences({
      host,
      logger,
      sessionId: req.sessionId,
      projectPath:
        typeof session.projectPath === "string" && session.projectPath.trim()
          ? session.projectPath.trim()
          : undefined,
      content: req.content,
    });
    const modelContent = sessionMessage?.content ?? appendPromptFallbackPaths(promptContent, preparedAttachments);

    // The renderer already shows this row under its own id (D288); persisting
    // and echoing under the same id lets the echo replace it in place.
    const userMessage = {
      id: durableUserMessageId(
        req.messageId,
        Array.isArray(session.messages) ? session.messages : [],
      ),

      role: "user" as const,
      turnId: durableTurnId,
      content: promptContent,
      ...(sessionMessage ? { sessionMessage: sessionMessage.origin } : {}),
      createdAt: new Date().toISOString(),
      status: "complete" as const,
      ...(preparedAttachments.length || sessionReferences.length
        ? {
            attachments: [
              ...preparedAttachments.map((attachment) => attachment.message),
              ...sessionReferences,
            ],
          }
        : {}),
      ...(voiceOrigin ? { voiceOrigin } : {}),
      ...(slashCommand ? { command: slashCommand } : {}),
      ...(skillMentions ? { skillMentions } : {}),
      ...(agentMentions ? { agentMentions } : {}),
      ...(revisionMeta?.revisionCount
        ? {
            revisionRootId: revisionMeta.rootUserId,
            revisionCount: revisionMeta.revisionCount,
            activeRevision: revisionMeta.activeRevision,
          }
        : {}),
    };
    // A Host-started continuation is not user input and is never recorded as one.
    let insertedUserMessageId: string | null | undefined;
    if (!modeOrigin && !background) try {
      const persisted = await host.call<{ insertedUserMessageId?: string | null }>("session.appendMessage", {
        sessionId: req.sessionId,
        message: userMessage,
        turnId: durableTurnId,
      });
      insertedUserMessageId = persisted?.insertedUserMessageId;
    } catch (error) {
      if (preparedMode?.modeTurn) await modeRuns.abandonTurn(req.sessionId, durableTurnId).catch(() => undefined);
      await finishTurn(
        req.sessionId,
        "error",
        (error as { data?: { errorCode?: string }; errorCode?: string })?.data
          ?.errorCode ??
          (error as { errorCode?: string })?.errorCode,
        { turnId: durableTurnId },
      );
      // A turn whose user message could not be appended must not be started:
      // restarting it here would run a prompt the transcript does not contain.
      throw error;
    }
    if (insertedUserMessageId && !sessionMessage && !truncateFromMessageId && truncateBefore === undefined &&
        !scheduledRunsBySession?.has(req.sessionId) && !isAutomationRequest(req)) {
      try {
        observePersistedUserMessage?.({ sessionId: req.sessionId, turnId: durableTurnId, messageId: insertedUserMessageId });
      } catch (error) {
        logger.app("plugin", "warn", "persisted user message observation failed", {
          sessionId: req.sessionId, data: String(error),
        });
      }
    }
    if (!modeOrigin && !background) {
      emitAgentEvent({
        sessionId: req.sessionId,
        ts: Date.now(),
        event: { type: "message_start", message: userMessage },
      } satisfies AgentEventEnvelope);
      emitAgentEvent({
        sessionId: req.sessionId,
        ts: Date.now(),
        event: { type: "message_end", message: userMessage },
      } satisfies AgentEventEnvelope);
    }

    let result: { accepted: boolean; turnId: string };
    const isTrustedCompletionNotice =
      sessionMessage?.origin.kind === "completion" &&
      sessionMessage.origin.targetSessionId === req.sessionId &&
      Boolean(
        sessionMessage.origin.messageId.trim() &&
        sessionMessage.origin.replyToMessageId?.trim(),
      );
    // Only the Host claim can enable a silent completion reply on this turn.
    if (isTrustedCompletionNotice) completionNoticeTurns.add(durableTurnId);
    let receiptClaimed = false;
    try {
      let completion: UiMessage | undefined;
      if (background) {
        if (background.kind === "subagent") {
          if (getHost() !== host || getSidecar() !== sidecar || !isTurnDispatchable(req.sessionId, durableTurnId)) {
            throw new Error("Subagent continuation admission expired");
          }
          completion = subagentBatchCompletionMessage(durableTurnId, background.deliveries);
          await host.call("session.appendMessage", { sessionId: req.sessionId, message: completion, turnId: durableTurnId });
          emitAgentEvent({ sessionId: req.sessionId, turnId: durableTurnId, ts: Date.now(), event: { type: "message_end", message: completion } });
          if (getHost() !== host || getSidecar() !== sidecar || !isTurnDispatchable(req.sessionId, durableTurnId)) {
            throw new Error("Subagent continuation dispatch expired");
          }
        } else {
          if (getHost() !== host || getSidecar() !== sidecar || launch.sidecarParams.remoteWorkspace || !isTurnDispatchable(req.sessionId, durableTurnId)) {
            throw new Error("Background continuation admission expired");
          }
          const batchIds = background.ids && background.ids.length > 0 ? background.ids : [background.id];
          let snapshots: unknown[];
          if (batchIds.length > 1) {
            const batch = await host.call<{ jobs: unknown[] }>("backgroundContinuations.claimBatch", {
              sessionId: req.sessionId,
              ids: batchIds,
              turnId: durableTurnId,
            });
            snapshots = batch.jobs;
          } else {
            const snapshot = await host.call("backgroundContinuations.claim", {
              sessionId: req.sessionId,
              id: batchIds[0],
              turnId: durableTurnId,
            });
            snapshots = [snapshot];
          }
          receiptClaimed = true;
          const claimedIds = snapshots
            .map((entry) => (entry as { job?: { id?: unknown } } | null)?.job?.id)
            .filter((id): id is string => typeof id === "string" && id.length > 0);
          completion = backgroundBatchCompletionMessage(
            claimedIds.length > 0 ? claimedIds : batchIds,
            durableTurnId,
            snapshots,
          );
          await host.call("session.appendMessage", { sessionId: req.sessionId, message: completion, turnId: durableTurnId });
          emitAgentEvent({ sessionId: req.sessionId, turnId: durableTurnId, ts: Date.now(), event: { type: "message_end", message: completion } });
          if (getHost() !== host || getSidecar() !== sidecar || !isTurnDispatchable(req.sessionId, durableTurnId)) {
            throw new Error("Background continuation dispatch expired");
          }
        }
      }
      result = await sidecar.call<{ accepted: boolean; turnId: string }>(
        "agent.prompt",
        {
          ...launch.sidecarParams,
          mode: preparedMode?.modeTurn ? preparedMode.definition.id : promptMode,
          ...(modeDefinition ? { modeDefinition: toSidecarModeDefinition(modeDefinition) } : {}),
          ...(preparedMode?.modeTurn ? { modeTurn: preparedMode.modeTurn } : {}),
          // The host-created durable turn is the approval identity used by
          // Rust. The runtime must not replace it with a provider-local UUID.
          turnId: durableTurnId,
          ...(planInterlude ? { planInterlude: true } : {}),
          cacheWarmingEligible: !planInterlude && !background && !voiceOrigin && !launch.sidecarParams.remoteWorkspace &&
            !scheduledRunsBySession?.has(req.sessionId) && !isAutomationRequest(req),
          content: background ? "" : modelContent,
          ...(completion ? { backgroundCompletion: completion } : {}),
          ...(mcpExpansion ? { mcpServerIds: mcpExpansion.mcpServerIds, mcpToolNames: mcpExpansion.mcpToolNames } : {}),
          ...(sessionMessage ? { sessionMessage: sessionMessage.origin } : {}),
          attachments: [
            ...preparedAttachments
              .filter((attachment) => attachment.inlineData || attachment.message.lineRange)
              .map((attachment) => ({
                path: attachment.message.ref,
                name: attachment.message.name,
                kind: attachment.message.kind,
                mimeType: attachment.message.mimeType,
                size: attachment.message.size,
                data: attachment.inlineData,
                ...(attachment.message.lineRange ? { lineRange: attachment.message.lineRange } : {}),
                ...(attachment.message.inlinePath
                  ? { inlinePath: attachment.message.inlinePath }
                  : {}),
              })),
            // A referenced conversation crosses the sidecar as quoted text for
            // this turn; the durable record above keeps it for later turns.
            ...sessionReferences.map((attachment) => ({
              path: attachment.ref,
              name: attachment.name,
              kind: attachment.kind,
              text: attachment.text,
            })),
          ],
          ...(modeOrigin || background ? {} : { userMessageId: userMessage.id }),
        },
      );
    } catch (e) {
      const busyReceipt = background && !receiptClaimed && (e as { errorCode?: string } | null)?.errorCode === ErrorCodes.AGENT_BUSY;
      if (!busyReceipt && background && background.kind !== "subagent") {
        const batchIds = background.ids && background.ids.length > 0 ? background.ids : [background.id];
        for (const id of batchIds) {
          await host.call("backgroundContinuations.fail", { sessionId: req.sessionId, id }).catch((error: unknown) => logger.app("session", "warn", "Background continuation failure could not be recorded", { data: String(error) }));
        }
      }
      completionNoticeTurns.delete(durableTurnId);
      if (preparedMode?.modeTurn) await modeRuns.abandonTurn(req.sessionId, durableTurnId).catch(() => undefined);
      await finishTurn(req.sessionId, "error", (e as any)?.errorCode, {
        turnId: durableTurnId,
      });
      throw e;
    }
    if (result.accepted && !modeOrigin && preparedMode?.definition.id === "goal") {
      await modeRuns.resetGoalInput(req.sessionId).catch((error: unknown) => {
        logger.app("session", "warn", "accepted Goal input mode reset failed", { sessionId: req.sessionId, data: String(error) });
      });
    }
    logger.app("session", "info", "prompt accepted", {
      sessionId: req.sessionId,
      turnId: result.turnId,
      data: { providerId: launch.providerId, modelId: launch.modelId },
    });
    return result;
    } finally {
      releaseSessionOperation();
    }
  }
  handle(IPC.invoke.agentPrompt, async (req: AgentPromptRequest) => {
    const result = await submitPrompt(req);
    if (result.immediate !== "waiting") return result;
    // Release the session operation before entering Agent Host queue admission.
    if (!agentHostBridge) throw new Error("agent host unavailable");
    const currentHost = getHost();
    if (!currentHost) throw new Error("host unavailable");
    const { session } = await currentHost.call<{ session?: { mode: string } }>("session.getMetadata", { id: req.sessionId });
    if (!session) throw Object.assign(new Error("Session not found"), { errorCode: ErrorCodes.NOT_FOUND });
    const selection = await modeRuns.queueSelection(req.sessionId, goalPromptMode(session.mode, req.startGoal));
    const entry = await agentHostBridge.queue.push({
      ...selection,
      sessionId: req.sessionId, content: req.content, userMessageId: req.messageId,
      attachments: req.attachments, startGoal: goalStartRequested(req),
    });
    return { accepted: true, turnId: entry.id, queued: true };
  });

  handle(IPC.invoke.agentCompact, async (req: { sessionId: string }) => {
    rejectNativeAgentOperation(req.sessionId);
    if (!host || !sidecar) throw new Error("backend unavailable");
    // Hold the session operation across admission (busy check, settings,
    // session read, launch resolution) so a prompt submitted during setup
    // queues behind it instead of starting a turn the compaction would run
    // against mid-stream (issue #2289).
    const releaseSessionOperation = await acquireSessionOperation(req.sessionId);
    let ownsCompaction = false;
    let detail: { session?: any };
    let launch: any;
    try {
      if (activeTurns.has(req.sessionId)) {
        throw Object.assign(new Error("Session already has an active turn"), {
          errorCode: ErrorCodes.AGENT_BUSY,
        });
      }
      // A second compact behind a still-pending first one must not reach the
      // sidecar: its failure path would clear the mark the first compaction
      // still holds and un-guard admission (issue #2289 re-review).
      if (compactingSessions.has(req.sessionId)) {
        throw Object.assign(new Error("Session is already compacting"), {
          errorCode: ErrorCodes.AGENT_BUSY,
        });
      }
      const settings = await host.call<any>("settings.get");
      detail = await host.call<{ session?: any }>("session.get", {
        id: req.sessionId, messageLimit: 1, contentLimit: 1,
      });
      if (!detail.session) {
        throw Object.assign(new Error("Session not found"), {
          errorCode: ErrorCodes.NOT_FOUND,
        });
      }
      launch = await resolveAgentRuntimeLaunch(
        req.sessionId,
        detail.session,
        settings,
      );
      sidecar.setProjectInstructionRoot(req.sessionId, launch.workspaceRoot ?? launch.projectPath);
      // Mark before releasing: the mark is what admission sees, while the
      // released operation is what keeps Stop live — agentAbort acquires the
      // same operation and must not wait for the summarization to finish.
      compactingSessions.add(req.sessionId);
      ownsCompaction = true;
    } finally {
      releaseSessionOperation();
    }
    // A lost reply is not the sidecar's verdict: the sidecar keeps summarizing
    // and persists the checkpoint through host-core, so the durable record
    // decides whether this manual compaction succeeded (issue #795).
    const startedWith = compactionRecordId(detail.session);
    try {
      let result: unknown;
      try {
        result = await sidecar.call("agent.compact", launch.sidecarParams);
      } catch (error) {
        if (!isRpcTimeoutError(error)) throw error;
        const settled = await host.call<{ session?: unknown }>("session.get", {
          id: req.sessionId, messageLimit: 1, contentLimit: 1,
        });
        const landed = compactionRecordId(settled.session);
        if (landed === startedWith) throw error;
        logger.app("session", "warn", "manual compaction outlived its transport deadline; the checkpoint landed", {
          sessionId: req.sessionId,
          data: { compactionId: landed },
        });
        return { accepted: true };
      }
      logger.app("session", "info", "context compacted manually", {
        sessionId: req.sessionId,
        data: { providerId: launch.providerId, modelId: launch.modelId },
      });
      return result;
    } finally {
      // Only the call that won compaction ownership may clear the mark: a
      // rejected duplicate must never un-guard the first compaction.
      if (ownsCompaction) {
        compactingSessions.delete(req.sessionId);
      }
    }
  });

  handle(IPC.invoke.agentAbort, async (req: { sessionId: string; turnId?: string; modeInterrupt?: ModeInterruptTarget; scope?: "turn" | "all" }) => {
    const scope = req.scope === "all" ? "all" : "turn";
    if (!sidecar && scope !== "all") throw new Error("sidecar unavailable");
    const modeInterrupt = req.modeInterrupt;
    const requestedModeTurn = modeInterrupt?.turnId ?? activeTurns.get(req.sessionId);
    const stoppingInterlude = modeInterrupt && requestedModeTurn && modeRuns.isInterlude(req.sessionId, requestedModeTurn);
    // Prompt admission holds this same session operation until the sidecar has
    // accepted the turn. Waiting here closes the startup window where the
    // renderer already shows Stop but activeTurns/runtime are not ready yet.
    // Without the wait, agent.abort can return successfully while finding no
    // runtime, and the prompt then starts after the user's first click.
    const releaseSessionOperation = await acquireSessionOperation(req.sessionId);
    try {
    const abortedTurnId = activeTurns.get(req.sessionId);
    if (scope !== "all" && req.turnId && abortedTurnId !== req.turnId) return { ok: false, aborted: false };
    // A queued answer has its own turn, not a claim on the destination.
    // A Stop captured for it must not fall through to a later stage.
    if (stoppingInterlude && requestedModeTurn !== abortedTurnId) return { ok: false, aborted: false };
    if (modeInterrupt && !stoppingInterlude) {
      if (abortedTurnId && requestedModeTurn !== abortedTurnId) {
        throw Object.assign(new Error("The active turn changed before Stop"), { errorCode: "MODE_REVISION_CONFLICT" });
      }
      const host = getHost();
      if (!host) throw new Error("host unavailable");
      const interrupt = (expectedRevision: number) => host.call("modes.interruptStage", {
        sessionId: req.sessionId,
        runId: modeInterrupt.runId,
        stageId: modeInterrupt.stageId,
        expectedRevision,
        ...(requestedModeTurn ? { turnId: requestedModeTurn } : {}),
      });
      try {
        await interrupt(modeInterrupt.expectedRevision);
      } catch (error) {
        // Only a click bound to a live turn can survive a concurrent budget or objective edit.
        // Never adopt a turn inferred from Main, or replay cancellation side effects.
        const stillOwnsTurn = () => getHost() === host && activeTurns.get(req.sessionId) === modeInterrupt.turnId;
        if ((error as { errorCode?: string } | null)?.errorCode !== "MODE_REVISION_CONFLICT"
          || !modeInterrupt.turnId || !stillOwnsTurn()) throw error;
        const { run } = await host.call<ModeRunResult>("modes.get", { sessionId: req.sessionId });
        if (!stillOwnsTurn() || !run?.composition || run.sessionId !== req.sessionId
          || run.id !== modeInterrupt.runId || run.stageId !== modeInterrupt.stageId
          || run.activeTurnId !== modeInterrupt.turnId || run.state !== "running"
          || run.workflowDecision || run.waitReason || !(run.revision > modeInterrupt.expectedRevision)) throw error;
        await interrupt(run.revision);
      }
      // A stage can still be stopped after its last reply has settled. Do not
      // issue a session-wide abort that could cancel a different turn.
      if (scope !== "all" && (!abortedTurnId || activeTurns.get(req.sessionId) !== abortedTurnId)) return { ok: true, aborted: false };
    }
    logger.app("session", "info", scope === "all" ? "prompt and background work aborted" : "prompt aborted", { sessionId: req.sessionId });
    if (abortedTurnId) {
      agentHostBridge?.markAborting(req.sessionId);
      // Lock the abort reason before the first await: the cancel RPC can take a
      // while, and a terminal event arriving in that window must not settle the
      // turn as completed.
      lockAbortReason(req.sessionId, abortedTurnId);
    }
    const executionId =
      approvedExecutionIdsBySession.get(req.sessionId) ??
      [...claimedExecutionSessions].find(
        ([, sessionId]) => sessionId === req.sessionId,
      )?.[0];
    let result: unknown = { ok: true };
    let abortError: unknown;
    try {
      // An open extension prompt resolves with its abort value (spec 16 §9).
      agentExtensions.cancelPrompts(req.sessionId);
      cancelSessionTools(req.sessionId, "Session turn was aborted");
      if (sidecar) {
        try {
          result = await sidecar.call("agent.abort", {
            sessionId: req.sessionId,
            scope,
            ...(abortedTurnId ? { turnId: abortedTurnId } : {}),
          });
        } catch (error) {
          if (scope !== "all") throw error;
          abortError = error;
        }
      }
      if (scope === "all" && host) {
        await host
          .call("backgroundTasks.stopSession", {
            sessionId: req.sessionId,
            suppressDelivery: true,
          })
          .catch((error: unknown) =>
            logger.app("session", "warn", "backgroundTasks.stopSession failed during Stop All", {
              sessionId: req.sessionId,
              data: String(error),
            }),
          );
      }
      if (abortError) throw abortError;
    } finally {
      // A turn that already stopped owning the session is refused inside the
      // finalizer, so the identity captured above is the only one used here.
      if (abortedTurnId) {
        await finishTurn(req.sessionId, "aborted", "TURN_ABORTED", {
          turnId: abortedTurnId,
        });
      }
      if (scope === "all") {
        onBackgroundWorkDrained?.(req.sessionId);
      }
      if (executionId) {
        await finishApprovedExecution(
          executionId,
          "interrupted",
          "PLAN_EXECUTION_INTERRUPTED",
        );
      }
    }
    return result;
    } finally {
      releaseSessionOperation?.();
    }
  });

  handle(IPC.invoke.subagentsList, async (req: { sessionId?: string } | string) => {
    const sessionId = typeof req === "string" ? req : String(req?.sessionId ?? "").trim();
    if (!sessionId) throw new Error("sessionId required");
    if (sessionId.startsWith("native-pi:") || !sidecar) {
      return { subagents: [], pendingDeliveryCount: 0 };
    }
    return sidecar.call("agent.listSubagents", { sessionId });
  });

  handle(IPC.invoke.agentStopSubagents, async (req: AgentStopSubagentsRequest) => {
    if (!req || typeof req.sessionId !== "string" || !req.sessionId.trim() ||
      (req.delegationIds !== undefined && (!Array.isArray(req.delegationIds) ||
        req.delegationIds.length === 0 || req.delegationIds.length > 100 ||
        req.delegationIds.some(id => typeof id !== "string" || !id.trim())))) {
      throw new Error("Invalid subagent stop request");
    }
    rejectNativeAgentOperation(req.sessionId);
    if (!sidecar) throw new Error("sidecar unavailable");
    return sidecar.call("agent.stopSubagents", req);
  });

  handle(IPC.invoke.agentStop, async (req: AgentStopRequest) => {
    if (!sidecar) throw new Error("sidecar unavailable");
    const activeTurnId = activeTurns.get(req.sessionId);
    if (req.turnId && activeTurnId !== req.turnId) {
      return { requested: false };
    }
    logger.app("session", "info", "prompt graceful stop requested", {
      sessionId: req.sessionId,
      ...(req.turnId ? { turnId: req.turnId } : {}),
    });
    // The runtime owns the boundary decision. Do not close the durable turn
    // here: agent_end must arrive after the current reply/tool batch completes
    // and finish it as a normal completed turn.
    return sidecar.call("agent.stop", req);
  });

  handle(IPC.invoke.agentGetStatus, async (sessionId: string) => {
    if (!sidecar) throw new Error("sidecar unavailable");
    return sidecar.call("agent.getStatus", { sessionId });
  });

  // The Host-owned turn queue (D375 / D386). The renderer mirrors it; the
  // headless module admits, orders, and drains it.
  handle(IPC.invoke.agentQueuePush, async (req: AgentQueuePushRequest) => {
    rejectNativeAgentOperation(req.sessionId);
    if (!agentHostBridge) throw new Error("agent host unavailable");
    const sessionMessageId = sessionMessageIdForPrompt(req);
    if (goalStartRequested(req)) return queueGoal(req);
    if (!host) throw new Error("host unavailable");
    const { session } = await host.call<{ session?: { mode: string } }>("session.getMetadata", { id: req.sessionId });
    if (!session) throw Object.assign(new Error("Session not found"), { errorCode: ErrorCodes.NOT_FOUND });
    if (req.queuedModeId !== undefined && (!isModeId(req.queuedModeId) || req.queuedModeId === "goal")) {
      throw Object.assign(new Error("Invalid queued mode"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    }
    const modeId = goalPromptMode(session.mode, req.startGoal);
    // IPC may name the desired recipe, never its classification or policy.
    const { queuedModeId: _mode, queuedStaged: _staged, ...input } = req;
    if (sessionMessageId || req.voiceOrigin) {
      await modeRuns.assertEnabled(modeId);
      return agentHostBridge.queue.push(sessionMessageId ? { ...input, sessionMessageId } : input);
    }
    return agentHostBridge.queue.push({ ...input, ...await modeRuns.queueSelection(req.sessionId, req.queuedModeId ?? modeId) });
  });
  handle(IPC.invoke.agentQueueList, async (req: { sessionId: string }) => {
    rejectNativeAgentOperation(req.sessionId);
    if (!agentHostBridge) throw new Error("agent host unavailable");
    return { entries: agentHostBridge.queue.list(req.sessionId) };
  });
  handle(IPC.invoke.agentQueueRemove, async (req: { turnId: string }) => {
    if (!agentHostBridge) throw new Error("agent host unavailable");
    await agentHostBridge.queue.remove(req.turnId);
    return { ok: true };
  });
  handle(IPC.invoke.agentQueuePrioritize, async (req: { turnId: string; sessionId?: string; expectedTurnId?: string; composerMode?: string }) => {
    if (!agentHostBridge) throw new Error("agent host unavailable");
    const { sessionId, expectedTurnId, composerMode } = req;
    if (!sessionId || !composerMode) {
      await agentHostBridge.queue.prioritize(req.turnId);
      return { ok: true };
    }
    const result = await agentHostBridge.queue.deliverNow(sessionId, req.turnId, (entry) => sendImmediately({
      sessionId, expectedTurnId: expectedTurnId ?? "", composerMode: entry.queuedModeId ?? (entry.startGoal ? "goal" : composerMode),
      content: entry.content, attachments: entry.attachments, messageId: entry.userMessageId ?? entry.id,
    }, entry.id));
    return { ok: true, immediate: result.immediate };
  });

  handle(
    IPC.invoke.agentQueueReorder,
    async (req: { turnId: string; direction: "up" | "down" }) => {
      if (!agentHostBridge) throw new Error("agent host unavailable");
      if (req.direction !== "up" && req.direction !== "down") {
        throw new Error(`unknown queue reorder direction: ${String(req.direction)}`);
      }
      return agentHostBridge.queue.reorder(req.turnId, req.direction);
    },
  );

  handle(IPC.invoke.toolResolvePermission, async (resolution: {
    requestId: string;
    decision: string;
  }) => {
    if (!host) throw new Error("host unavailable");
    logger.app("permission", "info", "permission resolved", {
      data: { requestId: resolution.requestId, decision: resolution.decision },
    });
    const resolved = await host.call("permissions.resolve", resolution);
    agentHostBridge?.settleApproval(resolution.requestId, {
      ...(resolution.decision === "allow-once" ||
      resolution.decision === "allow-session" ||
      resolution.decision === "deny"
        ? { decision: resolution.decision }
        : {}),
    });
    return resolved;
  });

  handle(IPC.invoke.askToolResolve, async (resolution: AskToolResolution) => {
    if (!sidecar) throw new Error("sidecar unavailable");
    const sessionId = String(resolution?.sessionId ?? "").trim();
    const requestId = String(resolution?.requestId ?? "").trim();
    if (!sessionId || !requestId) throw new Error("asktool resolution identity required");
    // Prefer the Host-owned input path when it still holds this ask: it
    // deletes the pending input before settling the sidecar, so switching
    // windows back to the session cannot resurrect the answered card via
    // `pendingInteractiveRequests`. Unknown requests keep the direct
    // sidecar resolve for compatibility.
    const settled = await agentHostBridge?.resolveAskByRequestId({
      ...resolution,
      sessionId,
      requestId,
    });
    if (settled) return settled;
    return sidecar.call("asktool.resolve", {
      ...resolution,
      sessionId,
      requestId,
    });
  });

  /**
   * Interactive cards a reloaded renderer rebuilds instead of losing: the ask
   * questions the current agent runtime still holds plus Host-owned permission
   * requests. Native Pi sessions own their own input path and answer empty.
   */
  handle(IPC.invoke.pendingInteractive, async (input: { sessionId?: string } = {}) => {
    const sessionId = String(input.sessionId ?? "").trim();
    if (!sessionId) {
      throw Object.assign(new Error("sessionId required"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    }
    const empty: PendingInteractiveRequests = { asks: [], permissions: [] };
    if (sessionId.startsWith("native-pi:")) return empty;
    const bridge = getAgentHostBridge();
    return bridge ? bridge.pendingInteractiveRequests(sessionId) : empty;
  });

  handle(IPC.invoke.plansPending, async (input: { sessionId?: string } = {}) => {
    if (!host) throw new Error("host unavailable");
    return host.call("plans.pending", {
      ...(typeof input.sessionId === "string" && input.sessionId.trim()
        ? { sessionId: input.sessionId.trim() }
        : {}),
    });
  });

  handle(IPC.invoke.plansResolve, async (resolution: PlanResolveRequest) => {
    if (!host) throw new Error("host unavailable");
    const proposalId = String(resolution?.proposalId ?? "").trim();
    if (!proposalId) throw new Error("proposalId required");
    const sessionId = String(resolution?.sessionId ?? "").trim();
    if (!sessionId) throw new Error("sessionId required");
    const turnId = String(resolution?.turnId ?? "").trim();
    if (!turnId) throw new Error("turnId required");
    const toolCallId = String(resolution?.toolCallId ?? "").trim();
    if (!toolCallId) throw new Error("toolCallId required");
    const action = resolution?.action;
    if (action !== "approve" && action !== "reject") {
      throw new Error("invalid plan approval action");
    }
    let targetPermissionMode: GlobalPermissionMode | undefined;
    if (action === "approve") {
      if (!isGlobalPermissionMode(resolution?.targetPermissionMode)) {
        throw Object.assign(new Error("targetPermissionMode is required for approval"), {
          errorCode: ErrorCodes.PLAN_PERMISSION_MODE_REQUIRED,
        });
      }
      targetPermissionMode = resolution.targetPermissionMode;
      await modeRuns.assertEnabled("agent");
    }
    const version =
      typeof resolution?.version === "number" &&
      Number.isSafeInteger(resolution.version) &&
      resolution.version > 0
        ? resolution.version
        : undefined;
    const result = await host.call<PlanResolutionResult>("plans.resolve", {
      proposalId,
      sessionId,
      turnId,
      toolCallId,
      action,
      ...(version !== undefined ? { version } : {}),
      ...(targetPermissionMode ? { targetPermissionMode } : {}),
    });
    agentHostBridge?.settleApproval(proposalId, {
      decision: action,
      ...(targetPermissionMode ? { permissionMode: targetPermissionMode } : {}),
    });
    if (action === "approve") {
      const execution = executionFromResponse(result);
      if (execution) {
        void dispatchApprovedPlan(execution);
      } else {
        void dispatchExecutionForProposal(proposalId);
      }
    }
    return result;
  });

}
