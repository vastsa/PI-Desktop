import {
  backgroundContinuationOrigin,
  backgroundBatchCompletionMessage,
  type ContinuationCircuitBreaker,
} from "../runtime/background-continuations";
import { assertReportCurrent, persistTaskReport, recordPromptReceipt, type DeliveryView } from "../runtime/subagent-handoff";
import { stopBackgroundWorkOrThrow } from "../runtime/background-stop";
import { expandMcpInvocation } from "../composer-mcp";
import { IPC, ErrorCodes, compactionRecordId, composeMentionPrompt, type RemoteWorkspace, isGlobalPermissionMode, isRpcTimeoutError, type AgentEventEnvelope, type AgentPromptRequest, type AgentSteerRequest, type UiMessage, type AgentQueuePushRequest, type AgentStopRequest, type AgentStopSubagentsRequest, type AskToolResolution, type GlobalPermissionMode, type MessageUsage, type PendingInteractiveRequests, type PlanExecutionFinishStatus, type PlanResolutionResult, type PlanResolveRequest, type VoiceOrigin } from "@pi-desktop/shared";
import { isAgentLikeMode, modePermissionFor } from "@pi-desktop/shared";
import type { FinishTurn } from "../runtime/plans";
import { modeContinuationOrigin, type ModeRunCoordinator, type PreparedModeTurn } from "../runtime/mode-runs";
import { toSidecarModeDefinition } from "../runtime/mode-sidecar-definition";
import { goalPromptMode, goalStartRequested } from "../runtime/goal-start";
import { expandSlashInvocation, visionFromModelConfig, type ComposerTemplate } from "@pi-desktop/agent-runtime";
import { appendPromptFallbackPaths, durableUserMessageId, preparePromptAttachments, type PreparedPromptAttachment } from "../prompt-attachments";
import { composerReferences, resolveSessionReferences, withReferenceStatus } from "../session-references";
import { resolvePromptAgentMentions } from "../agent-mentions";
import { PERMISSION_CEILING_UNAVAILABLE, assertTurnCeilingRecorded, executionFromResponse, isPermissionCeiling, resolveSessionMessageInput, sessionMessageIdForPrompt, turnCeilingParams, type TurnClaim } from "@pi-desktop/host-runtime";
import type { AgentExtensionBridge } from "../agent-extensions";
import { PROMOTED_PROMPT, STEERING_OUTCOME_UNKNOWN, TRUSTED_AGENT_HOST_MESSAGE_ID, TRUSTED_STEERING_DELIVERY, type AgentHostBridge } from "../agent-host-bridge";
import type { AgentSidecar } from "../agent-sidecar";
import type { HostProcess } from "../host-process";
import type { Logger } from "../logger";
import type { PersistenceOutbox } from "../persistence-outbox";
import { commandMentions, composerProject, expandSteeringSkills, turnSkillCatalog, type ComposerCommandService, type TurnSkillSources } from "./composer-ipc";
import type { IpcRegistrar } from "./types";
import { isAutomationRequest, isInternalPrompt } from "../runtime/user-message-provenance";
import { bindScheduledRun, soleLegacyRunIdForSession, type ScheduledRunsBySession } from "../runtime/scheduled-runner";
import type { PluginSessionUserMessagePersisted } from "@pi-desktop/plugin-sdk";
import type { ExpertServices } from "../experts";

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
  observePersistedUserMessage?: (input: PluginSessionUserMessagePersisted, content?: string) => void;
  scheduledRunsBySession?: ScheduledRunsBySession;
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
  turnSkillSources: TurnSkillSources;
  loadComposerTemplatesCached: (root: string | null) => Promise<ComposerTemplate[]>;
  modeRuns: Pick<ModeRunCoordinator, "definitionForPrompt" | "canContinue" | "prepareTurn" | "abandonTurn" | "replaceGoal" | "resetGoalInput">;
  expertServices?: ExpertServices;
  continuationCircuitBreaker?: ContinuationCircuitBreaker;
  subagentContinuations?: DeliveryView;
  onBackgroundWorkDrained?: (sessionId: string) => void;
};

