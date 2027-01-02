import type { SessionSummary } from "@pi-desktop/shared";
import { isRemoteSession } from "./remote-session-safety.ts";
import { listableSessions } from "./session-origin.ts";
import type { ProjectMeta, SessionMeta } from "./sidebar-preferences";
import { normalizeProjectPath } from "../../shared/project-path.ts";
export { normalizeProjectPath };

export function sessionMatchesProject(
  session: Pick<SessionSummary, "projectPath"> & Partial<Pick<SessionSummary, "source" | "id">>,
  projectPath?: string | null,
): boolean {
  if (session.source === "remote" || session.id?.startsWith("remote:")) return false;
  return normalizeProjectPath(session.projectPath) === normalizeProjectPath(projectPath);
}

/** Return normalized project paths belonging to sessions added by a refresh. */
export function projectPathsForNewSessions(
  previousSessions: readonly Pick<SessionSummary, "id">[],
  nextSessions: readonly (Pick<SessionSummary, "id" | "projectPath"> & Partial<Pick<SessionSummary, "source">>)[],
): string[] {
  const previousIds = new Set(previousSessions.map((session) => session.id));
  const paths = new Set<string>();
  for (const session of nextSessions) {
    if (isRemoteSession(session)) continue;
    if (previousIds.has(session.id)) continue;
    const path = normalizeProjectPath(session.projectPath);
    if (path) paths.add(path);
  }
  return [...paths];
}

export function groupSidebarSessions(
  sessions: SessionSummary[],
  projectPath?: string | null,
): {
  projectSessions: SessionSummary[];
  temporarySessions: SessionSummary[];
} {
  const normalizedProjectPath = normalizeProjectPath(projectPath);

  return {
    projectSessions: normalizedProjectPath
      ? sessions.filter(
          (session) => normalizeProjectPath(session.projectPath) === normalizedProjectPath,
        )
      : [],
    temporarySessions: sessions.filter(
      (session) => normalizeProjectPath(session.projectPath) === null,
    ),
  };
}

export function sessionArchived(session: SessionSummary, meta: SessionMeta | undefined): boolean {
  return Boolean(meta?.archived || (session as SessionSummary & { archived?: boolean }).archived);
}

export function sessionPinned(session: SessionSummary, meta: SessionMeta | undefined): boolean {
  return Boolean(meta?.pinned || (session as SessionSummary & { pinned?: boolean }).pinned);
}

/** Pins are global shortcuts; project retention and dates do not limit discovery. */
export function getGlobalPinnedSessions(
  sessions: SessionSummary[],
  sessionMeta: Record<string, SessionMeta>,
  projectMeta: Record<string, ProjectMeta>,
  showArchived: boolean,
): SessionSummary[] {
  return sessions.filter((session) => {
    if (!sessionPinned(session, sessionMeta[session.id])) return false;
    const path = normalizeProjectPath(session.projectPath);
    const project = path ? (projectMeta[path] ?? projectMeta[session.projectPath!]) : undefined;
    return (
      showArchived || (!sessionArchived(session, sessionMeta[session.id]) && !project?.archived)
    );
  });
}

export function projectMetaFor(
  path: string,
  projectMeta: Record<string, ProjectMeta>,
): ProjectMeta {
  return projectMeta[normalizeProjectPath(path) || path] ?? projectMeta[path] ?? {};
}

/** Whether turning on Show archived can reveal a row in an enabled sidebar list.
 * Closed project history remains accessible elsewhere, but must not create a
 * misleading sidebar entry unless a global pin or remote group can reveal it.
 */
export function hasRevealableSidebarArchive({
  sessions,
  sessionMeta,
  projectMeta,
  openProjectPaths,
  workspacePath,
  showRecent,
  showProjects,
  showPinned,
}: {
  sessions: SessionSummary[];
  sessionMeta: Record<string, SessionMeta>;
  projectMeta: Record<string, ProjectMeta>;
  openProjectPaths: readonly string[];
  workspacePath?: string | null;
  showRecent: boolean;
  showProjects: boolean;
  showPinned: boolean;
}): boolean {
  const retainedProjects = new Map<string, ProjectMeta>();
  for (const path of [...openProjectPaths, workspacePath]) {
    const key = normalizeProjectPath(path);
    if (key && path && !retainedProjects.has(key)) {
      retainedProjects.set(key, projectMetaFor(path, projectMeta));
    }
  }
  if (showProjects && [...retainedProjects.values()].some((meta) => meta.archived)) {
    return true;
  }

  const candidates = listableSessions(sessions);
  if (showPinned &&
    getGlobalPinnedSessions(candidates, sessionMeta, projectMeta, true).length >
    getGlobalPinnedSessions(candidates, sessionMeta, projectMeta, false).length) {
    return true;
  }

  return candidates.some((session) => {
    const path = normalizeProjectPath(session.projectPath);
    const retained = path ? retainedProjects.get(path) : undefined;
    const archived = sessionArchived(session, sessionMeta[session.id]);
    if (retained && (showRecent || showProjects) &&
      (archived || retained.archived)) {
      return true;
    }
    if (!archived) return false;
    const remote = isRemoteSession(session);
    return (showRecent && !path && !(remote && session.remoteProjectId)) ||
      (showProjects && remote && Boolean(session.remoteHostKey && session.remoteProjectId));
  });
}
