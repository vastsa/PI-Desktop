import { useEffect } from "react";
import { create } from "zustand";
import type { SubagentLiveSummary } from "@pi-desktop/shared";
import { api } from "../../../lib/api";

type LiveSubagentsState = {
  bySession: Record<string, SubagentLiveSummary[]>;
  runningBashBySession: Record<string, number>;
  setSessionSubagents: (sessionId: string, subagents: SubagentLiveSummary[]) => void;
  clearSessionSubagents: () => void;
  setSessionRunningBash: (sessionId: string, count: number) => void;
  syncRunningBashTasks: (tasks: ReadonlyArray<{ sessionId: string; state: string }>) => void;
};

export const useLiveSubagentsStore = create<LiveSubagentsState>((set) => ({
  bySession: {},
  runningBashBySession: {},
  setSessionSubagents: (sessionId, subagents) =>
    set((state) => ({
      bySession: { ...state.bySession, [sessionId]: subagents },
    })),
  clearSessionSubagents: () =>
    set((state) => (Object.keys(state.bySession).length === 0 ? state : { bySession: {} })),
  setSessionRunningBash: (sessionId, count) =>
    set((state) =>
      state.runningBashBySession[sessionId] === count
        ? state
        : { runningBashBySession: { ...state.runningBashBySession, [sessionId]: count } },
    ),
  syncRunningBashTasks: (tasks) =>
    set((state) => {
      const next: Record<string, number> = {};
      for (const task of tasks) {
        if (task.state === "running") {
          next[task.sessionId] = (next[task.sessionId] ?? 0) + 1;
        }
      }
      const prevKeys = Object.keys(state.runningBashBySession);
      const nextKeys = Object.keys(next);
      if (
        prevKeys.length === nextKeys.length &&
        nextKeys.every((key) => state.runningBashBySession[key] === next[key])
      ) {
        return state;
      }
      return { runningBashBySession: next };
    }),
}));

let subscribed = false;
let backgroundTasksRequest = 0;
let backgroundRetryTimer: ReturnType<typeof setTimeout> | undefined;
let backgroundRetryAttempts = 0;
const LOAD_RETRY_LIMIT = 5;
const LOAD_RETRY_BASE_MS = 500;
const loadedSessions = new Set<string>();
const sessionEpochs = new Map<string, number>();
const loadsInFlight = new Map<string, Promise<void>>();
const loadRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const loadRetryAttempts = new Map<string, number>();

function bumpSessionEpoch(sessionId: string): number {
  const next = (sessionEpochs.get(sessionId) ?? 0) + 1;
  sessionEpochs.set(sessionId, next);
  return next;
}

function clearLoadRetry(sessionId: string): void {
  const timer = loadRetryTimers.get(sessionId);
  if (timer) clearTimeout(timer);
  loadRetryTimers.delete(sessionId);
  loadRetryAttempts.delete(sessionId);
}

function scheduleLoadRetry(sessionId: string): void {
  if (loadRetryTimers.has(sessionId)) return;
  const attempts = loadRetryAttempts.get(sessionId) ?? 0;
  if (attempts >= LOAD_RETRY_LIMIT) return;
  const delay = Math.min(30_000, LOAD_RETRY_BASE_MS * 2 ** attempts);
  loadRetryAttempts.set(sessionId, attempts + 1);
  loadRetryTimers.set(
    sessionId,
    setTimeout(() => {
      loadRetryTimers.delete(sessionId);
      loadLiveSubagents(sessionId, { force: true });
    }, delay),
  );
}

function scheduleBackgroundRetry(): void {
  if (backgroundRetryTimer || backgroundRetryAttempts >= LOAD_RETRY_LIMIT) return;
  const delay = Math.min(30_000, LOAD_RETRY_BASE_MS * 2 ** backgroundRetryAttempts);
  backgroundRetryAttempts += 1;
  backgroundRetryTimer = setTimeout(() => {
    backgroundRetryTimer = undefined;
    syncLiveBackgroundTasks();
  }, delay);
}

/** Refresh running Bash counts for every session; transient failures retry with bounded backoff. */
export function syncLiveBackgroundTasks(): void {
  if (backgroundRetryTimer) {
    clearTimeout(backgroundRetryTimer);
    backgroundRetryTimer = undefined;
  }
  const request = ++backgroundTasksRequest;
  void api
    .backgroundTasksList()
    .then((res) => {
      if (request !== backgroundTasksRequest) return;
      if (!Array.isArray(res?.tasks)) {
        scheduleBackgroundRetry();
        return;
      }
      backgroundRetryAttempts = 0;
      useLiveSubagentsStore.getState().syncRunningBashTasks(res.tasks);
    })
    .catch(() => {
      if (request === backgroundTasksRequest) scheduleBackgroundRetry();
    });
}

export function ensureLiveSubagentsSubscribed(): void {
  if (subscribed || typeof window === "undefined") return;
  subscribed = true;
  api.onSubagentsChanged(({ sessionId, subagents }) => {
    if (!sessionId || !Array.isArray(subagents)) return;
    bumpSessionEpoch(sessionId);
    loadedSessions.add(sessionId);
    clearLoadRetry(sessionId);
    useLiveSubagentsStore.getState().setSessionSubagents(sessionId, subagents);
  });
  api.onBackgroundTasksChanged(syncLiveBackgroundTasks);
  // The sidecar owns live subagent snapshots and its registry dies with it;
  // host-reported sidecar loss therefore clears them once. Background Bash
  // counts belong to host-core and are deliberately left alone.
  api.onHostStatus((status) => {
    if (status.component !== "sidecar" || status.ok) return;
    invalidateLiveSubagents();
  });
}

