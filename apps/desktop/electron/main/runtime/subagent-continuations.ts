/**
 * Automatic cross-turn Subagent continuation coordinator in Electron Main.
 *
 * Mirrors `createBackgroundContinuationCoordinator` for the Subagent domain:
 * - Debounces for ~350ms so multiple concurrent subagents settling near the
 *   same instant merge into ONE continuation turn.
 * - Atomically claims pending deliveries from the sidecar `SubagentScheduler`.
 * - If the session is busy (`AGENT_BUSY`) or encounters a transient dispatch
 *   failure, requeues the claimed deliveries and retries without duplicating
 *   settled notifications.
 * - Shares `ContinuationCircuitBreaker` to guard against runaway auto loops.
 */
import type { SubagentDeliveryItem } from "@pi-desktop/shared";
import type { TrustedBackgroundContinuation } from "@pi-desktop/agent-host";
import { catalogs, resolveLocale } from "@pi-desktop/i18n";
import {
  createBackgroundContinuationCoordinator,
  createContinuationCircuitBreaker,
  type ContinuationCircuitBreaker,
} from "./background-continuations";

type RpcClient = { call<T = unknown>(method: string, params?: unknown): Promise<T> };

const PERMANENT_DISPATCH_ERRORS = new Set([
  "NOT_FOUND",
  "SESSION_NOT_FOUND",
  "PERMISSION_DENIED",
  "INVALID_ARGUMENT",
  "INVALID_PARAMS",
]);

function errorCode(error: unknown): unknown {
  const value = error as { errorCode?: unknown; code?: unknown; data?: { errorCode?: unknown } } | null;
  return value?.errorCode ?? value?.code ?? value?.data?.errorCode;
}

function isRetryableSubagentError(code: unknown): boolean {
  if (code === "AGENT_BUSY") return true;
  if (typeof code === "string" && PERMANENT_DISPATCH_ERRORS.has(code)) return false;
  return code === "HOST_UNAVAILABLE" || code === "SIDECAR_UNAVAILABLE" || code === "TIMEOUT";
}

export function createSubagentContinuationCoordinator(deps: {
  getSidecar: () => RpcClient | null;
  getHost: () => object | null;
  start: (sessionId: string, origin: TrustedBackgroundContinuation) => Promise<unknown>;
  isQuitting: () => boolean;
  log: (message: string, error: unknown) => void;
  circuitBreaker?: ContinuationCircuitBreaker;
  onSettledNotify?: (sessionId: string, deliveries: readonly SubagentDeliveryItem[]) => void;
  onCircuitBreakerTripped?: (sessionId: string) => void;
  onSessionSettledWithoutStart?: (sessionId: string) => void;
  debounceMs?: number;
}) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let again = false;
  let disposed = false;
  const notifiedIds = new Set<string>();
  const debounceMs = deps.debounceMs ?? 350;

  function wake() {
    if (disposed || deps.isQuitting()) return;
    if (running) {
      again = true;
      return;
    }
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      void drain();
    }, debounceMs);
  }

  async function drain() {
    if (running || disposed || deps.isQuitting()) return;
    running = true;
    let retry = false;
    const sidecar = deps.getSidecar();
    const host = deps.getHost();
    try {
      if (!sidecar || !host) return;
      const { sessions } = await sidecar.call<{
        sessions: Array<{ sessionId: string; ids: string[] }>;
      }>("agent.listPendingSubagentDeliveries", {});

      const liveIds = new Set(sessions.flatMap((entry) => entry.ids));
      for (const id of notifiedIds) {
        if (!liveIds.has(id)) notifiedIds.delete(id);
      }

      for (const entry of sessions) {
        if (disposed || deps.isQuitting() || deps.getSidecar() !== sidecar || deps.getHost() !== host) {
          break;
        }
        if (entry.ids.length === 0) continue;

        if (deps.circuitBreaker && !deps.circuitBreaker.canContinue(entry.sessionId)) {
          deps.onCircuitBreakerTripped?.(entry.sessionId);
          for (const id of entry.ids) notifiedIds.delete(id);
          await sidecar
            .call("agent.suppressSubagentDeliveries", { sessionId: entry.sessionId })
            .catch(() => undefined);
          deps.onSessionSettledWithoutStart?.(entry.sessionId);
          continue;
        }

        const { deliveries } = await sidecar.call<{ deliveries: SubagentDeliveryItem[] }>(
          "agent.claimSubagentDeliveries",
          { sessionId: entry.sessionId, ids: entry.ids },
        );
        if (deliveries.length === 0) continue;

        const freshDeliveries = deliveries.filter((d) => !notifiedIds.has(d.delegationId));
        if (freshDeliveries.length > 0) {
          for (const d of freshDeliveries) notifiedIds.add(d.delegationId);
          deps.onSettledNotify?.(entry.sessionId, freshDeliveries);
        }

        const allFailed = deliveries.every((d) => d.status === "failed");
        const failureSignature = allFailed
          ? deliveries.map((d) => `${d.agentName}:${d.error?.code ?? "FAILED"}`).join("|")
          : undefined;

        try {
          await deps.start(entry.sessionId, {
            kind: "subagent",
            id: deliveries[0].delegationId,
            ids: deliveries.map((d) => d.delegationId),
            deliveries,
            host,
          });
          for (const d of deliveries) notifiedIds.delete(d.delegationId);
          deps.circuitBreaker?.recordContinuation(entry.sessionId, failureSignature);
        } catch (error) {
          const code = errorCode(error);
          if (isRetryableSubagentError(code)) {
            retry = true;
            await sidecar
              .call("agent.requeueSubagentDeliveries", {
                sessionId: entry.sessionId,
                deliveries,
              })
              .catch((requeueErr) =>
                deps.log("Subagent delivery requeue failed", requeueErr),
              );
          } else {
            for (const d of deliveries) notifiedIds.delete(d.delegationId);
            deps.log("Subagent continuation was not started", error);
            deps.circuitBreaker?.recordContinuation(
              entry.sessionId,
              String(code ?? failureSignature ?? "ERROR"),
            );
            deps.onSessionSettledWithoutStart?.(entry.sessionId);
          }
        }
      }
    } catch (error) {
      const code = errorCode(error);
      if (code !== "METHOD_NOT_FOUND" && code !== -32601) {
        deps.log("Subagent continuation check failed", error);
      }
    } finally {
      running = false;
      if (again || retry) {
        again = false;
        if (!disposed && !deps.isQuitting()) {
          timer = setTimeout(() => {
            timer = undefined;
            void drain();
          }, retry ? 1000 : debounceMs);
        }
      }
    }
  }

  return {
    wake,
    dispose() {
      disposed = true;
      clearTimeout(timer);
      timer = undefined;
      notifiedIds.clear();
    },
  };
}

