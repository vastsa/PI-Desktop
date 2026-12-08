import { useEffect, useMemo, useRef, useState } from "react";
import type { UiMessage } from "@pi-desktop/shared";
import {
  COMPOSER_TPS_REFRESH_MS,
  composerRuntimeMetrics,
  nextComposerTpsRefresh,
  type ComposerRuntimeMetrics,
} from "../lib/composer-placeholder-metrics";

export const COMPACT_ROTATION_INTERVAL_MS = 4_000;
export const COMPACT_HINT_COUNT = 3;

export type ComposerPlaceholderView = {
  running: boolean;
  metrics?: ComposerRuntimeMetrics;
  compactIndex: number;
};

export function useComposerPlaceholder({
  activeSessionId,
  running,
  messages,
  waitingForFirstResponse,
}: {
  activeSessionId: string | null | undefined;
  running: boolean;
  messages: readonly UiMessage[];
  waitingForFirstResponse: boolean;
}): ComposerPlaceholderView {
  const sessionMessages = useMemo(
    () =>
      activeSessionId
        ? messages.filter((message) => message.turnId?.startsWith(`${activeSessionId}:`))
        : messages,
    [activeSessionId, messages],
  );
  const [compactIndex, setCompactIndex] = useState(0);
  const [refreshTick, setRefreshTick] = useState(0);
  const [tickAt, setTickAt] = useState(() => Date.now());
  const lastRefreshRef = useRef<number | undefined>(undefined);
  const runtimeRevision = `${activeSessionId ?? "home"}:${running}:${sessionMessages.length}:${waitingForFirstResponse}`;

  // Idle guidance rotates on a fixed timer. Running metrics deliberately do not
  // rotate; the visible copy comes from the current turn.
  useEffect(() => {
    if (running) return;
    const timer = window.setInterval(
      () => setCompactIndex((current) => (current + 1) % COMPACT_HINT_COUNT),
      COMPACT_ROTATION_INTERVAL_MS,
    );
    return () => window.clearInterval(timer);
  }, [running]);

  // Refresh on events that can change the stream (message count / phase) with
  // the same one-second cap as the timer.
  useEffect(() => {
    if (!running) {
      lastRefreshRef.current = undefined;
      return;
    }
    const now = Date.now();
    if (nextComposerTpsRefresh(now, lastRefreshRef.current) !== undefined) {
      lastRefreshRef.current = now;
      setTickAt(now);
      setRefreshTick((current) => current + 1);
    }
  }, [runtimeRevision, running, refreshTick]);

  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      if (nextComposerTpsRefresh(now, lastRefreshRef.current) !== undefined) {
        lastRefreshRef.current = now;
        setTickAt(now);
        setRefreshTick((current) => current + 1);
      }
    }, COMPOSER_TPS_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [running]);

  return useMemo(
    () => ({
      running,
      metrics: running ? composerRuntimeMetrics(sessionMessages, tickAt) : undefined,
      compactIndex,
    }),
    [running, sessionMessages, compactIndex, tickAt],
  );
}
