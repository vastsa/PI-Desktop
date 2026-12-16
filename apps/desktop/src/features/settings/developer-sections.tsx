import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AppSettings, CloseBehavior } from "@pi-desktop/shared";
import { useAppStore } from "../../stores/app-store";
import { api } from "../../lib/api";
import { Button, SegmentedControl, SettingsToggle } from "../../components/ui";
import { SettingsCard, SettingsRow } from "./primitives";

export function DeveloperSection({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const showToast = useAppStore((s) => s.showToast);
  const enabled = settings.developerMode === true;

  const openConsole = async () => {
    try {
      await api.toggleDevTools(true);
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), { variant: "error" });
    }
  };

  return (
    <SettingsCard title={t("settings.developer")}>
      <SettingsRow
        title={t("settings.developerMode")}
        description={t("settings.developerModeDesc")}
      >
        <SettingsToggle
          checked={enabled}
          label={t("settings.developerMode")}
          onChange={() => void saveSettings({ developerMode: !enabled })}
        />
      </SettingsRow>
      <SettingsRow
        title={t("settings.devTools")}
        description={enabled ? undefined : t("settings.devToolsDisabledHint")}
      >
        <Button variant="secondary" disabled={!enabled} onClick={() => void openConsole()}>
          {t("settings.openDevTools")}
        </Button>
      </SettingsRow>
    </SettingsCard>
  );
}
/**
 * Windows/Linux only: how closing the main window behaves. The first close
 * prompts once (main-process dialog); the remembered choice can be changed
 * here between tray and quit, but never reverted to prompting.
 */
type LoginMode = "off" | "window" | "tray";

export function LoginStartupSection() {
  const { t } = useTranslation();
  const [mode, setMode] = useState<LoginMode | null>(null);
  const [saving, setSaving] = useState(false);
  const showToast = useAppStore((state) => state.showToast);
  useEffect(() => {
    let active = true;
    void api.getLoginStartup().then(({ mode }) => {
      if (active) setMode(mode);
    }).catch(() => {
      if (active) showToast(t("settings.loginError"), { variant: "error" });
    });
    return () => { active = false; };
  }, [showToast, t]);
  if (mode === null) return null;
  const choose = async (value: LoginMode) => {
    if (saving || mode === value) return;
    setSaving(true);
    try {
      setMode((await api.setLoginStartup(value)).mode);
    } catch {
      showToast(t("settings.loginError"), { variant: "error" });
    } finally {
      setSaving(false);
    }
  };
  return (
    <SettingsCard title={t("settings.loginTitle")}>
      <SettingsRow title={t("settings.loginTitle")} description={t("settings.loginHint")}>
        <SegmentedControl<LoginMode>
          value={mode}
          disabled={saving}
          label={t("settings.loginTitle")}
          onChange={(next) => void choose(next)}
          options={[
            { value: "off", label: t("settings.loginOff") },
            { value: "window", label: t("settings.loginWindow") },
            { value: "tray", label: t("settings.loginTray") },
          ]}
        />
      </SettingsRow>
    </SettingsCard>
  );
}

export function CloseBehaviorSection() {
  const { t } = useTranslation();
  const [behavior, setBehavior] = useState<CloseBehavior | null>(null);
  const showToast = useAppStore((state) => state.showToast);

  useEffect(() => {
    let cancelled = false;
    void api
      .getCloseBehavior()
      .then(({ behavior: next }) => {
        if (!cancelled) setBehavior(next);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  // The "ask" state (unset) is transient and cannot be re-selected: once a
  // choice is made it is remembered permanently. An unset preference shows
  // no active option.
  const options: [CloseBehavior, string][] = [
    ["tray", "settings.closeBehaviorTray"],
    ["quit", "settings.closeBehaviorQuit"],
  ];

  const choose = async (next: CloseBehavior) => {
    try {
      await api.setCloseBehavior(next);
      setBehavior(next);
    } catch {
      showToast(t("settings.closeBehaviorSaveError"), { variant: "error" });
    }
  };

  return (
    <SettingsCard title={t("settings.closeBehaviorTitle")}>
      <SettingsRow
        title={t("settings.closeBehaviorTitle")}
        description={t("settings.closeBehaviorDesc")}
      >
        <SegmentedControl<CloseBehavior>
          value={behavior ?? ("" as CloseBehavior)}
          onChange={(value) => void choose(value)}
          options={options.map(([value, labelKey]) => ({ value, label: t(labelKey) }))}
          label={t("settings.closeBehaviorTitle")}
        />
      </SettingsRow>
    </SettingsCard>
  );
}
