import i18n from "i18next";
import type { ProjectGroupRecord, ProjectWorkspace } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { useExpertsStore } from "../../features/experts/experts-store";
import { isRemoteSession } from "../../lib/remote-session-safety";
import {
  rememberProject,
  renameRecentProject,
  replaceRecentProjectPath,
  setProjectPinned,
} from "../../lib/recent-projects";
import { clearComposerFileIndexCache } from "../../lib/composer-file-index-cache";
import { rebindEditedProjectState } from "../../lib/project-edit-rebind";
import {
  activateFallbackOrClear,
  clearLocalSessionState,
  clearRecentProjectPaths,
  closeDeletedProjectPaths,
  collectDeletedProjectKeys,
} from "./project-delete";
import { clearSessionPanes } from "../../lib/session-panes";
import {
  projectIsArchived,
  projectIsCollapsed,
  projectIsPinned,
  sessionIsPinned,
  sortProjects,
  sortSessions,
  normalizeProjectName,
  type ProjectMeta,
} from "../../lib/sidebar-preferences";
import {
  normalizeProjectPath,
  sessionMatchesProject,
} from "../../lib/sidebar-session-groups";
import type { AppState } from "../app-state";
import type { SessionRuntime } from "../runtime/session-runtime";
import { carryUnsentDraftSession } from "../runtime/unsent-draft-carry";
import type { StoreAccess } from "./types";
import { createSessionArchiveActions } from "./session-archive";

export type ProjectSliceDependencies = StoreAccess & {
  runtime: SessionRuntime;
  withoutRecordKey: <T>(record: Record<string, T>, key: string) => Record<string, T>;
  withProjectDisplayName: (
    workspace: ProjectWorkspace,
    projectMeta: Record<string, ProjectMeta>,
  ) => ProjectWorkspace;
  promoteProjectPath: (paths: string[], path: string) => string[];
  removeProjectPath: (paths: string[], path: string) => string[];
  upsertWorkspace: (
    projects: ProjectWorkspace[],
    workspace: ProjectWorkspace,
  ) => ProjectWorkspace[];
  persistCurrentSidebar: (getState: () => AppState) => void;
};

/**
 * Create one logical project group from already-resolved folders and activate
 * its primary root. The Create project dialog reaches this through a local
 * folder pick and through a git checkout, so both sources share one project
 * semantic and one activation path.
 */
