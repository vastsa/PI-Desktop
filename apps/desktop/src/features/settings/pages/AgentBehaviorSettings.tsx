/**
 * Agent behavior destination (D684): what a new conversation starts with, and
 * what the agent is allowed to do while it runs.
 *
 * Session defaults and Execution replace the old Defaults card, which had
 * grown into the page's catch-all: it mixed these decisions with transcript
 * presentation and composer input, which are now the Conversation
 * destination.
 */
import {
  BACKGROUND_CONTINUATION_LIMITS,
  resolveBackgroundContinuationLimit,
  type AppSettings,
  type GlobalPermissionMode,
} from "@pi-desktop/shared";
import { useTranslation } from "react-i18next";
import { Button, SegmentedControl, SettingsToggle } from "../../../components/ui";
import { SettingsMenuSelect } from "../../../components/settings/SettingsMenuSelect";
import { resolveSessionAutoArchiveDays, SESSION_AUTO_ARCHIVE_DAYS } from "../../../lib/session-auto-archive";
import { ComputerUseSettings } from "../computer-use/ComputerUseSettings";
import { CommandShellRow, SettingsCard, SettingsRow } from "../primitives";

export function AgentBehaviorSettings({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  return (
    <div className="settings-stack">
      <SettingsCard
        title={t("settings.sessionDefaults")}
        caption={t("settings.sessionDefaultsCaption")}
      >
        <SettingsRow title={t("settings.mode")} description={t("settings.modeDesc")}>
          <SegmentedControl
            value={settings.defaultMode === "ptc" ? "ptc" : "agent"}
            onChange={(value) => void saveSettings({ defaultMode: value })}
            options={[
              { value: "agent", label: t("settings.modeAgent") },
              { value: "ptc", label: t("settings.modePtc") },
            ]}
            label={t("settings.mode")}
            role="group"
          />
        </SettingsRow>
        <SettingsRow
          title={t("settings.permissionMode")}
          description={t("settings.permissionModeDesc")}
        >
          <SettingsMenuSelect
            className="settings-permission-select"
            label={t("settings.permissionMode")}
            value={settings.defaultPermissionMode ?? "ask"}
            onChange={(mode) =>
              void saveSettings({
                defaultPermissionMode: mode as GlobalPermissionMode,
              })
            }
            options={[
              { id: "ask", label: t("settings.permissionModeAsk") },
              {
                id: "accept-edits",
                label: t("settings.permissionModeAcceptEdits"),
              },
              { id: "auto", label: t("settings.permissionModeAuto") },
            ]}
          />
        </SettingsRow>
        <CommandShellRow settings={settings} saveSettings={saveSettings} />
      </SettingsCard>

      <SettingsCard title={t("settings.sessions")}>
        <SettingsRow title={t("settings.sessionAutoArchive")} description={t("settings.sessionAutoArchiveDesc")}>
          <SettingsMenuSelect
            label={t("settings.sessionAutoArchive")}
            value={String(resolveSessionAutoArchiveDays(settings.sessionAutoArchiveDays) ?? "off")}
            options={[
              { id: "off", label: t("settings.sessionAutoArchiveOff") },
              ...SESSION_AUTO_ARCHIVE_DAYS.map(days => ({ id: String(days), label: t("settings.sessionAutoArchiveDays", { days }) })),
            ]}
            onChange={(id) => {
              const days = resolveSessionAutoArchiveDays(Number(id));
              if (id === "off" || days) void saveSettings({ sessionAutoArchiveDays: days ?? null });
            }}
          />
        </SettingsRow>
      </SettingsCard>

      <SettingsCard title={t("settings.execution")}>
        {settings.codemodeEnabled === true && (
          <SettingsRow title={t("settings.legacyAgentScripts")} description={t("settings.legacyAgentScriptsDesc")}>
            <Button variant="secondary" onClick={() => void saveSettings({ codemodeEnabled: false })}>
              {t("settings.disableAgentScripts")}
            </Button>
          </SettingsRow>
        )}
        <SettingsRow
          title={t("settings.foregroundCacheWarming")}
          description={t("settings.foregroundCacheWarmingDesc")}
        >
          <SettingsToggle
            checked={settings.foregroundCacheWarmingEnabled === true}
            label={t("settings.foregroundCacheWarming")}
            onChange={() => void saveSettings({ foregroundCacheWarmingEnabled: !settings.foregroundCacheWarmingEnabled })}
          />
        </SettingsRow>
        <SettingsRow title={t("settings.backgroundJobContinuation")} description={t("settings.backgroundJobContinuationDesc")}>
          <SettingsToggle
            checked={settings.backgroundJobContinuationEnabled !== false}
            label={t("settings.backgroundJobContinuation")}
            onChange={() => void saveSettings({ backgroundJobContinuationEnabled: settings.backgroundJobContinuationEnabled === false })}
          />
        </SettingsRow>
        <SettingsRow title={t("settings.backgroundContinuationLimit")} description={t("settings.backgroundContinuationLimitDesc")}>
          <SettingsMenuSelect
            label={t("settings.backgroundContinuationLimit")}
            value={String(resolveBackgroundContinuationLimit(settings.backgroundContinuationLimit))}
            options={BACKGROUND_CONTINUATION_LIMITS.map((limit) => ({ id: String(limit), label: String(limit) }))}
            onChange={(value) => void saveSettings({ backgroundContinuationLimit: Number(value) })}
          />
        </SettingsRow>
        <SettingsRow
          title={t("settings.infiniteProviderRetry")}
          description={t("settings.infiniteProviderRetryDesc")}
        >
          <SettingsToggle
            checked={settings.infiniteProviderRetry === true}
            label={t("settings.infiniteProviderRetry")}
            onChange={() => void saveSettings({ infiniteProviderRetry: settings.infiniteProviderRetry !== true })}
          />
        </SettingsRow>
      </SettingsCard>

      <ComputerUseSettings t={t} settings={settings} saveSettings={saveSettings} />
    </div>
  );
}
