import { CODEX_CONTEXT_STRATEGY, DEFAULT_CONTEXT_STRATEGY, pluginStrategyKey, type AppSettings } from "@pi-desktop/shared";
import { useTranslation } from "react-i18next";
import { SettingsMenuSelect, type MenuSelectOption } from "../../../components/settings/SettingsMenuSelect";
import { useAppStore } from "../../../stores/app-store";
import { SettingsCard, SettingsRow } from "../primitives";

export function ContextStrategySettings({ settings, saveSettings }: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const plugins = useAppStore((state) => state.plugins);
  const value = settings.contextStrategy ?? DEFAULT_CONTEXT_STRATEGY;
  const options: MenuSelectOption[] = [
    { id: DEFAULT_CONTEXT_STRATEGY, label: t("settings.contextPi") },
    { id: CODEX_CONTEXT_STRATEGY, label: t("settings.contextCodex") },
    ...plugins.flatMap((plugin) => (plugin.contextStrategies ?? []).map((strategy) => ({
      id: pluginStrategyKey(plugin.id, strategy.id), label: `${strategy.name} · ${plugin.name}`,
    }))),
  ];
  if (!options.some((option) => option.id === value)) {
    options.push({ id: value, label: t("settings.contextUnavailable", { id: value }), disabled: true });
  }
  return (
    <SettingsCard title={t("settings.contextManagement")}>
      <SettingsRow title={t("settings.contextStrategy")} description={t("settings.contextStrategyDesc")}>
        <SettingsMenuSelect label={t("settings.contextStrategy")} value={value} options={options}
          onChange={(contextStrategy) => void saveSettings({ contextStrategy })} />
      </SettingsRow>
    </SettingsCard>
  );
}
