/**
 * Unified factory for Electron Main Session Expert services.
 * Keeps `apps/desktop/electron/main/index.ts` thin while wiring:
 * - `registry`: multi-version Expert discovery & resolution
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
import { createExpertRegistry } from "./expert-registry";

export type ExpertServicesDeps = {
  plugins: PluginRuntime;
  getHost: () => HostProcess | null;
  pluginActiveInProject: (pluginId: string, projectPath: string | null | undefined) => boolean;
  emitAgentEvent: (envelope: AgentEventEnvelope) => void;
  logger: Logger;
};

export function createExpertServices(deps: ExpertServicesDeps) {
  const registry = createExpertRegistry({
    plugins: deps.plugins,
    pluginActiveInProject: deps.pluginActiveInProject,
    isPluginInstalledDisabled: async (pluginId: string) => {
      const host = deps.getHost();
      if (!host) return false;
      const res = await host.call<{ plugins?: Array<{ id?: string; enabled?: boolean }> }>("plugins.list");
      const entry = (res.plugins ?? []).find((p) => p.id === pluginId);
      return Boolean(entry && entry.enabled === false);
    },
  });

  const instances = createExpertInstanceManager({
    callPluginExpert: (pluginId, method, payload, timeoutMs, signal) =>
      deps.plugins.callExpertMethod(pluginId, method, payload, timeoutMs, signal),
    logger: deps.logger,
  });

  const confirmations = createExpertConfirmationBroker({
    getHost: deps.getHost,
    emitAgentEvent: deps.emitAgentEvent,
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
    executePrivateTool: async (params) =>
      instances.executePrivateTool({
        sessionId: String(params.sessionId ?? ""),
        toolName: String(params.toolName ?? ""),
        args: (params.args ?? {}) as Record<string, unknown>,
        ...(typeof params.role === "string" ? { role: params.role } : {}),
        ...(typeof params.ptcBinding === "string" ? { ptcBinding: params.ptcBinding } : {}),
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
    const sessionId = String(args[0] ?? "").trim();
    const active = instances.getActive(sessionId);
    // Strict session isolation: plugin may only access state for a session where IT is the active Expert.
    if (!active || active.pluginId !== pluginId) {
      throw Object.assign(new Error("Plugin does not own this session's Expert state"), {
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
      case "experts.state.set":
        return host.call("experts.state.set", {
          sessionId,
          key: String(args[1] ?? ""),
          value: args[2],
        });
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
      case "experts.state.writeFile":
        return host.call("experts.state.writeFile", {
          sessionId,
          name: String(args[1] ?? ""),
          content: String(args[2] ?? ""),
        });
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

  return {
    registry,
    instances,
    confirmations,
    sidecarBridge,
    handleStateBrokerCall,
  };
}

export type ExpertServices = ReturnType<typeof createExpertServices>;
export { prepareExpertForTurnLaunch, type ExpertSidecarPayload } from "./expert-launch";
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
