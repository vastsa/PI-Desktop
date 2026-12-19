import { forgetTranscriptReadingState } from "../../lib/transcript-reading-position";
import { forgetCachedContext } from "../../features/chat/context/context-cache";
import { forgetSessionContextVisibility } from "../../features/chat/context/context-visibility";
import { useExpertsStore } from "../../features/experts/experts-store";
import { releaseSessionPane } from "../../lib/session-panes";
import { clearSessionAsks, dropSessionAskDrafts } from "../../lib/pending-asks";
import { clearSessionPermissions } from "../../lib/pending-permissions";
import { normalizeProjectPath } from "../../lib/sidebar-session-groups";
import { removeRecentProject } from "../../lib/recent-projects";
import type { AppState } from "../app-state";
import type { SessionRuntime } from "../runtime/session-runtime";
import type { StoreAccess } from "./types";

export type DeleteProjectOptions = {
  /** Additional root paths owned by the same logical project group. */
  paths?: readonly string[];
  /** Remove the whole multi-folder project group atomically on the host. */
  deleteGroup?: boolean;
};

/**
 * Deduplicated normalized keys for every path touched by a project delete:
 * the requested path, any group roots supplied by the caller, and any
 * canonicalized paths reported back by the host.
 */
export function collectDeletedProjectKeys(
  path: string,
  extraPaths: readonly string[] = [],
  removedPaths: readonly string[] = [],
): string[] {
  const keys = new Set<string>();
  for (const raw of [path, ...extraPaths, ...removedPaths]) {
    const key = normalizeProjectPath(raw);
    if (key) keys.add(key);
  }
  return [...keys];
}

/**
 * Activate the most recent remaining open project that still succeeds; if every
 * candidate fails (for example, a moved folder or offline remote host), fall
 * back to clearing the active workspace so deletion never aborts mid-cleanup.
 */
export async function activateFallbackOrClear(
  {
    get,
    runtime,
  }: {
    get: () => AppState;
    runtime: SessionRuntime;
  },
  candidates: readonly string[],
  intent: number,
): Promise<void> {
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const candidate = candidates[index];
    try {
      const workspace = await get().activateProject(candidate, {
        navigationIntent: intent,
      });
      if (!runtime.navigationIntentIsCurrent(intent)) return;
      if (workspace) return;
    } catch {
      if (!runtime.navigationIntentIsCurrent(intent)) return;
    }
  }
  await get().clearProject({ navigationIntent: intent });
}

export function clearRecentProjectPaths(paths: readonly string[]): void {
  for (const target of paths) {
    try {
      removeRecentProject(target);
    } catch {
      // Recent projects are a best-effort renderer cache.
    }
  }
}

export async function closeDeletedProjectPaths(
  {
    get,
    set,
    runtime,
    removeProjectPath,
    persistCurrentSidebar,
  }: {
    get: () => AppState;
    set: (updater: (state: AppState) => Partial<AppState>) => void;
    runtime: SessionRuntime;
    removeProjectPath: (paths: string[], path: string) => string[];
    persistCurrentSidebar: (get: () => AppState) => void;
  },
  keys: readonly string[],
): Promise<void> {
  const keySet = new Set(keys);
  const state = get();
  const activeMatches =
    keySet.has(normalizeProjectPath(state.activeProjectPath) ?? "") ||
    keySet.has(normalizeProjectPath(state.workspace?.path) ?? "");
  const remainingPaths = state.openProjectPaths.filter(
    (openPath) => !keySet.has(normalizeProjectPath(openPath) ?? ""),
  );
  const openMatches = remainingPaths.length !== state.openProjectPaths.length;
  if (!activeMatches && !openMatches) return;

  if (activeMatches) {
    const intent = runtime.beginNavigationIntent();
    await activateFallbackOrClear({ get, runtime }, remainingPaths, intent);
    if (!runtime.navigationIntentIsCurrent(intent)) return;
  }
  set((current) => {
    let openProjectPaths = current.openProjectPaths;
    for (const key of keys) {
      openProjectPaths = removeProjectPath(openProjectPaths, key);
    }
    return {
      openProjectPaths,
      openProjects: current.openProjects.filter(
        (project) => !keySet.has(normalizeProjectPath(project.path) ?? ""),
      ),
    };
  });
  persistCurrentSidebar(get);
}

