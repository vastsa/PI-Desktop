/**
 * Banner shown above the Composer when a historical Expert session is blocked
 * (plugin uninstalled/disabled or Expert removed) or when it will smoothly
 * upgrade to the latest Expert version on the next turn (D2).
 */
import type { TFunction } from "i18next";
import { Badge, Button, Panel } from "../../components/ui";
import { useAppStore } from "../../stores/app-store";
import { useExpertsStore } from "./experts-store";

export function ExpertUnavailableBanner({
  t,
  sessionId,
}: {
  t: TFunction;
  sessionId?: string | null;
}) {
  const resolution = useExpertsStore((s) => (sessionId ? s.resolutions[sessionId] : undefined));
  const setPage = useAppStore((s) => s.setPage);

  if (!resolution || resolution.status === "exact") return null;

  if (resolution.status === "upgraded") {
    return (
      <div role="status" data-testid="expert-upgrade-notice">
        <Panel className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
          <div className="flex items-center gap-2">
            <Badge tone="neutral">{resolution.label}</Badge>
            <span>
              {t("experts.autoUpgradeNotice", {
                from: resolution.fromVersion,
                to: resolution.version,
              })}
            </span>
          </div>
        </Panel>
      </div>
    );
  }

  const messageKey =
    resolution.reason === "plugin_disabled"
      ? "experts.unavailablePluginDisabled"
      : resolution.reason === "expert_removed"
        ? "experts.unavailableRemoved"
        : "experts.unavailablePluginUninstalled";

  return (
    <div role="alert" data-testid="expert-unavailable-banner">
      <Panel className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs">
        <div className="flex flex-col gap-0.5">
          <div className="flex items-center gap-2 font-medium">
            <Badge tone="error">{t("experts.unavailableBadge")}</Badge>
            <span>{resolution.expertId}</span>
          </div>
          <span className="opacity-80">
            {t(messageKey, {
              pluginId: resolution.pluginId,
              expertId: resolution.expertId,
            })}
          </span>
        </div>
        <Button variant="secondary" size="sm" onClick={() => setPage("plugins")}>
          {t("experts.openPlugins")}
        </Button>
      </Panel>
    </div>
  );
}
