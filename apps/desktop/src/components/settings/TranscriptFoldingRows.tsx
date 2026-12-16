import { useTranslation } from "react-i18next";
import type { AppSettings } from "@pi-desktop/shared";
import { resolveShowThinking } from "../../lib/thinking-visibility";
import { resolveAutoCollapseThinking } from "../../lib/transcript-folding";
import { SettingsRow } from "../../features/settings/primitives";
import { SettingsToggle } from "../ui";

/** Fold reasoning that is no longer streaming. */
export function AutoCollapseThinkingRow({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  // With `Show thinking` off no completed reasoning renders at all, so the
  // switch would have nothing to act on.
  if (!resolveShowThinking(settings)) return null;
  const collapse = resolveAutoCollapseThinking(settings);
  return (
    <SettingsRow
      nested
      title={t("settings.autoCollapseThinking")}
      description={t("settings.autoCollapseThinkingDesc")}
    >
      <SettingsToggle
        checked={collapse}
        label={t("settings.autoCollapseThinking")}
        onChange={() => void saveSettings({ autoCollapseThinking: !collapse })}
      />
    </SettingsRow>
  );
}
