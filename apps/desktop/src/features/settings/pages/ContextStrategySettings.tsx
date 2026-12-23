import { useEffect, useState } from "react";
import {
  CODEX_CONTEXT_STRATEGY,
  DEFAULT_CONTEXT_STRATEGY,
  MAX_STREAM_IDLE_TIMEOUT_SECONDS,
  MIN_STREAM_IDLE_TIMEOUT_SECONDS,
  normalizeStreamIdleTimeoutSeconds,
  pluginStrategyKey,
  type AppSettings,
} from "@pi-desktop/shared";
import { useTranslation } from "react-i18next";
import { SettingsMenuSelect, type MenuSelectOption } from "../../../components/settings/SettingsMenuSelect";
import { Input } from "../../../components/ui";
import { useAppStore } from "../../../stores/app-store";
import { SettingsCard, SettingsRow } from "../primitives";

function StreamIdleTimeoutRow({ settings, saveSettings }: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const currentSeconds = normalizeStreamIdleTimeoutSeconds(
    settings.streamIdleTimeoutSeconds,
  );
  const [draft, setDraft] = useState(String(currentSeconds));
  const showToast = useAppStore((state) => state.showToast);

  useEffect(() => {
    setDraft(String(currentSeconds));
  }, [currentSeconds]);

  const commit = async () => {
    const parsed = Number(draft.trim());
    const valid =
      Number.isInteger(parsed) &&
      (parsed === 0 ||
        (parsed >= MIN_STREAM_IDLE_TIMEOUT_SECONDS &&
          parsed <= MAX_STREAM_IDLE_TIMEOUT_SECONDS));
    const next = valid ? parsed : currentSeconds;
    setDraft(String(next));
    if (next === currentSeconds) {
      return;
    }
    try {
      await saveSettings({ streamIdleTimeoutSeconds: next });
    } catch {
      setDraft(String(currentSeconds));
      showToast(t("settings.streamIdleTimeoutSaveError"), { variant: "error" });
    }
  };

  return (
    <SettingsRow
      title={t("settings.streamIdleTimeout")}
      description={t("settings.streamIdleTimeoutDesc")}
    >
      <div className="settings-number-control">
        <Input
          type="number"
          min={0}
          max={MAX_STREAM_IDLE_TIMEOUT_SECONDS}
          step={1}
          inputMode="numeric"
          value={draft}
          aria-label={t("settings.streamIdleTimeout")}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => void commit()}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              event.currentTarget.blur();
            }
          }}
        />
      </div>
    </SettingsRow>
  );
}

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
      <StreamIdleTimeoutRow settings={settings} saveSettings={saveSettings} />
    </SettingsCard>
  );
}
