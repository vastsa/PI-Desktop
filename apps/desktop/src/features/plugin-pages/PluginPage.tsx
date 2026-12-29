import { sidebarViews, type PluginViewMeta } from "@pi-desktop/shared";
import { useTranslation } from "react-i18next";
import { IconClose, IconPlug } from "../../components/icons";
import { Button, TooltipButton } from "../../components/ui";
import { usePluginViewSurface } from "../../components/workpanel/use-plugin-view-surface";
import { WorkTabEmpty } from "../../components/workpanel/WorkTabEmpty";
import { useBlockingOverlayActive } from "../../lib/blocking-overlay";
import type { PluginViewOpenIntent } from "../../lib/plugin-view-open-request";
import { pluginViewIcon } from "../../lib/plugin-view-icons";
import { useAppStore } from "../../stores/app-store";

/**
 * A sidebar plugin view shown as the center page (`placement: "sidebar"`).
 *
 * The page follows the view's scope: a global page is the same everywhere, a
 * project page is the current project's, and a session page is the selected
 * conversation's.
 *
 * The host draws the title row, so every plugin page shares one header shape;
 * the plugin owns only the surface below it. The surface is the same native
 * view a work panel tab hosts, and since only one plugin surface is on screen
 * at a time the work panel is hidden while this route is open.
 */
export function PluginPage({
  viewRef,
  searchOpen = false,
}: {
  viewRef: string | null;
  searchOpen?: boolean;
}) {
  const { t } = useTranslation();
  const views = useAppStore((s) => s.pluginViews);
  const view = sidebarViews(views).find((candidate) => candidate.ref === viewRef);
  const sessionId = useAppStore((s) => {
    const id = s.activeSessionId;
    return id && !id.startsWith("remote:") ? id : undefined;
  });
  const hasProject = useAppStore((s) => Boolean(s.workspace?.path) && !s.workspace?.remote);
  const pageLocation = useAppStore((s) => s.pluginPageLocation);
  const pageOpenRequest = useAppStore((s) => s.pluginPageOpenIntent);
  const closePage = () => {
    const state = useAppStore.getState();
    if (state.canNavBack()) state.navBack();
    else state.setPage("chat");
  };

  if (!view) {
    return (
      <div className="plugin-page">
        <WorkTabEmpty icon={IconPlug} title={t("nav.pluginPages")} body={t("nav.pluginPageUnavailable")} />
      </div>
    );
  }

  const Icon = pluginViewIcon(view.icon) ?? IconPlug;
  // A scoped page serves the current project or conversation; without one
  // there is no page to show, which is a state, not a load failure.
  const missingContext =
    view.scope === "project" && !hasProject
      ? t("nav.pluginPageNeedsProject")
      : view.scope === "session" && !sessionId
        ? t("nav.pluginPageNeedsSession")
        : null;
  return (
    <div className="plugin-page" data-plugin-page={view.ref} role="region" aria-label={view.title}>
      <header className="plugin-page-header">
        <span className="plugin-page-icon" aria-hidden>
          <Icon size={15} />
        </span>
        <h1 className="plugin-page-title">{view.title}</h1>
        <span className="plugin-page-owner">{view.pluginName}</span>
        <TooltipButton
          type="button"
          className="plugin-page-close title-nav-btn no-drag"
          tooltip={t("common.close")}
          ariaLabel={t("common.close")}
          onClick={closePage}
        >
          <IconClose size={15} />
        </TooltipButton>
      </header>
      <div className="plugin-page-body">
        {missingContext ? (
          <WorkTabEmpty icon={Icon} title={view.title} body={missingContext} />
        ) : (
          <PluginPageSurface
            key={view.ref}
            view={view}
            // A global page serves no conversation, so switching one must not
            // touch it.
            sessionId={view.scope === "global" ? undefined : sessionId}
            searchOpen={searchOpen}
            location={pageLocation ?? undefined}
            openRequest={pageOpenRequest}
          />
        )}
      </div>
    </div>
  );
}

function PluginPageSurface({
  view,
  sessionId,
  searchOpen,
  location,
  openRequest,
}: {
  view: PluginViewMeta;
  sessionId?: string;
  searchOpen: boolean;
  location?: string;
  openRequest: PluginViewOpenIntent | null;
}) {
  const { t } = useTranslation();
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const blockingOverlayActive = useBlockingOverlayActive();
  const { surfaceRef, failed, retry } = usePluginViewSurface({
    pluginId: view.pluginId,
    viewId: view.viewId,
    scope: view.scope,
    sessionId,
    location,
    openRequest: openRequest ?? undefined,
    // Native views composite above renderer content, so the page steps aside
    // for every host overlay and comes back when it closes.
    blocked: searchOpen || settingsOpen || blockingOverlayActive,
  });

  if (failed) {
    return (
      <div className="work-plugin-view">
        <WorkTabEmpty icon={pluginViewIcon(view.icon) ?? IconPlug} title={view.title} body={t("pluginPage.failed")}>
          <Button size="sm" className="plugin-page-retry" onClick={retry}>
            {t("pluginPage.retry")}
          </Button>
        </WorkTabEmpty>
      </div>
    );
  }

  return (
    <div className="work-plugin-view">
      <div ref={surfaceRef} className="work-plugin-view-surface" />
    </div>
  );
}
