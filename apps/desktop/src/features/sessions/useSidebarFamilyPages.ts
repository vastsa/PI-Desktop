import { useMemo } from "react";
import type { SessionSummary } from "@pi-desktop/shared";
import { projectSessionCollaborationSidebarRows } from "../../lib/session-collaboration-sidebar";
import { getVisibleProjectSessions } from "../../lib/sidebar-project-sessions";
import { getVisibleRecentSessions } from "../../lib/sidebar-recent-sessions";
import { useSidebarCollaborations } from "./useSidebarCollaborations";

type Entry = { key: string; meta: { collapsed?: boolean }; sessions: SessionSummary[] };

export type SidebarFamilyPagesInput<T extends Entry> = {
  recent: SessionSummary[];
  entries: T[];
  pins: ReadonlySet<string>;
  collapsed: Record<string, boolean>;
  expanded: Record<string, boolean>;
  /** Rows the Recent section has been asked to show. */
  limit: number;
  /** Rows per "load more" step; the user's configured page size (#2714). */
  pageSize: number;
  /** The Recent section is folded, so its page is not worth computing. */
  recentCollapsed: boolean;
  showRecent: boolean;
  showProjects: boolean;
};

/** Eligibility and reciprocal edges are computed before either list spends
 * its root quota. Children never move into or out of the quota on disclosure. */
export function useSidebarFamilyPages<T extends Entry>({
  recent, entries, pins, collapsed, expanded, limit, pageSize, recentCollapsed, showRecent, showProjects,
}: SidebarFamilyPagesInput<T>) {
  const projects = useMemo(() => entries.map(entry => ({ entry, collapsedProject: entry.meta.collapsed ?? collapsed[entry.key] ?? false,
    candidates: entry.sessions.filter(s => !pins.has(s.id)) })), [entries, pins, collapsed]);
  const collaboration = useSidebarCollaborations(showRecent && !recentCollapsed ? recent : null, showProjects ? projects : null);
  // A folded section renders no rows, so its page — including the
  // collaboration projection over every recent session — is skipped rather
  // than computed and thrown away.
  const recentPage = useMemo(() => recentCollapsed
    ? { visibleSessions: [] as ReturnType<typeof projectSessionCollaborationSidebarRows>, nextPageCount: 0 }
    : getVisibleRecentSessions(projectSessionCollaborationSidebarRows(recent, collaboration), limit, pageSize),
    [recent, collaboration, limit, pageSize, recentCollapsed]);
  const projectPages = useMemo(() => projects.map(({ entry, collapsedProject, candidates }) => ({ entry, collapsedProject,
    ...getVisibleProjectSessions(projectSessionCollaborationSidebarRows(candidates, collaboration), expanded[entry.key] ?? false),
  })), [projects, collaboration, expanded]);
  return { collaboration, visibleRecentSessions: recentPage.visibleSessions, recentNextPageCount: recentPage.nextPageCount, projectPages };
}
