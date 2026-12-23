/**
 * Mounts once per app window and keeps its plugin renderer modules in step
 * with the plugin list and the open project (`rendererLoadSpecs`): a plugin
 * loads when it becomes eligible, reloads when the main process hands out a
 * new generation, and unloads — taking its registrations and style sheets
 * along — when it stops being eligible or the host goes away. It also hides
 * the plugins' layers while the host waits on the user's own decision.
 */
import { useEffect, useLayoutEffect } from "react";
import { sessionAwaitsDecision, useHostSafetySurfaceMounted } from "../../lib/host-safety-layer";
import { useAppStore } from "../../stores/app-store";
import { pluginLayers } from "../renderer-layers/layer-stack";
import { rendererLoadSpecs, rendererModules } from "./loader";
import { syncHostUiSlots } from "./host-ui-slots";
import "../renderer-slots/slot-shell.css";

export function PluginRendererHost(): null {
  const plugins = useAppStore((state) => state.plugins);
  const projectPath = useAppStore((state) => state.workspace?.path ?? null);
  const awaitsDecision = useAppStore(sessionAwaitsDecision);
  const safetySurfaceMounted = useHostSafetySurfaceMounted();
  const suspended = awaitsDecision || safetySurfaceMounted;

  useEffect(() => {
    const specs = rendererLoadSpecs(plugins, projectPath);
    syncHostUiSlots(plugins, projectPath);
    rendererModules.sync(specs);
  }, [plugins, projectPath]);

  useEffect(() => () => {
    syncHostUiSlots([], null);
    rendererModules.sync([]);
  }, []);

  // Before paint, so a decision never shows with a layer over it.
  useLayoutEffect(() => {
    pluginLayers.setSuspended(suspended);
  }, [suspended]);

  return null;
}