async function createNamedProjectGroup(
  {
    get,
    set,
    runtime,
  }: Pick<ProjectSliceDependencies, "get" | "set" | "runtime">,
  {
    name,
    folders,
    primaryPath,
  }: { name: string; folders: string[]; primaryPath?: string },
): Promise<void> {
  const normalizedName = name.trim();
  if (!normalizedName) {
    throw new Error(i18n.t("errors.projectNameLength"));
  }
  const uniqueFolders = folders.filter(
    (path, index, all) =>
      Boolean(normalizeProjectPath(path)) &&
      all.findIndex(
        (candidate) => normalizeProjectPath(candidate) === normalizeProjectPath(path),
      ) === index,
  );
  if (uniqueFolders.length === 0) {
    throw new Error(i18n.t("project.createFolderRequired"));
  }
  const normalizedPrimary = normalizeProjectPath(primaryPath ?? uniqueFolders[0]);
  const primary =
    uniqueFolders.find((path) => normalizeProjectPath(path) === normalizedPrimary) ??
    uniqueFolders[0];
  const orderedFolders = [
    primary,
    ...uniqueFolders.filter(
      (path) => normalizeProjectPath(path) !== normalizeProjectPath(primary),
    ),
  ];
  const intent = runtime.beginNavigationIntent();
  // Closing a project only removes it from the sidebar. Its host-owned group
  // remains durable, so choosing that one folder again means reopen the group
  // instead of trying to create a duplicate owner for the same path.
  if (orderedFolders.length === 1) {
    const { groups } = await api.listProjectGroups();
    if (!runtime.navigationIntentIsCurrent(intent)) return;
    const selectedPath = normalizeProjectPath(orderedFolders[0]);
    const existing = groups.find((group) =>
      normalizeProjectPath(group.primaryPath) === selectedPath,
    );
    if (existing) {
      const existingPrimary = existing.primaryPath || orderedFolders[0];
      const workspace = await get().activateProject(existingPrimary, {
        navigationIntent: intent,
      });
      if (!workspace || !runtime.navigationIntentIsCurrent(intent)) return;
      const onboarding = await api.getOnboarding();
      if (!runtime.navigationIntentIsCurrent(intent)) return;
      set({ createProjectDialogOpen: false, createProjectDialogRemoteHostKey: undefined, onboarding, page: "chat", settingsOpen: false });
      return;
    }
  }
  const created = await api.createProjectGroup(normalizedName, orderedFolders);
  if (!runtime.navigationIntentIsCurrent(intent)) return;
  const groupPrimary = created.group.primaryPath || primary;
  const workspace = await get().activateProject(groupPrimary, {
    navigationIntent: intent,
  });
  if (!workspace || !runtime.navigationIntentIsCurrent(intent)) return;
  // Keep the existing renderer-local metadata in sync so the sidebar can
  // render the group name immediately; the host group is authoritative on
  // the next archive refresh and for agent context.
  get().renameProject(groupPrimary, normalizedName);
  const onboarding = await api.getOnboarding();
  if (!runtime.navigationIntentIsCurrent(intent)) return;
  set({ createProjectDialogOpen: false, createProjectDialogRemoteHostKey: undefined, onboarding, page: "chat", settingsOpen: false });
}

export function createProjectSlice({
  get,
  set,
  runtime,
  withoutRecordKey,
  withProjectDisplayName,
  promoteProjectPath,
  removeProjectPath,
  upsertWorkspace,
  persistCurrentSidebar,
}: ProjectSliceDependencies): Pick<
  AppState,
  | "activateProject"
  | "refreshProject"
  | "openProjectPath"
  | "switchProjectPath"
  | "closeProjectPath"
  | "closeProject"
  | "cloneProject"
  | "openProject"
  | "closeProjectDialog"
  | "createProjectFromFolders"
  | "createProjectFromRemote"
  | "createProjectFromGit"
  | "clearProject"
  | "deleteProject"
  | "toggleSessionPinned"
  | "toggleSessionArchived"
  | "archiveSession"
  | "restoreSession"
  | "scanSessionAutoArchive"
  | "renameSession"
  | "moveSessionProject"
  | "deleteSession"
  | "setSessionSort"
  | "setSessionArchiveVisibility"
  | "setSessionView"
  | "setShowArchived"
  | "archiveProject"
  | "toggleProjectPinned"
  | "renameProject"
  | "applyEditedProjectGroup"
  | "toggleProjectArchived"
  | "restoreProject"
  | "restoreProjects"
  | "setProjectCollapsed"
  | "toggleProjectCollapsed"
  | "setProjectSort"
  | "reorderProjects"
  | "getVisibleSessions"
  | "getSortedProjects"