/**
 * Purge renderer-local state for one session whose durable row is already gone
 * (deleted directly, or removed together with its project). This never talks to
 * the host: records and transcripts are deleted before it runs.
 */
export function clearLocalSessionState(
  {
    get,
    set,
    runtime,
    withoutRecordKey,
  }: StoreAccess & {
    runtime: SessionRuntime;
    withoutRecordKey: <T>(record: Record<string, T>, key: string) => Record<string, T>;
  },
  id: string,
): void {
  forgetTranscriptReadingState(id);
  forgetCachedContext(id);
  forgetSessionContextVisibility(id);
  runtime.pendingSessionConfigurations.delete(id);
  runtime.sessionPreviews.forget(id);
  runtime.sessionTranscriptCache.delete(id);
  runtime.sessionHistoryCache.delete(id);
  runtime.liveSessionTranscripts.delete(id);
  const wasActive = get().activeSessionId === id;
  if (wasActive) get().resetWorkPanelContext();
  useExpertsStore.getState().pruneSession(id);
  if (wasActive && useExpertsStore.getState().draft.selectedExpert) {
    useExpertsStore.getState().setDraftExpert(null);
  }
  set((state) => {
    const sessionMeta = { ...state.sessionMeta };
    delete sessionMeta[id];
    const sessions = state.sessions.filter((session) => session.id !== id);
    const runningSessions = { ...state.runningSessions };
    delete runningSessions[id];
    const agentStatuses = { ...state.agentStatuses };
    delete agentStatuses[id];
    const sessionOutcomes = { ...state.sessionOutcomes };
    delete sessionOutcomes[id];
    const queuedPrompts = withoutRecordKey(state.queuedPrompts, id);
    const pendingPermissions = clearSessionPermissions(
      state.pendingPermissions,
      id,
    );
    const pendingAsks = clearSessionAsks(state.pendingAsks, id);
    const askDrafts = dropSessionAskDrafts(state.askDrafts, state.pendingAsks, id);
    const latestTurnResults = withoutRecordKey(state.latestTurnResults, id);
    const planningStates = withoutRecordKey(state.planningStates, id);
    const pendingPlans = withoutRecordKey(state.pendingPlans, id);
    const planCheckpoints = withoutRecordKey(state.planCheckpoints, id);
    const sessionCompactions = withoutRecordKey(state.sessionCompactions, id);
    const sessionHistory = withoutRecordKey(state.sessionHistory, id);
    const retainedNav = state.navStack.filter(
      (entry) => entry.sessionId !== id,
    );
    const navStack =
      retainedNav.length > 0 ? retainedNav : [{ page: "chat" as const }];
    return {
      ...releaseSessionPane(state, id),
      sessionMeta,
      sessions,
      runningSessions,
      agentStatuses,
      sessionOutcomes,
      queuedPrompts,
      workPanelContexts: withoutRecordKey(state.workPanelContexts, id),
      fileManagerTabReceipts: withoutRecordKey(state.fileManagerTabReceipts, id),
      activeSessionId:
        state.activeSessionId === id ? undefined : state.activeSessionId,
      selectingSessionId:
        state.selectingSessionId === id ? undefined : state.selectingSessionId,
      messages: state.activeSessionId === id ? [] : state.messages,
      isRunning: state.activeSessionId === id ? false : state.isRunning,
      pendingPermissions,
      pendingAsks,
      askDrafts,
      latestTurnResults,
      planningStates,
      pendingPlans,
      planCheckpoints,
      sessionCompactions,
      sessionHistory,
      navStack,
      navIndex: Math.min(state.navIndex, navStack.length - 1),
    };
  });
}
