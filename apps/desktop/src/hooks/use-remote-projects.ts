import { useEffect, useMemo, useState } from "react";
import type { RacpProjectSummary, RemoteHostSummary } from "@pi-desktop/shared";
import { api } from "../lib/api";
import { listRemoteProjects } from "../lib/remote-project-catalog";
import { useAppStore } from "../stores/app-store";

/** Lists projects across all paired RACP-WS Hosts alongside existing remote sessions. */
export function useRemoteProjects(enabled: boolean) {
  const sessions = useAppStore((state) => state.sessions);
  const [hosts, setHosts] = useState<RemoteHostSummary[]>([]);
  const [inventories, setInventories] = useState<{ hostKey: string; projects: RacpProjectSummary[] }[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    setBusy(true); setError(null);
    void (async () => {
      try {
        const result = await api.listRemoteHosts();
        if (!live) return;
        setHosts(result.hosts);
        const connected = result.hosts.filter((host) => host.connected);
        const fetched = await Promise.all(connected.map(async (host) => {
          try {
            const { projects } = await api.remoteHostProjects(host.hostKey);
            return { hostKey: host.hostKey, projects };
          } catch {
            return { hostKey: host.hostKey, projects: [] };
          }
        }));
        if (!live) return;
        setInventories(fetched);
      } catch (caught) {
        if (live) setError(caught instanceof Error ? caught.message : String(caught));
      } finally { if (live) setBusy(false); }
    })();
    return () => { live = false; };
  }, [enabled]);
  const projects = useMemo(() => listRemoteProjects(hosts, inventories, sessions), [hosts, inventories, sessions]);
  return { projects, busy, error };
}
