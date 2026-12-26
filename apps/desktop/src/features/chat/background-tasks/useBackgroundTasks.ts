import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type BackgroundTaskOutput, type BackgroundTaskSummary } from "../../../lib/api";
import { selectVisibleTasks } from "./bar-visibility";
import {
  EMPTY_DOCK_VIEW,
  type DockTab,
  type DockViewState,
  badgeLabel,
  isReading,
  pruneDockView,
  selectTab,
  sessionDockState,
  sidesFor,
  visibleDockTab,
} from "./dock-state";
import type { SessionTodo, SubagentLiveSummary } from "@pi-desktop/shared";
import { useLiveSubagentsStore } from "../subagents/live-subagents-store";

const REFRESH_MS = 1_000;
const OUTPUT_REFRESH_MS = 500;
const MAX_LOCAL_OUTPUT_CHARS = 128 * 1024;
const LEGACY_PREVIEW_CHARS_PER_STREAM = 6_000;
type Failure = "load" | "output" | "stop" | "remove";

function appendBounded(existing: string, delta: string): string {
  if (!delta) return existing;
  const combined = existing + delta;
  if (combined.length <= MAX_LOCAL_OUTPUT_CHARS) return combined;
  return combined.slice(combined.length - MAX_LOCAL_OUTPUT_CHARS);
}

/**
 * Background tasks for one session, plus the shared container's view state.
 * Uses incremental offset-based output polling for the expanded command log.
 */
