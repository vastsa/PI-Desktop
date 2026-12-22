import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
  allowIdleRotation,
  messages,
  waitingForFirstResponse,
}: {
  activeSessionId: string | null | undefined;
  running: boolean;
  allowIdleRotation: boolean;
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

  // Keep the four-second phase while guidance is covered or the window is
  // inactive. On return, skip elapsed slots in one update without replaying them.
  const idleClock = useRef<{ nextAt: number } | null>(null);
  useLayoutEffect(() => {
    if (running) {
      idleClock.current = null;
      return;
    }
    idleClock.current ??= { nextAt: performance.now() + COMPACT_ROTATION_INTERVAL_MS };
    const clock = idleClock.current;
    if (!allowIdleRotation) return;
    let timer: number | undefined;
    const sync = () => {
      window.clearTimeout(timer);
      if (document.hidden || !document.hasFocus()) return;
      const now = performance.now();
      if (now >= clock.nextAt) {
        const steps = 1 + Math.floor((now - clock.nextAt) / COMPACT_ROTATION_INTERVAL_MS);
        clock.nextAt += steps * COMPACT_ROTATION_INTERVAL_MS;
        setCompactIndex((current) => (current + steps) % COMPACT_HINT_COUNT);
      }
      timer = window.setTimeout(sync, Math.ceil(clock.nextAt - now));
    };
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    document.addEventListener("visibilitychange", sync);
    sync();
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [running, allowIdleRotation]);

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