function rejectNativeAgentOperation(sessionId: string): void {
  if (sessionId.startsWith("native-pi:")) {
    throw Object.assign(new Error("Operation is unsupported for native Pi sessions"), { errorCode: "NATIVE_PI_UNSUPPORTED" });
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  turnSkillSources,
  loadComposerTemplatesCached,
  modeRuns,
  expertServices,
  continuationCircuitBreaker,
  subagentContinuations,
  onBackgroundWorkDrained,
}: AgentIpcDependencies): void {
  // Sessions with a manual compaction request in flight (issue #2289).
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
  handle(IPC.invoke.agentSteer, async (req: AgentSteerRequest) => {
    if (!host || !sidecar) throw new Error("backend unavailable");
    if (
      !req?.sessionId || typeof req.content !== "string" || !req.expectedTurnId ||
      (!req.content.trim() && !req.attachments?.length)
    ) {
      throw Object.assign(new Error("Steering input and expectedTurnId required"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    const deliveryId = (req as AgentSteerRequest & { [TRUSTED_STEERING_DELIVERY]?: unknown })[
      TRUSTED_STEERING_DELIVERY
    ];
    const trustedDeliveryId = typeof deliveryId === "string" ? deliveryId : undefined;
    const bridge = getAgentHostBridge();
    const voiceOrigin = parseVoiceOrigin(req.voiceOrigin);
    if (!isTurnDispatchable(req.sessionId, req.expectedTurnId)) {
      throw Object.assign(new Error("The target turn has ended"), {
        errorCode: ErrorCodes.TURN_NOT_FOUND,
      });
    }
    if (expertServices?.confirmations.hasPendingConfirmation(req.sessionId)) {
      throw Object.assign(new Error("Resolve the pending Expert confirmation before steering"), {
        errorCode: ErrorCodes.EXPERT_CONFIRMATION_PENDING,
      });
    }
    if (trustedDeliveryId !== undefined && !UUID_PATTERN.test(trustedDeliveryId)) {
      throw Object.assign(new Error("The steering delivery message ID must be a UUID"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    const candidateMessageId = trustedDeliveryId ??
      (typeof req.messageId === "string" ? req.messageId : crypto.randomUUID());
    let releaseMessageId = bridge?.reserveTranscriptMessageId(
      req.sessionId,
      candidateMessageId,
      req.expectedTurnId,
      trustedDeliveryId !== undefined ? { steeringDelivery: true } : undefined,
    );
    if (bridge && trustedDeliveryId !== undefined && !releaseMessageId) {
      throw Object.assign(new Error("Could not reserve the steering transcript message ID"), {
        errorCode: ErrorCodes.CONFLICT,
      });
    }
    try {
      if (trustedDeliveryId !== undefined) {
        // A promoted delivery's identity was minted server-side, but another
        // write could have claimed it before steering started. Refuse instead
        // of reusing a transcript id or silently re-keying the delivery.
        const [present, pending] = await Promise.all([
          host.call<{ contains?: boolean }>("session.containsMessage", {
            id: req.sessionId, messageId: trustedDeliveryId,
          }),
          persistenceOutbox.hasPendingMessage(req.sessionId, trustedDeliveryId),
        ]);
        if (present?.contains || pending) {
          throw Object.assign(new Error("The steering transcript message ID is already in use"), {
            errorCode: ErrorCodes.CONFLICT,
          });
        }
      }
      const context = await sidecar.call<{ projectPath?: string; remoteWorkspace?: RemoteWorkspace; supportsVision: boolean }>(
        "agent.steeringContext", { sessionId: req.sessionId, expectedTurnId: req.expectedTurnId },
      );
      const remoteContext = Boolean(context.remoteWorkspace || context.projectPath?.startsWith("remote-project:"));
      const localProjectPath = remoteContext ? undefined : context.projectPath;
      const mcpExpansion = /^\/mcp:\S/.test(req.content)
        ? expandMcpInvocation(
            req.content,
            await composerCommandService.buildComposerCommands(
              remoteContext ? context.projectPath ?? null : localProjectPath ?? null,
              { remote: remoteContext, remoteWorkspace: context.remoteWorkspace },
            ),
            Boolean(req.attachments?.length),
          )
        : null;
      const { session } = await host.call<{ session?: { messages?: UiMessage[]; projectPath?: string; remoteWorkspace?: RemoteWorkspace; mode?: string } }>(
        "session.get", { id: req.sessionId, messageLimit: 1, contentLimit: 1 },
      );
      const turn = { sessionId: req.sessionId, turnId: req.expectedTurnId };
      const skill = mcpExpansion ? null : await expandSteeringSkills(req.content, composerCommandService, session, context.remoteWorkspace, turnSkillSources, turn);
      const steerContent = mcpExpansion?.expanded ?? skill?.expanded ?? req.content;
      const prepared = await preparePromptAttachments(
        dataDir, req.sessionId, localProjectPath, req.attachments ?? [],
        context.supportsVision, steerContent,
      );
      const references = await resolveSessionReferences({
        host, logger, sessionId: req.sessionId, projectPath: session?.projectPath,
        content: req.content, ...composerReferences(req),
      });
      const queuedMessageIds = agentHostBridge?.queue.list(req.sessionId).flatMap(({ userMessageId }) =>
        userMessageId ? [{ id: userMessageId }] : [],
      ) ?? [];
      const reservedMessageId = releaseMessageId ? candidateMessageId : undefined;
      const requestedMessageId = bridge ? reservedMessageId : req.messageId;
      const pendingOutboxId = trustedDeliveryId === undefined && typeof requestedMessageId === "string" &&
        await persistenceOutbox.hasPendingMessage(req.sessionId, requestedMessageId);
      // A promoted delivery carries its server-minted steering message id; the
      // client message id may have been claimed by another write since
      // admission and is kept only as queue metadata.
      let messageId = trustedDeliveryId ?? durableUserMessageId(requestedMessageId, [
        ...(session?.messages ?? []),
        ...queuedMessageIds,
        ...(pendingOutboxId ? [{ id: requestedMessageId }] : []),
      ]);
      if (bridge && trustedDeliveryId === undefined && messageId !== reservedMessageId) {
        releaseMessageId?.();
        releaseMessageId = bridge.reserveTranscriptMessageId(req.sessionId, messageId, req.expectedTurnId);
        if (!releaseMessageId) {
          messageId = crypto.randomUUID();
          releaseMessageId = bridge.reserveTranscriptMessageId(req.sessionId, messageId, req.expectedTurnId);
        }
      }
      if (bridge && trustedDeliveryId === undefined && !releaseMessageId) {
        throw Object.assign(new Error("Could not reserve a transcript message ID"), { errorCode: ErrorCodes.CONFLICT });
      }
      const message: UiMessage = {
        id: messageId,
        role: "user",
        content: steerContent,
        ...(skill ? { command: skill.command, skillMentions: skill.skillMentions } : {}),
        ...(mcpExpansion ? { command: mcpExpansion.command } : {}),
        status: "complete",
        createdAt: new Date().toISOString(),
        steering: true,
        ...(prepared.length || references.length ? { attachments: [...prepared.map((attachment) => attachment.message), ...references] } : {}),
        ...(voiceOrigin ? { voiceOrigin } : {}),
      };
      // Revalidate inside the runtime after all file/host IO. A stale target must
      // never turn into a normal prompt or alter the next turn's configuration.
      let result: { accepted: boolean; turnId: string };
      try {
        result = await sidecar.call<{ accepted: boolean; turnId: string }>("agent.steer", {
          sessionId: req.sessionId, expectedTurnId: req.expectedTurnId, message,
          content: withReferenceStatus(appendPromptFallbackPaths(steerContent, prepared), req, references),
          ...(mcpExpansion ? { mcpServerIds: mcpExpansion.mcpServerIds, mcpToolNames: mcpExpansion.mcpToolNames } : {}),
          attachments: [...prepared.filter((attachment) => attachment.inlineData || attachment.message.lineRange).map((attachment) => ({
            path: attachment.message.ref, name: attachment.message.name, kind: attachment.message.kind,
            mimeType: attachment.message.mimeType, size: attachment.message.size, data: attachment.inlineData,
            ...(attachment.message.lineRange ? { lineRange: attachment.message.lineRange } : {}),
            ...(attachment.message.inlinePath ? { inlinePath: attachment.message.inlinePath } : {}),
          })), ...references.map(({ ref, name, kind, text }) => ({ path: ref, name, kind, text }))],
        });
      } catch (error) {
        const code = error && typeof error === "object"
          ? (error as { errorCode?: unknown; data?: { errorCode?: unknown } }).errorCode ??
            (error as { data?: { errorCode?: unknown } }).data?.errorCode
          : undefined;
        // A response lost after a non-refusal failure may belong to a steer
        // the runtime already accepted. TURN_NOT_FOUND/AGENT_BUSY are raised
        // before steering starts and remain ordinary refusals.
        if (code !== ErrorCodes.TURN_NOT_FOUND && code !== ErrorCodes.AGENT_BUSY &&
            error && typeof error === "object") {
          Object.defineProperty(error, STEERING_OUTCOME_UNKNOWN, { value: true, configurable: true });
        }
        throw error;
      }
      if (!result.accepted) releaseMessageId?.();
      else expertServices?.instances.cancelChecks(req.sessionId);
      return result.accepted && req.messageId && messageId !== req.messageId ? { ...result, messageId } : result;
    } catch (error) {
      // After an uncertain steer RPC the runtime may still persist this id.
      // Keep the reservation until message_start or turn close releases it.
      const unknownOutcome = Boolean(error && typeof error === "object" &&
        (error as Record<PropertyKey, unknown>)[STEERING_OUTCOME_UNKNOWN] === true);
      if (!unknownOutcome) releaseMessageId?.();
      throw error;
    }
  });

  async function queueGoal(request: AgentQueuePushRequest) {
    if (!agentHostBridge) throw new Error("agent host unavailable");
    await modeRuns.definitionForPrompt("goal");
    return agentHostBridge.queue.push(request, async () => {
      await modeRuns.replaceGoal(request.sessionId);
      await modeRuns.resetGoalInput(request.sessionId);
    });
  }

  handle(IPC.invoke.agentPrompt, async (req: AgentPromptRequest & { [PROMOTED_PROMPT]?: boolean }) => {
    // Pin the admission generation across awaits, independent of other IPC calls.
    const host = getHost(), sidecar = getSidecar();
    const agentHostBridge = getAgentHostBridge();
    const modeOrigin = modeContinuationOrigin(req);
    const background = backgroundContinuationOrigin(req);
    const trustedMessageId = (req as AgentPromptRequest & { [TRUSTED_AGENT_HOST_MESSAGE_ID]?: unknown })[TRUSTED_AGENT_HOST_MESSAGE_ID];
    const agentHostMessageId = typeof trustedMessageId === "string" && trustedMessageId === req.messageId
      ? trustedMessageId : undefined;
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
      setNotificationViewingSessionId(req.sessionId);
      return sidecar.call("agent.prompt", {
        sessionId: req.sessionId,
        content: req.content,
        userMessageId: req.messageId,
      });
    }
    if (!host) throw new Error("host unavailable");
    if (background && background.host !== host) throw new Error("Background continuation belongs to an expired Host");
    if (startGoal && activeTurns.has(req.sessionId)) {
      // Re-queueing under the Desktop principal would drop the ceiling.
      if (permissionCeiling) {
        throw Object.assign(new Error("Session already has an active turn"), { errorCode: ErrorCodes.AGENT_BUSY });
      }
      const entry = await queueGoal({ ...req, userMessageId: req.messageId });
      return { accepted: true, turnId: entry.id };
    }
    const releaseSessionOperation = await acquireSessionOperation(req.sessionId);
    try {
    if (background?.kind === "subagent") assertReportCurrent(background, sidecar, req.sessionId);
    agentHostBridge?.requests?.assertAdmission(req.sessionId, background);
    // The mark is added while the compaction still holds the operation and
    // cleared only when the sidecar call settles, so a prompt that acquires
    // the operation after a compaction started always sees it here — checking
    // before the acquire would race the compaction's own setup window.
    if (compactingSessions.has(req.sessionId)) {
      throw Object.assign(new Error("Session is compacting"), {
        errorCode: ErrorCodes.AGENT_BUSY,
      });
    }
    // Install the renderer's prompt-time snapshot before any asynchronous
    // setup. This closes the gap where a fast completion could beat the
    // effect that reports the active chat session. Missing or mismatched
    // context is deliberately fail-safe.
    if (!background && !isInternalPrompt(req) && !isAutomationRequest(req)) {
      const viewing = typeof req.viewingSessionId === "string" ? req.viewingSessionId.trim() : "";
      setNotificationViewingSessionId(viewing === req.sessionId ? viewing : null);
    }
    if (modeOrigin && !(await modeRuns.canContinue(req.sessionId))) {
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
    if (startGoal && session.task && session.task.kind !== "none") {
      throw Object.assign(new Error("Session task slot is occupied"), { errorCode: ErrorCodes.TASK_SLOT_OCCUPIED });
    }
    if (!background && !modeOrigin) {
      continuationCircuitBreaker?.recordUserPrompt(req.sessionId);
    }
    if (background) {
      if (background.kind === "subagent") {
        if (!isAgentLikeMode(session.mode)) {
          throw Object.assign(new Error("Subagent continuation is no longer allowed"), { errorCode: "PERMISSION_DENIED" });
        }
      } else if (session.mode !== "agent" || settings.backgroundJobContinuationEnabled === false || session.remoteWorkspace) {
        throw Object.assign(new Error("Background continuation is no longer allowed"), { errorCode: "PERMISSION_DENIED" });
      }
    }
    // Validate explicit MCP selection before a turn or history replacement.
    // Use the session's project, never the currently focused renderer project.
    const mcpExpansion = !sessionMessageId && /^\/mcp:\S/.test(req.content)
      ? expandMcpInvocation(
          req.content,
          await composerCommandService.buildComposerCommands(
            composerProject(session),
            { remoteWorkspace: session.remoteWorkspace },
          ),
          Boolean(req.attachments?.length),
        )
      : null;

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
    const launch = await resolveAgentRuntimeLaunch(req.sessionId, session, settings);
    if (truncateFromMessageId || truncateBefore !== undefined) {
      cancelSessionTools(req.sessionId, "Session turn was replaced");
      subagentContinuations?.cancel(req.sessionId);
      // Fail closed: never truncate while background work may still append.
      await stopBackgroundWorkOrThrow({ sidecar, host, sessionId: req.sessionId, onFailure: (reason) => logger.app("session", "warn", "background work stop before transcript rewrite failed", { sessionId: req.sessionId, data: String(reason) }) });
      subagentContinuations?.cancel(req.sessionId);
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
        await host.call("session.truncateFrom", {
          sessionId: req.sessionId,
          ...(truncateFromMessageId ? { fromMessageId: truncateFromMessageId } : {}),
          ...(truncateBefore !== undefined ? { truncateBefore } : {}),
        });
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

    sidecar.setProjectInstructionRoot(req.sessionId, launch.workspaceRoot ?? launch.projectPath);

    // beginTurn atomically claims the stable queue key and freezes its surviving receipts.
    const continuationRequestId = agentHostBridge?.requests?.continuationRoot(req.sessionId, background);
    const turn = await host.call<TurnClaim>("session.beginTurn", {
      sessionId: req.sessionId,
      ...(continuationRequestId ? { continuationRequestId } : {}),
      providerId: launch.providerId,
      modelId: launch.modelId,
      ...(sessionMessageId ? { sessionMessageId } : {}),
      ...turnCeilingParams(permissionCeiling),
    });
    const durableTurnId = String(turn?.turnId ?? "").trim();
    if (!durableTurnId) throw new Error("session.beginTurn returned no turn");
    activeTurns.set(req.sessionId, durableTurnId);
    const requestId = agentHostBridge?.requests?.bind(req.sessionId, durableTurnId, background, continuationRequestId);
    expertServices?.instances.markTurnStarted(req.sessionId, durableTurnId);
    // A scheduled runner claims its run before sending this prompt. Bind that
    // claim to the host-created turn now, so a turn ending before the prompt
    // reply settles the right run even when several claims are pending on one
    // target session. Only a main-trusted id may name a runner claim; the
    // legacy `scheduled.run` path instead binds its sole legacy claim, which
    // the renderer cannot forge. Unknown ids are ignored (only an existing
    // claim moves), so renderer-supplied ids cannot register a run.
    if (scheduledRunsBySession) {
      const trustedRunId = isAutomationRequest(req) && typeof req.scheduledRunId === "string"
        ? req.scheduledRunId
        : "";
      const runId = trustedRunId || soleLegacyRunIdForSession(scheduledRunsBySession, req.sessionId);
      if (runId) bindScheduledRun(scheduledRunsBySession, req.sessionId, runId, durableTurnId);
    }
    activeTurnUsages.delete(req.sessionId);
    let sessionMessage: TurnClaim["sessionMessage"];
    try {
      // Only the admitted turn replaces the Skill sources a running turn reads.
      // Publish before observers hear of the turn: it registers the session's
      // project, which session-scoped plugin events require.
      launch.publishSkillSources?.(durableTurnId);
      recordTurnStart(req.sessionId, durableTurnId);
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
      preparedMode = await modeRuns.prepareTurn({
        sessionId: req.sessionId,
        turnId: durableTurnId,
        sessionMode: typeof session.mode === "string" ? session.mode : "agent",
        content: sessionMessage?.content ?? req.content,
        origin: background ? "background" : modeOrigin ?? "user",
        startGoal: req.startGoal,
        activeGoalTask: session.task?.kind === "goal" && session.task.phase === "running",
      });
      modeDefinition = preparedMode?.definition ?? await modeRuns.definitionForPrompt(promptMode);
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
    if (!sessionMessage && !mcpExpansion && (hasSlashToken || req.content.includes("@"))) {
      try {
        const foundAgents = await resolvePromptAgentMentions({
          content: req.content,
          mode: launch.sidecarParams?.mode,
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
          const remote = Boolean(session.remoteWorkspace || session.projectPath?.startsWith("remote-project:"));
          const root = remote ? null : await optionalWorkspaceRoot();
          const commands = await composerCommandService.buildComposerCommands(
            remote ? composerProject(session) : launch.projectPath ?? root,
            // The run's own definition wins over the session mode: a staged run
            // keeps offering the skills of the mode it is executing.
            { remoteWorkspace: session.remoteWorkspace, mode: modeDefinition?.id ?? promptMode,
              ...turnSkillCatalog(session, turnSkillSources, { sessionId: req.sessionId, turnId: durableTurnId }) },
          );
          const mentions = commandMentions(req.content, commands);
          if (mentions && (mentions.length > 0 || foundAgents.length > 0)) {
            promptContent = composeMentionPrompt(req.content, mentions, foundAgents);
            slashCommand = req.content;
            if (mentions.length > 0) skillMentions = mentions;
            if (foundAgents.length > 0) agentMentions = foundAgents;
          } else if (req.content.startsWith("/")) {
            const templates = await loadComposerTemplatesCached(root?.startsWith("remote-project:") ? null : root);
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
      ...composerReferences(req),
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

    let userMessageId = durableUserMessageId(
      req.messageId,
      Array.isArray(session.messages) ? session.messages : [],
    );
    let releaseUserMessageId = !modeOrigin && !background
      ? agentHostBridge?.reserveTranscriptMessageId(
          req.sessionId,
          userMessageId,
          durableTurnId,
          agentHostMessageId && userMessageId === agentHostMessageId ? { reuseAdmission: true } : undefined,
        )
      : undefined;
    if (!modeOrigin && !background && agentHostBridge && !releaseUserMessageId) {
      userMessageId = crypto.randomUUID();
      releaseUserMessageId = agentHostBridge.reserveTranscriptMessageId(req.sessionId, userMessageId, durableTurnId);
      if (!releaseUserMessageId) {
        throw Object.assign(new Error("Could not reserve a transcript message ID"), { errorCode: ErrorCodes.CONFLICT });
      }
    }
    if (agentHostMessageId && userMessageId === agentHostMessageId && !modeOrigin && !background) {
      // An immediate admission holds its own reservation across runtime.prompt.
      // For boundary queue rows no admission remains, so the full transcript
      // and pending outbox must confirm the one-message window above.
      let present: { contains?: boolean } | undefined;
      let pending = false;
      try {
        [present, pending] = await Promise.all([
          host.call<{ contains?: boolean }>("session.containsMessage", {
            id: req.sessionId, messageId: userMessageId,
          }),
          persistenceOutbox.hasPendingMessage?.(req.sessionId, userMessageId) ?? false,
        ]);
      } catch (error) {
        releaseUserMessageId?.();
        throw error;
      }
      if (present?.contains || pending) {
        releaseUserMessageId?.();
        userMessageId = crypto.randomUUID();
        releaseUserMessageId = agentHostBridge?.reserveTranscriptMessageId(
          req.sessionId, userMessageId, durableTurnId,
        );
        if (agentHostBridge && !releaseUserMessageId) {
          throw Object.assign(new Error("Could not reserve a transcript message ID"), { errorCode: ErrorCodes.CONFLICT });
        }
      }
    }

    // The renderer already shows this row under its own id (D288); persisting
    // and echoing under the same id lets the echo replace it in place.
    const userMessage = {
      id: userMessageId,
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
      releaseUserMessageId?.();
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
        observePersistedUserMessage?.({ sessionId: req.sessionId, turnId: durableTurnId, messageId: insertedUserMessageId }, req.content);
      } catch (error) {
        logger.app("plugin", "warn", "persisted user message observation failed", {
          sessionId: req.sessionId, data: String(error),
        });
      }
    }
    if (!modeOrigin && !background) {
      try {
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
      } finally {
        releaseUserMessageId?.();
      }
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
    try {
      let completion: UiMessage | undefined;
      if (background) {
        if (background.kind === "subagent") {
          completion = await persistTaskReport(background, req.sessionId, durableTurnId, host, sidecar,
            () => getHost() === host && getSidecar() === sidecar && isTurnDispatchable(req.sessionId, durableTurnId), emitAgentEvent, requestId);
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
          const claimedIds = snapshots
            .map((entry) => (entry as { job?: { id?: unknown } } | null)?.job?.id)
            .filter((id): id is string => typeof id === "string" && id.length > 0);
          completion = backgroundBatchCompletionMessage(
            claimedIds.length > 0 ? claimedIds : batchIds,
            durableTurnId,
            snapshots,
            background.sourceTurnId,
            requestId,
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
          ...(req[PROMOTED_PROMPT] ? { immediateSend: true } : {}),
          mode: preparedMode?.modeTurn ? preparedMode.definition.id : promptMode,
          baseMode: launch.sidecarParams.baseMode ?? (launch.sidecarParams.mode === "ptc" ? "ptc" : "agent"),
          ...(modeDefinition ? { modeDefinition: toSidecarModeDefinition(modeDefinition) } : {}),
          ...(preparedMode?.modeTurn ? { modeTurn: preparedMode.modeTurn } : {}),
          // The host-created durable turn is the approval identity used by
          // Rust. The runtime must not replace it with a provider-local UUID.
          turnId: durableTurnId,
          cacheWarmingEligible: !background && !voiceOrigin && !launch.sidecarParams.remoteWorkspace &&
            !scheduledRunsBySession?.has(req.sessionId) && !isAutomationRequest(req),
          content: background ? "" : sessionMessage ? modelContent : withReferenceStatus(modelContent, req, sessionReferences),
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
      if (background?.kind === "subagent") recordPromptReceipt(background, durableTurnId, result);
    } catch (e) {
      if (background && background.kind !== "subagent") {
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
    if (result.accepted && !modeOrigin && !background && preparedMode?.definition.id === "goal") {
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
  });

  handle(IPC.invoke.agentCompact, async (req: { sessionId: string }) => {
    rejectNativeAgentOperation(req.sessionId);
    if (!host || !sidecar) throw new Error("backend unavailable");
    // Hold the session operation across admission (busy check, settings,
    // session read, launch resolution) so a prompt submitted during setup
    // queues behind it instead of starting a turn the compaction would run
    // against mid-stream (issue #2289).
    const releaseSessionOperation = await acquireSessionOperation(req.sessionId);
    let releaseQueue: (() => void) | undefined;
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
      releaseQueue = getAgentHostBridge()?.queue.holdForCompaction(req.sessionId);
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
    } catch (error) {
      releaseQueue?.();
      throw error;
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
      compactingSessions.delete(req.sessionId);
      releaseQueue?.();
    }
  });

  handle(IPC.invoke.agentAbort, async (req: { sessionId: string; turnId?: string; scope?: "turn" | "all" }) => {
    const scope = req.scope === "all" ? "all" : "turn";
    if (scope === "all") {
      getAgentHostBridge()?.requests?.cancel(req.sessionId);
      subagentContinuations?.cancel(req.sessionId);
    }
    if (!sidecar && scope !== "all") throw new Error("sidecar unavailable");
    // Prompt admission holds this same session operation until the sidecar has
    // accepted the turn. Waiting here closes the startup window where the
    // renderer already shows Stop but activeTurns/runtime are not ready yet.
    // Without the wait, agent.abort can return successfully while finding no
    // runtime, and the prompt then starts after the user's first click.
    const releaseSessionOperation = await acquireSessionOperation(req.sessionId);
    try {
    const abortedTurnId = activeTurns.get(req.sessionId);
    if (scope !== "all" && req.turnId && abortedTurnId !== req.turnId) return { ok: false, aborted: false };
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
      agentExtensions.cancelPrompts(req.sessionId);
      cancelSessionTools(req.sessionId, "Session turn was aborted");
      expertServices?.instances.cancelInFlight(req.sessionId);
      await expertServices?.confirmations.cancelForSession(req.sessionId).catch(() => undefined);
      if (sidecar) {
        try {
          result = await sidecar.call("agent.abort", {
            ...req,
            scope,
            ...(abortedTurnId ? { turnId: abortedTurnId } : {}),
          });
        } catch (error) {
          if (scope !== "all") throw error;
          abortError = error;
        }
      }
      if (scope === "all") {
        getAgentHostBridge()?.requests?.cancel(req.sessionId);
        if (!host) throw new Error("Background task host unavailable");
        const stopped = await host.call<{ ok?: boolean }>("backgroundTasks.stopSession", { sessionId: req.sessionId, suppressDelivery: true });
        if (stopped?.ok === false) throw new Error("Background task stop rejected");
      }
      if (abortError) throw abortError;
    } finally {
      if (abortedTurnId) {
        await finishTurn(req.sessionId, "aborted", "TURN_ABORTED", {
          turnId: abortedTurnId,
        });
      }
      if (scope === "all") {
        subagentContinuations?.cancel(req.sessionId);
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
    return scope === "turn" && getAgentHostBridge()?.requests?.waiting(req.sessionId)
      ? { ...(typeof result === "object" ? result : {}), requestPending: true } : result;
    } finally {
      releaseSessionOperation?.();
    }
  });

  handle(IPC.invoke.subagentsList, async (req: { sessionId?: string } | string) => {
    const sessionId = typeof req === "string" ? req : String(req?.sessionId ?? "").trim();
    if (!sessionId) throw new Error("sessionId required");
    if (!sessionId.startsWith("native-pi:") && subagentContinuations) return subagentContinuations.list(sessionId, sidecar);
    if (sessionId.startsWith("native-pi:") || !sidecar) return { subagents: [], pendingDeliveryCount: 0 };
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
    const result = await sidecar.call<{ status?: { isRunning?: boolean; currentTurnId?: string } }>("agent.getStatus", { sessionId });
    if (result?.status && !result.status.isRunning && activeTurns.has(sessionId)) {
      return {
        ...result,
        status: { ...result.status, isRunning: true, currentTurnId: result.status.currentTurnId ?? activeTurns.get(sessionId) },
      };
    }
    return result;
  });

  // The Host-owned turn queue (D375 / D386). The renderer mirrors it; the
  // headless module admits, orders, and drains it.
  handle(IPC.invoke.agentQueuePush, async (req: AgentQueuePushRequest) => {
    rejectNativeAgentOperation(req.sessionId);
    if (!agentHostBridge) throw new Error("agent host unavailable");
    const sessionMessageId = sessionMessageIdForPrompt(req);
    if (goalStartRequested(req)) return queueGoal(req);
    return agentHostBridge.queue.push(sessionMessageId ? { ...req, sessionMessageId } : req);
  });
  handle(IPC.invoke.agentQueueList, async (req: { sessionId: string; attach?: boolean }) => {
    rejectNativeAgentOperation(req.sessionId);
    if (!agentHostBridge) throw new Error("agent host unavailable");
    if (req.attach) {
      try {
        await agentHostBridge.attach(req.sessionId);
      } catch (error) {
        if (!(error instanceof Error && "errorCode" in error && error.errorCode === "AGENT_UNAVAILABLE")) {
          throw error;
        }
        logger.app("runtime", "warn", "local turn queue attach paused", {
          data: { sessionId: req.sessionId, error: String(error) },
        });
      }
    }
    return { entries: agentHostBridge.queue.list(req.sessionId) };
  });
  handle(IPC.invoke.agentQueueRemove, async (req: { turnId: string }) => {
    if (!agentHostBridge) throw new Error("agent host unavailable");
    await agentHostBridge.queue.remove(req.turnId);
    return { ok: true };
  });
  handle(IPC.invoke.agentQueuePrioritize, async (req: { turnId: string }) => {
    if (!agentHostBridge) throw new Error("agent host unavailable");
    await agentHostBridge.queue.prioritize(req.turnId);
    return { ok: true };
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
    }
    const version =
      typeof resolution?.version === "number" &&
      Number.isSafeInteger(resolution.version) &&
      resolution.version > 0
        ? resolution.version
        : undefined;
    const ackSha =
      resolution?.action === "approve" &&
      typeof resolution.acknowledgeModifiedSha256 === "string" &&
      resolution.acknowledgeModifiedSha256.trim()
        ? resolution.acknowledgeModifiedSha256.trim()
        : undefined;
    const result = await host.call<PlanResolutionResult>("plans.resolve", {
      proposalId, sessionId, turnId, toolCallId, action,
      ...(version !== undefined ? { version } : {}),
      ...(targetPermissionMode ? { targetPermissionMode } : {}),
      ...(ackSha ? { acknowledgeModifiedSha256: ackSha } : {}),
    });
    if (result.ok === false) return result;
    agentHostBridge?.settleApproval(proposalId, {
      decision: action,
      ...(targetPermissionMode ? { permissionMode: targetPermissionMode } : {}),
    });
    if (action === "approve") {
      const execution = executionFromResponse(result);
      if (execution) void dispatchApprovedPlan(execution);
      else void dispatchExecutionForProposal(proposalId);
    }
    return result;
  });

}