/** Checks whether a session still has active subagents, pending subagent deliveries, or yielded finite Bash tasks/continuations. */
export async function sessionHasPendingBackgroundWork(
  sessionId: string,
  getSidecar: () => RpcClient | null,
  getHost: () => RpcClient | null,
): Promise<boolean> {
  const sidecar = getSidecar();
  if (sidecar) {
    const info = await sidecar
      .call<{ subagents?: Array<{ status?: string }>; pendingDeliveryCount?: number }>(
        "agent.listSubagents",
        { sessionId },
      )
      .catch(() => null);
    if (
      info &&
      ((info.pendingDeliveryCount ?? 0) > 0 ||
        info.subagents?.some((item) => item.status === "running"))
    ) {
      return true;
    }
  }
  const host = getHost();
  if (host) {
    const [list, pendingContinuations] = await Promise.all([
      host
        .call<{ tasks?: Array<{ sessionId?: string; state?: string; kind?: string }> }>(
          "backgroundTasks.list",
        )
        .catch(() => null),
      host
        .call<{ tasks?: Array<{ sessionId?: string }> }>("backgroundContinuations.list", {})
        .catch(() => null),
    ]);
    if (
      list?.tasks?.some(
        (task) =>
          task.sessionId === sessionId &&
          task.state === "running" &&
          task.kind === "yielded",
      )
    ) {
      return true;
    }
    if (pendingContinuations?.tasks?.some((task) => task.sessionId === sessionId)) {
      return true;
    }
  }
  return false;
}

function formatTemplate(template: string, params: Record<string, string | number>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_match, key: string) => String(params[key] ?? ""));
}

/** Wires both Bash and Subagent continuation coordinators with localized toasts and drain reconciliation. */
export function createAsyncContinuationServices(deps: {
  getHost: () => RpcClient | null;
  getSidecar: () => RpcClient | null;
  start: (sessionId: string, origin: TrustedBackgroundContinuation) => Promise<unknown>;
  isQuitting: () => boolean;
  log: (message: string, error: unknown) => void;
  shouldNotifySession: (sessionId: string) => boolean;
  sendToast: (message: string) => void;
  getLocale: () => string;
  onSessionDrained: (sessionId: string) => void;
}) {
  const circuitBreaker = createContinuationCircuitBreaker();
  const catalog = () => catalogs[resolveLocale(deps.getLocale())].taskDock;
  const hasPendingBackgroundWork = (sessionId: string) =>
    sessionHasPendingBackgroundWork(sessionId, deps.getSidecar, deps.getHost);

  const notifyCircuitBreaker = (sessionId: string) => {
    if (deps.shouldNotifySession(sessionId)) {
      deps.sendToast(catalog().toastCircuitBreakerTripped);
    }
  };

  const backgroundContinuations = createBackgroundContinuationCoordinator({
    getHost: deps.getHost,
    start: deps.start,
    isQuitting: deps.isQuitting,
    log: deps.log,
    circuitBreaker,
    onSettledNotify: (sessionId, count) => {
      if (!deps.shouldNotifySession(sessionId)) return;
      const t = catalog();
      deps.sendToast(
        count === 1
          ? t.toastBashFinishedOne
          : formatTemplate(t.toastBashFinishedMany, { count }),
      );
    },
    onCircuitBreakerTripped: notifyCircuitBreaker,
    onSessionSettledWithoutStart: deps.onSessionDrained,
  });

  const subagentContinuations = createSubagentContinuationCoordinator({
    getSidecar: deps.getSidecar,
    getHost: deps.getHost,
    start: deps.start,
    isQuitting: deps.isQuitting,
    log: deps.log,
    circuitBreaker,
    onSettledNotify: (sessionId, deliveries) => {
      if (!deps.shouldNotifySession(sessionId)) return;
      const t = catalog();
      deps.sendToast(
        deliveries.length === 1
          ? formatTemplate(t.toastSubagentFinishedOne, { name: deliveries[0].agentName })
          : formatTemplate(t.toastSubagentFinishedMany, { count: deliveries.length }),
      );
    },
    onCircuitBreakerTripped: notifyCircuitBreaker,
    onSessionSettledWithoutStart: deps.onSessionDrained,
  });

  return {
    circuitBreaker,
    hasPendingBackgroundWork,
    backgroundContinuations,
    subagentContinuations,
    dispose() {
      backgroundContinuations.dispose();
      subagentContinuations.dispose();
    },
  };
}
