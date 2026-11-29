import { useMemo } from "react";
import type { SessionSummary } from "@pi-desktop/shared";
import { projectSessionCollaborationSidebarRows } from "../../lib/session-collaboration-sidebar";
import { getVisibleProjectSessions } from "../../lib/sidebar-project-sessions";
import { getVisibleRecentSessions } from "../../lib/sidebar-recent-sessions";
import { useSidebarCollaborations } from "./useSidebarCollaborations";

type Entry = { key: string; meta: { collapsed?: boolean }; sessions: SessionSummary[] };

/** Eligibility and reciprocal edges are computed before either list spends
 * its root quota. Children never move into or out of the quota on disclosure. */
export function useSidebarFamilyPages<T extends Entry>(recent: SessionSummary[], entries: T[], pins: ReadonlySet<string>,
  collapsed: Record<string, boolean>, expanded: Record<string, boolean>, limit: number, showRecent: boolean, showProjects: boolean) {
  const projects = useMemo(() => entries.map(entry => ({ entry, collapsedProject: entry.meta.collapsed ?? collapsed[entry.key] ?? false,
    candidates: entry.sessions.filter(s => !pins.has(s.id)) })), [entries, pins, collapsed]);
  const collaboration = useSidebarCollaborations(showRecent ? recent : null, showProjects ? projects : null);
  const recentPage = useMemo(() => getVisibleRecentSessions(projectSessionCollaborationSidebarRows(recent, collaboration), limit),
    [recent, collaboration, limit]);
  const projectPages = useMemo(() => projects.map(({ entry, collapsedProject, candidates }) => ({ entry, collapsedProject,
    ...getVisibleProjectSessions(projectSessionCollaborationSidebarRows(candidates, collaboration), expanded[entry.key] ?? false),
  })), [projects, collaboration, expanded]);
  return { collaboration, visibleRecentSessions: recentPage.visibleSessions, recentNextPageCount: recentPage.nextPageCount, projectPages };
}
