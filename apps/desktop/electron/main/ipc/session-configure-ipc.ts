import { ErrorCodes, IPC, isFastModeTier, type FastModeTier, type Mode, type SessionThinkingLevel } from "@pi-desktop/shared";
import { validateSessionBaseModeSwitch } from "../experts/expert-launch";
import type { SessionIpcDependencies } from "./session-ipc";

export type SessionConfigureIpcDependencies = Pick<SessionIpcDependencies,
  "registrar" | "getHost" | "getSidecar" | "activeTurns" | "plugins" | "sessionCapabilityContext" |
  "enrichSession" | "acquireSessionOperation" | "modeCatalog" | "getExpertServices">;

type SessionConfig = {
  mode: Mode;
  providerId?: string;
  modelId?: string;
  thinkingLevel?: SessionThinkingLevel;
  permissionMode?: "inherit" | "ask" | "accept-edits" | "auto";
  fastMode?: boolean;
  fastModeTier?: FastModeTier;
};
type ConfiguredSession = { providerId?: string; modelId?: string; thinkingLevel?: SessionThinkingLevel };

/**
 * Registers `session.configure` and returns the same write for a caller that
 * already holds the session operation. That lock is not reentrant: going
 * through the channel while holding it would wait forever.
 */
export function registerSessionConfigureIpc(deps: SessionConfigureIpcDependencies) {
  async function write(id: string, config: SessionConfig) {
    const host = deps.getHost();
    if (!host) throw new Error("host unavailable");
    await validateSessionBaseModeSwitch({
      host, registry: deps.getExpertServices?.()?.registry, sessionId: id, nextMode: config.mode, isTurnRunning: deps.activeTurns.has(id),
    });
    const modeSnapshot = await deps.modeCatalog.snapshotFor(config.mode);
    return host.call<{ session?: ConfiguredSession | null }>("session.configure", { id, ...config, ...(modeSnapshot ? { modeSnapshot } : {}) });
  }

  async function publish(id: string, config: SessionConfig, result: Awaited<ReturnType<typeof write>>) {
    if (!result.session) return result;
    await deps.getSidecar()?.call("agent.invalidateCacheWarming", { sessionId: id }).catch(() => undefined);
    const { providers, defaults } = await deps.sessionCapabilityContext();
    const session = deps.enrichSession(result.session, providers, defaults);
    if (config.providerId !== undefined || config.modelId !== undefined || config.thinkingLevel !== undefined) {
      const modelKey = session.providerId && session.modelId ? `${session.providerId}/${session.modelId}` : null;
      deps.plugins.broadcastEvent("session:modelChanged", [{ sessionId: id, modelKey, thinkingLevel: session.thinkingLevel }]);
    }
    return { ...result, session };
  }

  deps.registrar.handle(IPC.invoke.sessionConfigure, async (id: string, config: SessionConfig) => {
    if (typeof id === "string" && id.startsWith("native-pi:")) {
      throw Object.assign(new Error("Native Pi session configuration is not supported"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    }
    if (config.fastModeTier != null && !isFastModeTier(config.fastModeTier)) {
      throw Object.assign(new Error("fastModeTier must be fast or ultrafast"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    }
    if (!deps.getHost()) throw new Error("host unavailable");
    const release = await deps.acquireSessionOperation(id);
    let result: Awaited<ReturnType<typeof write>>;
    try {
      result = await write(id, config);
    } finally {
      release();
    }
    return publish(id, config, result);
  });

  return {
    configureHeldSession: async (id: string, config: SessionConfig) => publish(id, config, await write(id, config)),
  };
}
