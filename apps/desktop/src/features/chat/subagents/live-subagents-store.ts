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

function ensureSubscribed(): void {
  if (subscribed || typeof window === "undefined") return;
  subscribed = true;
  api.onSubagentsChanged(({ sessionId, subagents }) => {
    if (!sessionId || !Array.isArray(subagents)) return;
    useLiveSubagentsStore.getState().setSessionSubagents(sessionId, subagents);
  });
  api.onBackgroundTasksChanged(() => {
    void api
      .backgroundTasksList()
      .then((res) => {
        if (Array.isArray(res?.tasks)) {
          useLiveSubagentsStore.getState().syncRunningBashTasks(res.tasks);
        }
      })
      .catch(() => undefined);
  });
}

const EMPTY_SUBAGENTS: SubagentLiveSummary[] = [];

/**
 * Subscribe to live subagents for `sessionId` from the sidecar scheduler.
 * Keeps `TaskDock`, `SubagentTranscriptTab`, and `Composer` synchronized.
 */
export function useLiveSubagents(sessionId: string | null | undefined): SubagentLiveSummary[] {
  useEffect(() => {
    ensureSubscribed();
    if (!sessionId) return;
    let cancelled = false;
    void api
      .subagentsList(sessionId)
      .then((res) => {
        if (!cancelled && Array.isArray(res?.subagents)) {
          useLiveSubagentsStore.getState().setSessionSubagents(sessionId, res.subagents);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  return useLiveSubagentsStore((state) =>
    sessionId ? (state.bySession[sessionId] ?? EMPTY_SUBAGENTS) : EMPTY_SUBAGENTS,
  );
}

/**
 * Passive subscription to live subagents pushed via `onSubagentsChanged`
 * without issuing an extra `subagentsList` IPC call on mount.
 */
export function useLiveSubagentsPassive(sessionId: string | null | undefined): SubagentLiveSummary[] {
  useEffect(() => {
    ensureSubscribed();
  }, []);
  return useLiveSubagentsStore((state) =>
    sessionId ? (state.bySession[sessionId] ?? EMPTY_SUBAGENTS) : EMPTY_SUBAGENTS,
  );
}
