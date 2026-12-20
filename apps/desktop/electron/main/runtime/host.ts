import { isBuiltinMode, type BuiltinMode } from "@pi-desktop/shared";
import { toolBinding } from "./tool-binding";
import { ErrorCodes, IPC, type AgentEventEnvelope, type PlanExecutionFinishStatus, type Risk } from "@pi-desktop/shared";
import { assertLinuxGlibcSupported } from "../linux-glibc";
import { HostProcess } from "../host-process";
import type { Logger } from "../logger";
import type { PersistenceOutbox } from "../persistence-outbox";
import type { PluginRuntime } from "../plugin-runtime";
import type { UserMcpRuntime } from "../user-mcp";
import type { ExpertServices } from "../experts";
import type { RuntimeState } from "./context";
import { isBackgroundSubagentTurnActive } from "./background-subagent-registry";
import type { FinishTurn } from "./plans";
import { getActiveRemoteHostsBoot } from "../bootstrap/remote-hosts";
import { createRemoteWorkspaceToolRelay, type RemoteWorkspaceToolRequest } from "../remote/remote-workspace-tools";

export type HostRuntimeDependencies = {
  runtimeState: RuntimeState;
  dataDir: string;
  logger: Logger;
  persistenceOutbox: PersistenceOutbox;
  activeToolCalls: Map<string, any>;
  activeToolCallKey: (sessionId: string, toolCallId: string) => string;
  sessionProjects: Map<string, string | null>;
  plugins: PluginRuntime;
  userMcp: UserMcpRuntime;
  expertServices?: ExpertServices;
  pluginActiveInProject: (pluginId: string, projectPath: string | null | undefined) => boolean;
  sendToRenderer: (channel: string, payload: unknown) => void;
  /** Settles the session mode of a run that closed; true when it changed. */
  settleModeReturn: (sessionId: string, run: { id: string; state: string }) => Promise<boolean>;
  emitAgentEvent: (envelope: AgentEventEnvelope) => void;
  togglePluginLauncher: () => Promise<void>;
  finishTurn: FinishTurn;
  finishApprovedExecution: (
    executionId: string,
    status: PlanExecutionFinishStatus,
    errorCode?: string,
  ) => Promise<void>;
  /**
   * Last synchronous gate before a plugin side effect. A turn that was cancelled
   * or started finalizing while this handler awaited the session read must not
   * dispatch.
   */
  isTurnDispatchable: (sessionId: string, turnId: string | null | undefined) => boolean;
  /** Optional override for background subagent turn verification (defaults to sidecar registry). */
  isBackgroundSubagentDispatchable?: (sessionId: string, turnId: string | null | undefined) => boolean;
  /** Identity of the turn a host crash interrupted, captured before teardown. */
  activeTurns: Map<string, string>;
  approvedExecutionIdsBySession: Map<string, string>;
  claimedExecutionSessions: Map<string, string>;
  importLegacyScheduled: () => Promise<unknown>;
  superviseRestart: (kind: "host" | "sidecar") => Promise<void>;
  isQuitting: () => boolean;
  ensureSystemProxyRelay: () => Promise<string>;
  onBackgroundTasksChanged?: () => void;
};

