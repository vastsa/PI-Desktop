import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { RemoteHostSummary } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { remoteHostErrorKey } from "../../lib/remote-host-errors";
import { Button, Field, Input, Select } from "../ui";
import { RemoteFolderDialog } from "./RemoteFolderDialog";

/** POSIX, or a Windows drive or UNC path: a paired RACP-WS Host may run on macOS, Linux, or Windows. */
const isAbsoluteHostPath = (path: string) => /^(\/|\\\\|[a-z]:[\\/])/i.test(path);

export type RemoteProjectSelection = { hostKey: string; hostLabel: string; path: string };

export function RemoteProjectPicker({ busy, initialHostKey, onChange, onBrowsingChange }: {
  busy: boolean;
  initialHostKey?: string;
  onChange: (selection: RemoteProjectSelection | null) => void;
  onBrowsingChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const [hosts, setHosts] = useState<RemoteHostSummary[]>([]);
  const [hostKey, setHostKey] = useState(initialHostKey ?? "");
  const [path, setPath] = useState("");
  const [loading, setLoading] = useState(true);
  const [browseOpen, setBrowseOpen] = useState(false);
  const [error, setError] = useState("");
  const selectionCallback = useRef(onChange);
  selectionCallback.current = onChange;
  const browsingCallback = useRef(onBrowsingChange);
  browsingCallback.current = onBrowsingChange;
  const host = hosts.find((item) => item.hostKey === hostKey);

  useEffect(() => {
    let active = true;
    void api.listRemoteHosts().then(({ hosts }) => {
      if (!active) return;
      const directHosts = hosts.filter((entry) => !entry.legacySsh);
      setHosts(directHosts);
      setHostKey(directHosts.find((entry) => entry.hostKey === initialHostKey)?.hostKey ?? directHosts.find((entry) => entry.connected)?.hostKey ?? directHosts[0]?.hostKey ?? "");
    }).catch((error: unknown) => {
      if (active) setError(t(remoteHostErrorKey(error)));
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; selectionCallback.current(null); browsingCallback.current(false); };
  }, [initialHostKey, t]);

  useEffect(() => {
    selectionCallback.current(host && isAbsoluteHostPath(path.trim()) ? { hostKey, hostLabel: host.label, path: path.trim() } : null);
  }, [host, hostKey, path]);

  const setBrowsing = (open: boolean) => { setBrowseOpen(open); browsingCallback.current(open); };
  return <section className="project-create-dialog-section remote-project-picker" aria-busy={loading}>
    <Field label={t("remote:projectHost")}>
      <Select aria-label={t("remote:projectHost")} value={hostKey} disabled={busy || loading} onChange={(event) => {
        selectionCallback.current(null); setPath(""); setHostKey(event.target.value); setBrowsing(false);
      }}>
        {!hosts.length ? <option value="">{t("remote:noConnectedHosts")}</option> : null}
        {hosts.map((entry) => <option key={entry.hostKey} value={entry.hostKey}>{entry.connected ? entry.label : t("remote:offlineHost", { label: entry.label })}</option>)}
      </Select>
    </Field>
    {host ? <>
      {!host.connected ? <p role="status">{t("remote:reconnectOnUse")}</p> : null}
      <Field label={t("remote:projectFolder")}>
        <div className="remote-folder-dialog-path-entry">
          <Input value={path} aria-label={t("remote:projectFolder")} placeholder={t("remote:pathPlaceholder")} disabled={busy}
            autoComplete="off" spellCheck={false} onChange={(event) => setPath(event.target.value)} />
          <Button type="button" disabled={busy} onClick={(event) => { event.currentTarget.focus(); setBrowsing(true); }}>{t("remote:browseFolders")}</Button>
        </div>
      </Field>
      {path && !isAbsoluteHostPath(path.trim()) ? <p className="remote-project-error" role="alert">{t("remote:REMOTE_ABSOLUTE_PATH_REQUIRED")}</p> : null}
    </> : null}
    {loading ? <p role="status">{t("remote:loading")}</p> : null}
    {error ? <p className="remote-project-error" role="alert">{error}</p> : null}
    {browseOpen && host ? <RemoteFolderDialog key={hostKey} hostKey={hostKey} hostLabel={host.label} initialPath={path}
      onChoose={(selected) => { setPath(selected); setBrowsing(false); }} onClose={() => setBrowsing(false)} /> : null}
  </section>;
}
