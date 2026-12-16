import { useEffect, useMemo, useState } from "react";
import type { PluginSummary, SessionCollaborationList, SessionSummary } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import {
  collaborationRefreshKey,
  eligibleCollaborationSessionIds,
  indexSidebarCollaborations,
  type SidebarCollaborationIndex,
} from "../../lib/session-collaboration-sidebar";
import { useAppStore } from "../../stores/app-store";

const EMPTY: SidebarCollaborationIndex = new Map();

export function useSidebarCollaborations(
  recent: readonly SessionSummary[] | null,
  projects: readonly { collapsedProject: boolean; candidates: SessionSummary[] }[] | null,
): SidebarCollaborationIndex {
  const plugins = useAppStore((s) => s.plugins);
  const sessions = useAppStore((s) => s.sessions);
  const meta = useAppStore((s) => s.sessionMeta);
  const eligible = useMemo(() => eligibleCollaborationSessionIds(plugins, [
    recent ?? [], ...(projects ?? []).filter(page => !page.collapsedProject).map(page => page.candidates),
  ], meta), [plugins, recent, projects, meta]);
  // Folded projects stay in the refresh key, so folding a group does not count
  // as a session change and triggers no host read; the snapshot is filtered in
  // render by the visible eligible set.
  const tracked = useMemo(() => eligibleCollaborationSessionIds(plugins, [
    recent ?? [], ...(projects ?? []).map(page => page.candidates),
  ], meta), [plugins, recent, projects, meta]);
  const enabled = eligible.size > 0;
  const refreshKey = useMemo(
    () => collaborationRefreshKey(sessions, tracked),
    [sessions, tracked],
  );
  const [snapshot, setSnapshot] = useState<{ plugins: PluginSummary[]; list: SessionCollaborationList } | null>(null);

  // The shell refreshes the session catalog after plugin writes and settled turns.
  // One list read per eligible-session change, not per project, row, or stream delta.
  useEffect(() => {
    if (!enabled) {
      setSnapshot(null);
      return;
    }
    let current = true;
    void api.listSessionCollaborations().then((list) => {
      if (current) setSnapshot({ plugins, list });
    }).catch(() => {
      if (!current) return;
      // Optional on older hosts. Don't leave stale groups or claims of failure on screen.
      setSnapshot(null);
      console.warn("Sidebar collaboration list unavailable");
    });
    return () => { current = false; };
  }, [enabled, plugins, refreshKey]);

  // Filter in render, not only in the effect: disabled plugins, newly hidden rows
  // and changed project scopes must never display the previous grant's projection.
  return useMemo(() => enabled && snapshot?.plugins === plugins
    ? indexSidebarCollaborations(snapshot.list.sessions, eligible)
    : EMPTY, [enabled, eligible, plugins, snapshot]);
}
