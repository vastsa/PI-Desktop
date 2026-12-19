import { normalizeProjectPath } from "../../lib/sidebar-session-groups";
import { removeRecentProject } from "../../lib/recent-projects";
import type { AppState } from "../app-state";
import type { SessionRuntime } from "../runtime/session-runtime";

/** The requested key and the paths the host actually removed. */
export function collectDeletedProjectKeys(
  path: string,
  removedPaths: readonly string[] = [],
): string[] {
  const keys = new Set<string>();
  for (const raw of [path, ...removedPaths]) {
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