export function useBackgroundTasks(
  sessionId: string | null | undefined,
  todos: readonly SessionTodo[] = [],
  subagents: readonly SubagentLiveSummary[] = [],
) {
  const [allTasks, setAllTasks] = useState<BackgroundTaskSummary[]>([]);
  const [dockView, setDockView] = useState<DockViewState>(EMPTY_DOCK_VIEW);
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(() => new Set());
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [output, setOutput] = useState<BackgroundTaskOutput | null>(null);
  const [stoppingIds, setStoppingIds] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<Failure | null>(null);
  const mounted = useRef(false);
  const pendingStops = useRef(new Set<string>());
  const refreshList = useRef<(() => void) | null>(null);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  useEffect(() => {
    mounted.current = true;
    let disposed = false;
    let inFlight = false;
    let queued = false;
    let pollAgain = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      clearTimeout(timer);
      if (inFlight) {
        queued = true;
        return;
      }
      inFlight = true;
      try {
        const result = await api.backgroundTasksList();
        if (disposed) return;
        setAllTasks(result.tasks);
        // List polling only recovers a failed list load; stop errors clear on a
        // successful stop or when the task settles, and remove errors likewise.
        setError((current) => (current === "load" ? null : current));
        pollAgain = result.tasks.some((task) => task.state === "running");
      } catch (failure) {
        if (disposed) return;
        console.error("Background task list failed", failure);
        setError("load");
        pollAgain = true;
      } finally {
        inFlight = false;
        if (!disposed) {
          if (queued) {
            queued = false;
            void refresh();
          } else if (pollAgain) {
            timer = setTimeout(() => void refresh(), REFRESH_MS);
          }
        }
      }
    };
    refreshList.current = () => void refresh();
    const unsubscribe = api.onBackgroundTasksChanged(() => void refresh());
    void refresh();
    return () => {
      disposed = true;
      mounted.current = false;
      refreshList.current = null;
      clearTimeout(timer);
      unsubscribe();
    };
  }, []);

  const sessionTasks = useMemo(
    () => (sessionId ? allTasks.filter((task) => task.sessionId === sessionId) : []),
    [allTasks, sessionId],
  );

  // Publish running Bash counts for Composer's "Stop all" button across all sessions.
  useEffect(() => {
    useLiveSubagentsStore.getState().syncRunningBashTasks(allTasks);
    setDismissedIds((current) => {
      if (current.size === 0) return current;
      const liveIds = new Set(allTasks.map((task) => task.id));
      let changed = false;
      const next = new Set<string>();
      for (const id of current) {
        if (liveIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : current;
    });
  }, [allTasks]);

  // A stop/dismiss failure belongs to the session where it happened; switching
  // sessions must not carry the notice into another conversation.
  useEffect(() => {
    setError((current) => (current === "stop" || current === "remove" ? null : current));
  }, [sessionId]);

  // A failed stop/dismiss can recover once no task is still running (settled
  // externally or dismissed after finishing); list polling never clears them.
  useEffect(() => {
    if (!sessionId || sessionTasks.some((task) => task.state === "running")) return;
    setError((current) => (current === "stop" || current === "remove" ? null : current));
  }, [sessionId, sessionTasks]);

  useEffect(() => {
    const live = new Set(allTasks.map((task) => task.sessionId));
    if (sessionId) live.add(sessionId);
    setDockView((current) => pruneDockView(current, live));
  }, [allTasks, sessionId]);

  const visibleTasks = useMemo(
    () => selectVisibleTasks(sessionTasks, expandedId).filter((task) => !dismissedIds.has(task.id)),
    [sessionTasks, expandedId, dismissedIds],
  );
  const selectedState = sessionTasks.find((task) => task.id === expandedId)?.state;
  const selectedStateRef = useRef(selectedState);
  selectedStateRef.current = selectedState;
  const refreshOutputRef = useRef<(() => void) | null>(null);

  // Incremental offset-based output polling for the expanded command row.
  // Resets accumulated buffers only when switching tasks or sessions; settling
  // from "running" to terminal triggers one final incremental read without flashing.
  useEffect(() => {
    setOutput(null);
    refreshOutputRef.current = null;
    if (!expandedId || !sessionId) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;
    let queued = false;
    let requestSeq = 0;
    let appliedSeq = 0;
    let stdoutOffset: number | undefined;
    let stderrOffset: number | undefined;
    let accStdout = "";
    let accStderr = "";
    const sessionAtRequest = sessionId;

    const refresh = async () => {
      clearTimeout(timer);
      timer = undefined;
      if (disposed) return;
      if (inFlight) {
        queued = true;
        return;
      }
      inFlight = true;
      const seq = ++requestSeq;
      const requestOffsets =
        stdoutOffset !== undefined || stderrOffset !== undefined
          ? { stdoutOffset, stderrOffset }
          : undefined;
      try {
        const result = await api.backgroundTasksOutput(expandedId, requestOffsets);
        if (disposed || seq < appliedSeq || seq !== requestSeq) return;
        appliedSeq = seq;
        const supportsOffsets =
          typeof result.stdoutOffset === "number" && typeof result.stderrOffset === "number";
        if (supportsOffsets) {
          const resetStdout = result.stdoutReset ?? result.reset ?? false;
          const resetStderr = result.stderrReset ?? result.reset ?? false;
          accStdout = appendBounded(resetStdout || stdoutOffset === undefined ? "" : accStdout, result.stdout);
          accStderr = appendBounded(resetStderr || stderrOffset === undefined ? "" : accStderr, result.stderr);
          stdoutOffset = result.stdoutOffset;
          stderrOffset = result.stderrOffset;
          setOutput({
            ...result,
            stdout: accStdout,
            stderr: accStderr,
          });
        } else {
          setOutput({
            ...result,
            stdout: result.stdout.slice(-LEGACY_PREVIEW_CHARS_PER_STREAM),
            stderr: result.stderr.slice(-LEGACY_PREVIEW_CHARS_PER_STREAM),
          });
        }
        setError((current) => (current === "output" ? null : current));
      } catch (failure) {
        if (disposed || seq !== requestSeq) return;
        console.error("Background task output failed", failure);
        setError("output");
      } finally {
        inFlight = false;
        if (!disposed) {
          if (queued) {
            queued = false;
            void refresh();
          } else if (
            selectedStateRef.current === "running" &&
            sessionIdRef.current === sessionAtRequest
          ) {
            timer = setTimeout(() => void refresh(), OUTPUT_REFRESH_MS);
          }
        }
      }
    };
    refreshOutputRef.current = () => void refresh();
    void refresh();
    return () => {
      disposed = true;
      refreshOutputRef.current = null;
      clearTimeout(timer);
    };
  }, [expandedId, sessionId]);

  useEffect(() => {
    if (expandedId && selectedState && selectedState !== "running") {
      refreshOutputRef.current?.();
    }
  }, [expandedId, selectedState]);

  const toggleOutput = useCallback((id: string) => {
    setExpandedId((current) => (current === id ? null : id));
    setError((current) => (current === "output" ? null : current));
  }, []);

  const openTasksTab = useCallback(() => {
    if (!sessionId) return;
    setDockView((current) => selectTab(current, sessionId, "tasks"));
  }, [sessionId]);

  const openSubagentsTab = useCallback(() => {
    if (!sessionId) return;
    setDockView((current) => selectTab(current, sessionId, "subagents"));
  }, [sessionId]);

  const openTodoTab = useCallback(() => {
    if (!sessionId) return;
    setDockView((current) => selectTab(current, sessionId, "todo"));
  }, [sessionId]);

  const setCollapsed = useCallback((collapsed: boolean) => {
    setDockView((current) => (current.collapsed === collapsed ? current : { ...current, collapsed }));
  }, []);

  const remove = useCallback(
    (id: string): boolean => {
      const task = sessionTasks.find((candidate) => candidate.id === id);
      if (!task || task.state === "running") {
        setError("remove");
        return false;
      }
      setExpandedId((current) => (current === id ? null : current));
      setError((current) => (current === "remove" ? null : current));
      setDismissedIds((current) => {
        const next = new Set(current);
        next.add(id);
        return next;
      });
      return true;
    },
    [sessionTasks],
  );

  const stop = useCallback(async (id: string) => {
    if (pendingStops.current.has(id)) return;
    pendingStops.current.add(id);
    setStoppingIds(new Set(pendingStops.current));
    setError(null);
    try {
      await api.backgroundTasksStop(id);
      if (mounted.current) {
        setError((current) => (current === "stop" ? null : current));
        refreshList.current?.();
      }
    } catch (failure) {
      if (mounted.current) {
        console.error("Background task stop failed", failure);
        setError("stop");
      }
    } finally {
      pendingStops.current.delete(id);
      if (mounted.current) setStoppingIds(new Set(pendingStops.current));
    }
  }, []);

  const dock = sessionDockState(dockView, sessionId);
  const sides = sidesFor(visibleTasks, todos, subagents);
  const reading = isReading(dock, sides, expandedId);
  const activeTab: DockTab = visibleDockTab(dock, sides, reading);
  const badge = sides.runningTasks;
  const subagentBadge = sides.runningSubagents;

  useEffect(() => {
    if (expandedId === null || reading) return;
    const pinnedTask = sessionTasks.find((task) => task.id === expandedId);
    if (pinnedTask?.state !== "running") setExpandedId(null);
  }, [reading, expandedId, sessionTasks]);

  useEffect(() => {
    setExpandedId(null);
  }, [sessionId]);

  return {
    tasks: visibleTasks,
    activeTab,
    openTasksTab,
    openSubagentsTab,
    openTodoTab,
    collapsed: dock.collapsed,
    setCollapsed,
    badge,
    badgeText: badgeLabel(badge),
    subagentBadge,
    subagentBadgeText: badgeLabel(subagentBadge),
    expandedId,
    output,
    stoppingIds,
    error,
    toggleOutput,
    stop,
    remove,
  };
}
