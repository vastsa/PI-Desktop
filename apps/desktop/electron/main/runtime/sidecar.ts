import { ErrorCodes, IPC, type AgentEventEnvelope, type ComputerGrantView, type UiMessage } from "@pi-desktop/shared";
import {
  findSubagentProviderSource,
  modelConfigWithBinding,
  loadInstructionChain,
  subagentProviderLookupError,
  classifySidecarCrash,
  sidecarCrashErrorCode,
} from "@pi-desktop/agent-runtime";
import {
  assertBuiltinSkillEnabled,
  loadBuiltinSkillBody,
} from "../builtin-skills";
import { createImageGenerationTool } from "../services/image-generation-service";
import { createComputerUseTool } from "../computer-use/service";
import { resolveComputerUseProvider } from "../computer-use/provider";
import type { ComputerCursorOverlay } from "../computer-use/cursor-overlay";
import { registerPluginDevTools } from "../plugin-dev-tools";
import { resolveLocalFile } from "../browser-view";
import { catalogModelConfigFor } from "../models-dev-catalog";
import { AgentSidecar } from "../agent-sidecar";
import { relaxedNetworkPolicyEnabled } from "../endpoint-policy";
import { OAUTH_AUTH_KIND, type VendorOAuth } from "../oauth";
import type { AgentExtensionBridge } from "../agent-extensions";
import type { BrowserHost } from "../browser-host";
import { summarizeToolResult, type Logger } from "../logger";
import type { ModelsDevCatalog } from "../models-dev-catalog";
import type { PluginRuntime } from "../plugin-runtime";
import type { RuntimeState } from "./context";
import type { FinishTurn } from "./plans";
import { sidecarInterruptionError } from "./session-coordination";
import { formatSkillToolContent, type LoadedSkillDocument } from "../skill-document";
import { currentSystemProxyRelayUrl } from "../network-proxy";

export type SidecarRuntimeDependencies = {
  runtimeState: RuntimeState;
  observeBackgroundResult?: (event: AgentEventEnvelope) => void;
  steeringReplies: Set<string>;
  logger: Logger;
  sendToRenderer: (channel: string, payload: unknown) => void;
  persistAgentEvent: (envelope: AgentEventEnvelope) => UiMessage | undefined;
  activeTurns: Map<string, string>;
  readPluginModelContext?: (params: Record<string, unknown>) => Promise<unknown>;
  approvedExecutionIdsBySession: Map<string, string>;
  claimedExecutionSessions: Map<string, string>;
  finishTurn: FinishTurn;
  finishApprovedExecution: (...args: any[]) => Promise<void>;
  superviseRestart: (kind: "host" | "sidecar") => Promise<void>;
  /**
   * Terminal identity, shared with the persistence pass. A terminal event for a
   * turn that no longer owns its session must not clear the current turn's state
   * in Agent Host or the renderer.
   */
  isStaleTerminalEvent: (envelope: AgentEventEnvelope) => boolean;
  isQuitting: () => boolean;
  dataDir: string;
  agentExtensions: AgentExtensionBridge;
  cancelSessionTools: (sessionId: string, reason?: string) => void;
  vendorOAuth: VendorOAuth;
  listRuntimeProviders: (includeDisabled?: boolean) => Promise<any[]>;
  modelsDevCatalog: ModelsDevCatalog;
  effectiveSubagentModelConfig: (...args: any[]) => any;
  browserHost: BrowserHost;
  plugins: PluginRuntime;
  sessionProjects: Map<string, string | null>;
  loadUserSkillBody: (
    id: string,
    projectPath: string | null,
  ) => Promise<LoadedSkillDocument | null>;
  activeUserSkills: (projectPath: string | undefined) => Promise<any[]>;
  disabledBuiltinSkills: () => Promise<string[]>;
  pluginActiveInProject: (pluginId: string, projectPath: string | null | undefined) => boolean;
  currentNetworkProxy: () => any;
  /** The agent's drawn cursor. Visualization only (ADR 0342 §10). */
  computerCursorOverlay: Pick<ComputerCursorOverlay, "apply">;
  /** Push the live computer-use grant to the renderer's indicator. */
  publishComputerGrant: (grant: ComputerGrantView | null) => void;
};

