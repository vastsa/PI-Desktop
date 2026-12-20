import { createHash } from "node:crypto";
import type { PluginModelContextInput } from "@pi-desktop/plugin-sdk";
import type { contextProviders } from "./context-providers";

type Provider = ReturnType<typeof contextProviders>[number];
type Snapshot = { text: string; anchor: number };
type Owner = { sessionId: string; projectPath: string | null; pluginId: string; key: string; window: string };
export type ContextCache = (owner: Owner & { snapshot?: Snapshot }) => Promise<Snapshot | null | undefined>;

export function sessionContextCache(call: ContextCache, failed: (pluginId: string) => void): ContextCache {
  return async (input) => {
    try {
      return await call(input);
    } catch {
      failed(input.pluginId);
      return undefined;
    }
  };
}

export function contextLease(sessionId: string, projectPath: string | null, providers: Provider[]) {
  return createHash("sha256").update(JSON.stringify([sessionId, projectPath,
    providers.map(({ pluginId, runtimeId, key, generation }) => [pluginId, runtimeId, key, generation])])).digest("hex");
}

export function freezeContext(providers: Provider[], cache: ContextCache, input: PluginModelContextInput,
  projectPath: string | null, window: string, anchor: number, signal: AbortSignal) {
  const lease = contextLease(input.sessionId, projectPath, providers);
  const snapshots = Promise.all(providers.map(async (provider) => {
    const { pluginId, key, eligible } = provider;
    if (!key || !eligible()) return;
    const owner = { pluginId, sessionId: input.sessionId, projectPath, key, window };
    const saved = await cache(owner);
    if (!eligible() || signal.aborted) return;
    if (saved !== null) return saved;
    const request = { ...input, reason: window ? "after_compaction" : "initial" };
    const text = await provider.read(request, signal);
    if (text === undefined || !eligible() || signal.aborted) return;
    return cache({ ...owner, snapshot: { text, anchor } });
  }));
  const revoked = new Set<Provider>();
  return {
    window,
    async read() {
      const values = await snapshots;
      const references = providers.flatMap((provider, index) => {
        if (!provider.eligible()) revoked.add(provider);
        const saved = values[index];
        return saved?.text && !revoked.has(provider) ? [{ ...saved, pluginId: provider.pluginId }] : [];
      });
      return { references, lease };
    },
  };
}
