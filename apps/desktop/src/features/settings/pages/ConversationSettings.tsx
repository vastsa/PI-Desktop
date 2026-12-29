/**
 * Conversation destination (D684): how a transcript is presented and how the
 * composer takes input, plus global context management.
 */
import { isSubagentStyle, resolveSubagentStyle, type AppSettings } from "@pi-desktop/shared";
import { SettingsMenuSelect } from "../../../components/settings/SettingsMenuSelect";
import { ContextStrategySettings } from "./ContextStrategySettings";
import { useTranslation } from "react-i18next";
import { SegmentedControl, SettingsToggle } from "../../../components/ui";
import { ShowThinkingRow } from "../../../components/settings/ShowThinkingRow";
import { TranscriptDisplayModeRow } from "../../../components/settings/TranscriptDisplayModeRow";
import {
  AutoCollapseThinkingRow,
} from "../../../components/settings/TranscriptFoldingRows";
import {
  ContextUsageDisplayRow,
  LargePasteThresholdRow,
  LinkOpenTargetRow,
  SettingsCard,
  SettingsRow,
} from "../primitives";

export function ConversationSettings({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  return (
    <div className="settings-stack">
      <SettingsCard title={t("settings.chatDisplay")}>
        <ShowThinkingRow settings={settings} saveSettings={saveSettings} />
        <AutoCollapseThinkingRow settings={settings} saveSettings={saveSettings} />
        <TranscriptDisplayModeRow settings={settings} saveSettings={saveSettings} />
        <ContextUsageDisplayRow settings={settings} saveSettings={saveSettings} />
        <SettingsRow
          title={t("settings.inlineVisualizations")}
          description={t("settings.inlineVisualizationsDesc")}
        >
          <SettingsToggle
            checked={settings.inlineVisualizations === true}
            label={t("settings.inlineVisualizations")}
            onChange={() =>
              void saveSettings({
                inlineVisualizations: settings.inlineVisualizations !== true,
              })
            }
          />
        </SettingsRow>
        <SettingsRow title={t("settings.subagentStyle")} description={t("settings.subagentStyleDesc")}>
          <SettingsMenuSelect label={t("settings.subagentStyle")} value={resolveSubagentStyle(settings)}
            options={[
              { id: "transcript", label: t("settings.subagentStyleTranscript") },
              { id: "rows", label: t("settings.subagentStyleRows") },
            ]}
            onChange={value => { if (isSubagentStyle(value)) void saveSettings({ subagentStyle: value }); }}
          />
        </SettingsRow>
      </SettingsCard>

      <ContextStrategySettings settings={settings} saveSettings={saveSettings} />
      <SettingsCard title={t("settings.chatInput")}>
        <SettingsRow title={t("settings.enterToSend")}>
          <SegmentedControl
            value={settings.enterToSend ? "enter" : "mod-enter"}
            onChange={(value) => void saveSettings({ enterToSend: value === "enter" })}
            options={[
              { value: "enter", label: "Enter" },
              { value: "mod-enter", label: "⌘/Ctrl+Enter" },
            ]}
            label={t("settings.enterToSend")}
            role="group"
          />
        </SettingsRow>
        <LargePasteThresholdRow settings={settings} saveSettings={saveSettings} />
        <LinkOpenTargetRow settings={settings} saveSettings={saveSettings} />
      </SettingsCard>
    </div>
  );
}
