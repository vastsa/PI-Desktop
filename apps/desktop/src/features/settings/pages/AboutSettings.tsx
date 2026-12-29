/**
 * Info destination: what is installed, how it updates, and the two ways out of
 * a problem (logs, bug report). The Developer card stays here because the
 * things it unlocks are diagnostics, not preferences.
 */
import type { AppSettings } from "@pi-desktop/shared";
import { useTranslation } from "react-i18next";
import { api } from "../../../lib/api";
import { isRemoteClient } from "../../../lib/client-surface";
import { useAppStore } from "../../../stores/app-store";
import { Button } from "../../../components/ui";
import { UpdatesRow } from "../agent-sections";
import { DeveloperSection } from "../developer-sections";
import { SettingsCard, SettingsRow } from "../primitives";
import { useStartupGuideRequest } from "../../startup/startup-guide-request";
import {
  RELEASE_UPDATE_CARDS,
  updateCardReleaseList,
} from "../../updates/update-card-content";
import { useUpdateCardsRequest } from "../../updates/update-cards-request";

export function AboutSettings({
  settings,
  saveSettings,
}: {
  settings: AppSettings | null;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  /** The rest opens windows, folders or a browser on the computer. */
  const remote = isRemoteClient();
  const version = useAppStore((s) => s.version);
  const language = i18n.resolvedLanguage ?? i18n.language;
  // Only releases that actually ship cards are listed: newest first, capped,
  // and independent of whether the automatic first-show already ran.
  const releases = updateCardReleaseList(RELEASE_UPDATE_CARDS, language);
  return (
    <div className="settings-stack">
      <div className="settings-about-hero">
        <div className="settings-about-hero-name">{version?.name || "PI-Desktop"}</div>
        <div className="settings-about-hero-version">
          {t("settings.aboutVersion", { version: version?.version ?? "" })}
        </div>
        {settings?.developerMode === true && !remote ? (
          <div className="settings-about-hero-meta">
            protocol {version?.protocolVersion} · host {version?.hostVersion}
          </div>
        ) : null}
      </div>
      {releases.length > 0 && !remote ? (
        <SettingsCard title={t("updateCards.listTitle")}>
          {releases.map((release) => (
            <SettingsRow
              key={release.id}
              title={release.id}
              description={t("updateCards.listCount", { cards: release.copy.cards.length })}
              detail={release.upcoming ? t("updateCards.listUpcoming") : undefined}
            >
              <Button
                variant="secondary"
                data-action={`open-update-cards-${release.id}`}
                onClick={() => {
                  // The cards are not a modal: they need the dialog layer, so
                  // Settings closes and the release opens behind it.
                  useAppStore.getState().closeSettings();
                  useUpdateCardsRequest.getState().request(release.id);
                }}
              >
                {t("updateCards.listOpen")}
              </Button>
            </SettingsRow>
          ))}
        </SettingsCard>
      ) : null}
      <UpdatesRow
        currentVersion={version?.version}
        settings={settings}
        saveSettings={saveSettings}
      />
      {remote ? null : <SettingsCard>
        <SettingsRow title={t("settings.startupGuide")}>
          <Button
            variant="secondary"
            data-action="replay-startup-guide"
            onClick={() => useStartupGuideRequest.getState().request()}
          >
            {t("settings.openStartupGuide")}
          </Button>
        </SettingsRow>
        <SettingsRow title={t("settings.logs")}>
          <Button variant="secondary" onClick={() => void api.openLogs()}>
            {t("settings.openLogs")}
          </Button>
        </SettingsRow>
        <SettingsRow title={t("settings.feedback")}>
          <Button
            variant="secondary"
            onClick={() => void api.openFeedback().catch(() => undefined)}
          >
            {t("settings.openFeedback")}
          </Button>
        </SettingsRow>
      </SettingsCard>}

      {settings && !remote && (
        <DeveloperSection settings={settings} saveSettings={saveSettings} />
      )}
    </div>
  );
}
