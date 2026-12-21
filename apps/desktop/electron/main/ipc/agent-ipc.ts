import { backgroundContinuationOrigin, backgroundCompletionMessage } from "../runtime/background-continuations";
import { expandMcpInvocation } from "../composer-mcp";
import { IPC, ErrorCodes, compactionRecordId, composeMentionPrompt, findSkillMentions, isGlobalPermissionMode, isRpcTimeoutError, type AgentEventEnvelope, type AgentPromptRequest, type AgentSteerRequest, type UiMessage, type AgentQueuePushRequest, type AgentStopRequest, type AgentStopSubagentsRequest, type AskToolResolution, type GlobalPermissionMode, type MessageUsage, type PendingInteractiveRequests, type PlanExecutionFinishStatus, type PlanResolutionResult, type PlanResolveRequest, type VoiceOrigin } from "@pi-desktop/shared";
import type { FinishTurn } from "../runtime/plans";
import type { PromptAdmission, SidecarRecovery } from "../runtime/sidecar";
import { modeContinuationOrigin, type ModeRunCoordinator, type PreparedModeTurn } from "../runtime/mode-runs";
import { goalPromptMode, goalStartRequested } from "../runtime/goal-start";
import { expandSlashInvocation, visionFromModelConfig, type ComposerTemplate } from "@pi-desktop/agent-runtime";
import {
  appendPromptFallbackPaths,
  durableUserMessageId,
  preparePromptAttachments,
  preparePromptFileLineAttachments,
  runtimePromptAttachments,
  type PreparedPromptAttachment,
} from "../prompt-attachments";
import { resolveSessionReferences } from "../session-references";
import { resolvePromptAgentMentions } from "../agent-mentions";
import { executionFromResponse, resolveSessionMessageInput } from "@pi-desktop/host-runtime";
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

const abortSettledByCrash = { ok: true, aborted: true, settledByCrash: true } as const;

export type AgentIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  getSidecar: () => AgentSidecar | null;
  sidecarRecovery: SidecarRecovery;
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
  modeRuns: Pick<ModeRunCoordinator, "definitionForPrompt" | "canContinue" | "prepareTurn" | "abandonTurn" | "replaceGoal" | "resetGoalInput">;
};