/**
 * Fetch a session's live subagent snapshot on a cache miss; concurrent consumers
 * share one request, failures retry with bounded backoff, and any push or newer
 * request invalidates an older response.
 */
export function loadLiveSubagents(sessionId: string, options: { force?: boolean } = {}): void {
  if (!sessionId) return;
  if (!options.force && loadedSessions.has(sessionId)) return;
  if (loadsInFlight.has(sessionId)) return;
  if (options.force) {
    const pendingRetry = loadRetryTimers.get(sessionId);
    if (pendingRetry) clearTimeout(pendingRetry);
    loadRetryTimers.delete(sessionId);
  }
  const epoch = bumpSessionEpoch(sessionId);
  const request = api
    .subagentsList(sessionId)
    .then((res) => {
      if ((sessionEpochs.get(sessionId) ?? 0) !== epoch) return;
      if (!Array.isArray(res?.subagents)) {
        scheduleLoadRetry(sessionId);
        return;
      }
      loadedSessions.add(sessionId);
      clearLoadRetry(sessionId);
      useLiveSubagentsStore.getState().setSessionSubagents(sessionId, res.subagents);
    })
    .catch(() => {
      if ((sessionEpochs.get(sessionId) ?? 0) === epoch) scheduleLoadRetry(sessionId);
    })
    .finally(() => {
      if (loadsInFlight.get(sessionId) === request) loadsInFlight.delete(sessionId);
    });
  loadsInFlight.set(sessionId, request);
}

/**
 * Drop every cached live subagent snapshot after the owning sidecar died.
 * Advances each session epoch so replies from the dead generation cannot
 * revive a stale snapshot, and forgets the loaded marks so the next read
 * repopulates from the replacement sidecar. Background Bash counts belong to
 * host-core and stay untouched.
 */
export function invalidateLiveSubagents(): void {
  const sessions = new Set([
    ...loadedSessions,
    ...loadsInFlight.keys(),
    ...loadRetryTimers.keys(),
    ...loadRetryAttempts.keys(),
  ]);
  for (const sessionId of sessions) {
    bumpSessionEpoch(sessionId);
    clearLoadRetry(sessionId);
    loadsInFlight.delete(sessionId);
  }
  loadedSessions.clear();
  useLiveSubagentsStore.getState().clearSessionSubagents();
}

const EMPTY_SUBAGENTS: SubagentLiveSummary[] = [];

/**
 * Subscribe to live subagents for `sessionId` from the sidecar scheduler and
 * refresh the snapshot when a surface explicitly wants a fresh read.
 * Keeps `TaskDock`, `SubagentTranscriptTab`, and `Composer` synchronized.
 */
export function useLiveSubagents(sessionId: string | null | undefined): SubagentLiveSummary[] {
  useEffect(() => {
    ensureLiveSubagentsSubscribed();
    if (!sessionId) return;
    loadLiveSubagents(sessionId, { force: true });
  }, [sessionId]);

  return useLiveSubagentsStore((state) =>
    sessionId ? (state.bySession[sessionId] ?? EMPTY_SUBAGENTS) : EMPTY_SUBAGENTS,
  );
}

/**
 * Passive subscription to live subagents pushed via `onSubagentsChanged`.
 * Initial state is loaded by the app-root bootstrap hook below, so isolated
 * components do not issue extra IPC calls on mount.
 */
export function useLiveSubagentsPassive(sessionId: string | null | undefined): SubagentLiveSummary[] {
  useEffect(() => {
    ensureLiveSubagentsSubscribed();
  }, []);

  return useLiveSubagentsStore((state) =>
    sessionId ? (state.bySession[sessionId] ?? EMPTY_SUBAGENTS) : EMPTY_SUBAGENTS,
  );
}

// One index per immutable list, shared by all transcript turns and cards.
const indexes = new WeakMap<SubagentLiveSummary[], ReadonlyMap<string, SubagentLiveSummary>>();

function indexByRun(items: SubagentLiveSummary[]) {
  let index = indexes.get(items);
  if (!index) {
    index = new Map(items.map((item) => [item.delegationId, item]));
    indexes.set(items, index);
  }
  return index;
}

export function useLiveSubagentIndex(sessionId: string | null | undefined) {
  return indexByRun(useLiveSubagentsPassive(sessionId));
}

export function useLiveSubagentRun(sessionId: string | null | undefined, delegationId: string) {
  return useLiveSubagentsStore((state) => sessionId
    ? indexByRun(state.bySession[sessionId] ?? EMPTY_SUBAGENTS).get(delegationId)
    : undefined);
}

/**
 * App-root bootstrap: subscribe once, seed the background Bash count used by
 * "Stop all", and load the active session's live subagent snapshot on cache
 * miss even when TaskDock is not mounted (Goal runs, local tools hidden).
 */
export function useLiveSubagentsBootstrap(sessionId: string | null | undefined): void {
  useEffect(() => {
    ensureLiveSubagentsSubscribed();
    syncLiveBackgroundTasks();
    if (sessionId) loadLiveSubagents(sessionId);
  }, [sessionId]);
}
