import { useEffect, useMemo, useRef, useState } from "react";
import type { UiMessage } from "@pi-desktop/shared";
import {
  COMPOSER_TPS_REFRESH_MS,
  composerRuntimeMetrics,
  nextComposerTpsRefresh,
  type ComposerRuntimeMetrics,
} from "../lib/composer-placeholder-metrics.ts";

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
  // Composer receives the active transcript; Host turn IDs do not encode its session ID.
  const sessionMessages = messages;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const sessionKey = activeSessionId ?? "home";
  const [compactIndex, setCompactIndex] = useState(0);
  const [metricsState, setMetricsState] = useState<{
    sessionKey: string;
    metrics?: ComposerRuntimeMetrics;
  }>({ sessionKey, metrics: undefined });
  const lastRefreshRef = useRef<number | undefined>(undefined);
  const lastSessionRef = useRef(sessionKey);
  const runtimeRevision = `${sessionKey}:${running}:${sessionMessages.length}:${waitingForFirstResponse}`;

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
    const sessionChanged = lastSessionRef.current !== sessionKey;
    lastSessionRef.current = sessionKey;
    if (!running) {
      lastRefreshRef.current = undefined;
      setMetricsState({ sessionKey, metrics: undefined });
      return;
    }
    const now = Date.now();
    if (
      sessionChanged ||
      metricsState.sessionKey !== sessionKey ||
      metricsState.metrics === undefined ||
      nextComposerTpsRefresh(now, lastRefreshRef.current) !== undefined
    ) {
      lastRefreshRef.current = now;
      setMetricsState({
        sessionKey,
        metrics: composerRuntimeMetrics(messagesRef.current, now),
      });
    }
  }, [runtimeRevision, running, sessionKey]);

  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      if (nextComposerTpsRefresh(now, lastRefreshRef.current) !== undefined) {
        lastRefreshRef.current = now;
        setMetricsState({
          sessionKey,
          metrics: composerRuntimeMetrics(messagesRef.current, now),
        });
      }
    }, COMPOSER_TPS_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [running, sessionKey]);

  return useMemo(
    () => ({
      running,
      metrics:
        running && metricsState.sessionKey === sessionKey
          ? metricsState.metrics
          : undefined,
      compactIndex,
    }),
    [running, metricsState, sessionKey, compactIndex],
  );
}
