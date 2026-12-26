import type { PluginManifest, PluginModelContextInput } from "@pi-desktop/plugin-sdk";

type Loaded = {
  manifest: PluginManifest;
  permissions: ReadonlySet<string>;
  child?: unknown;
  disposing: boolean;
  runtimeId: string;
  sessionContextKey?: string;
  sessionContextGeneration?: number;
};

export function instructionRuntimeId(plugin: { runtimeId: string; sessionContextGeneration?: number }) {
  return plugin.sessionContextGeneration ? `${plugin.runtimeId}:${plugin.sessionContextGeneration}` : plugin.runtimeId;
}

export function contextProviders<Plugin extends Loaded>(
  plugins: ReadonlyMap<string, Plugin>, inScope: (id: string) => boolean,
  kind: "modelContext" | "sessionContext",
  call: (plugin: Plugin, message: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>,
  audit?: (entry: Record<string, unknown>) => void,
) {
  const method = `agent.${kind}`;
  return [...plugins.values()].sort((left, right) => left.manifest.id.localeCompare(right.manifest.id))
    .flatMap((plugin) => {
      const pluginId = plugin.manifest.id;
      const key = kind === "sessionContext" ? plugin.sessionContextKey : undefined;
      const generation = kind === "sessionContext" ? plugin.sessionContextGeneration : undefined;
      const child = plugin.child;
      const eligible = () => plugins.get(pluginId) === plugin && !!child && child === plugin.child &&
        !plugin.disposing && plugin.permissions.has("agent.modelContext") && inScope(pluginId) &&
        (kind === "modelContext" || (!!key && plugin.sessionContextKey === key && plugin.sessionContextGeneration === generation));
      if (!plugin.manifest.contributes?.[kind] || !eligible()) return [];
      const read = async (input: PluginModelContextInput, signal: AbortSignal) => {
        if (!eligible() || signal.aborted) return;
        try {
          const result = await call(plugin, { t: "call", method, payload: input }, signal);
          if (!eligible() || signal.aborted || result === null) return;
          const text = (result as { text?: unknown } | undefined)?.text;
          if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > 4096) {
            throw Object.assign(new Error("Invalid model context contribution"), { code: "PLUGIN_INVALID_RESULT" });
          }
          return text.trim();
        } catch (error) {
          if (!signal.aborted) audit?.({ pluginId, api: method, ok: false,
            errorCode: (error as { code?: string })?.code ?? "PLUGIN_CONTEXT_FAILED", ts: Date.now() });
          return undefined;
        }
      };
      return [{ pluginId, runtimeId: plugin.runtimeId, key, generation, eligible, read }];
    }).slice(0, 8);
}
