import type { LanDevice } from "@pi-desktop/shared";
import { useTranslation } from "react-i18next";
import { IconSmartphone } from "../../components/icons";
import { Button, SettingsToggle } from "../../components/ui";
import { formatUpdated } from "../../lib/project-archive";

export function WebUiDevices({ devices, label, busy, revoke, setApprovals }: {
  devices: LanDevice[];
  label: string;
  busy: boolean;
  revoke: (id: string) => void;
  setApprovals: (id: string, enabled: boolean) => void;
}) {
  const { t, i18n } = useTranslation("lan");
  return (
    <ul className="lan-devices" role="list" aria-label={label}>
      {devices.map((entry) => (
        <li key={entry.id} className="lan-device">
          <span className="lan-device-icon" aria-hidden="true"><IconSmartphone size={16} /></span>
          <div className="lan-device-copy">
            <div className="lan-device-name">{entry.label}</div>
            <div className="lan-device-meta">{t("activeAt", { time: formatUpdated(entry.lastActiveAt, i18n.language) })}</div>
          </div>
          <div className="lan-device-actions">
            <div className="lan-device-approval">
              <span>{t("toolApprovals")}</span>
              <SettingsToggle checked={entry.toolApprovals === true} label={t("deviceToolApprovals", { name: entry.label })}
                disabled={busy} onChange={() => setApprovals(entry.id, !entry.toolApprovals)} />
            </div>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => revoke(entry.id)}>{t("remove")}</Button>
          </div>
        </li>
      ))}
    </ul>
  );
}
