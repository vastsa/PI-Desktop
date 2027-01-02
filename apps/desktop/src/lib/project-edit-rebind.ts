import type { ProjectGroupRecord, ProjectWorkspace, SessionSummary } from "@pi-desktop/shared";
import { normalizeProjectName, type ProjectMeta } from "./sidebar-preferences";
import { normalizeProjectPath } from "./sidebar-session-groups";

export type ProjectRebindInput = {
  previousPath: string;
  group: ProjectGroupRecord;
  sessions: readonly SessionSummary[];
  openProjectPaths: readonly string[];
  openProjects: readonly ProjectWorkspace[];
  projectMeta: Record<string, ProjectMeta>;
  activeProjectPath: string | null;
  workspace: ProjectWorkspace | null;
};

export type ProjectRebindResult = {
  openProjectPaths: string[];
  openProjects: ProjectWorkspace[];
  projectMeta: Record<string, ProjectMeta>;
  activeProjectPath: string | null;
  workspace: ProjectWorkspace | null;
  /** True when the old path held no chats and was replaced in place. */
  replacedPrevious: boolean;
  /** True when the active workspace followed the promoted primary folder. */
  reboundActiveWorkspace: boolean;
  normalizedName: string;
};

function dedupePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const path of paths) {
    const key = normalizeProjectPath(path);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function dedupeWorkspaces(workspaces: readonly ProjectWorkspace[]): ProjectWorkspace[] {
  const seen = new Set<string>();
  const out: ProjectWorkspace[] = [];
  for (const ws of workspaces) {
    const key = normalizeProjectPath(ws.path);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(ws);
  }
  return out;
}

/**
 * Reconcile sidebar and workspace state after `ProjectEditDialog` saves a
 * project group (#3257).
 *
 * - Same primary folder: renames the entry in place.
 * - Primary folder changed and previous folder owns no sessions: replaces the
 *   previous folder in-place across sidebar open list, metadata, and active
 *   workspace so no duplicate project appears and the edited project stays
 *   visible in the left sidebar.
 * - Primary folder changed while previous folder still owns sessions, is still
 *   a root of the edited group, and has an open sidebar row: keeps that row as
 *   the single sidebar row for the project and renames it (#3381).
 * - Primary folder changed while previous folder still owns sessions but was
 *   detached from the group: keeps the previous folder open so its existing
 *   chats stay reachable (#2469), and opens the promoted primary right beside
 *   it so the edited project is never hidden from the sidebar.
 */
export function rebindEditedProjectState(input: ProjectRebindInput): ProjectRebindResult {
  const prevKey = normalizeProjectPath(input.previousPath);
  const nextPath = input.group.primaryPath;
  const nextKey = normalizeProjectPath(nextPath);
  const normalizedName = normalizeProjectName(input.group.name) || input.group.name.trim();

  if (!nextKey) {
    return {
      openProjectPaths: [...input.openProjectPaths],
      openProjects: [...input.openProjects],
      projectMeta: { ...input.projectMeta },
      activeProjectPath: input.activeProjectPath,
      workspace: input.workspace,
      replacedPrevious: false,
      reboundActiveWorkspace: false,
      normalizedName,
    };
  }

  if (!prevKey || prevKey === nextKey) {
    return {
      openProjectPaths: [...input.openProjectPaths],
      openProjects: input.openProjects.map((project) =>
        normalizeProjectPath(project.path) === nextKey
          ? { ...project, name: normalizedName }
          : project,
      ),
      projectMeta: {
        ...input.projectMeta,
        [nextKey]: { ...(input.projectMeta[nextKey] || {}), name: normalizedName },
      },
      activeProjectPath: input.activeProjectPath,
      workspace:
        input.workspace && normalizeProjectPath(input.workspace.path) === nextKey
          ? { ...input.workspace, name: normalizedName }
          : input.workspace,
      replacedPrevious: false,
      reboundActiveWorkspace: false,
      normalizedName,
    };
  }

  const previousHasSessions = input.sessions.some(
    (session) => normalizeProjectPath(session.projectPath) === prevKey,
  );
  const previousWasOpen = input.openProjectPaths.some(
    (path) => normalizeProjectPath(path) === prevKey,
  );
  const nextWorkspaceBase =
    input.openProjects.find((project) => normalizeProjectPath(project.path) === nextKey) ??
    ({
      path: nextPath,
      name: normalizedName,
      ...(input.group.remote ? { remote: input.group.remote } : {}),
    } satisfies ProjectWorkspace);
  const nextWorkspace: ProjectWorkspace = {
    ...nextWorkspaceBase,
    path: nextPath,
    name: normalizedName,
  };

  if (!previousHasSessions) {
    const mappedPaths = previousWasOpen
      ? input.openProjectPaths.map((path) =>
          normalizeProjectPath(path) === prevKey ? nextKey : path,
        )
      : [...input.openProjectPaths];
    const openProjectPaths = dedupePaths(mappedPaths);

    const mappedProjects = input.openProjects.map((project) =>
      normalizeProjectPath(project.path) === prevKey ? nextWorkspace : project,
    );
    if (previousWasOpen && !mappedProjects.some((p) => normalizeProjectPath(p.path) === nextKey)) {
      mappedProjects.push(nextWorkspace);
    }
    const openProjects = dedupeWorkspaces(mappedProjects);

    const projectMeta: Record<string, ProjectMeta> = { ...input.projectMeta };
    const prevMeta = projectMeta[prevKey];
    const existingNextMeta = projectMeta[nextKey];
    delete projectMeta[prevKey];
    projectMeta[nextKey] = {
      ...(prevMeta || {}),
      ...(existingNextMeta || {}),
      name: normalizedName,
    };

    const activeMatchesPrev = normalizeProjectPath(input.activeProjectPath) === prevKey;
    const workspaceMatchesPrev = normalizeProjectPath(input.workspace?.path) === prevKey;
    const activeProjectPath = activeMatchesPrev ? nextPath : input.activeProjectPath;
    const workspace = workspaceMatchesPrev
      ? {
          path: nextPath,
          name: normalizedName,
          ...(input.group.remote ? { remote: input.group.remote } : {}),
        }
      : input.workspace;

    return {
      openProjectPaths,
      openProjects,
      projectMeta,
      activeProjectPath,
      workspace,
      replacedPrevious: true,
      reboundActiveWorkspace: activeMatchesPrev || workspaceMatchesPrev,
      normalizedName,
    };
  }

  // Previous folder still owns chats and remains one of the edited group's
  // roots: the old folder and the promoted primary are one logical project, so
  // an open old-folder row stays the single sidebar row (renamed) instead of
  // listing the same project twice (#3381). When the old folder has no open
  // row there is nothing to collapse, and the promoted primary keeps its row.
  const previousStaysInGroup = input.group.roots.some(
    (root) => normalizeProjectPath(root.path) === prevKey,
  );
  if (previousStaysInGroup && previousWasOpen) {
    const projectMeta: Record<string, ProjectMeta> = { ...input.projectMeta };
    const prevMeta = projectMeta[prevKey];
    const existingNextMeta = projectMeta[nextKey];
    delete projectMeta[nextKey];
    projectMeta[prevKey] = {
      ...(prevMeta || {}),
      ...(existingNextMeta || {}),
      name: normalizedName,
    };
    return {
      openProjectPaths: dedupePaths(
        input.openProjectPaths.filter((path) => normalizeProjectPath(path) !== nextKey),
      ),
      openProjects: dedupeWorkspaces(
        input.openProjects
          .filter((project) => normalizeProjectPath(project.path) !== nextKey)
          .map((project) =>
            normalizeProjectPath(project.path) === prevKey
              ? { ...project, name: normalizedName }
              : project,
          ),
      ),
      projectMeta,
      activeProjectPath: input.activeProjectPath,
      workspace:
        input.workspace && normalizeProjectPath(input.workspace.path) === prevKey
          ? { ...input.workspace, name: normalizedName }
          : input.workspace,
      replacedPrevious: false,
      reboundActiveWorkspace: false,
      normalizedName,
    };
  }

  // Previous folder still owns chats but was detached from the group: keep it
  // open and surface the promoted primary right beside it so the edited project
  // stays visible in the sidebar.
  const openProjectPaths = dedupePaths(
    previousWasOpen
      ? input.openProjectPaths.flatMap((path) =>
          normalizeProjectPath(path) === prevKey ? [path, nextKey] : [path],
        )
      : input.openProjectPaths,
  );
  const openProjects = dedupeWorkspaces([
    ...input.openProjects.map((project) =>
      normalizeProjectPath(project.path) === nextKey
        ? { ...project, name: normalizedName }
        : project,
    ),
    ...(previousWasOpen ? [nextWorkspace] : []),
  ]);
  const projectMeta: Record<string, ProjectMeta> = {
    ...input.projectMeta,
    [nextKey]: { ...(input.projectMeta[nextKey] || {}), name: normalizedName },
  };

  return {
    openProjectPaths,
    openProjects,
    projectMeta,
    activeProjectPath: input.activeProjectPath,
    workspace: input.workspace,
    replacedPrevious: false,
    reboundActiveWorkspace: false,
    normalizedName,
  };
}