type CrashedTurn = { turnId: string; settled: Promise<void> };

/** A prompt can have a durable turn before any sidecar receives it. */
export type PromptAdmission = { turnId?: string; sidecar?: AgentSidecar; stopRequested?: boolean };

export type SidecarRecovery = {
  waitForRestart: () => Promise<void> | null;
  crashedTurn: (sidecar: AgentSidecar, sessionId: string, turnId?: string) => CrashedTurn | undefined;
  pendingCrash: (sessionId: string) => Promise<void> | undefined;
  promptAdmissions: Map<string, Set<PromptAdmission>>;
  lockNativeStop: (sidecar: AgentSidecar, sessionId: string, expectedTurnId?: string) => string | undefined;
};

export function createSidecarRuntime({
  runtimeState,
  observeBackgroundResult,
  steeringReplies,
  logger,
  sendToRenderer,
  persistAgentEvent,
  activeTurns,
  readPluginModelContext,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  finishTurn,
  isStaleTerminalEvent,
  finishApprovedExecution,
  superviseRestart,
  isQuitting,
  dataDir,
  agentExtensions,
  cancelSessionTools,
  vendorOAuth,
  listRuntimeProviders,
  modelsDevCatalog,
  effectiveSubagentModelConfig,
  browserHost,
  plugins,
  sessionProjects,
  loadUserSkillBody,
  activeUserSkills,
  disabledBuiltinSkills,
  pluginActiveInProject,
  currentNetworkProxy,
  computerCursorOverlay,
  publishComputerGrant,
}: SidecarRuntimeDependencies): {
  emitAgentEvent: (envelope: AgentEventEnvelope) => void;
  wireSidecar: (sidecar: AgentSidecar) => void;
  startSidecar: () => Promise<void>;
  deferQueueUntilSidecarReady: (sessionId: string) => boolean;
  recovery: SidecarRecovery;
} {
  const waitingQueues = new Set<string>();
  const crashSettlements = new WeakMap<AgentSidecar, Map<string, CrashedTurn>>();
  const pendingCrashes = new Map<string, Promise<void>>();
  const promptAdmissions = new Map<string, Set<PromptAdmission>>();
  const nativeTurns = new Map<string, { turnId: string; stopRequested?: true }>();
  let restart: Promise<void> | null = null;
  const recovery: SidecarRecovery = {
    waitForRestart: () => restart,
    crashedTurn(sidecar, sessionId, turnId) {
      const crash = crashSettlements.get(sidecar)?.get(sessionId);
      return !turnId || crash?.turnId === turnId ? crash : undefined;
    },
    pendingCrash: (sessionId) => pendingCrashes.get(sessionId),
    promptAdmissions,
    lockNativeStop(sidecar, sessionId, expectedTurnId) {
      if (runtimeState.sidecar !== sidecar) return;
      const turn = nativeTurns.get(sessionId);
      if (!turn || (expectedTurnId && turn.turnId !== expectedTurnId)) return;
      turn.stopRequested = true;
      return turn.turnId;
    },
  };
  const deferQueueUntilSidecarReady = (sessionId: string): boolean => {
    if (runtimeState.sidecar) return false;
    waitingQueues.add(sessionId);
    return true;
  };
  const emitAgentEvent = (envelope: AgentEventEnvelope) => {
    // A terminal event for a turn that no longer owns its session must not clear
    // the current turn's state in Agent Host or the renderer. Persistence is a
    // separate call, so dropping it here still archives it as history.
    if (isStaleTerminalEvent(envelope)) return;
    runtimeState.agentHostBridge?.ingest(envelope);
    sendToRenderer(IPC.event.agentMessage, envelope);
  };
  const activeToolCalls = new Map<
    string,
    {
      sessionId: string;
      toolCallId: string;
      toolName: string;
      startedAt: number;
      turnId?: string;
      parentToolCallId?: string;
      nestedParentToolCallId?: string;
      agentName?: string;
    }
  >();
  const toolKey = (sessionId: string, toolCallId: string) => `${sessionId}:${toolCallId}`;
  const settleCrashedSession = async (
    sessionId: string,
    crashedTurnId: string,
    // Classified by the caller from the dead sidecar's stderr tail: the
    // durable turn row names the real failure instead of an unrelated
    // plan-approval code (issue #1077).
    errorCode: string,
    hostToolCancellation: Promise<void>,
  ): Promise<void> => {
    const executionId = approvedExecutionIdsBySession.get(sessionId);
    agentExtensions.cancelPrompts(sessionId);
    cancelSessionTools(sessionId, "Agent sidecar exited unexpectedly");
    await finishTurn(sessionId, "aborted", undefined, {
      turnId: crashedTurnId,
      sidecarCrashCode: errorCode,
      hostToolCancellation,
    });
    if (executionId) {
      await finishApprovedExecution(
        executionId,
        "interrupted",
        "PLAN_EXECUTION_INTERRUPTED",
      );
    }
  };
  const wireSidecar = (s: AgentSidecar) => {

  s.onNotification((method, params) => {
    if (method === "native.agent.event") {
      // Native AgentSession already persisted the event to its canonical Pi
      // JSONL. It owns neither the Desktop outbox nor Host queue/turn state.
      if (runtimeState.sidecar !== s) return;
      const envelope = params as AgentEventEnvelope;
      const { sessionId, turnId, event } = envelope;
      if (turnId) {
        if (event.type === "agent_start" || event.type === "turn_start") {
          if (nativeTurns.get(sessionId)?.turnId !== turnId) nativeTurns.set(sessionId, { turnId });
        } else if (event.type === "agent_end" || event.type === "error") {
          if (nativeTurns.get(sessionId)?.turnId === turnId) nativeTurns.delete(sessionId);
        }
      }
      sendToRenderer(IPC.event.agentMessage, envelope);
      return;
    }
    if (method === "agent.event") {
      if (runtimeState.sidecar !== s) return;
      const envelope = params as AgentEventEnvelope;
      observeBackgroundResult?.(envelope);
      const event = envelope.event;
      if (event.type === "tool_start") {
        activeToolCalls.set(toolKey(envelope.sessionId, event.toolCallId), {
          sessionId: envelope.sessionId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          startedAt: envelope.ts,
          turnId: envelope.turnId,
          parentToolCallId: envelope.parentToolCallId,
          nestedParentToolCallId: envelope.nestedParentToolCallId,
          agentName: envelope.agentName,
        });
      } else if (event.type === "tool_end") {
        const key = toolKey(envelope.sessionId, event.toolCallId);
        const started = activeToolCalls.get(key);
        activeToolCalls.delete(key);
        const result = summarizeToolResult(event.result);
        const resultCode =
          typeof result.errorCode === "string"
            ? result.errorCode
            : typeof result.code === "string"
              ? result.code
              : undefined;
        logger.app(
          "tool",
          event.isError ? "error" : "info",
          event.isError ? "tool execution failed" : "tool execution completed",
          {
            sessionId: envelope.sessionId,
            turnId: envelope.turnId ?? started?.turnId,
            toolCallId: event.toolCallId,
            parentToolCallId: started?.parentToolCallId,
            nestedParentToolCallId: started?.nestedParentToolCallId,
            agentName: started?.agentName,
            ...(resultCode ? { code: resultCode } : {}),
            data: {
              toolName: started?.toolName ?? "unknown",
              outcome: event.isError ? "error" : "success",
              durationMs: started
                ? Math.max(0, envelope.ts - started.startedAt)
                : undefined,
              result,
            },
          },
        );
      }
      emitAgentEvent(envelope);
      const persistedMessage = persistAgentEvent(envelope);
      if (persistedMessage) {
        // The renderer may have reloaded while a long-running tool was open.
        // Replay the completed row through the existing message_end contract so
        // it can append the row when the original tool_start is no longer in
        // the in-memory transcript.
        emitAgentEvent({
          ...envelope,
          event: { type: "message_end", message: persistedMessage },
        } satisfies AgentEventEnvelope);
      }
    }
    if (method === "agent.diagnostic") {
      const diagnostic = params as {
        kind?: unknown;
        sessionId?: unknown;
        turnId?: unknown;
        requestId?: unknown;
        data?: unknown;
      };
      if (
        (diagnostic.kind === "compaction_failure" || diagnostic.kind === "compaction_shape") &&
        typeof diagnostic.sessionId === "string" &&
        typeof diagnostic.requestId === "string" &&
        diagnostic.data && typeof diagnostic.data === "object"
      ) {
        const isFailure = diagnostic.kind === "compaction_failure";
        logger.app(
          "session",
          isFailure ? "warn" : "info",
          isFailure ? "context compaction failed" : "context compaction request shape",
          {
            sessionId: diagnostic.sessionId,
            ...(typeof diagnostic.turnId === "string" ? { turnId: diagnostic.turnId } : {}),
            requestId: diagnostic.requestId,
            event: isFailure ? "session.compaction.failed" : "session.compaction.request_shape",
            data: diagnostic.data,
          },
        );
      }
      return;
    }
    // permissions.request reaches the renderer once, via wireHost; the
    // sidecar no longer relays it (agent-sidecar.setHost filters it out).
  });
  s.onExit(({ code, signal, intentional, stderrTail }) => {
    if (runtimeState.sidecar !== s) return;
    logger.flushChild("agent");
    const interruptedToolCalls = [...activeToolCalls.values()];
    activeToolCalls.clear();
    const interruptedNativeTurns = [...nativeTurns];
    nativeTurns.clear();
    runtimeState.sidecar = null;
    steeringReplies.clear();
    if (intentional || isQuitting()) return;
    for (const tool of interruptedToolCalls) {
      logger.app("tool", "error", "tool execution interrupted", {
        sessionId: tool.sessionId,
        turnId: tool.turnId,
        toolCallId: tool.toolCallId,
        parentToolCallId: tool.parentToolCallId,
        nestedParentToolCallId: tool.nestedParentToolCallId,
        agentName: tool.agentName,
        data: {
          toolName: tool.toolName,
          outcome: "interrupted",
          durationMs: Math.max(0, Date.now() - tool.startedAt),
          reason: "agent_sidecar_exit",
          exitCode: code,
          signal,
        },
      });
    }
    // Classify the exit once, from the child's own stderr tail, and carry the
    // verdict into every settlement and log line below: a heap-exhaustion death
    // must not read as an unrelated plan-approval interruption (issue #1077).
    const crash = classifySidecarCrash(stderrTail);
    const crashErrorCode = sidecarCrashErrorCode(crash.kind);
    const settlements = new Map<string, CrashedTurn>();
    crashSettlements.set(s, settlements);
    const hostToolCancellation = s.waitForHostToolCancellation();
    // A sidecar crash closes live approval waiters before the replacement
    // sidecar starts. This prevents an old renderer response from waking a
    // dead runtime and records the durable turn as interrupted.
    for (const sessionId of [...activeTurns.keys()]) {
      // Snapshot the turn this cleanup belongs to before the awaits below: the
      // session can start a new turn while this one is still unwinding, and a
      // late cleanup must not settle or abort that newer turn.
      const crashedTurnId = activeTurns.get(sessionId);
      if (!crashedTurnId) continue;
      const admission = [...(promptAdmissions.get(sessionId) ?? [])]
        .find((pending) => pending.turnId === crashedTurnId);
      if (admission && admission.sidecar !== s) continue;
      const settled = settleCrashedSession(sessionId, crashedTurnId, crashErrorCode, hostToolCancellation);
      settlements.set(sessionId, { turnId: crashedTurnId, settled });
      pendingCrashes.set(sessionId, settled);
      const clearPending = () => {
        if (pendingCrashes.get(sessionId) === settled) pendingCrashes.delete(sessionId);
      };
      void settled.then(clearPending, (error: unknown) => {
        clearPending();
        // The crash handler cannot await this and the sidecar is already gone:
        // log the failure instead of leaving the rejection unhandled.
        logger.app("runtime", "warn", "crashed-turn settlement failed", {
          sessionId,
          data: String(error),
        });
      });
    }
    for (const [sessionId, { turnId, stopRequested }] of interruptedNativeTurns) {
      settlements.set(sessionId, { turnId, settled: Promise.resolve() });
      sendToRenderer(IPC.event.agentMessage, {
        sessionId,
        turnId,
        ts: Date.now(),
        event: { type: "error", error: sidecarInterruptionError(crashErrorCode, Boolean(stopRequested)) },
      } satisfies AgentEventEnvelope);
    }
    for (const [executionId] of claimedExecutionSessions) {
      void finishApprovedExecution(
        executionId,
        "interrupted",
        "PLAN_EXECUTION_INTERRUPTED",
      );
    }
    logger.app("runtime", "error", "agent sidecar exited unexpectedly", {
      data: {
        exitCode: code,
        signal,
        stderrTail,
        crashKind: crash.kind,
        ...(crash.marker ? { crashMarker: crash.marker } : {}),
      },
    });
    sendToRenderer(IPC.event.hostStatus, {
      ok: false,
      component: "sidecar",
      restarting: true,
    });
    const pending = superviseRestart("sidecar");
    restart = pending;
    const clearRestart = () => { if (restart === pending) restart = null; };
    void pending.then(clearRestart, (error: unknown) => {
      clearRestart();
      logger.app("runtime", "warn", "sidecar restart failed", { data: String(error) });
    });
  });
  };
  const startSidecar = async (): Promise<void> => {

  const s = new AgentSidecar((text) => logger.child("agent", text));
  wireSidecar(s);
  if (readPluginModelContext) {
    s.setPluginModelContextReader((params) => runtimeState.sidecar === s && !isQuitting()
      ? readPluginModelContext(params) : Promise.resolve([]));
  }
  // The directory a session's file tools work in: its isolated worktree
  // (ADR 0329), project, or host-owned scratch directory (ADR 0124).
  const sessionFileRoot = async (sessionId: string): Promise<string | null> => {
    const host = runtimeState.host;
    if (!host) return null;
    const res = await host.call<{
      session: { projectPath?: string; worktree?: unknown } | null;
    }>("session.get", { id: sessionId, messageLimit: 1 });
    if (res?.session?.worktree) {
      const location = await host.call<{ path?: string }>("worktree.location", { sessionId });
      return location.path?.trim() || null;
    }
    if (!res?.session) return null;
    const projectPath = res.session.projectPath?.trim();
    if (projectPath) return projectPath;
    const scratch = await host.call<{ path: string }>("session.getScratchPath", { sessionId });
    return scratch.path?.trim() || null;
  };
  s.setProjectInstructionResolver(async ({ sessionId, projectPath, path }) => {
    // The root is registered by Electron main from the host-owned session
    // record. The sidecar can provide a target path, never an arbitrary root.
    const instructions = projectPath?.startsWith("remote-project:")
      ? await loadInstructionChain(undefined) : await loadInstructionChain(projectPath, path);
    if (!projectPath || !runtimeState.host) return instructions;
    // An isolated session registers its worktree as the root (ADR 0329); the
    // group context stays keyed by the session's project, and the group's
    // other roots are not advertised inside the worktree.
    const project = sessionProjects.get(sessionId) ?? projectPath;
    const isolated = project !== projectPath;
    try {
      const result = await runtimeState.host.call<{
        context?: {
          roots?: Array<{ path?: string }>;
          instructions?: string;
        } | null;
      }>("project.group.context", { path: project });
      const roots = result.context?.roots ?? [];
      const rootGuide = !isolated && roots.length > 1
        ? [
            `Primary root: ${roots[0]?.path ?? projectPath}`,
            ...roots.slice(1).map((root) => `Additional root: ${root.path ?? ""}`),
            "Use an absolute path when reading or editing an additional root.",
          ].join("\n")
        : "";
      const groupInstructions = result.context?.instructions?.trim();
      if (!rootGuide && !groupInstructions) return instructions;
      return {
        entries: [
          ...(instructions?.entries ?? []),
          ...(rootGuide
            ? [{ source: "ChatGPT Project folders", content: rootGuide }]
            : []),
          ...(groupInstructions
            ? [{ source: "ChatGPT Project instructions", content: groupInstructions }]
            : []),
        ],
      };
    } catch {
      return instructions;
    }
  });
    // Request auth for a vendor account (ADR 0098). The sidecar names a provider
  // row it was launched with; main resolves that row's account and returns a
  // short-lived `ModelAuth`. The refresh token never crosses this boundary.
  s.setTrustedExtensionBridge({
    publishCommands: (params) =>
      agentExtensions.publishCommands(
        String(params.sessionId ?? ""),
        Array.isArray(params.commands) ? (params.commands as any[]) : [],
      ),
    publishDiagnostics: (params) =>
      agentExtensions.publishDiagnostics(
        String(params.sessionId ?? ""),
        Array.isArray(params.diagnostics) ? (params.diagnostics as any[]) : [],
        Array.isArray(params.reports) ? (params.reports as any[]) : [],
      ),
    requestUi: (params) => agentExtensions.requestUi(params as any),
    configureModel: async (params) => {
      if (!runtimeState.host) throw new Error("host unavailable");
      const sessionId = String(params.sessionId ?? "").trim();
      const result = await runtimeState.host.call<{ session?: {
        providerId?: string;
        modelId?: string;
        thinkingLevel?: string;
      } | null }>("session.configure", {
        id: sessionId,
        mode: String(params.mode ?? "agent"),
        providerId: String(params.providerId ?? ""),
        modelId: String(params.modelId ?? ""),
        thinkingLevel: typeof params.thinkingLevel === "string" ? params.thinkingLevel : undefined,
      });
      if (result.session) {
        plugins.broadcastEvent("session:modelChanged", [{
          sessionId,
          modelKey: result.session.providerId && result.session.modelId
            ? `${result.session.providerId}/${result.session.modelId}`
            : null,
          thinkingLevel: result.session.thinkingLevel,
        }]);
      }
      return { ok: Boolean(result.session), session: result.session ?? null };
    },
    queuePush: async (params) => {
      if (!runtimeState.agentHostBridge) throw new Error("agent host unavailable");
      return runtimeState.agentHostBridge.queue.push({
        sessionId: String(params.sessionId ?? ""),
        content: String(params.content ?? ""),
        ...(typeof params.idempotencyKey === "string" ? { idempotencyKey: params.idempotencyKey } : {}),
      });
    },
    queuePrioritize: async (params) => {
      if (!runtimeState.agentHostBridge) throw new Error("agent host unavailable");
      await runtimeState.agentHostBridge.queue.prioritize(String(params.id ?? ""));
      return { ok: true };
    },
  });
  s.setVendorAuthResolver(async ({ providerId }) =>
    vendorOAuth.resolveAuth(providerId),
  );
  s.setSubagentModelResolver(async (key: string) => {
    const slash = key.indexOf("/");
    if (slash < 1) throw new Error("invalid model key");
    const providerPart = key.slice(0, slash);
    const modelId = key.slice(slash + 1);
    if (!modelId) throw new Error("empty model id");

    const allProviders = await listRuntimeProviders(false);
    const provider = findSubagentProviderSource(providerPart, allProviders);
    if (!provider) {
      throw new Error(subagentProviderLookupError(providerPart, allProviders));
    }

    // Check if the model has availableForSubagents enabled
    const binding = provider.models?.find(
      (m: any) => m.id === modelId || m.id.toLowerCase() === modelId.toLowerCase(),
    );
    if (!binding?.availableForSubagents) {
      throw new Error(
        `model "${modelId}" on provider "${provider.name}" is not enabled for delegation`,
      );
    }

    const isVendorAccount = provider.authKind === OAUTH_AUTH_KIND;
    let apiKey = "";
    if (!isVendorAccount && provider.authKind !== "none") {
      const secret = await runtimeState.host!.call<{ value?: string }>(
        "providers.getSecret",
        { id: provider.id },
      );
      apiKey = secret?.value ?? "";
      if (!apiKey) throw new Error(`provider "${provider.name}" has no API key`);
    }

    await modelsDevCatalog.ensureLoaded();
    modelsDevCatalog.configureAccount(provider);
    let catalogModelConfig: Parameters<typeof modelConfigWithBinding>[0];
    if (isVendorAccount) {
      const vendorBinding = await vendorOAuth.bindingFor(provider.id, modelId);
      if (!vendorBinding) throw new Error(`vendor "${provider.name}" does not offer "${modelId}"`);
      catalogModelConfig =
        vendorBinding.modelConfig ?? catalogModelConfigFor(modelsDevCatalog, {
          providerId: provider.id,
          vendorKey: provider.vendorKey,
          baseUrl: vendorBinding.baseUrl ?? provider.baseUrl,
          apiStyle: vendorBinding.apiStyle ?? provider.apiStyle,
          modelId,
        });
    } else {
      catalogModelConfig = catalogModelConfigFor(modelsDevCatalog, {
        providerId: provider.id,
        vendorKey: provider.vendorKey,
        baseUrl: provider.baseUrl,
        apiStyle: provider.apiStyle,
        modelId,
      });
    }
    const { modelConfig, capabilities } = effectiveSubagentModelConfig(
      provider,
      modelId,
      catalogModelConfig,
    );

    return {
      id: provider.id,
      name: provider.name,
      ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
      modelId,
      apiKey,
      ...(provider.authKind ? { authKind: provider.authKind } : {}),
      ...(provider.apiStyle ? { apiStyle: provider.apiStyle } : {}),
      supportsReasoning: capabilities.supportsReasoning,
      supportedThinkingLevels: [...capabilities.supportedThinkingLevels],
      ...(modelConfig ? { modelConfig } : {}),
    };
  });
  // Agent-driven work panel preview (D100): open a workspace HTML file in
  // the embedded browser; live reload keeps it current through later edits.
  s.setLocalTool("GenerateImages", createImageGenerationTool({
    dataDir,
    getHost: () => runtimeState.host,
    resolveAuth: providerId => vendorOAuth.resolveAuth(providerId),
    resolveImageModel: async (provider, modelId) => {
      await modelsDevCatalog.ensureLoaded();
      return modelsDevCatalog.findModelOfType("image", {
        providerId: provider.id, vendorKey: provider.vendorKey, baseUrl: provider.baseUrl, modelId,
      });
    },
    // Fake-IP tolerance belongs to the network policy, not to the proxy switch.
    allowFakeIp: () => relaxedNetworkPolicyEnabled(),
  }));
  // Granted native application control (ADR 0342, ADR 0344). The host
  // authorises the call through `tools.execute` before this handler runs, and
  // the loop here holds no grant of its own: it asks the host for the desktop
  // grant and re-reads the live one on every observation.
  s.setLocalTool("Computer", createComputerUseTool({
    getHost: () => runtimeState.host,
    overlay: computerCursorOverlay,
    resolveProvider: async (binding) => {
      if (!runtimeState.host) return null;
      return resolveComputerUseProvider({
        host: runtimeState.host,
        binding,
        resolveAuth: providerId => vendorOAuth.resolveAuth(providerId),
      });
    },
    onGrant: grant => publishComputerGrant(grant),
    log: (message, data) => logger.app("runtime", "warn", message, data),
  }));
  s.setLocalTool("BrowserPreview", async ({ args, sessionId }) => {
    const raw = String((args as { path?: unknown })?.path ?? "").trim();
    if (!raw) {
      return {
        ok: false,
        isError: true,
        content: "BrowserPreview: `path` is required.",
      };
    }
    let roots: readonly string[];
    try {
      roots = await browserHost.getFileRoots(sessionId);
    } catch (error) {
      return {
        ok: false,
        isError: true,
        content: `BrowserPreview: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const file = roots.map((root) => resolveLocalFile(raw, root)).find((path) => path !== null);
    if (!file) {
      return {
        ok: false,
        isError: true,
        content: `BrowserPreview: "${raw}" does not resolve to an existing file inside this session's project or scratch directory.`,
      };
    }
    const preview = await browserHost.previewFile();
    if (!preview.ok) {
      return {
        ok: false,
        isError: true,
        content: preview.content,
      };
    }
    await browserHost.openTab({ path: file }, sessionId);
    return {
      ok: true,
      content: `Opened a new Browser tab for ${raw}. Its page stays available in the background, and live reload updates it when the file or sibling assets change.`,
    };
  });
  // Plugin skills (D174): the model loads a declared skill document by id.
  // Served in main because the plugin runtime — and the plugin directories —
  // live here, not in host-core.
  s.setLocalTool("Skill", async ({ args, sessionId }) => {
    const id = String((args as { id?: unknown })?.id ?? "").trim();
    if (!id) {
      return {
        ok: false,
        isError: true,
        content: "Skill: `id` is required. Use an id from the Skills section.",
      };
    }
    const projectPath = sessionProjects.get(sessionId) ?? null;
    try {
      await assertBuiltinSkillEnabled(id, disabledBuiltinSkills);
      // Bundled skills answer first; they are not owned by any plugin. A user
      // skill is looked up next, and only then a plugin's — the ids cannot
      // collide, since a plugin skill id always carries a `<pluginId>/` prefix.
      const skill: LoadedSkillDocument =
        loadBuiltinSkillBody(id) ??
        (await loadUserSkillBody(id, projectPath)) ??
        plugins.loadSkillBody(id);
      return {
        ok: true,
        content: formatSkillToolContent(skill),
      };
    } catch (error) {
      const userIds = (await activeUserSkills(projectPath ?? undefined)).map(
        (skill) => skill.id,
      );
      const pluginIds = plugins
        .getSkills()
        .filter((skill) => pluginActiveInProject(skill.pluginId, projectPath))
        .map((skill) => skill.id);
      const available = [...userIds, ...pluginIds].join(", ");
      return {
        ok: false,
        isError: true,
        content: `Skill: ${error instanceof Error ? error.message : String(error)}.${
          available ? ` Available skills: ${available}.` : ""
        }`,
      };
    }
  });
  // Plugin authoring (D171): scaffold, validate and package a plugin without
  // leaving the session. Paths stay inside the open workspace.
  registerPluginDevTools(s, {
    resolveWorkspace: sessionFileRoot,
    registerDevPlugin: async (path) => {
      if (!runtimeState.host) throw new Error("host unavailable");
      const loaded = await runtimeState.host.call<{ plugin?: { permissions?: string[] } }>(
        "plugins.loadDev",
        { path },
      );
      return loaded.plugin?.permissions ?? [];
    },
    loadPlugin: async (path, permissions) => {
      const manifest = await plugins.loadFromPath(path, permissions ?? [], {
        development: true,
      });
      plugins.watchDevPlugin(manifest.id);
      for (const toast of plugins.drainToasts()) {
        sendToRenderer(IPC.event.toast, { message: toast });
      }
      sendToRenderer(IPC.event.pluginChanged,{ reason: "scaffold" });
    },
  });
  try {
    await s.call("sidecar.configure", {
      hostBinary: runtimeState.host?.binaryPath,
      dataDir,
      networkProxy: currentNetworkProxy(),
      systemProxyRelayUrl: currentSystemProxyRelayUrl(),
    });
  } catch (error) {
    await s.dispose();
    throw error;
  }
  if (isQuitting()) {
    await s.dispose();
    return;
  }
  if (runtimeState.host) s.setHost(runtimeState.host);
  runtimeState.sidecar = s;
  logger.app("runtime", "info", "agent sidecar configured");
  for (const sessionId of waitingQueues) runtimeState.agentHostBridge?.agentHost.kick(sessionId);
  waitingQueues.clear();
  };
  return { emitAgentEvent, wireSidecar, startSidecar, deferQueueUntilSidecarReady, recovery };
}