export function createHostRuntime({
  runtimeState,
  dataDir,
  logger,
  persistenceOutbox,
  activeToolCalls,
  activeToolCallKey,
  sessionProjects,
  plugins,
  userMcp,
  expertServices,
  pluginActiveInProject,
  sendToRenderer,
  settleModeReturn,
  emitAgentEvent,
  togglePluginLauncher,
  finishTurn,
  isTurnDispatchable,
  isBackgroundSubagentDispatchable,
  finishApprovedExecution,
  activeTurns,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  importLegacyScheduled,
  superviseRestart,
  isQuitting,
  ensureSystemProxyRelay,
  onBackgroundTasksChanged,
}: HostRuntimeDependencies): {
  wireHost: (host: HostProcess) => void;
  startHost: () => Promise<void>;
} {
  const wireHost = (h: HostProcess) => {
  const remoteTools = createRemoteWorkspaceToolRelay(h, {
    getBoot: getActiveRemoteHostsBoot,
    isCurrent: () => runtimeState.host === h,
    isTurnDispatchable: (sessionId, turnId) => isTurnDispatchable(sessionId, turnId),
    log: (message, error) => logger.app("diagnostics", "warn", message, { data: String(error) }),
  });

  h.onNotification((method, params) => {
    // Notifications from a previous host generation must never reach the
    // current plugin/renderer bridge after a restart.
    if (runtimeState.host !== h) return;
    if (method === "tools.remoteExecute") {
      void remoteTools.execute(params as RemoteWorkspaceToolRequest);
      return;
    }
    if (method === "tools.remoteAbort") {
      remoteTools.cancel(params as { sessionId: string; toolCallId: string });
      return;
    }
    // An install reports itself, so the dialog that shows it can follow the
    // phases, the mirror being tried and the bytes that have arrived. Nothing
    // here decides anything: the request's own answer is still the outcome.
    if (method === "plugin.installProgress") {
      sendToRenderer(IPC.event.pluginInstallProgress, params);
      return;
    }
    if (method === "backgroundTasks.changed") {
      onBackgroundTasksChanged?.();
      sendToRenderer(IPC.event.backgroundTasksChanged, params);
      return;
    }
    if (method === "permissions.request") {
      const permission = params as {
        requestId: string;
        sessionId: string;
        toolCallId: string;
        toolName: string;
        argsPreview: string;
        risk: Risk;
        reason: string;
      };
      // A delegate's call is already in `activeToolCalls` by the time the host
      // asks: the sidecar forwards `tool_start` before it executes the tool.
      // Without this the dialog would attribute a delegate's write to the main
      // agent, which is the one thing the user must not be confused about.
      const asking = activeToolCalls.get(
        activeToolCallKey(
          permission.sessionId,
          permission.toolCallId,
        ),
      );
      logger.app("permission", "info", "permission requested", {
        requestId: permission.requestId,
        sessionId: permission.sessionId,
        turnId: asking?.turnId,
        toolCallId: permission.toolCallId,
        parentToolCallId: asking?.parentToolCallId,
        agentName: asking?.agentName,
        data: {
          toolName: permission.toolName,
          risk: permission.risk,
          reason: permission.reason,
        },
      });
      const envelope: AgentEventEnvelope = {
        sessionId: permission.sessionId,
        ts: Date.now(),
        event: {
          type: "tool_permission_request",
          request: {
            requestId: permission.requestId,
            sessionId: permission.sessionId,
            toolCallId: permission.toolCallId,
            toolName: permission.toolName,
            argsPreview: permission.argsPreview,
            risk: permission.risk,
            reason: permission.reason,
            ...(asking?.agentName ? { agentName: asking.agentName } : {}),
            ...(asking?.parentToolCallId
              ? { parentToolCallId: asking.parentToolCallId }
              : {}),
            ...(asking?.nestedParentToolCallId
              ? { nestedParentToolCallId: asking.nestedParentToolCallId }
              : {}),
          },
        },
      };
      emitAgentEvent(envelope);
    } else if (method === "plugins.execute") {
      void (async () => {
        const q = params as {
          executionId: string;
          sessionId?: string;
          /**
           * Runtime turn identity of the tool call, forwarded unchanged from the
           * host so a plugin receives the same identity `session:turnEnded`
           * carries. Absent for callers that predate turn tracking.
           */
          turnId?: string;
          toolCallId?: string;
          ptcBinding?: string | null;
          expertRole?: string;
          /** Trusted runtime marker for a delegated subagent call. */
          backgroundSubagent?: boolean;
          toolName: string;
          args: unknown;
          mode?: string;
        };
        const projectPath = q.sessionId
          ? (sessionProjects.get(q.sessionId) ?? null)
          : null;
        const tool = plugins.getTools().find((t) => t.fullName === q.toolName);
        let activeExpertPluginId: string | undefined;
        let payload: Record<string, unknown>;
        const bound = q.mode === "ptc" || q.ptcBinding != null;
        const backgroundSubagent = q.backgroundSubagent === true;
        const hasTrustedBackgroundSubagent = () =>
          backgroundSubagent &&
          !!q.sessionId &&
          !!q.turnId &&
          (isBackgroundSubagentDispatchable
            ? isBackgroundSubagentDispatchable(q.sessionId, q.turnId)
            : isBackgroundSubagentTurnActive(runtimeState, q.sessionId, q.turnId));
        // A background subagent outlives its parent turn, but only while the
        // trusted live sidecar still reports a running delegation for that turn.
        const ownsTurn = () =>
          !!q.sessionId &&
          (isTurnDispatchable(q.sessionId, q.turnId) || hasTrustedBackgroundSubagent()) &&
          (sessionProjects.get(q.sessionId) ?? null) === projectPath;
        const cancelledTurn = () => ({
          executionId: q.executionId,
          ok: false,
          errorCode: "TOOL_TURN_CANCELLED",
          content: { error: `turn ${q.turnId ?? "(none)"} is no longer dispatchable` },
        });
        if (bound && !q.ptcBinding) {
          payload = { executionId: q.executionId, ok: false, errorCode: "TOOL_NOT_FOUND", content: { error: "Inactive script tool binding" } };
        } else if (bound && !ownsTurn()) {
          payload = cancelledTurn();
        } else if (q.toolName.startsWith("expert_")) {
          const activeInstance = q.sessionId && expertServices
            ? expertServices.instances.getActive(q.sessionId)
            : undefined;
          activeExpertPluginId = activeInstance?.pluginId;
          if (!q.sessionId || !expertServices || !activeInstance) {
            payload = {
              executionId: q.executionId,
              ok: false,
              errorCode: "TOOL_NOT_FOUND",
              content: { error: `Expert tool not available: ${q.toolName}` },
            };
          } else if (!pluginActiveInProject(activeInstance.pluginId, projectPath)) {
            payload = {
              executionId: q.executionId,
              ok: false,
              errorCode: "TOOL_NOT_FOUND",
              content: { error: `Expert tool ${q.toolName} is not enabled for this project` },
            };
          } else if (!ownsTurn()) {
            payload = cancelledTurn();
          } else {
            const isPrivateJsTool = expertServices.instances.hasPrivateTool(q.sessionId, q.toolName);
            const isPrivateMcpTool =
              !isPrivateJsTool &&
              (expertServices.mcp.hasTool(q.sessionId, q.toolName) ||
                q.toolName.startsWith("expert_mcp_"));
            if (isPrivateMcpTool) {
              if (q.mode === "plan" || q.mode === "goal") {
                payload = {
                  executionId: q.executionId,
                  ok: false,
                  errorCode: "PLUGIN_DISABLED_IN_PLAN",
                  content: { error: `Expert private MCP tool ${q.toolName} is unavailable in ${q.mode} mode` },
                };
              } else {
                try {
                  const beforeDispatch = bound
                    ? () => {
                        if (!ownsTurn()) {
                          throw Object.assign(new Error("Script turn or project changed"), {
                            errorCode: "TOOL_TURN_CANCELLED",
                          });
                        }
                      }
                    : undefined;
                  const result = await expertServices.mcp.callTool({
                    sessionId: q.sessionId,
                    toolName: q.toolName,
                    role: q.expertRole ?? "main",
                    args: q.args,
                    ptcBinding: q.ptcBinding ?? undefined,
                    bound,
                    beforeDispatch,
                  });
                  payload = { executionId: q.executionId, ok: true, content: result ?? null };
                } catch (e) {
                  const errObj = e as { code?: string; errorCode?: string };
                  payload = {
                    executionId: q.executionId,
                    ok: false,
                    errorCode: errObj?.code ?? errObj?.errorCode ?? "TOOL_FAILED",
                    content: { error: e instanceof Error ? e.message : String(e) },
                  };
                }
              }
            } else {
              const result = await expertServices.instances.executePrivateTool({
                sessionId: q.sessionId,
                role: q.expertRole ?? "main",
                toolName: q.toolName,
                args: (q.args && typeof q.args === "object" && !Array.isArray(q.args) ? q.args : {}) as Record<string, unknown>,
                ptcBinding: q.ptcBinding ?? undefined,
                bound,
                mode: q.mode,
              });
              payload = {
                executionId: q.executionId,
                ok: result.ok,
                ...(result.errorCode ? { errorCode: result.errorCode } : {}),
                content: result.content ?? null,
              };
            }
          }
        } else if (q.toolName.startsWith("mcp_")) {
          try {
            const beforeDispatch = bound ? () => {
              if (!ownsTurn()) throw Object.assign(new Error("Script turn or project changed"), { errorCode: "TOOL_TURN_CANCELLED" });
            } : undefined;
            const result = await userMcp.callTool(q.toolName, q.args, projectPath, q.sessionId, q.ptcBinding ?? undefined, beforeDispatch);
            payload = { executionId: q.executionId, ok: true, content: result ?? null };
          } catch (e) {
            payload = {
              executionId: q.executionId,
              ok: false,
              errorCode:
                (e as { code?: string; errorCode?: string })?.code === "TOOL_ABORTED"
                  ? "TOOL_ABORTED"
                  : (e as { errorCode?: string })?.errorCode ?? "TOOL_FAILED",
              content: { error: e instanceof Error ? e.message : String(e) },
            };
          }
        } else if (!tool || (q.ptcBinding && q.ptcBinding !== toolBinding(tool, projectPath, q.toolName))) {
          payload = {
            executionId: q.executionId,
            ok: false,
            errorCode: "TOOL_NOT_FOUND",
            content: { error: `plugin tool not loaded: ${q.toolName}` },
          };
        } else if (!pluginActiveInProject(tool.pluginId, projectPath)) {
          // The catalog already hid it, but a session assembled before the
          // scope changed can still ask.
          payload = {
            executionId: q.executionId,
            ok: false,
            errorCode: "TOOL_NOT_FOUND",
            content: {
              error: `plugin tool ${q.toolName} is not enabled for this project`,
            },
          };
        } else {
          try {
            let modelKey: string | undefined;
            let thinkingLevel: string | undefined;
            // Host-core sends the session mode; fall back to a session.get
            // call when it is missing (legacy callers). The plugin-runtime
            // uses the mode to enforce plan-safe action restrictions
            // (ADR 0211).
            let sessionMode: BuiltinMode | undefined;
            const normalizedMode = typeof q.mode === "string" ? q.mode : undefined;
            if (isBuiltinMode(normalizedMode)) {
              sessionMode = normalizedMode;
            } else if (normalizedMode) {
              // A user-defined mode id: host-core reports its tool policy as
              // "agent" or "plan"; anything else stays restricted, never open.
              sessionMode = "plan";
            } else if (q.sessionId && runtimeState.host) {
              try {
                const detail = await runtimeState.host.call<{
                  session?: {
                    mode?: string;
                    providerId?: string;
                    modelId?: string;
                    thinkingLevel?: string;
                  };
                }>("session.get", { id: q.sessionId, messageLimit: 1 });
                const session = detail?.session;
                if (isBuiltinMode(session?.mode)) {
                  sessionMode = session.mode;
                } else if (typeof session?.mode === "string" && session.mode) {
                  sessionMode = "plan";
                }
                if (session?.providerId && session?.modelId) {
                  modelKey = `${session.providerId}/${session.modelId}`;
                }
                thinkingLevel = session?.thinkingLevel;
              } catch {
                // Executor identity is best-effort; the tool can still run.
              }
            }
            // Last synchronous gate before dispatch: a turn that was cancelled or
            // began finalizing while the session read above was awaited must not
            // start a plugin side effect. No await may sit between this check and
            // the dispatch, and the rejection is answered on the original
            // execution id rather than dropped.
            //
            // The gate is closed rather than best-effort: a payload that names no
            // turn cannot be attributed to one this process knows about, so it is
            // indistinguishable from a call belonging to a turn that already ended
            // (its cancel lock may be gone, its `session:turnEnded` already sent)
            // and any resource it started could never be related to that event.
            // The runtime always stamps both halves of the identity on
            // `tools.execute`, so a call without one is not a supported shape; a
            // standalone caller that ever needs the channel must be distinguished
            // by an explicit origin instead of by an absent identity.
            if (!ownsTurn()) {
              payload = cancelledTurn();
            } else if ((bound || sessionMode === "ptc") && (!q.ptcBinding || !q.sessionId ||
              (sessionProjects.get(q.sessionId) ?? null) !== projectPath ||
              !plugins.getTools().includes(tool) || !pluginActiveInProject(tool.pluginId, projectPath))) {
              payload = { executionId: q.executionId, ok: false, errorCode: "TOOL_NOT_FOUND", content: { error: "Script tool changed" } };
            } else {
              const result = await tool.execute(q.args, {
                sessionId: q.sessionId,
                turnId: q.turnId,
                mode: sessionMode === "ptc" ? "agent" : sessionMode,
                modelKey,
                thinkingLevel,
              });
              payload = {
                executionId: q.executionId,
                ok: true,
                content: result ?? null,
              };
            }
          } catch (e) {
            const code =
              e && typeof e === "object" && "code" in e && typeof e.code === "string"
                ? e.code
                : "TOOL_FAILED";
            payload = {
              executionId: q.executionId,
              ok: false,
              errorCode: code === "PERMISSION_DENIED" || code === "TOOL_ABORTED" ? code : "TOOL_FAILED",
              content: { error: e instanceof Error ? e.message : String(e) },
            };
          }
        }
        if (bound && !ownsTurn()) {
          payload = cancelledTurn();
        }
        logger.app("plugin", "info", "plugin tool executed", {
          toolCallId: q.toolCallId,
          pluginId: tool?.pluginId ?? activeExpertPluginId,
          data: { toolName: q.toolName, ok: payload.ok === true },
        });
        try {
          await h.call("plugins.resolveExecution", payload);
        } catch (e) {
          logger.app("plugin", "warn", "plugin execution resolve failed", {
            data: String(e),
          });
        }
        for (const toast of plugins.drainToasts()) {
          sendToRenderer(IPC.event.toast, { message: toast });
        }
      })();
    } else if (
      method === "keyboard.shortcut" &&
      process.platform === "win32" &&
      (params as { binding?: unknown })?.binding === "Alt+Space"
    ) {
      void togglePluginLauncher().catch((error) =>
        logger.app("diagnostics", "error", "Windows global shortcut failed", {
          data: String(error),
        }),
      );
    } else if (method === "plans.changed") {
      sendToRenderer(IPC.event.plansChanged, params);
    } else if (method === "modes.changed") {
      sendToRenderer(IPC.event.modesChanged, params);
      const { sessionId, run } = (params ?? {}) as { sessionId?: unknown; run?: { id?: unknown; state?: unknown } | null };
      if (typeof sessionId === "string" && typeof run?.id === "string" && typeof run.state === "string") {
        void settleModeReturn(sessionId, { id: run.id, state: run.state })
          .then((changed) => {
            // The renderer reads the session list again on a closed run.
            if (changed && runtimeState.host === h) sendToRenderer(IPC.event.modesChanged, params);
          })
          .catch((error: unknown) =>
            logger.app("session", "warn", "mode run return mode was not settled", { sessionId, data: String(error) }),
          );
      }
    } else if (method === "goals.changed") {
      // The session's durable goal (issue #1995): the composer's goal bar reads
      // this push, so a change made by a turn or a resumption reaches the page.
      sendToRenderer(IPC.event.goalsChanged, params);
    } else if (method === "task.changed") {
      const payload = params as { sessionId?: string; task?: import("@pi-desktop/shared").SessionTaskSlot } | undefined;
      sendToRenderer(IPC.event.sessionTaskChanged, params);
      if (payload?.sessionId && payload.task) {
        emitAgentEvent({
          sessionId: payload.sessionId,
          ts: Date.now(),
          event: { type: "session_task_changed", task: payload.task },
        });
      }
    } else if (method === "todos.changed") {
      sendToRenderer(IPC.event.todosChanged, params);
    } else if (method === "configSync.changed") {
      sendToRenderer(IPC.event.configSyncChanged, params);
    } else if (method === "configSync.progress") {
      // A sync is one request that answers only when it is over, so these
      // reports are the only thing the page has to show while it runs. The
      // request's own answer is still the outcome.
      sendToRenderer(IPC.event.configSyncProgress, params);
    }
  });
  h.onExit(({ code, signal, intentional }) => {
    remoteTools.dispose();
    if (runtimeState.host !== h) return;
    logger.flushChild("host");
    runtimeState.host = null;
    if (intentional || isQuitting()) return;
    for (const [executionId, sessionId] of claimedExecutionSessions) {
      if (approvedExecutionIdsBySession.get(sessionId) === executionId) {
        // Captured before the teardown awaits: the turn this interrupted is the
        // one running now, and it must not be inferred later.
        const interruptedTurnId = activeTurns.get(sessionId);
        if (interruptedTurnId) {
          void finishTurn(sessionId, "aborted", "PLAN_EXECUTION_INTERRUPTED", {
            turnId: interruptedTurnId,
          }).catch((error: unknown) => {
            // Nothing above can await this: the host is already gone. Log it
            // rather than let the rejection surface as an unhandled one.
            logger.app("runtime", "warn", "turn finalization failed after host exit", {
              sessionId,
              data: String(error),
            });
          });
        }
      }
      void finishApprovedExecution(
        executionId,
        "interrupted",
        "PLAN_EXECUTION_INTERRUPTED",
      );
    }
    logger.app("runtime", "error", "host-core exited unexpectedly", {
      code: ErrorCodes.HOST_UNAVAILABLE,
      data: { exitCode: code, signal },
    });
    sendToRenderer(IPC.event.hostStatus, {
      ok: false,
      component: "host",
      restarting: true,
    });
    void superviseRestart("host");
  });
  };
  const startHost = async (): Promise<void> => {

  assertLinuxGlibcSupported();
  const systemProxyRelayUrl = await ensureSystemProxyRelay();
  const h = new HostProcess(dataDir, (text) => logger.child("host", text));
  wireHost(h);
  runtimeState.host = h;
  try {
    await h.handshake();
    await h.call("network.configureSystemProxyRelay", {
      url: systemProxyRelayUrl,
    });
    logger.app("runtime", "info", "host-core handshake ok", {
      data: { generation: h.generation },
    });
    void importLegacyScheduled();
    // Drain before the renderer can session.get. Assistant/tool rows live in
    // this outbox until host-core appends them; a cold start that raced the
    // flush showed only user prompts (issue #42 / D327). Boot leaves
    // completed checkpoints in place so this drain can land the finished
    // row first; leftovers are then promoted as complete.
    await persistenceOutbox.flush(() => runtimeState.host);
    try {
      await h.call("session.recoverInflightMessages");
    } catch (error) {
      logger.app("persistence", "warn", "in-flight reply recovery after outbox drain failed", {
        data: String(error),
      });
    }
  } catch (error) {
    if (runtimeState.host === h) runtimeState.host = null;
    logger.flushChild("host");
    await h.dispose();
    throw error;
  }
  };
  return { wireHost, startHost };
}
