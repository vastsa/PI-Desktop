import { useTranslation } from "react-i18next";
import { IconCircleCheck } from "../../components/icons";
import { SettingsMenuSelect } from "../../components/settings/SettingsMenuSelect";
import { Button } from "../../components/ui";
import { UsageDetails } from "../chat/context-usage/UsageDetails";
import { SettingsCard, SettingsRow } from "../settings/primitives";

type ExampleKind = "usage" | "archive" | "context" | "preview" | "cookies";

function ExampleSelection({ label, value }: { label: string; value: string }) {
  return (
    <SettingsMenuSelect label={label} value={value} options={[{ id: value, label: value }]}
      onChange={() => undefined} />
  );
}

function ExampleContent({ kind }: { kind: ExampleKind }) {
  const { t } = useTranslation();
  switch (kind) {
    case "usage":
      return (
        <div className="update-card-usage-example">
          <UsageDetails usage={{ inputTokens: 1200, cacheReadTokens: 4800, outputTokens: 420, totalTokens: 6420 }} />
        </div>
      );
    case "archive":
      return (
        <SettingsCard title={t("settings.sessions")}>
          <SettingsRow title={t("settings.sessionAutoArchive")} description={t("settings.sessionAutoArchiveDesc")}>
            <ExampleSelection label={t("settings.sessionAutoArchive")} value={t("settings.sessionAutoArchiveDays", { days: 14 })} />
          </SettingsRow>
        </SettingsCard>
      );
    case "context":
      return (
        <SettingsCard title={t("settings.contextManagement")}>
          <SettingsRow title={t("settings.contextStrategy")} description={t("settings.contextStrategyDesc")}>
            <ExampleSelection label={t("settings.contextStrategy")} value={t("settings.contextCodex")} />
          </SettingsRow>
        </SettingsCard>
      );
    case "preview":
      return (
        <SettingsCard>
          <SettingsRow title={t("updates.programTitle")} description={t("updates.programJoined")}>
            <div className="flex flex-col items-end gap-1.5">
              <span className="preview-program-status">
                <IconCircleCheck size={14} aria-hidden />{t("updates.programJoinedBadge")}
              </span>
              <Button variant="secondary">{t("updates.programLeave")}</Button>
            </div>
          </SettingsRow>
        </SettingsCard>
      );
    case "cookies":
      return (
        <SettingsCard title={t("settings.browserCookies.title")}>
          <SettingsRow title={t("settings.browserCookies.profile")} description={t("settings.browserCookies.description")}>
            <ExampleSelection label={t("settings.browserCookies.profile")} value="Default" />
          </SettingsRow>
          <SettingsRow title={t("settings.browserCookies.importAction")} description={t("settings.browserCookies.keychainHint")}>
            <Button variant="secondary">{t("settings.browserCookies.import")}</Button>
          </SettingsRow>
          <SettingsRow title={t("settings.browserCookies.clearTitle")} description={t("settings.browserCookies.clearHint")}>
            <Button variant="secondary">{t("settings.browserCookies.clear")}</Button>
          </SettingsRow>
        </SettingsCard>
      );
  }
}

export function ReleaseExamples({ kind }: { kind: ExampleKind }) {
  return <div className="update-card-example" inert><ExampleContent kind={kind} /></div>;
}
