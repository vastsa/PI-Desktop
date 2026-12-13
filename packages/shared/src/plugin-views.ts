import type { PluginViewPlacement } from "./types/plugins.js";

type PlacedView = { placement?: PluginViewPlacement };

/**
 * Views the work panel offers: its tool menu, tabs, file and plan targets and
 * the transcript selection menu. The one place that decides which views dock.
 */
export function workPanelViews<T extends PlacedView>(views: readonly T[]): T[] {
  return views.filter((view) => view.placement !== "sidebar");
}

/** Views the sidebar lists as full-page destinations, in the host's order. */
export function sidebarViews<T extends PlacedView>(views: readonly T[]): T[] {
  return views.filter((view) => view.placement === "sidebar");
}