> {
  return {
    activateProject: async (path, opts) => {
      const intent = opts?.navigationIntent ?? runtime.beginNavigationIntent();
      const preserveConversation = runtime.isSessionSelectionForIntent(intent);
      const requestedPath = path.trim();
      if (!requestedPath) return null;
      const result = await api.setProject(requestedPath);
      if (!runtime.navigationIntentIsCurrent(intent)) return null;
      const workspace = result.workspace
        ? withProjectDisplayName(result.workspace, get().projectMeta)
        : null;
      if (!workspace?.path) return null;
      const switchesVisibleProject =
        normalizeProjectPath(get().activeProjectPath) !==
        normalizeProjectPath(workspace.path);
      // An unsent New Task is the same conversation in any project: carry that
      // slot, and with it the composer draft, into the project being opened
      // instead of dropping the active session for a different one.
      const carried =
        switchesVisibleProject &&
        !preserveConversation &&
        !workspace.remote &&
        opts?.carryUnsentDraft !== false &&
        (await carryUnsentDraftSession({ get, set, runtime }, workspace.path));
      if (!runtime.navigationIntentIsCurrent(intent)) return null;
      const isRemoteWorkspace = Boolean(
        workspace.remote || workspace.path.startsWith("remote-project:"),
      );
      if (isRemoteWorkspace && useExpertsStore.getState().draft.selectedExpert) {
        useExpertsStore.getState().setDraftExpert(null);
        get().showToast(i18n.t("experts.remoteDraftCleared"), { variant: "info" });
      }
      if (switchesVisibleProject && !preserveConversation) {
        get().resetWorkPanelContext();
        if (useExpertsStore.getState().draft.active) {
          useExpertsStore.getState().setDraftScope({ kind: "project", projectPath: workspace.path });
        }
      }

      set((state) => {
        const openProjectPaths = promoteProjectPath(
          state.openProjectPaths,
          workspace.path,
        );
        const openProjects = upsertWorkspace(state.openProjects, workspace);
        return {
          workspace,
          activeProjectPath: workspace.path,
          openProjectPaths,
          openProjects,
          page: "chat" as const,
          ...(switchesVisibleProject && !preserveConversation && !carried
            ? {
                ...clearSessionPanes(),
                activeSessionId: undefined,
                messages: [],
                isRunning: false,
              }
            : {}),
        };
      });
      rememberProject({
        ...(workspace.remote ? { remote: workspace.remote } : {}),
        path: workspace.path,
        name: workspace.name || workspace.path,
        branch: workspace.branch,
      });
      if (projectIsArchived(workspace.path, get().projectMeta)) {
        get().restoreProject(workspace.path);
      } else {
        persistCurrentSidebar(get);
      }
      return workspace;
    },

    refreshProject: async (path) => {
      const requestedKey = normalizeProjectPath(path);
      if (!requestedKey) return null;

      const result = await api.getProject();
      const workspace = result.workspace
        ? withProjectDisplayName(result.workspace, get().projectMeta)
        : null;
      if (
        !workspace?.path ||
        normalizeProjectPath(workspace.path) !== requestedKey
      ) {
        return null;
      }

      let applied = false;
      set((state) => {
        if (normalizeProjectPath(state.activeProjectPath) !== requestedKey) {
          return state;
        }
        applied = true;
        return {
          workspace,
          openProjects: upsertWorkspace(state.openProjects, workspace),
        };
      });
      return applied ? workspace : null;
    },

    openProjectPath: async (path) => get().activateProject(path),
    switchProjectPath: async (path) => get().activateProject(path),

    closeProjectPath: async (path) => {
      const intent = runtime.beginNavigationIntent();
      const key = normalizeProjectPath(path);
      if (!key) return;
      const state = get();
      const isActive = normalizeProjectPath(state.activeProjectPath) === key;
      const nextPaths = removeProjectPath(state.openProjectPaths, path);
      if (isActive) {
        await activateFallbackOrClear({ get, runtime }, nextPaths, intent);
        if (!runtime.navigationIntentIsCurrent(intent)) return;
      }
      set((current) => ({
        openProjectPaths: removeProjectPath(current.openProjectPaths, path),
        openProjects: current.openProjects.filter(
          (project) => normalizeProjectPath(project.path) !== key,
        ),
      }));
      persistCurrentSidebar(get);
    },
    closeProject: async (path) => get().closeProjectPath(path),

    cloneProject: async (url) => {
      const intent = runtime.beginNavigationIntent();
      const result = await api.cloneProject(url);
      if (!runtime.navigationIntentIsCurrent(intent)) return null;
      if (result.canceled || !result.workspace?.path) return null;
      return get().activateProject(result.workspace.path, {
        navigationIntent: intent,
      });
    },

    openProject: async (options) => {
      set({ createProjectDialogOpen: true, createProjectDialogRemoteHostKey: options?.remoteHostKey });
    },
    closeProjectDialog: () => {
      set({ createProjectDialogOpen: false, createProjectDialogRemoteHostKey: undefined });
    },
    createProjectFromFolders: async ({ name, folders, primaryPath }) =>
      createNamedProjectGroup(
        { get, set, runtime },
        { name, folders, primaryPath },
      ),
    createProjectFromRemote: async ({ name, hostKey, path }) => {
      const normalizedName = normalizeProjectName(name);
      if (!normalizedName) throw new Error(i18n.t("errors.projectNameLength"));
      const intent = runtime.beginNavigationIntent();
      const { project } = await api.registerRemoteProject(hostKey, path);
      if (!runtime.navigationIntentIsCurrent(intent)) return;
      await get().newSession({
        remoteProject: { hostKey, projectId: project.id, label: project.label || normalizedName },
      });
      set({ createProjectDialogOpen: false, createProjectDialogRemoteHostKey: undefined, page: "chat", settingsOpen: false });
    },
    createProjectFromGit: async ({ name, url, parentPath }) => {
      // Clone first, then create the project through the same group path, so a
      // checkout and a folder pick produce identical project semantics.
      const checkout = await api.cloneProjectInto(url, parentPath);
      await createNamedProjectGroup(
        { get, set, runtime },
        { name, folders: [checkout.path], primaryPath: checkout.path },
      );
    },

    clearProject: async (opts) => {
      const intent = opts?.navigationIntent ?? runtime.beginNavigationIntent();
      const preserveConversation = runtime.isSessionSelectionForIntent(intent);
      await api.clearProject();
      if (!runtime.navigationIntentIsCurrent(intent)) return;
      // Leaving a project for Temporary keeps an unsent New Task the same
      // conversation: the slot moves out of the project with its draft.
      const carried =
        !preserveConversation &&
        opts?.carryUnsentDraft !== false &&
        (await carryUnsentDraftSession({ get, set, runtime }, null));
      if (!runtime.navigationIntentIsCurrent(intent)) return;
      if (!preserveConversation) {
        get().resetWorkPanelContext();
        if (useExpertsStore.getState().draft.active) {
          useExpertsStore.getState().setDraftScope({ kind: "temporary" });
        }
      }
      set({
        workspace: null,
        activeProjectPath: undefined,
        ...(preserveConversation || carried
          ? {}
          : {
              ...clearSessionPanes(),
              activeSessionId: undefined,
              messages: [],
              isRunning: false,
            }),
      });
      persistCurrentSidebar(get);
      const onboarding = await api.getOnboarding();
      if (!runtime.navigationIntentIsCurrent(intent)) return;
      set({ onboarding });
    },

    deleteProject: async (path, options) => {
      const key = normalizeProjectPath(path);
      if (!key) return;
      // A path the host has no durable row for is not a failure: the local
      // records cleared below are the only thing that can keep such a row
      // visible, so an already-removed project still leaves the desktop.
      const result = await api.removeProject(path, options?.deleteGroup ? { deleteGroup: true } : undefined);
      const deletedKeys = collectDeletedProjectKeys(path, result?.removedPaths);
      const deletedSet = new Set(deletedKeys);
      const removedSessionIds = get()
        .sessions.filter((session) => deletedSet.has(normalizeProjectPath(session.projectPath) ?? ""))
        .map((session) => session.id);
      for (const id of removedSessionIds) {
        clearLocalSessionState({ get, set, runtime, withoutRecordKey }, id);
      }
      set((state) => {
        const projectMeta = { ...state.projectMeta };
        for (const deletedKey of deletedKeys) delete projectMeta[deletedKey];
        return { projectMeta };
      });
      clearRecentProjectPaths([path, ...deletedKeys]);
      await closeDeletedProjectPaths({ get, set, runtime, removeProjectPath, persistCurrentSidebar }, deletedKeys);
      persistCurrentSidebar(get);
      await get().refreshSessions();
    },

    toggleSessionPinned: (id) => {
      if (!id) return;
      set((state) => {
        const pinned = !sessionIsPinned(id, state.sessionMeta);
        const sessionMeta = {
          ...state.sessionMeta,
          [id]: { ...(state.sessionMeta[id] || {}), pinned },
        };
        const sessions = state.sessions.map((session) =>
          session.id === id ? { ...session, pinned } : session,
        );
        return { sessionMeta, sessions };
      });
      persistCurrentSidebar(get);
    },

    ...createSessionArchiveActions({ get, set }, persistCurrentSidebar),

    renameSession: async (id, title) => {
      if (!id) return;
      const nextTitle = title.trim();
      if (!nextTitle) throw new Error(i18n.t("errors.sessionTitleEmpty"));
      const result = await api.renameSession(id, nextTitle);
      if (!result.ok) throw new Error(i18n.t("errors.sessionNotFound"));
      set((state) => ({
        sessions: state.sessions.map((session) =>
          session.id === id ? { ...session, title: nextTitle } : session,
        ),
      }));
      persistCurrentSidebar(get);
    },

    moveSessionProject: async (id, projectPath) => {
      const state = get();
      const session = state.sessions.find((item) => item.id === id);
      if (!id || !session || session.source === "pi-native" || isRemoteSession(session)) return false;
      if (state.runningSessions[id]) return false;
      const destinationKey = projectPath === null ? null : normalizeProjectPath(projectPath);
      if (projectPath !== null && !destinationKey) return false;
      if ((normalizeProjectPath(session.projectPath) || null) === destinationKey) return true;
      if (
        destinationKey !== null &&
        !state.openProjectPaths.some(
          (path) => normalizeProjectPath(path) === destinationKey,
        )
      ) {
        return false;
      }
      const result = await api.moveSessionProject(id, projectPath);
      set((current) => ({
        sessions: current.sessions.map((item) =>
          item.id === id ? { ...item, ...result.session, projectPath: result.session.projectPath ?? undefined } : item,
        ),
      }));
      // The active session decides the visible project: follow it so the
      // composer, file tree, and project instructions match the new owner.
      // Re-selecting aligns the workspace while keeping the conversation.
      if (get().activeSessionId === id) await get().selectSession(id, { record: false });
      return true;
    },

    deleteSession: async (id) => {
      if (!id) return;
      try {
        await api.deleteSession(id);
      } catch (error) {
        // The main-side running guard is the backstop for races the sidebar's
        // pre-check cannot see (issue #2291); surface it translated instead
        // of the raw IPC error.
        if (error instanceof Error && error.message.includes("Cannot delete a running session")) {
          get().showToast(i18n.t("nav.deleteRunningSessionBlocked"), { variant: "warning" });
          return;
        }
        throw error;
      }
      void api.pluginViewClose("pi.browser", "browser", { sessionId: id })
        .catch((error) => get().showToast(String(error), { variant: "error" }));
      clearLocalSessionState({ get, set, runtime, withoutRecordKey }, id);
      persistCurrentSidebar(get);
      await get().refreshSessions();
    },

    setSessionSort: (sort) => {
      set((state) => ({
        sessionView: { ...state.sessionView, sort, sortBy: sort },
      }));
      persistCurrentSidebar(get);
    },

    setSessionArchiveVisibility: (show) => {
      set((state) => ({
        sessionView: { ...state.sessionView, archived: show, showArchived: show },
      }));
      persistCurrentSidebar(get);
    },

    setSessionView: (view) => {
      if (typeof view === "boolean") {
        get().setSessionArchiveVisibility(view);
        return;
      }
      if (view.sort || view.sortBy) {
        get().setSessionSort(view.sort ?? view.sortBy ?? get().sessionView.sort);
      }
      if (view.archived !== undefined || view.showArchived !== undefined) {
        get().setSessionArchiveVisibility(
          view.archived ?? view.showArchived ?? false,
        );
      }
    },

    setShowArchived: (show) => {
      get().setSessionArchiveVisibility(show);
    },

    archiveProject: (path) => {
      const key = normalizeProjectPath(path);
      if (!key) return;
      set((state) => ({
        projectMeta: {
          ...state.projectMeta,
          [key]: { ...(state.projectMeta[key] || {}), archived: true },
        },
      }));
      persistCurrentSidebar(get);
    },

    toggleProjectPinned: (path, requestedPinned) => {
      const key = normalizeProjectPath(path);
      if (!key) return;
      set((state) => {
        const pinned = requestedPinned ?? !projectIsPinned(key, state.projectMeta);
        return {
          projectMeta: {
            ...state.projectMeta,
            [key]: { ...(state.projectMeta[key] || {}), pinned },
          },
        };
      });
      try {
        setProjectPinned(path, projectIsPinned(key, get().projectMeta));
      } catch {
        // The durable recent-project index is optional in restricted contexts.
      }
      persistCurrentSidebar(get);
    },

    renameProject: (path, name) => {
      const key = normalizeProjectPath(path);
      if (!key) return;
      const normalizedName = normalizeProjectName(name);
      if (!normalizedName) {
        throw new Error(i18n.t("errors.projectNameLength"));
      }
      set((state) => ({
        projectMeta: {
          ...state.projectMeta,
          [key]: { ...(state.projectMeta[key] || {}), name: normalizedName },
        },
        openProjects: state.openProjects.map((project) =>
          normalizeProjectPath(project.path) === key
            ? { ...project, name: normalizedName }
            : project,
        ),
        workspace:
          state.workspace && normalizeProjectPath(state.workspace.path) === key
            ? { ...state.workspace, name: normalizedName }
            : state.workspace,
      }));
      try {
        renameRecentProject(path, normalizedName);
      } catch {
        // Recent projects are a best-effort renderer cache.
      }
      persistCurrentSidebar(get);
    },

    applyEditedProjectGroup: async (previousPath, group) => {
      const state = get();
      const rebound = rebindEditedProjectState({
        previousPath,
        group,
        sessions: state.sessions,
        openProjectPaths: state.openProjectPaths,
        openProjects: state.openProjects,
        projectMeta: state.projectMeta,
        activeProjectPath: state.activeProjectPath ?? null,
        workspace: state.workspace ?? null,
      });
      set({
        openProjectPaths: rebound.openProjectPaths,
        openProjects: rebound.openProjects,
        projectMeta: rebound.projectMeta,
        activeProjectPath: rebound.activeProjectPath ?? undefined,
        workspace: rebound.workspace,
      });
      try {
        if (rebound.replacedPrevious) {
          replaceRecentProjectPath(previousPath, group.primaryPath, rebound.normalizedName);
        } else if (
          normalizeProjectPath(previousPath) !== normalizeProjectPath(group.primaryPath)
        ) {
          rememberProject({
            ...(group.remote ? { remote: group.remote } : {}),
            path: group.primaryPath,
            name: rebound.normalizedName,
          });
        } else {
          renameRecentProject(group.primaryPath, rebound.normalizedName);
        }
      } catch {
        // Recent projects are a best-effort renderer cache.
      }
      clearComposerFileIndexCache();
      persistCurrentSidebar(get);
      if (rebound.reboundActiveWorkspace && !group.remote) {
        const intent = runtime.beginNavigationIntent();
        try {
          const opened = await api.setProject(group.primaryPath);
          if (!runtime.navigationIntentIsCurrent(intent) || !opened.workspace?.path) return;
          const nextWs: ProjectWorkspace = {
            ...opened.workspace,
            name: rebound.normalizedName || opened.workspace.name,
          };
          const targetKey = normalizeProjectPath(nextWs.path);
          set((current) => ({
            workspace:
              current.workspace &&
              normalizeProjectPath(current.workspace.path) === targetKey
                ? nextWs
                : current.workspace,
            openProjects: current.openProjects.map((project) =>
              normalizeProjectPath(project.path) === targetKey ? nextWs : project,
            ),
          }));
        } catch {
          // The host already saved the group; a transient workspace probe error
          // must not undo the sidebar rebind.
        }
      }
    },

    toggleProjectArchived: (path) => {
      const key = normalizeProjectPath(path);
      if (!key) return;
      set((state) => {
        const archived = !projectIsArchived(key, state.projectMeta);
        return {
          projectMeta: {
            ...state.projectMeta,
            [key]: { ...(state.projectMeta[key] || {}), archived },
          },
        };
      });
      persistCurrentSidebar(get);
    },

    restoreProject: (path) => {
      const key = normalizeProjectPath(path);
      if (!key) return;
      set((state) => ({
        projectMeta: {
          ...state.projectMeta,
          [key]: { ...(state.projectMeta[key] || {}), archived: false },
        },
      }));
      persistCurrentSidebar(get);
    },

    restoreProjects: (paths) => {
      const keys = new Set<string>();
      for (const path of paths) {
        const key = normalizeProjectPath(path);
        if (key) keys.add(key);
      }
      const archivedKeys = [...keys].filter((key) =>
        projectIsArchived(key, get().projectMeta),
      );
      if (archivedKeys.length === 0) return;
      set((state) => {
        const projectMeta = { ...state.projectMeta };
        for (const key of archivedKeys) {
          projectMeta[key] = { ...(projectMeta[key] || {}), archived: false };
        }
        return { projectMeta };
      });
      persistCurrentSidebar(get);
    },

    setProjectCollapsed: (path, collapsed) => {
      const key = normalizeProjectPath(path);
      if (!key) return;
      set((state) => {
        const next = collapsed ?? !projectIsCollapsed(key, state.projectMeta);
        return {
          projectCollapsed: { ...state.projectCollapsed, [key]: next },
          projectMeta: {
            ...state.projectMeta,
            [key]: { ...(state.projectMeta[key] || {}), collapsed: next },
          },
        };
      });
      persistCurrentSidebar(get);
    },

    toggleProjectCollapsed: (path) => get().setProjectCollapsed(path),

    setProjectSort: (sort) => {
      set({ projectSort: sort });
      persistCurrentSidebar(get);
    },

    reorderProjects: (paths) => {
      const orderedKeys: string[] = [];
      const seen = new Set<string>();
      for (const path of paths) {
        const key = normalizeProjectPath(path);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        orderedKeys.push(key);
      }
      if (orderedKeys.length < 2) return;
      set((state) => {
        const projectMeta = { ...state.projectMeta };
        orderedKeys.forEach((key, index) => {
          projectMeta[key] = { ...(projectMeta[key] || {}), order: index };
        });
        return { projectMeta, projectSort: "manual" };
      });
      persistCurrentSidebar(get);
    },

    getVisibleSessions: (options) => {
      const state = get();
      const includeArchived = options?.includeArchived ?? state.sessionView.archived;
      const scoped =
        options && "projectPath" in options
          ? state.sessions.filter((session) =>
              sessionMatchesProject(session, options.projectPath),
            )
          : state.sessions;
      return sortSessions(
        scoped,
        state.sessionMeta,
        state.sessionView.sort,
        includeArchived,
      );
    },

    getSortedProjects: () => {
      const state = get();
      const projects = state.openProjects.filter(
        (project) => !projectIsArchived(project.path, state.projectMeta),
      );
      return sortProjects(projects, state.projectMeta, state.projectSort);
    },
  };
}
