import type { AppState } from "../../stores/app-state";
import { isRemoteSession } from "../../lib/remote-session-safety";
import { pluginWorkPanelTab } from "../../lib/work-panel-tabs";
import { useTranslation } from "react-i18next";
import { IconPlug } from "../../components/icons";
import { cx } from "../../components/ui";
import { pluginViewIcon, pluginViewInitial } from "../../lib/plugin-view-icons";
import { useAppStore } from "../../stores/app-store";

function canOpenDock(state: AppState) {
  return Boolean(state.activeSessionId && !state.activeSessionId.startsWith("remote:") &&
    !isRemoteSession(state.sessions.find((session) => session.id === state.activeSessionId)));
}

/**
 * Primary-nav rows for sidebar pages and optional dock shortcuts, after built-in
 * destinations as their peers, in the host's view order. A row opens the view
 * as the center page; a second activation of the open page returns to where
 * the user came from, like the marketplace row. A long list scrolls inside its
 * own group so it never pushes the session and project lists away.
 */
export function SidebarPluginEntries({ onBeforeNavigate }: { onBeforeNavigate?: () => void }) {
  const { t } = useTranslation();
  const views = useAppStore((s) => s.pluginViews);
  const page = useAppStore((s) => s.page);
  const pluginViewRef = useAppStore((s) => s.pluginViewRef);
  const dockRef = useAppStore((s) => s.page === "chat" && s.workPanelOpen
    ? s.workPanelTabs.find((tab) => tab.id === s.activeWorkPanelTabId && tab.kind === "plugin")?.resource
    : undefined);
  const openPluginPage = useAppStore((s) => s.openPluginPage);
  const setPage = useAppStore((s) => s.setPage);
  const navBack = useAppStore((s) => s.navBack);
  const canNavBack = useAppStore((s) => s.canNavBack);
  const canDock = useAppStore(canOpenDock);
  const entries = views.filter((view) => view.placement === "sidebar" || (canDock && view.sidebarEntry));
  if (!entries.length) return null;

  return (
    <div className="sidebar-plugin-entries" role="group" aria-label={t("nav.pluginEntries")}>
      {entries.map((view) => {
        const Icon = pluginViewIcon(view.icon);
        const active = view.placement === "workPanel" ? dockRef === view.ref
          : page === "pluginView" && pluginViewRef === view.ref;
        return (
          <button
            key={view.ref}
            type="button"
            className={cx("sidebar-primary-item", active && "active")}
            data-nav="plugin-view"
            data-ref={view.ref}
            aria-current={active ? "page" : undefined}
            // Two plugins may name a view alike; the owner tells them apart.
            title={`${view.title} · ${view.pluginName}`}
            onClick={() => {
              onBeforeNavigate?.();
              if (view.placement === "workPanel") {
                setPage("chat");
                useAppStore.getState().openWorkPanelTab(pluginWorkPanelTab(view.pluginId, view.viewId));
                return;
              }
              if (active) {
                if (canNavBack()) navBack();
                else setPage("chat");
                return;
              }
              openPluginPage(view.ref);
            }}
          >
            {Icon ? (
              <Icon size={15} aria-hidden />
            ) : view.title ? (
              <span className="sidebar-plugin-initial" aria-hidden>
                {pluginViewInitial(view.title)}
              </span>
            ) : (
              <IconPlug size={15} aria-hidden />
            )}
            <span className="sidebar-primary-label">{view.title}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Whether any sidebar plugin page is available. */
export function useHasSidebarPluginEntries(): boolean {
  return useAppStore((s) => s.pluginViews.some((view) =>
    view.placement === "sidebar" || (view.sidebarEntry && canOpenDock(s))));
}