function rejectNativeAgentOperation(sessionId: string): void {
  if (sessionId.startsWith("native-pi:")) {
    throw Object.assign(new Error("Operation is unsupported for native Pi sessions"), { errorCode: "NATIVE_PI_UNSUPPORTED" });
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
  sidecarRecovery,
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
}: AgentIpcDependencies): void {
  // Sessions with a manual compaction request in flight. The session
  // operation is released before the sidecar call so Stop stays live; this
  // mark is what keeps a queued prompt from starting against a compacting
  // runtime (issue #2289).
  const compactingSessions = new Set<string>();
  const promptAdmissions = sidecarRecovery?.promptAdmissions ?? new Map<string, Set<PromptAdmission>>();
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
    const voiceOrigin = parseVoiceOrigin(req.voiceOrigin);
    // A steering input belongs to the turn it names: it is refused once that
    // turn was cancelled, has started finalizing, or no longer owns the session.
    if (!isTurnDispatchable(req.sessionId, req.expectedTurnId)) {
      throw Object.assign(new Error("The target turn has ended"), {
        errorCode: ErrorCodes.TURN_NOT_FOUND,
      });
    }
    const context = await sidecar.call<{ projectPath?: string; remoteWorkspace?: unknown; supportsVision: boolean }>(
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
      id: req.sessionId, messageLimit: 1,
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
    return sidecar.call<{ accepted: boolean; turnId: string }>("agent.steer", {
      sessionId: req.sessionId, expectedTurnId: req.expectedTurnId, message,
      content: appendPromptFallbackPaths(steerContent, prepared),
      ...(mcpExpansion ? { mcpServerIds: mcpExpansion.mcpServerIds, mcpToolNames: mcpExpansion.mcpToolNames } : {}),
      attachments: runtimePromptAttachments(prepared),
    });
  });

  async function queueGoal(request: AgentQueuePushRequest) {
    if (!agentHostBridge) throw new Error("agent host unavailable");
    await modeRuns.definitionForPrompt("goal");
    return agentHostBridge.queue.push(request, async () => {
      await modeRuns.replaceGoal(request.sessionId);
      await modeRuns.resetGoalInput(request.sessionId);
    });
  }

  function requirePromptSidecar(): AgentSidecar {
    const current = getSidecar();
    if (!current) throw new Error("sidecar unavailable");
    return current;
  }

  handle(IPC.invoke.agentPrompt, async (req: AgentPromptRequest) => {
    // Set only on an in-process request built by the Agent Host bridge for a
    // Host-started mode run turn; a renderer or plugin request never has it.
    const modeOrigin = modeContinuationOrigin(req);
    const background = backgroundContinuationOrigin(req);
    const startGoal = goalStartRequested(req);
    const voiceOrigin = parseVoiceOrigin(req.voiceOrigin);
    if (req.revisionOfProposalId !== undefined && (typeof req.revisionOfProposalId !== "string" || !req.revisionOfProposalId.trim() || startGoal ||
        req.sessionMessageId || req.truncateFromMessageId || req.truncateBefore !== undefined)) {
      throw Object.assign(new Error("Invalid Plan revision prompt"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    }
    if (req.sessionId.startsWith("native-pi:")) {
      if (startGoal || req.revisionOfProposalId) rejectNativeAgentOperation(req.sessionId);
      // Desktop-managed MCP servers are not installed in native Pi sessions.
      if (/^\/mcp:\S/.test(req.content)) expandMcpInvocation(req.content, []);
      if (voiceOrigin) {
        throw Object.assign(new Error("Live Voice work is unsupported for native Pi sessions"), {
          errorCode: "NATIVE_PI_UNSUPPORTED",
        });
      }
      if (req.sessionMessageId || req.truncateFromMessageId || req.truncateBefore !== undefined || req.attachments?.length) {
        throw Object.assign(new Error("Native Pi continuation currently supports text prompts only"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      setNotificationViewingSessionId(req.sessionId);
      if (!getSidecar()) await sidecarRecovery.waitForRestart();
      const nativeSidecar = requirePromptSidecar();
      try {
        return await nativeSidecar.call("agent.prompt", {
          sessionId: req.sessionId,
          content: req.content,
          userMessageId: req.messageId,
        });
      } catch (error) {
        if (getSidecar() === nativeSidecar) throw error;
        const crash = sidecarRecovery.crashedTurn(nativeSidecar, req.sessionId);
        if (!crash) throw error;
        return { accepted: true, turnId: crash.turnId };
      }
    }
    const host = getHost();
    if (!host) throw new Error("host unavailable");
    if (background && background.host !== host) throw new Error("Background continuation belongs to an expired Host");
    if (startGoal && activeTurns.has(req.sessionId)) {
      const entry = await queueGoal({ ...req, userMessageId: req.messageId });
      return { accepted: true, turnId: entry.id };
    }
    const admissions = promptAdmissions.get(req.sessionId) ?? new Set<PromptAdmission>();
    const admission: PromptAdmission = {};
    admissions.add(admission);
    promptAdmissions.set(req.sessionId, admissions);
    let releaseSessionOperation: (() => void) | undefined;
    try {
    releaseSessionOperation = await acquireSessionOperation(req.sessionId);
    if (!getSidecar()) {
      await sidecarRecovery.waitForRestart();
      requirePromptSidecar();
    }
    // The mark is added while the compaction still holds the operation and
    // cleared only when the sidecar call settles, so a prompt that acquires
    // the operation after a compaction started always sees it here — checking
    // before the acquire would race the compaction's own setup window.
    if (compactingSessions.has(req.sessionId)) {
      throw Object.assign(new Error("Session is compacting"), {
        errorCode: ErrorCodes.AGENT_BUSY,
      });
    }
    const sessionMessage = await resolveSessionMessageInput(host, req);
    // Install the renderer's prompt-time snapshot before any asynchronous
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
    if (modeOrigin && !(await modeRuns.canContinue(req.sessionId))) {
      // The run was paused, stopped or claimed meanwhile: open no durable turn.
      throw Object.assign(new Error("mode run cannot continue"), { errorCode: "MODE_CONTINUATION_SKIPPED" });
    }
    const settings = await host.call<any>("settings.get");
    const sessionResult = await host.call<{ session?: any }>("session.get", {
      id: req.sessionId,
      messageLimit: 1,
    });
    let session = sessionResult.session;
    if (!session) {
      throw Object.assign(new Error("Session not found"), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    if (req.revisionOfProposalId && session.mode !== "plan") {
      throw Object.assign(new Error("Session is no longer in Plan mode"), { errorCode: ErrorCodes.CONFLICT });
    }
    if (background && (session.mode !== "agent" || settings.backgroundJobContinuationEnabled !== true || session.remoteWorkspace)) {
      throw Object.assign(new Error("Background continuation is no longer allowed"), { errorCode: ErrorCodes.PERMISSION_DENIED });
    }
    const localProjectPath = !session.remoteWorkspace && typeof session.projectPath === "string"
      ? session.projectPath.trim() || undefined
      : undefined;
    // Validate explicit MCP selection before a turn or history replacement.
    // Use the session's project, never the currently focused renderer project.
    const expandCommands = !sessionMessage && !req.revisionOfProposalId;
    const mcpExpansion = expandCommands && /^\/mcp:\S/.test(req.content)
      ? expandMcpInvocation(
          req.content,
          await composerCommandService.buildComposerCommands(
            localProjectPath ?? null,
            { remote: Boolean(session.remoteWorkspace) },
          ),
          Boolean(req.attachments?.length),
        )
      : null;

    const attachments = req.attachments ?? [];
    let fileLines = preparePromptFileLineAttachments(localProjectPath, attachments);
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
    if (truncateFromMessageId || truncateBefore !== undefined) {
      const pendingCrash = sidecarRecovery?.pendingCrash?.(req.sessionId);
      if (pendingCrash) await pendingCrash;
      cancelSessionTools(req.sessionId, "Session turn was replaced");
      // Host-owned cut: the kept prefix never crosses the JSON-RPC pipe
      // (issue #211). Abort any leftover running turn first so beginTurn
      // cannot see AGENT_BUSY after a timed-out retry.
      //
      // Capture the target turn and lock the abort reason before the cancel
      // request, as the plain abort path does: a terminal event arriving while
      // the request is in flight must not restate this abort as a completion.
      const regenerateTurnId = activeTurns.get(req.sessionId);
      lockAbortReason(req.sessionId, regenerateTurnId);
      const regenerateSidecar = getSidecar();
      if (regenerateSidecar) {
        await regenerateSidecar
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
        if (fileLines.size) fileLines = preparePromptFileLineAttachments(localProjectPath, attachments);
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
          (req as any).__revisionMeta = {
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
      if (regenerateSidecar) {
        regenerateSidecar.clearProjectInstructionRoot(req.sessionId);
        regenerateSidecar.clearVendorAuthBindings(req.sessionId);
        await regenerateSidecar
          .call("agent.disposeSession", { sessionId: req.sessionId })
          .catch(() => undefined);
      }
      const refreshed = await host.call<{ session?: any }>("session.get", {
        id: req.sessionId,
        messageLimit: 1,
      });
      session = refreshed.session ?? session;
    }

    const launch = await resolveAgentRuntimeLaunch(
      req.sessionId,
      session,
      settings,
    );
    // Open a durable turn row, then persist the user message under it.
    if (!getSidecar()) await sidecarRecovery.waitForRestart();
    const pendingCrash = sidecarRecovery?.pendingCrash?.(req.sessionId);
    if (pendingCrash) await pendingCrash;
    requirePromptSidecar();
    const turn = await host.call<{ turnId?: string }>("session.beginTurn", {
      sessionId: req.sessionId,
      ...(req.revisionOfProposalId ? { revisionOfProposalId: req.revisionOfProposalId } : {}),
      providerId: launch.providerId,
      modelId: launch.modelId,
      ...(launch.projectPath ? { expectedProjectPath: launch.projectPath } : {}),
      ...(sessionMessage ? { sessionMessageId: sessionMessage.origin.messageId } : {}),
    });
    const durableTurnId = String(turn?.turnId ?? "").trim();
    if (!durableTurnId) {
      throw new Error("session.beginTurn returned no turn");
    }
    admission.turnId = durableTurnId;
    activeTurns.set(req.sessionId, durableTurnId);
    if (admission.stopRequested) lockAbortReason(req.sessionId, durableTurnId);
    recordTurnStart(req.sessionId, durableTurnId);
    activeTurnUsages.delete(req.sessionId);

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
        content: req.content,
        origin: modeOrigin ?? "user",
        startGoal: req.startGoal,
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
    let promptContent = mcpExpansion?.expanded ?? sessionMessage?.content ?? req.content;
    let slashCommand: string | undefined = mcpExpansion?.command;
    let skillMentions: UiMessage["skillMentions"];
    let agentMentions: UiMessage["agentMentions"];
    const hasSlashToken = /(^|\s)\/\S/.test(req.content);
    if (expandCommands && !mcpExpansion && (hasSlashToken || req.content.includes("@"))) {
      try {
        const foundAgents = await resolvePromptAgentMentions({
          content: req.content,
          mode: launch.sidecarParams?.mode,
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
            { remote: Boolean(session.remoteWorkspace) },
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
      preparedAttachments = await preparePromptAttachments(
        dataDir,
        req.sessionId,
        !session.remoteWorkspace && typeof session.projectPath === "string" && session.projectPath.trim()
          ? session.projectPath.trim()
          : undefined,
        attachments,
        supportsVision,
        // The text the durable message will hold: an image chip the Composer
        // left inline keeps its place in the prompt and in the transcript.
        promptContent,
        fileLines,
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
    const sessionReferences = await resolveSessionReferences({
      host,
      logger,
      sessionId: req.sessionId,
      projectPath:
        typeof session.projectPath === "string" && session.projectPath.trim()
          ? session.projectPath.trim()
          : undefined,
      content: req.content,
    });
    const modelContent = appendPromptFallbackPaths(
      promptContent,
      preparedAttachments,
    );

    // Persist user message
    const revisionMeta = (req as any).__revisionMeta as
      | {
          rootUserId?: string;
          revisionCount?: number;
          activeRevision?: number;
        }
      | undefined;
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
    // sessionMessage was resolved from the Host ledger above; keep this
    // provenance Main-owned and tied to the durable turn, never the prompt text.
    if (isTrustedCompletionNotice) completionNoticeTurns.add(durableTurnId);
    try {
      if (!getSidecar()) await sidecarRecovery.waitForRestart();
      const promptSidecar = requirePromptSidecar();
      let completion: UiMessage | undefined;
      if (background) {
        const assertDispatchable = () => {
          if (getHost() !== host || getSidecar() !== promptSidecar || launch.sidecarParams.remoteWorkspace ||
              !isTurnDispatchable(req.sessionId, durableTurnId)) {
            throw new Error("Background continuation admission expired");
          }
        };
        assertDispatchable();
        const snapshot = await host.call("backgroundContinuations.claim", { sessionId: req.sessionId, id: background.id, turnId: durableTurnId });
        completion = backgroundCompletionMessage(background.id, durableTurnId, snapshot);
        await host.call("session.appendMessage", { sessionId: req.sessionId, message: completion, turnId: durableTurnId });
        emitAgentEvent({ sessionId: req.sessionId, turnId: durableTurnId, ts: Date.now(), event: { type: "message_end", message: completion } });
        assertDispatchable();
      }
      promptSidecar.setProjectInstructionRoot(req.sessionId, launch.workspaceRoot ?? launch.projectPath);
      // From this point the transport owns this turn, even if its reply is lost.
      admission.sidecar = promptSidecar;
      result = await promptSidecar.call<{ accepted: boolean; turnId: string }>(
        "agent.prompt",
        {
          ...launch.sidecarParams,
          mode: promptMode,
          ...(modeDefinition ? { modeDefinition } : {}),
          ...(preparedMode?.modeTurn
            ? { mode: preparedMode.definition.id, modeDefinition: preparedMode.definition, modeTurn: preparedMode.modeTurn }
            : {}),
          // The host-created durable turn is the approval identity used by
          // Rust. The runtime must not replace it with a provider-local UUID.
          turnId: durableTurnId,
          content: background ? "" : modelContent,
          ...(completion ? { backgroundCompletion: completion } : {}),
          ...(mcpExpansion ? { mcpServerIds: mcpExpansion.mcpServerIds, mcpToolNames: mcpExpansion.mcpToolNames } : {}),
          ...(sessionMessage ? { sessionMessage: sessionMessage.origin } : {}),
          attachments: [
            ...runtimePromptAttachments(preparedAttachments),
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
          // Per-turn permission ceiling override (R1 leftover; spec §7.3). The
          // sidecar records it on the turn context; enforcement of a NARROWER
          // ceiling still routes through the session's stored mode until
          // host-core `session.beginTurn` accepts the scoped param.
          ...(req.permissionMode ? { permissionMode: req.permissionMode } : {}),
        },
      );
    } catch (e) {
      if (background) await host.call("backgroundContinuations.fail", { sessionId: req.sessionId, id: background.id }).catch((error: unknown) => logger.app("session", "warn", "Background continuation failure could not be recorded", { data: String(error) }));
      if (admission.sidecar && getSidecar() !== admission.sidecar) {
        const crash = sidecarRecovery.crashedTurn(admission.sidecar, req.sessionId, durableTurnId);
        if (crash) {
          // The user row is already durable, and recovery owns the terminal
          // event. Rejecting here would restore the draft and show a second error.
          await crash.settled;
          return { accepted: true, turnId: durableTurnId };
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
      admissions.delete(admission);
      if (!admissions.size) promptAdmissions.delete(req.sessionId);
      releaseSessionOperation?.();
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
        id: req.sessionId,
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
          id: req.sessionId,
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

  handle(IPC.invoke.agentAbort, async (req: { sessionId: string; turnId?: string }) => {
    const originalSidecar = getSidecar();
    if (req.sessionId.startsWith("native-pi:")) {
      if (!originalSidecar) throw new Error("sidecar unavailable");
      const turnId = sidecarRecovery.lockNativeStop(originalSidecar, req.sessionId, req.turnId);
      try {
        return await originalSidecar.call("agent.abort", { ...req, ...(turnId ? { turnId } : {}) });
      } catch (error) {
        if (!turnId || !sidecarRecovery.crashedTurn(originalSidecar, req.sessionId, turnId)) throw error;
        return abortSettledByCrash;
      }
    }
    const admissions = promptAdmissions.get(req.sessionId);
    const firstAdmission = admissions?.values().next().value;
    const activeAtStop = activeTurns.get(req.sessionId);
    // The renderer can show a successor's Stop while the previous turn still
    // owns its durable teardown. A caller naming a turn keeps that identity.
    const preparingSuccessor = firstAdmission && activeAtStop &&
      firstAdmission.turnId !== activeAtStop && !isTurnDispatchable(req.sessionId, activeAtStop);
    const targetAtStop = req.turnId ?? (preparingSuccessor ? undefined : activeAtStop);
    const pendingAtStop = targetAtStop
      ? [...(admissions ?? [])].find((admission) => admission.turnId === targetAtStop)
      : firstAdmission;
    // Stop belongs to the prompt being admitted, even before it has a turn ID.
    if (pendingAtStop) pendingAtStop.stopRequested = true;
    if (targetAtStop) lockAbortReason(req.sessionId, targetAtStop);
    // Prompt admission holds this same session operation until the sidecar has
    // accepted the turn. Waiting here closes the startup window where the
    // renderer already shows Stop but activeTurns/runtime are not ready yet.
    // Without the wait, agent.abort can return successfully while finding no
    // runtime, and the prompt then starts after the user's first click.
    const releaseSessionOperation = await acquireSessionOperation(req.sessionId);
    try {
    const stopTarget = targetAtStop ?? pendingAtStop?.turnId;
    const stopTransport = pendingAtStop?.sidecar ?? originalSidecar;
    if (stopTransport && stopTarget && getSidecar() !== stopTransport) {
      const crash = sidecarRecovery.crashedTurn(stopTransport, req.sessionId, stopTarget);
      if (crash) {
        await crash.settled;
        return abortSettledByCrash;
      }
    }
    const abortedTurnId = activeTurns.get(req.sessionId);
    if ((pendingAtStop || stopTarget) && (!stopTarget || abortedTurnId !== stopTarget)) {
      return { ok: false, aborted: false };
    }
    const abortSidecar = getSidecar();
    if (!abortSidecar) throw new Error("sidecar unavailable");
    logger.app("session", "info", "prompt aborted", { sessionId: req.sessionId });
    agentHostBridge?.markAborting(req.sessionId);
    if (!targetAtStop && !pendingAtStop) lockAbortReason(req.sessionId, abortedTurnId);
    const executionId =
      approvedExecutionIdsBySession.get(req.sessionId) ??
      [...claimedExecutionSessions].find(
        ([, sessionId]) => sessionId === req.sessionId,
      )?.[0];
    let result: unknown;
    try {
      // An open extension prompt resolves with its abort value (spec 16 §9).
      agentExtensions.cancelPrompts(req.sessionId);
      cancelSessionTools(req.sessionId, "Session turn was aborted");
      result = await abortSidecar.call("agent.abort", {
        ...req,
        ...(abortedTurnId ? { turnId: abortedTurnId } : {}),
      });
    } catch (error) {
      if (!abortedTurnId || getSidecar() === abortSidecar) throw error;
      const crash = sidecarRecovery.crashedTurn(abortSidecar, req.sessionId, abortedTurnId);
      if (!crash) throw error;
      await crash.settled;
      result = abortSettledByCrash;
    } finally {
      // A turn that already stopped owning the session is refused inside the
      // finalizer, so the identity captured above is the only one used here.
      if (abortedTurnId) {
        await finishTurn(req.sessionId, "aborted", "TURN_ABORTED", {
          turnId: abortedTurnId,
        });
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
    return goalStartRequested(req) ? queueGoal(req) : agentHostBridge.queue.push(req);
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
