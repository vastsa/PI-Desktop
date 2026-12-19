import { useEffect } from "react";
import { create } from "zustand";
import type { SubagentLiveSummary } from "@pi-desktop/shared";
import { api } from "../../../lib/api";

type LiveSubagentsState = {
  bySession: Record<string, SubagentLiveSummary[]>;
  runningBashBySession: Record<string, number>;
  setSessionSubagents: (sessionId: string, subagents: SubagentLiveSummary[]) => void;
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
const loadedSessions = new Set<string>();
const sessionEpochs = new Map<string, number>();
const loadsInFlight = new Map<string, Promise<void>>();

function bumpSessionEpoch(sessionId: string): number {
  const next = (sessionEpochs.get(sessionId) ?? 0) + 1;
  sessionEpochs.set(sessionId, next);
  return next;
}

function syncBackgroundTasks(): void {
  const request = ++backgroundTasksRequest;
  void api
    .backgroundTasksList()
    .then((res) => {
      if (request !== backgroundTasksRequest || !Array.isArray(res?.tasks)) return;
      useLiveSubagentsStore.getState().syncRunningBashTasks(res.tasks);
    })
    .catch(() => undefined);
}

export function ensureLiveSubagentsSubscribed(): void {
  if (subscribed || typeof window === "undefined") return;
  subscribed = true;
  api.onSubagentsChanged(({ sessionId, subagents }) => {
    if (!sessionId || !Array.isArray(subagents)) return;
    bumpSessionEpoch(sessionId);
    loadedSessions.add(sessionId);
    useLiveSubagentsStore.getState().setSessionSubagents(sessionId, subagents);
  });
  api.onBackgroundTasksChanged(syncBackgroundTasks);
}

/**
 * Fetch a session's live subagent snapshot once; concurrent consumers share
 * one request and any push or newer request invalidates the older response.
 */
export function loadLiveSubagents(sessionId: string, options: { force?: boolean } = {}): void {
  if (!sessionId) return;
  if (!options.force && loadedSessions.has(sessionId)) return;
  if (loadsInFlight.has(sessionId)) return;
  const epoch = bumpSessionEpoch(sessionId);
  const request = api
    .subagentsList(sessionId)
    .then((res) => {
      if (!Array.isArray(res?.subagents)) return;
      if ((sessionEpochs.get(sessionId) ?? 0) !== epoch) return;
      loadedSessions.add(sessionId);
      useLiveSubagentsStore.getState().setSessionSubagents(sessionId, res.subagents);
    })
    .catch(() => undefined)
    .finally(() => {
      if (loadsInFlight.get(sessionId) === request) loadsInFlight.delete(sessionId);
    });
  loadsInFlight.set(sessionId, request);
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

/**
 * App-root bootstrap: subscribe once, seed the background Bash count used by
 * "Stop all", and load the active session's live subagent snapshot on cache
 * miss even when TaskDock is not mounted (Goal runs, local tools hidden).
 */
export function useLiveSubagentsBootstrap(sessionId: string | null | undefined): void {
  useEffect(() => {
    ensureLiveSubagentsSubscribed();
    syncBackgroundTasks();
    if (sessionId) loadLiveSubagents(sessionId);
  }, [sessionId]);
}
