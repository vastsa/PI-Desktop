import type { PluginDisposer, PluginResourceScope } from "@pi-desktop/plugin-sdk";

export function resourceScope(track: (cleanup: PluginDisposer) => PluginDisposer, report: (error: unknown) => void): PluginResourceScope {
  const controller = new AbortController();
  const resources = new Set<PluginDisposer>();
  const dispose = track(() => {
    controller.abort();
    for (const release of [...resources].reverse()) release();
  });
  return Object.freeze({
    signal: controller.signal,
    add(cleanup: PluginDisposer) {
      if (typeof cleanup !== "function") throw new TypeError("scope.add requires a cleanup function");
      const release = () => {
        if (!resources.delete(release)) return;
        try {
          cleanup();
        } catch (error) {
          report(error);
        }
      };
      resources.add(release);
      if (controller.signal.aborted) release();
      return release;
    },
    dispose,
  });
}
