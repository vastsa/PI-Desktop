import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { ModeCatalogEntry } from "@pi-desktop/shared";
import { SettingsToggle } from "../../components/ui";
import { useAppStore } from "../../stores/app-store";
import { modesApi } from "./modes-api";
import { modeErrorMessage } from "./mode-run-model";
import { loadModeCatalog } from "./modes-store";

export function ModeEnabledToggle({ entry, disabled }: { entry: ModeCatalogEntry; disabled: boolean }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const showToast = useAppStore((state) => state.showToast);
  const change = async () => {
    setBusy(true);
    try {
      await loadModeCatalog(() => modesApi.setEnabled(entry.id, !entry.enabled));
    } catch (error) {
      showToast(modeErrorMessage(t, error), { variant: "error" });
    } finally {
      setBusy(false);
    }
  };
  return <SettingsToggle checked={entry.enabled} disabled={disabled} busy={busy}
    label={t("settings.enableCapability", { name: entry.label || entry.id })} onChange={() => void change()} />;
}
