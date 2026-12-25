import type { PluginViewMeta, SessionSummary } from "@pi-desktop/shared";
import { isRemoteSession } from "./remote-session-safety.ts";
import { normalizeProjectPath } from "./sidebar-session-groups.ts";
import { pluginWorkPanelTab, type WorkPanelContext } from "./work-panel-tabs.ts";

function localProject(session: SessionSummary | undefined): string | null {
  return !session || isRemoteSession(session) ? null : normalizeProjectPath(session.projectPath);
}

/**
 * Keep a project-scoped plugin view on screen across a conversation switch.
 *
 * A `scope: "project"` view has one page per project, so two conversations of
 * the same project show the very same page. When the outgoing conversation's
 * panel is showing such a view and the incoming one belongs to the same
 * project, the incoming panel opens on that view (adding its tab when the
 * conversation never had it) instead of swapping to another tab: the page is
 * neither replaced nor reloaded by the switch. Any other switch leaves the
 * incoming conversation's own panel untouched.
 */
export function carryProjectPluginView({
  pluginViews,
  from,
  to,
}: {
  pluginViews: readonly PluginViewMeta[];
  from: { session: SessionSummary | undefined; context: WorkPanelContext };
  to: { session: SessionSummary | undefined; context: WorkPanelContext };
}): WorkPanelContext | null {
  if (!from.context.open || !from.session || !to.session || from.session.id === to.session.id) return null;
  if (to.context.dismissed) return null;
  const project = localProject(from.session);
  if (!project || localProject(to.session) !== project) return null;
  const active = from.context.tabs.find((tab) => tab.id === from.context.activeTabId);
  if (active?.kind !== "plugin") return null;
  const view = pluginViews.find((candidate) => candidate.ref === active.resource);
  if (view?.scope !== "project" || view.placement === "sidebar") return null;
  const entry = pluginWorkPanelTab(view.pluginId, view.viewId);
  const has = to.context.tabs.some((tab) => tab.id === entry.id);
  if (has && to.context.open && to.context.activeTabId === entry.id) return null;
  return {
    ...to.context,
    open: true,
    // A plain entry: the outgoing tab's file location belongs to that
    // conversation's request, and the shared page already shows it.
    tabs: has ? to.context.tabs : [...to.context.tabs, entry],
    activeTabId: entry.id,
  };
}
