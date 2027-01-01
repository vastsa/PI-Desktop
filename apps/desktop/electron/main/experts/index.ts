/**
 * Unified factory for Electron Main Session Expert services.
 * Keeps `apps/desktop/electron/main/index.ts` thin while wiring:
 * - `registry`: multi-version Expert discovery & resolution
 * - `mcp`: per-session Expert-private MCP server runtime
 * - `instances`: on-demand activation, idle release, private tool & check execution
 * - `confirmations`: durable `requestConfirmation` & 256-revision loop guard broker
 * - `sidecarBridge`: reverse-RPC handler plugged into `AgentSidecar.setExpertBridge`
 * - `handleStateBrokerCall`: controlled `experts.state.*` bridge for plugin workers
 */
import type {
  AgentEventEnvelope,
  BeforeTurnFinishContext,
  ExpertConfirmationAction,
} from "@pi-desktop/shared";
import type { ExpertSidecarBridge } from "../agent-sidecar";
import type { HostProcess } from "../host-process";
import type { Logger } from "../logger";
import type { PluginRuntime } from "../plugin-runtime";
import { createExpertConfirmationBroker } from "./expert-confirmation-broker";
import { createExpertInstanceManager } from "./expert-instance-manager";
import { createExpertMcpManager } from "./expert-mcp-manager";
import { createExpertRegistry } from "./expert-registry";

const MAX_EXPERT_STATE_PAYLOAD_BYTES = 10 * 1024 * 1024;

export type ExpertServicesDeps = {
  plugins: PluginRuntime;
  getHost: () => HostProcess | null;
  pluginActiveInProject: (pluginId: string, projectPath: string | null | undefined) => boolean;
  getLocale?: () => string;
  emitAgentEvent: (envelope: AgentEventEnvelope) => void;
  logger: Logger;
  dataDir?: string;
  onExpertsChanged?: (payload: {
    reason: string;
    sessionId?: string;
    pluginId?: string;
    expertId?: string;
    version?: string;
  }) => void;
  audit?: (entry: Record<string, unknown>) => void;
};

function extractStateToken(api: string, args: unknown[]): string {
  switch (api) {
    case "experts.state.list":
      return typeof args[1] === "string" ? args[1] : "";
    case "experts.state.get":
    case "experts.state.delete":
    case "experts.state.readFile":
    case "experts.state.deleteFile":
      return typeof args[2] === "string" ? args[2] : "";
    case "experts.state.set":
    case "experts.state.writeFile":
      return typeof args[3] === "string" ? args[3] : "";
    default:
      return "";
  }
}

