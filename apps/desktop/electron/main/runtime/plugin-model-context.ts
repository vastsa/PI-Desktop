import type { PluginModelContextInput } from "@pi-desktop/plugin-sdk";
import { type contextProviders, instructionRuntimeId } from "./context-providers";
import { contextLease, freezeContext, type ContextCache } from "./frozen-plugin-context";

type ContextProvider = {
  pluginId: string;
  eligible: () => boolean;
  read: (input: PluginModelContextInput, signal: AbortSignal) => Promise<string | undefined>;
};

type FrozenTurn = {
  providers?: ReturnType<typeof contextProviders>;
  window?: ReturnType<typeof freezeContext>;
  turnId: string;
  hasProviders: boolean;
  controller: AbortController;
  context: Promise<{ provider: ContextProvider; text: string; revoked?: boolean }[]>;
};

/** Main owns the snapshot and answers each provider attempt from that snapshot.
 * Never refill it: a plugin enabled mid-turn starts on the next turn only. */
export function createPluginModelContext(deps: {
  isDispatchable: (sessionId: string, turnId: string) => boolean;
  projectFor: (sessionId: string) => string | null | undefined;
  inProject: (pluginId: string, projectPath: string | null) => boolean;
  instructionOwner?: (pluginId: string) => { runtimeId: string; permissions: ReadonlySet<string>; disposing?: boolean } | undefined;
  providers: (inScope: (pluginId: string) => boolean) => ContextProvider[];
  sessionProviders?: (inScope: (pluginId: string) => boolean) => ReturnType<typeof contextProviders>;
  cache?: ContextCache;
  projectId: (projectPath: string) => Promise<string | undefined>;
}) {
  const turns = new Map<string, FrozenTurn>();
  const end = (sessionId: string, turnId: string) => {
    const turn = turns.get(sessionId);
    if (turn?.turnId !== turnId) return;
    turns.delete(sessionId);
    turn.controller.abort();
  };

  const read = async (params: Record<string, unknown>) => {
    const unavailable = { contributions: [], hasProviders: true };
    const { sessionId, turnId, modelKey } = params;
    if (typeof sessionId !== "string" || typeof turnId !== "string") return unavailable;
    const projectPath = deps.projectFor(sessionId);
    if (projectPath === undefined) return unavailable;
    const owners = params.instructionOwners;
    const authorized = () => Array.isArray(owners) && owners.length > 0 && deps.projectFor(sessionId) === projectPath &&
      owners.every(owner => {
        if (typeof owner?.pluginId !== "string" || typeof owner.runtimeId !== "string") return false;
        const plugin = deps.instructionOwner?.(owner.pluginId);
        return plugin && !plugin.disposing && instructionRuntimeId(plugin) === owner.runtimeId &&
          plugin.permissions.has("agent.extension") && deps.inProject(owner.pluginId, projectPath);
      });
    const checkInstructions = owners !== undefined && !(Array.isArray(owners) && owners.length === 0);
    if (checkInstructions && !authorized()) return { ...unavailable, valid: false };
    if (params.verifyLease !== undefined) {
      if (typeof params.verifyLease !== "string" || params.anchor !== undefined || params.window !== undefined) {
        return { ...unavailable, valid: false };
      }
      if (!params.verifyLease) return { ...unavailable, valid: checkInstructions };
      const current = deps.sessionProviders?.((id) => deps.inProject(id, projectPath)) ?? [];
      return { ...unavailable, valid: current.length > 0 && contextLease(sessionId, projectPath, current) === params.verifyLease };
    }
    if (!deps.isDispatchable(sessionId, turnId)) return { ...unavailable, valid: false };
    let frozen = turns.get(sessionId);
    if (frozen?.turnId !== turnId) {
      if (frozen) end(sessionId, frozen.turnId);
      const controller = new AbortController();
      const { signal } = controller;
      const inScope = (pluginId: string) => !signal.aborted &&
        deps.isDispatchable(sessionId, turnId) && deps.projectFor(sessionId) === projectPath &&
        deps.inProject(pluginId, projectPath);
      const providers = deps.providers(inScope);
      const context = (async () => {
        const projectId = providers.length && projectPath ? await deps.projectId(projectPath) : undefined;
        const input: PluginModelContextInput = {
          sessionId, turnId,
          ...(projectId ? { projectId } : {}),
          ...(typeof modelKey === "string" && modelKey.length <= 512 ? { modelKey } : {}),
        };
        const results = await Promise.all(providers.map(async (provider) => {
          const text = await provider.read(input, signal);
          return text && provider.eligible() ? { provider, text } : undefined;
        }));
        return results.filter((entry) => entry !== undefined);
      })();
      frozen = { turnId, hasProviders: providers.length > 0, controller, context, providers: deps.sessionProviders?.(inScope) };
      turns.set(sessionId, frozen);
    }
    const { window, anchor } = params;
    if (deps.cache && frozen.providers?.length && typeof window === "string" && window.length <= 256 &&
        typeof anchor === "number" && Number.isSafeInteger(anchor) && anchor >= 0 && frozen.window?.window !== window) {
      frozen.window = freezeContext(frozen.providers, deps.cache, { sessionId, turnId }, projectPath,
        window, anchor, frozen.controller.signal);
    }
    const snapshot = frozen.window;
    const results = await frozen.context;
    const session = await snapshot?.read();
    // A permission or scope loss observed in this turn is irreversible here.
    const contributions = results.flatMap((entry) => {
      if (entry.revoked || !entry.provider.eligible()) {
        entry.revoked = true;
        return [];
      }
      return [{ pluginId: entry.provider.pluginId, text: entry.text }];
    });
    return turns.get(sessionId) === frozen && frozen.window === snapshot
      ? { contributions, hasProviders: frozen.hasProviders, ...session, ...(checkInstructions ? { valid: authorized() } : {}) } : unavailable;
  };

  return { read, end };
}
