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

function sameRuntimeMetrics(
  left: ComposerRuntimeMetrics | undefined,
  right: ComposerRuntimeMetrics | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.ttftMs === right.ttftMs &&
    left.tps === right.tps &&
    left.estimated === right.estimated
  );
}

export function useComposerPlaceholder({
  activeSessionId,
  running,
  allowIdleRotation,
  messages,
  waitingForFirstResponse,
  currentTurnId,
}: {
  activeSessionId: string | null | undefined;
  running: boolean;
  allowIdleRotation: boolean;
  messages: readonly UiMessage[];
  waitingForFirstResponse: boolean;
  currentTurnId?: string;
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
  const lastUserIdRef = useRef<string | undefined>(undefined);
  const lastTurnIdRef = useRef<string | undefined>(undefined);
  let latestUserId: string | undefined;
  for (let index = sessionMessages.length - 1; index >= 0; index -= 1) {
    const candidate = sessionMessages[index];
    if (candidate.role === "user" && !candidate.steering) {
      latestUserId = candidate.id;
      break;
    }
  }
  const tailMessage = sessionMessages[sessionMessages.length - 1];
  const runtimeRevision = `${sessionKey}:${running}:${currentTurnId ?? ""}:${latestUserId ?? ""}:${sessionMessages.length}:${tailMessage?.id ?? ""}:${tailMessage?.status ?? ""}:${tailMessage?.providerWaitMs ?? ""}:${waitingForFirstResponse}`;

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

  // Refresh before paint on structural stream changes (session, turn, request
  // arrival/settlement) while preserving the one-second TPS sampling cap.
  useLayoutEffect(() => {
    const sessionChanged = lastSessionRef.current !== sessionKey;
    const userChanged = lastUserIdRef.current !== latestUserId;
    const normalizedTurnId = currentTurnId?.trim() || undefined;
    const turnChanged =
      lastTurnIdRef.current !== undefined &&
      normalizedTurnId !== undefined &&
      lastTurnIdRef.current !== normalizedTurnId;
    lastSessionRef.current = sessionKey;
    lastUserIdRef.current = latestUserId;
    if (normalizedTurnId !== undefined || sessionChanged || !running) {
      lastTurnIdRef.current = running ? normalizedTurnId : undefined;
    }
    if (!running) {
      lastRefreshRef.current = undefined;
      setMetricsState((current) =>
        current.sessionKey === sessionKey && current.metrics === undefined
          ? current
          : { sessionKey, metrics: undefined },
      );
      return;
    }
    const now = Date.now();
    const computed = composerRuntimeMetrics(messagesRef.current, now, currentTurnId);
    const refreshDue = nextComposerTpsRefresh(now, lastRefreshRef.current) !== undefined;
    if (sessionChanged || userChanged || turnChanged || refreshDue) {
      lastRefreshRef.current = now;
      setMetricsState((current) =>
        current.sessionKey === sessionKey && sameRuntimeMetrics(current.metrics, computed)
          ? current
          : { sessionKey, metrics: computed },
      );
      return;
    }
    setMetricsState((current) => {
      if (current.sessionKey !== sessionKey || current.metrics === undefined) {
        lastRefreshRef.current = now;
        return { sessionKey, metrics: computed };
      }
      if (current.metrics.ttftMs !== computed.ttftMs) {
        const next = { ...current.metrics, ttftMs: computed.ttftMs };
        return sameRuntimeMetrics(current.metrics, next)
          ? current
          : { sessionKey, metrics: next };
      }
      return current;
    });
  }, [runtimeRevision, running, sessionKey, currentTurnId]);

  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      if (nextComposerTpsRefresh(now, lastRefreshRef.current) !== undefined) {
        lastRefreshRef.current = now;
        const computed = composerRuntimeMetrics(messagesRef.current, now, currentTurnId);
        setMetricsState((current) =>
          current.sessionKey === sessionKey && sameRuntimeMetrics(current.metrics, computed)
            ? current
            : { sessionKey, metrics: computed },
        );
      }
    }, COMPOSER_TPS_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [running, sessionKey, currentTurnId]);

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