export function createExpertServices(deps: ExpertServicesDeps) {
  const registry = createExpertRegistry({
    plugins: deps.plugins,
    pluginActiveInProject: deps.pluginActiveInProject,
    getLocale: deps.getLocale,
    isPluginInstalledDisabled: async (pluginId: string) => {
      const host = deps.getHost();
      if (!host) return false;
      const res = await host.call<{ plugins?: Array<{ id?: string; enabled?: boolean }> }>("plugins.list");
      const entry = (res.plugins ?? []).find((p) => p.id === pluginId);
      return Boolean(entry && entry.enabled === false);
    },
  });

  const mcp = createExpertMcpManager({
    logger: deps.logger,
    audit: deps.audit,
  });

  const confirmations = createExpertConfirmationBroker({
    getHost: deps.getHost,
    emitAgentEvent: deps.emitAgentEvent,
  });

  const instances = createExpertInstanceManager({
    callPluginExpert: (pluginId, method, payload, timeoutMs, signal) =>
      deps.plugins.callExpertMethod(pluginId, method, payload, timeoutMs, signal),
    mcp,
    getPluginSettings: async (pluginId: string) => {
      try {
        const defs = await deps.plugins.getPluginSettings(pluginId);
        const record: Record<string, unknown> = {};
        for (const def of defs) record[def.key] = def.value;
        return record;
      } catch {
        return {};
      }
    },
    onSessionEvicted: (sessionId) => {
      void confirmations.cancelForSession(sessionId).catch(() => undefined);
    },
    dataDir: deps.dataDir,
    logger: deps.logger,
  });

  const sidecarBridge: ExpertSidecarBridge = {
    beforeTurnFinish: async (params) => {
      const context = params.context as BeforeTurnFinishContext;
      return instances.runBeforeTurnFinish(context);
    },
    requestConfirmation: async (params) => {
      const sessionId = String(params.sessionId ?? "");
      const active = instances.getActive(sessionId);
      return confirmations.requestConfirmation({
        sessionId,
        turnId: String(params.turnId ?? ""),
        checkId: String(params.checkId ?? "expert"),
        pluginId: String(params.pluginId ?? active?.pluginId ?? ""),
        expertId: String(params.expertId ?? active?.expertId ?? ""),
        expertLabel: String(params.expertLabel ?? active?.resources.label ?? ""),
        expertVersion: String(params.expertVersion ?? active?.version ?? ""),
        kind: params.kind === "revision_loop_guard" ? "revision_loop_guard" : "expert_confirmation",
        title: String(params.title ?? ""),
        summary: String(params.summary ?? ""),
        ...(typeof params.previewFilePath === "string" ? { previewFilePath: params.previewFilePath } : {}),
        actions: Array.isArray(params.actions) ? (params.actions as ExpertConfirmationAction[]) : [],
      });
    },
    cancelConfirmation: async (params) => {
      await confirmations.cancelForSession(params.sessionId, params.confirmationId);
      return { ok: true };
    },
    executePrivateTool: async (params) =>
      instances.executePrivateTool({
        sessionId: String(params.sessionId ?? ""),
        toolName: String(params.toolName ?? ""),
        args: (params.args ?? {}) as Record<string, unknown>,
        ...(typeof params.role === "string" ? { role: params.role } : {}),
        ...(typeof params.ptcBinding === "string" ? { ptcBinding: params.ptcBinding } : {}),
        ...(typeof params.mode === "string" ? { mode: params.mode } : {}),
        bound: params.ptcBinding !== undefined,
      }),
  };

  /** Controlled `experts.state.*` broker called by PluginRuntime when a plugin worker accesses `ctx.state`. */
  async function handleStateBrokerCall(
    pluginId: string,
    api: string,
    args: unknown[],
  ): Promise<unknown> {
    const host = deps.getHost();
    if (!host) throw Object.assign(new Error("Host unavailable"), { code: "HOST_UNAVAILABLE" });
    const loaded = deps.plugins.getLoaded(pluginId);
    if (!loaded || loaded.disposing || !loaded.ready || !loaded.permissions.has("agent.expert")) {
      throw Object.assign(new Error("Plugin does not hold agent.expert permission"), {
        code: "PERMISSION_DENIED",
      });
    }
    const claimedSessionId = String(args[0] ?? "").trim();
    const stateToken = extractStateToken(api, args);
    const sessionId = instances.verifyStateInvocation(pluginId, stateToken, claimedSessionId);
    if (!sessionId) {
      throw Object.assign(new Error("Plugin does not own an active Expert invocation for this session"), {
        code: "PERMISSION_DENIED",
      });
    }
    switch (api) {
      case "experts.state.get": {
        const res = await host.call<{ value: unknown }>("experts.state.get", {
          sessionId,
          key: String(args[1] ?? ""),
        });
        return res.value ?? undefined;
      }
      case "experts.state.set": {
        let serialized: string;
        try {
          serialized = JSON.stringify(args[2] ?? null);
        } catch {
          throw Object.assign(new Error("Expert state value must be JSON-serializable"), {
            code: "INVALID_ARGUMENT",
          });
        }
        if (serialized === undefined || Buffer.byteLength(serialized, "utf8") > MAX_EXPERT_STATE_PAYLOAD_BYTES) {
          throw Object.assign(new Error("Expert state payload exceeds 10 MiB limit"), {
            code: "LIMIT_EXCEEDED",
          });
        }
        return host.call("experts.state.set", {
          sessionId,
          key: String(args[1] ?? ""),
          value: args[2],
        });
      }
      case "experts.state.delete":
        return host.call("experts.state.delete", {
          sessionId,
          key: String(args[1] ?? ""),
        });
      case "experts.state.list": {
        const res = await host.call<{ keys: string[] }>("experts.state.list", { sessionId });
        return res.keys ?? [];
      }
      case "experts.state.readFile": {
        const res = await host.call<{ content: string | null }>("experts.state.readFile", {
          sessionId,
          name: String(args[1] ?? ""),
        });
        return res.content ?? undefined;
      }
      case "experts.state.writeFile": {
        const content = String(args[2] ?? "");
        if (Buffer.byteLength(content, "utf8") > MAX_EXPERT_STATE_PAYLOAD_BYTES) {
          throw Object.assign(new Error("Expert state file exceeds 10 MiB limit"), {
            code: "LIMIT_EXCEEDED",
          });
        }
        return host.call("experts.state.writeFile", {
          sessionId,
          name: String(args[1] ?? ""),
          content,
        });
      }
      case "experts.state.deleteFile":
        return host.call("experts.state.deleteFile", {
          sessionId,
          name: String(args[1] ?? ""),
        });
      default:
        throw Object.assign(new Error(`Unsupported expert state API: ${api}`), {
          code: "UNSUPPORTED",
        });
    }
  }

  async function dispose(): Promise<void> {
    confirmations.dispose();
    await instances.disposeAll();
    mcp.dispose();
  }

  return {
    registry,
    mcp,
    instances,
    confirmations,
    sidecarBridge,
    handleStateBrokerCall,
    onExpertsChanged: deps.onExpertsChanged,
    dispose,
  };
}

export type ExpertServices = ReturnType<typeof createExpertServices>;
export {
  prepareExpertForTurnLaunch,
  validateSessionCreateExpert,
  validateSessionBaseModeSwitch,
  type ExpertSidecarPayload,
} from "./expert-launch";
export {
  createExpertMcpManager,
  expertMcpToolPtcBinding,
  type ExpertMcpClient,
  type ExpertMcpManager,
  type ExpertMcpSessionSnapshot,
} from "./expert-mcp-manager";
export {
  createExpertRegistry,
  expertPrivateToolWireName,
  expertToolPtcBinding,
  expertSkillWireId,
  type ExpertRegistry,
  type AssembledExpertResources,
} from "./expert-registry";
export {
  createExpertInstanceManager,
  type ExpertInstanceManager,
} from "./expert-instance-manager";
export {
  createExpertConfirmationBroker,
  type ExpertConfirmationBroker,
} from "./expert-confirmation-broker";
