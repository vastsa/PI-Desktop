import { DEVICE_ACCESS_LEVELS, deviceAccessLevel, type DeviceAccessLevel, type LanDevice, type RacpRole } from "@pi-desktop/shared";
import { useTranslation } from "react-i18next";
import { IconSmartphone } from "../../components/icons";
import { SettingsMenuSelect } from "../../components/settings/SettingsMenuSelect";
import { Button } from "../../components/ui";
import { formatUpdated } from "../../lib/project-archive";

const LEVELS = Object.keys(DEVICE_ACCESS_LEVELS) as DeviceAccessLevel[];

export function WebUiDevices({ devices, label, busy, revoke, setRoles }: {
  devices: LanDevice[];
  label: string;
  busy: boolean;
  revoke: (id: string) => void;
  setRoles: (id: string, roles: RacpRole[]) => void;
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
            <SettingsMenuSelect
              label={t("deviceAccess", { name: entry.label })}
              value={deviceAccessLevel(entry.roles)}
              disabled={busy}
              options={LEVELS.map((id) => ({ id, label: t(`access.${id}`) }))}
              onChange={(id) => setRoles(entry.id, [...DEVICE_ACCESS_LEVELS[id as DeviceAccessLevel]])}
            />
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => revoke(entry.id)}>{t("remove")}</Button>
          </div>
        </li>
      ))}
    </ul>
  );
}
