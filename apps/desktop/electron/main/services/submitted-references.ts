import type { PluginSessionUserMessagePersisted } from "@pi-desktop/plugin-sdk";
import type { PluginRuntime } from "../plugin-runtime";

// Only opaque, namespaced IDs in the original submission are routed. Never
// forward the draft, surrounding prompt, attachment data or expanded skills.
export function routeSubmittedReferences(
  runtime: Pick<PluginRuntime, "getLoaded" | "broadcastEvent">,
  identity: PluginSessionUserMessagePersisted,
  content: string,
  active: (pluginId: string) => boolean,
): void {
  const byOwner = new Map<string, Set<string>>();
  const token = /\[\[pi-ref:([a-z0-9._-]{1,128}):([a-z][a-z0-9_-]{0,15}:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\]\]/g;
  for (const [, owner, id] of content.matchAll(token)) {
    const ids = byOwner.get(owner) ?? new Set<string>();
    if (ids.size >= 128 || (byOwner.size >= 64 && !byOwner.has(owner))) continue;
    ids.add(id);
    byOwner.set(owner, ids);
  }
  for (const [owner, ids] of byOwner) {
    const loaded = runtime.getLoaded(owner);
    if (!loaded?.ready || loaded.disposing || !loaded.manifest.renderer || !active(owner) ||
        !loaded.permissions.has("renderer.extension") || !loaded.permissions.has("session.observe")) continue;
    runtime.broadcastEvent("session:referencesSubmitted", [{ ...identity, references: [...ids] }],
      (pluginId) => owner === pluginId && active(pluginId));
  }
}
