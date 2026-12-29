import { IPC, isRpcTimeoutError, isSessionThinkingLevel, trustedExtensionAgentKeyFromProviderId, type AgentStatus, type AppSettings, type ModelSwitchStatus, type SessionSummary } from "@pi-desktop/shared";
import type { SessionIpcDependencies } from "./session-ipc";
import type { SessionModelResolver } from "../runtime/session-model-resolution";

export type SessionModelIpcDependencies = Pick<SessionIpcDependencies,
  "registrar" | "getHost" | "getSidecar" | "acquireSessionOperation" | "activeTurns" |
  "enrichSession" | "plugins"> & {
    resolveSessionModel: SessionModelResolver;
    isTurnDispatchable: (session: string, turn: string) => boolean;
    getTurnFinalization: (session: string, turn: string) => Promise<void> | undefined;
    approvedExecutionIdsBySession: ReadonlyMap<string, string>;
  };

function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function unknownDelivery(error: unknown): boolean {
  return isRpcTimeoutError(error) || /^agent sidecar (?:exited|disposed|is unavailable|stdin is unavailable)$/.test(errorText(error));
}

function matchesSelection(value: unknown, queued: ModelSwitchStatus): value is ModelSwitchStatus {
  if (!value || typeof value !== "object") return false;
  const status = value as Record<string, unknown>;
  return status.turnId === queued.turnId && status.version === queued.version &&
    status.providerId === queued.providerId && status.modelId === queued.modelId &&
    status.thinkingLevel === queued.thinkingLevel &&
    ["queued", "applied", "failed", "unknown"].includes(String(status.state)) &&
    (status.error === undefined || typeof status.error === "string");
}

/** Persistence and runtime delivery are separate; the serializer never waits for a model request. */
export function registerSessionModelIpc(deps: SessionModelIpcDependencies): void {
  const versions = new Map<string, number>();
  deps.registrar.handle(IPC.invoke.sessionConfigureModel, async (id: unknown, config: unknown) => {
    if (typeof id !== "string" || !id.trim() || id.startsWith("native-pi:") ||
        !config || typeof config !== "object" || Array.isArray(config) ||
        Object.keys(config).some(key => !["providerId", "modelId", "thinkingLevel"].includes(key)) ||
        !("providerId" in config) || typeof config.providerId !== "string" || !config.providerId.trim() ||
        !("modelId" in config) || typeof config.modelId !== "string" || !config.modelId.trim() ||
        ("thinkingLevel" in config && config.thinkingLevel !== undefined && !isSessionThinkingLevel(config.thinkingLevel))) {
      throw new Error("Desktop model-only configuration required");
    }
    const release = await deps.acquireSessionOperation(id);
    try {
      const host = deps.getHost(); const sidecar = deps.getSidecar();
      if (!host) throw new Error("host unavailable");
      const [{ session }, settings] = await Promise.all([
        host.call<{ session: SessionSummary | null }>("session.get", { id, messageLimit: 1 }),
        host.call<AppSettings>("settings.get"),
      ]);
      if (!session) throw new Error("Session not found");
      const initialTurnId = deps.activeTurns.get(id);
      const target = await deps.resolveSessionModel(id, session, settings, {
        providerId: config.providerId, modelId: config.modelId,
        thinkingLevel: "thinkingLevel" in config && isSessionThinkingLevel(config.thinkingLevel) ? config.thinkingLevel : undefined,
      });
      const finalization = initialTurnId && deps.getTurnFinalization(id, initialTurnId);
      if (finalization) await finalization;
      const turnId = deps.activeTurns.get(id);
      if (turnId && turnId !== initialTurnId) throw new Error("Active turn changed before saving model selection");
      if (target.binding.extensionAgentKey || (turnId && session.providerId &&
          trustedExtensionAgentKeyFromProviderId(session.providerId))) {
        throw new Error("Model switching is unavailable for extension agents");
      }
      if (deps.getHost() !== host) throw new Error("host connection changed before saving model selection");
      const executionId = turnId ? deps.approvedExecutionIdsBySession.get(id) : undefined;
      const saved = await host.call<{ session: SessionSummary }>("session.configureModel", {
        id, providerId: target.provider.id, modelId: target.modelId, thinkingLevel: target.thinkingLevel,
        ...(turnId ? { turnId } : {}),
        ...(executionId ? { executionId } : {}),
      });
      deps.plugins.broadcastEvent("session:modelChanged", [{ sessionId: id,
        modelKey: `${target.provider.id}/${target.modelId}`, thinkingLevel: target.thinkingLevel }]);
      let modelSwitch: ModelSwitchStatus | undefined;
      if (turnId && deps.isTurnDispatchable(id, turnId)) {
        const version = (versions.get(id) ?? 0) + 1;
        versions.set(id, version);
        const queued: ModelSwitchStatus = { turnId, version, providerId: target.provider.id,
          modelId: target.modelId, thinkingLevel: target.thinkingLevel, state: "queued" };
        if (!sidecar || deps.getSidecar() !== sidecar || deps.getHost() !== host) {
          modelSwitch = { ...queued, state: "failed", error: "Runtime connection changed after saving model selection" };
        } else {
          // No await between the final ownership check and synchronous RPC dispatch.
          if (deps.isTurnDispatchable(id, turnId)) {
            const rollback = sidecar.stageVendorAuthBinding(id, target.provider.id, { turnId, version });
            try {
              const acknowledgement = await sidecar.call<unknown>("agent.configureModel", {
                sessionId: id, turnId, version, provider: target.binding,
                thinkingLevel: target.thinkingLevel, fastMode: target.fastMode,
              }, 5000);
              modelSwitch = matchesSelection(acknowledgement, queued) ? acknowledgement : {
                ...queued, state: "unknown", error: "Runtime returned an invalid model selection acknowledgement",
              };
            } catch (error) {
              modelSwitch = { ...queued, state: unknownDelivery(error) ? "unknown" : "failed", error: errorText(error) };
              // A failed status queried after a timeout can describe an accepted request.
              // Only a definite RPC rejection rolls back the staged grant.
              if (modelSwitch.state === "failed") rollback();
              else if (deps.getSidecar() === sidecar) {
                const response = await sidecar.call<{ status: AgentStatus }>("agent.getStatus", { sessionId: id }, 5000).catch(() => undefined);
                const status = response?.status;
                if (deps.getSidecar() === sidecar && deps.getHost() === host && deps.isTurnDispatchable(id, turnId) &&
                    status?.sessionId === id && status.currentTurnId === turnId && matchesSelection(status.modelSwitch, queued)) modelSwitch = status.modelSwitch;
              }
            }
          }
          if (deps.getSidecar() !== sidecar || deps.getHost() !== host || !deps.isTurnDispatchable(id, turnId)) modelSwitch = undefined;
        }
      }
      if (modelSwitch?.state !== "queued" && modelSwitch?.state !== "applied") {
        await deps.getSidecar()?.call("agent.invalidateCacheWarming", { sessionId: id }).catch(() => undefined);
      }
      return { session: deps.enrichSession(saved.session, target.providers.providers, settings),
        ...(modelSwitch ? { modelSwitch } : {}) };
    } finally { release(); }
  });
}
