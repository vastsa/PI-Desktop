import { useTranslation } from "react-i18next";
import type { PluginViewScope } from "@pi-desktop/shared";
import type { WorkPanelTab } from "../../lib/work-panel-tabs";
import { pluginViewIcon } from "../../lib/plugin-view-icons";
import { IconPlug } from "../icons";
import { usePluginViewSurface } from "./use-plugin-view-surface";
import { WorkTabEmpty } from "./WorkTabEmpty";

/**
 * A plugin-contributed work panel view (ADR 0104).
 *
 * This component renders only the placeholder the native view is laid over;
 * `usePluginViewSurface` owns the view's lifecycle. The view composites above
 * renderer content, so a panel-wide blocking overlay still hides it. The
 * work-panel menu temporarily blocks the active view while open, which keeps
 * the menu inside the dock without changing plugin bounds or pushing the
 * plugin body down.
 */
export function PluginViewTab({
  pluginId,
  viewId,
  title,
  icon,
  blocked = false,
  sessionId,
  openTarget,
  scope = "global",
}: {
  pluginId: string;
  viewId: string;
  title: string;
  icon?: string;
  blocked?: boolean;
  sessionId?: string;
  openTarget?: Pick<WorkPanelTab, "id" | "location" | "openRequest">;
  scope?: PluginViewScope;
}) {
  const { t } = useTranslation();
  const { surfaceRef, failed } = usePluginViewSurface({
    pluginId,
    viewId,
    blocked,
    sessionId,
    location: openTarget?.location,
    tabId: openTarget?.id,
    openRequest: openTarget?.openRequest,
    scope,
  });

  if (failed) {
    return (
      <div className="work-plugin-view">
        <WorkTabEmpty
          icon={pluginViewIcon(icon) ?? IconPlug}
          title={title}
          body={t("panel.pluginView.failed")}
        />
      </div>
    );
  }

  return (
    <div className="work-plugin-view">
      <div ref={surfaceRef} className="work-plugin-view-surface" />
    </div>
  );
}
