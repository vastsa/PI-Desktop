import type { BackgroundTaskSummary } from "../../../lib/api";
import type { SessionTodo, SubagentLiveSummary } from "@pi-desktop/shared";
import { isSubagentRunning } from "../../../lib/subagent-live";

/**
 * View state for the shared Todo / Subagents / Background-tasks container.
 *
 * Everything here is renderer memory: never persisted and never sent to the
 * host. The registry stays the source of truth for the processes themselves, so
 * switching a tab or collapsing the container cannot affect them.
 */
export type DockTab = "todo" | "subagents" | "tasks";

export type DockSessionState = {
  /** Tab the user last chose, or `null` while nothing was chosen yet. */
  readonly chosenTab: DockTab | null;
  /** Container-wide collapse; all tabs share it. */
  readonly collapsed: boolean;
};

export type DockViewState = Readonly<{
  /** Per-session entry: the remembered tab choice. */
  sessions: Readonly<Record<string, DockSessionState>>;
  /** Container-wide collapse; independent of whichever session is on screen. */
  collapsed: boolean;
}>;

/** The container starts collapsed: the composer keeps its room by default. */
export const EMPTY_DOCK_VIEW: DockViewState = { sessions: {}, collapsed: true };

export const EMPTY_SESSION_DOCK: DockSessionState = {
  chosenTab: null,
  collapsed: EMPTY_DOCK_VIEW.collapsed,
};

/** The badge value a tab shows; `0` means "no badge". */
export const MAX_BADGE = 9;

export function sessionDockState(
  view: DockViewState,
  sessionId: string | null | undefined,
): DockSessionState {
  if (!sessionId) return EMPTY_SESSION_DOCK;
  const session = view.sessions[sessionId];
  if (!session) return { ...EMPTY_SESSION_DOCK, collapsed: view.collapsed };
  return session.collapsed === view.collapsed
    ? session
    : { ...session, collapsed: view.collapsed };
}

function withSession(
  view: DockViewState,
  sessionId: string,
  patch: Partial<DockSessionState>,
): DockViewState {
  const current = sessionDockState(view, sessionId);
  const session = { ...current, ...patch, collapsed: view.collapsed };
  if (session.chosenTab === current.chosenTab) {
    return view;
  }
  return { ...view, sessions: { ...view.sessions, [sessionId]: session } };
}

/**
 * Which tab the container shows.
 *
 * A remembered choice wins while its side still has content; otherwise live
 * work decides (running tasks/subagents first, then an in-progress todo, then
 * any available side). A tab whose side is empty is never selected.
 */
export function resolveDockTab(
  state: DockSessionState,
  hasTodo: boolean,
  hasTasks: boolean,
  runningTasks: number,
  inProgressTodos: number,
  hasSubagents = false,
  runningSubagents = 0,
): DockTab {
  if (state.chosenTab === "todo" && hasTodo) return "todo";
  if (state.chosenTab === "subagents" && hasSubagents) return "subagents";
  if (state.chosenTab === "tasks" && hasTasks) return "tasks";

  if (runningTasks > 0 && hasTasks) return "tasks";
  if (runningSubagents > 0 && hasSubagents) return "subagents";
  if (inProgressTodos > 0 && hasTodo) return "todo";
  if (hasTodo) return "todo";
  if (hasSubagents) return "subagents";
  if (hasTasks) return "tasks";
  return "todo";
}

/** All three sides of the container, as the tab rule needs to see them. */
export type DockSides = {
  hasTodo: boolean;
  hasSubagents: boolean;
  hasTasks: boolean;
  runningSubagents: number;
  runningTasks: number;
  inProgressTodos: number;
};

/**
 * All sides of the container, described the way the tab rule expects.
 */
export function sidesFor(
  rows: readonly BackgroundTaskSummary[],
  todos: readonly SessionTodo[],
  subagents: readonly SubagentLiveSummary[] = [],
): DockSides {
  let runningTasks = 0;
  for (const task of rows) {
    if (task.state === "running") runningTasks += 1;
  }
  let runningSubagents = 0;
  for (const subagent of subagents) {
    if (isSubagentRunning(subagent)) runningSubagents += 1;
  }
  return {
    hasTodo: todos.length > 0,
    hasSubagents: subagents.length > 0,
    hasTasks: rows.length > 0,
    runningSubagents,
    runningTasks,
    inProgressTodos: todos.filter((todo) => todo.status === "in_progress").length,
  };
}

export function resolveDockTabFor(state: DockSessionState, sides: DockSides): DockTab {
  return resolveDockTab(
    state,
    sides.hasTodo,
    sides.hasTasks,
    sides.runningTasks,
    sides.inProgressTodos,
    sides.hasSubagents,
    sides.runningSubagents,
  );
}

/**
 * The tab actually on screen.
 *
 * A row being read keeps the tasks panel on screen: the auto tab rule does not
 * switch away underneath an open output viewport.
 */
export function visibleDockTab(
  state: DockSessionState,
  sides: DockSides,
  reading: boolean,
): DockTab {
  if (reading) return "tasks";
  return resolveDockTabFor(state, sides);
}

/**
 * Whether the output preview is on screen: a row is open, the container is
 * expanded, and the panel on screen is Tasks.
 */
export function isReading(
  state: DockSessionState,
  sides: DockSides,
  expandedId: string | null,
): boolean {
  if (expandedId === null || state.collapsed) return false;
  return resolveDockTabFor(state, sides) === "tasks" || state.chosenTab === null;
}

/** The user picked a tab. Only this writes the remembered choice. */
export function chooseTab(
  view: DockViewState,
  sessionId: string,
  tab: DockTab,
): DockViewState {
  return withSession(view, sessionId, { chosenTab: tab });
}

/**
 * The user clicked a tab in the header.
 * Clicking a tab while collapsed also expands the container.
 */
export function selectTab(
  view: DockViewState,
  sessionId: string,
  tab: DockTab,
): DockViewState {
  return withSession({ ...view, collapsed: false }, sessionId, { chosenTab: tab });
}

/** Flip the container's collapse. */
export function toggleCollapsed(view: DockViewState): DockViewState {
  return { ...view, collapsed: !view.collapsed };
}

/** Badge markup value: `0` hides it, and long counts collapse to `9+`. */
export function badgeLabel(count: number): string {
  return count > MAX_BADGE ? `${MAX_BADGE}+` : String(count);
}

/** Drop entries for sessions that no longer exist, so the map cannot grow. */
export function pruneDockView(
  view: DockViewState,
  liveSessionIds: ReadonlySet<string>,
): DockViewState {
  let changed = false;
  const next: Record<string, DockSessionState> = {};
  for (const [id, state] of Object.entries(view.sessions)) {
    if (liveSessionIds.has(id)) {
      next[id] = state;
    } else {
      changed = true;
    }
  }
  return changed ? { ...view, sessions: next } : view;
}
