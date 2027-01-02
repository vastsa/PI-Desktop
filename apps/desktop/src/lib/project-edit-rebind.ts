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
 *   a root of the edited group, and has an open sidebar row: the project shows
 *   a single sidebar row (#3381). The promoted primary keeps its own row when
 *   it is the active workspace (the old-folder row closes) or owns chats on an
 *   open row (both rows stay, renamed); otherwise the old-folder row stays as
 *   the single row, renamed.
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
  // roots: the old folder and the promoted primary are one logical project,
  // so the sidebar shows a single row for it (#3381). Which row survives
  // follows what each folder carries: the promoted primary keeps its own row
  // when it is the active workspace or owns chats its open row was showing,
  // and the old-folder row collapses otherwise.
  const previousStaysInGroup = input.group.roots.some(
    (root) => normalizeProjectPath(root.path) === prevKey,
  );
  if (previousStaysInGroup && previousWasOpen) {
    // The Projects index reads local metadata by the group's primaryPath
    // while a sidebar row reads it by its own path, so the merged metadata
    // must live under both keys (PR #3384 review).
    const projectMeta: Record<string, ProjectMeta> = { ...input.projectMeta };
    const mergedMeta: ProjectMeta = {
      ...(projectMeta[prevKey] || {}),
      ...(projectMeta[nextKey] || {}),
      name: normalizedName,
    };
    projectMeta[prevKey] = mergedMeta;
    projectMeta[nextKey] = mergedMeta;

    if (normalizeProjectPath(input.workspace?.path) === nextKey) {
      // The active workspace already sits on the promoted primary, so that
      // row is the group's single row — the same row opening the group from
      // Projects shows — and the old-folder row closes beside it.
      const mappedProjects = input.openProjects
        .filter((project) => normalizeProjectPath(project.path) !== prevKey)
        .map((project) =>
          normalizeProjectPath(project.path) === nextKey
            ? { ...project, name: normalizedName }
            : project,
        );
      if (!mappedProjects.some((project) => normalizeProjectPath(project.path) === nextKey)) {
        mappedProjects.push(nextWorkspace);
      }
      return {
        openProjectPaths: dedupePaths(
          input.openProjectPaths.filter((path) => normalizeProjectPath(path) !== prevKey),
        ),
        openProjects: dedupeWorkspaces(mappedProjects),
        projectMeta,
        activeProjectPath: input.activeProjectPath,
        workspace: input.workspace
          ? { ...input.workspace, name: normalizedName }
          : input.workspace,
        replacedPrevious: false,
        reboundActiveWorkspace: false,
        normalizedName,
      };
    }

    const nextWasOpen = input.openProjectPaths.some(
      (path) => normalizeProjectPath(path) === nextKey,
    );
    const nextOwnsSessions = input.sessions.some(
      (session) => normalizeProjectPath(session.projectPath) === nextKey,
    );
    if (nextWasOpen && nextOwnsSessions) {
      // Both folders carry their own chats on open rows: the sidebar attaches
      // sessions by exact project path, so collapsing either row would hide
      // that folder's chats. Both rows stay open as the group's roots, each
      // renamed to the group name.
      return {
        openProjectPaths: dedupePaths(input.openProjectPaths),
        openProjects: dedupeWorkspaces(
          input.openProjects.map((project) =>
            normalizeProjectPath(project.path) === prevKey ||
            normalizeProjectPath(project.path) === nextKey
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

    // The promoted primary adds no sidebar content of its own: the
    // old-folder row stays the single row for the project, renamed (#3381).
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
