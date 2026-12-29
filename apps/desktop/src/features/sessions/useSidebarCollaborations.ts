import { useEffect, useEffectEvent, useMemo, useState } from "react";
import type { PluginSummary, SessionCollaborationList, SessionSummary } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { createRefreshCoordinator } from "../../lib/refresh-coordinator";
import { eligibleCollaborationSessionIds, indexSidebarCollaborations, type SidebarCollaborationIndex } from "../../lib/session-collaboration-sidebar";
import { useAppStore } from "../../stores/app-store";

const EMPTY: SidebarCollaborationIndex = new Map();

export function useSidebarCollaborations(
  recent: readonly SessionSummary[] | null,
  projects: readonly { collapsedProject: boolean; candidates: SessionSummary[] }[] | null,
): SidebarCollaborationIndex {
  const plugins = useAppStore((s) => s.plugins);
  const meta = useAppStore((s) => s.sessionMeta);
  const eligible = useMemo(() => eligibleCollaborationSessionIds(plugins, [
    recent ?? [], ...(projects ?? []).filter(page => !page.collapsedProject).map(page => page.candidates),
  ], meta), [plugins, recent, projects, meta]);
  const enabled = eligible.size > 0;
  const [snapshot, setSnapshot] = useState<{ plugins: PluginSummary[]; list: SessionCollaborationList } | null>(null);
  const index = useMemo(() => enabled && snapshot?.plugins === plugins
    ? indexSidebarCollaborations(snapshot.list.sessions, eligible)
    : EMPTY, [enabled, eligible, plugins, snapshot]);
  const workerSettled = useEffectEvent((before: Record<string, boolean>, after: Record<string, boolean>) => {
    for (const [id, item] of index) {
      if (item.createdBySession && before[id] && !after[id]) return true;
    }
    return false;
  });

  useEffect(() => {
    if (!enabled) {
      setSnapshot(null);
      return;
    }
    let current = true;
    const refresh = createRefreshCoordinator(async () => {
      if (!current) return;
      try {
        const list = await api.listSessionCollaborations();
        if (current) setSnapshot({ plugins, list });
      } catch {
        if (!current) return;
        setSnapshot(null);
        console.warn("Sidebar collaboration list unavailable");
      }
    });
    const unsubscribe = api.onSessionsChanged(event => {
      if (event.reason === "session.collaboration") void refresh();
    });
    const unsubscribeRunning = useAppStore.subscribe((state, previous) => {
      if (state.runningSessions !== previous.runningSessions && workerSettled(previous.runningSessions, state.runningSessions)) {
        void refresh();
      }
    });
    void refresh();
    return () => { current = false; unsubscribe(); unsubscribeRunning(); };
  }, [enabled, plugins]);

  return index;
}
