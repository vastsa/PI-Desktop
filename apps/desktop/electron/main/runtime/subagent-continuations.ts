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
import { resolveBackgroundContinuationLimit, type AppSettings, type SubagentDeliveryItem } from "@pi-desktop/shared";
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
  "MODE_CONTINUATION_SKIPPED",
]);

function errorCode(error: unknown): unknown {
  const value = error as { errorCode?: unknown; code?: unknown; data?: { errorCode?: unknown } } | null;
  return value?.errorCode ?? value?.code ?? value?.data?.errorCode;
}

function isPermanentSubagentError(code: unknown): boolean {
  return typeof code === "string" && PERMANENT_DISPATCH_ERRORS.has(code);
}

const RETRY_BACKOFF_MAX_MS = 30_000;
const ACK_BATCH_SIZE = 100;

async function acknowledgeSubagentDeliveries(
  sidecar: RpcClient,
  sessionId: string,
  ids: readonly string[],
): Promise<boolean> {
  for (let offset = 0; offset < ids.length; offset += ACK_BATCH_SIZE) {
    const chunk = ids.slice(offset, offset + ACK_BATCH_SIZE);
    let acknowledged = false;
    for (let attempt = 0; attempt < 4 && !acknowledged; attempt += 1) {
      try {
        const result = await sidecar.call<{ ok?: boolean; acknowledged?: unknown }>(
          "agent.ackSubagentDeliveries",
          { sessionId, ids: [...chunk] },
        );
        if (result?.ok !== false && Array.isArray(result.acknowledged)) {
          const covered = new Set(
            result.acknowledged.filter((id): id is string => typeof id === "string"),
          );
          acknowledged = chunk.every((id) => covered.has(id));
        }
      } catch {
        // Transient transport failure: retry below before relying on lease recovery.
      }
      if (!acknowledged && attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
      }
    }
    if (!acknowledged) return false;
  }
  return true;
}

export function createSubagentContinuationCoordinator(deps: {
  getSidecar: () => RpcClient | null;
  getHost: () => RpcClient | null;
  start: (sessionId: string, origin: TrustedBackgroundContinuation) => Promise<unknown>;
  isQuitting: () => boolean;
  log: (message: string, error: unknown) => void;
  circuitBreaker?: ContinuationCircuitBreaker;
  onSettledNotify?: (sessionId: string, deliveries: readonly SubagentDeliveryItem[]) => void;
  onCircuitBreakerTripped?: (sessionId: string) => void;
  readLimit?: (host: RpcClient) => Promise<number>;
  onBudgetPaused?: (sessions: ReadonlySet<string>) => void;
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

  let retry = false;
  let retryDelay = 1000;
  let readFailures = 0;
  let dispatchFailures = 0;
  const pendingAcks = new Map<string, Set<string>>();
  const backoff = (attempt: number) =>
    Math.min(RETRY_BACKOFF_MAX_MS, 1000 * 2 ** Math.min(attempt, 5));

  function rememberPendingAck(sessionId: string, ids: readonly string[]): void {
    const pending = pendingAcks.get(sessionId) ?? new Set<string>();
    for (const id of ids) pending.add(id);
    pendingAcks.set(sessionId, pending);
  }

  async function flushPendingAcks(sidecar: RpcClient): Promise<boolean> {
    let allAcknowledged = true;
    for (const [sessionId, ids] of [...pendingAcks]) {
      const acknowledged = await acknowledgeSubagentDeliveries(sidecar, sessionId, [...ids]);
      if (!acknowledged) {
        allAcknowledged = false;
        continue;
      }
      for (const id of ids) notifiedIds.delete(id);
      pendingAcks.delete(sessionId);
    }
    return allAcknowledged;
  }

  async function drain() {
    if (running || disposed || deps.isQuitting()) return;
    running = true;
    retry = false;
    retryDelay = 1000;
    const sidecar = deps.getSidecar();
    const host = deps.getHost();
    try {
      if (!sidecar || !host) return;
      const paused = new Set<string>();
      if (pendingAcks.size > 0) {
        const flushed = await flushPendingAcks(sidecar);
        if (!flushed) {
          retry = true;
          retryDelay = Math.max(retryDelay, backoff(dispatchFailures));
          dispatchFailures += 1;
          return;
        }
        dispatchFailures = 0;
      }
      const { sessions } = await sidecar.call<{
        sessions: Array<{ sessionId: string; ids: string[] }>;
      }>("agent.listPendingSubagentDeliveries", {});
      const limit = sessions.length > 0 ? await deps.readLimit?.(host) : undefined;
      readFailures = 0;

      const liveIds = new Set(sessions.flatMap((entry) => entry.ids));
      for (const id of notifiedIds) {
        if (!liveIds.has(id)) notifiedIds.delete(id);
      }

      for (const entry of sessions) {
        if (disposed || deps.isQuitting() || deps.getSidecar() !== sidecar || deps.getHost() !== host) {
          break;
        }
        if (entry.ids.length === 0) continue;

        const blocked = deps.circuitBreaker?.blockReason(entry.sessionId, limit);
        if (blocked === "budget") {
          paused.add(entry.sessionId);
          continue;
        }
        if (blocked === "identical-failures") {
          let suppressed = false;
          for (let attempt = 0; attempt < 3; attempt += 1) {
            if (disposed || deps.isQuitting() || deps.getSidecar() !== sidecar) break;
            try {
              const result = await sidecar.call<{ ok?: boolean }>(
                "agent.suppressSubagentDeliveries",
                { sessionId: entry.sessionId },
              );
              if (result?.ok !== false) {
                suppressed = true;
                break;
              }
              deps.log("Subagent delivery suppression was rejected", result);
            } catch (suppressionError) {
              deps.log("Subagent delivery suppression failed", suppressionError);
            }
            if (attempt < 2) {
              await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
            }
          }
          if (!suppressed) {
            // Leave the notified state and pending work intact; retry the
            // suppression with backoff instead of declaring the session drained.
            retry = true;
            retryDelay = Math.max(retryDelay, backoff(dispatchFailures));
            dispatchFailures += 1;
            continue;
          }
          dispatchFailures = 0;
          deps.onCircuitBreakerTripped?.(entry.sessionId);
          for (const id of entry.ids) notifiedIds.delete(id);
          deps.onSessionSettledWithoutStart?.(entry.sessionId);
          continue;
        }

        const release = deps.circuitBreaker?.tryAcquireDispatch(entry.sessionId);
        if (deps.circuitBreaker && !release) {
          retry = true;
          continue;
        }
        const { deliveries } = await sidecar.call<{ deliveries: SubagentDeliveryItem[] }>(
          "agent.claimSubagentDeliveries",
          { sessionId: entry.sessionId, ids: entry.ids },
        ).catch((error: unknown) => {
          release?.();
          throw error;
        });
        if (deliveries.length === 0) {
          release?.();
          continue;
        }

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
          deps.circuitBreaker?.recordContinuation(entry.sessionId, failureSignature);
          const acknowledgedIds = deliveries.map((d) => d.delegationId);
          const acknowledged = await acknowledgeSubagentDeliveries(
            sidecar,
            entry.sessionId,
            acknowledgedIds,
          );
          if (acknowledged) {
            for (const id of acknowledgedIds) notifiedIds.delete(id);
            dispatchFailures = 0;
          } else {
            // Keep the delivered marker until every ID is acknowledged; the
            // pending-ack flush runs before any new claim on the next drain.
            rememberPendingAck(entry.sessionId, acknowledgedIds);
            retry = true;
            retryDelay = Math.max(retryDelay, backoff(dispatchFailures));
            dispatchFailures += 1;
            deps.log(
              "Subagent delivery acknowledgement pending; will retry",
              new Error("acknowledgement incomplete"),
            );
          }
        } catch (error) {
          const code = errorCode(error);
          if (isPermanentSubagentError(code)) {
            deps.log("Subagent continuation was permanently rejected", error);
            deps.circuitBreaker?.recordContinuation(
              entry.sessionId,
              String(code ?? failureSignature ?? "ERROR"),
            );
            const acknowledgedIds = deliveries.map((d) => d.delegationId);
            const acknowledged = await acknowledgeSubagentDeliveries(
              sidecar,
              entry.sessionId,
              acknowledgedIds,
            );
            if (acknowledged) {
              for (const id of acknowledgedIds) notifiedIds.delete(id);
            } else {
              rememberPendingAck(entry.sessionId, acknowledgedIds);
              retry = true;
              retryDelay = Math.max(retryDelay, backoff(dispatchFailures));
              dispatchFailures += 1;
              deps.log("Subagent delivery acknowledgement pending after rejection", error);
            }
            deps.onSessionSettledWithoutStart?.(entry.sessionId);
            continue;
          }

          if (code !== "AGENT_BUSY") {
            deps.log("Subagent continuation could not start; requeueing", error);
          }
          let requeued = false;
          try {
            const result = await sidecar.call<{ ok?: boolean }>(
              "agent.requeueSubagentDeliveries",
              { sessionId: entry.sessionId, deliveries },
            );
            requeued = result?.ok !== false;
            if (!requeued) deps.log("Subagent delivery requeue was rejected", result);
          } catch (requeueError) {
            deps.log("Subagent delivery requeue failed", requeueError);
          }
          retry = true;
          if (code !== "AGENT_BUSY") {
            retryDelay = Math.max(retryDelay, backoff(dispatchFailures));
            dispatchFailures += 1;
          }
          if (!requeued) {
            // The scheduler still tracks the unacknowledged claim; its lease
            // requeues the deliveries and wakes this coordinator on expiry.
            deps.log("Subagent delivery will retry after its claim lease", error);
          }
        } finally {
          release?.();
        }
      }
      if (!disposed && deps.getSidecar() === sidecar && deps.getHost() === host) {
        deps.onBudgetPaused?.(new Set([...paused].filter((id) => deps.circuitBreaker?.blockReason(id, limit) === "budget")));
      }
    } catch (error) {
      const code = errorCode(error);
      if (code !== "METHOD_NOT_FOUND" && code !== -32601) {
        deps.log("Subagent continuation check failed", error);
        if (sidecar && deps.getSidecar() === sidecar && !disposed && !deps.isQuitting()) {
          retry = true;
          retryDelay = Math.max(retryDelay, backoff(readFailures));
          readFailures += 1;
        }
      }
    } finally {
      running = false;
      if (again || retry) {
        again = false;
        if (!disposed && !deps.isQuitting()) {
          timer = setTimeout(() => {
            timer = undefined;
            void drain();
          }, retry ? retryDelay : debounceMs);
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
      pendingAcks.clear();
    },
  };
}

/** Checks whether a session still has active subagents, pending subagent deliveries, or yielded finite Bash tasks/continuations. */
export async function sessionHasPendingBackgroundWork(
  sessionId: string,
  getSidecar: () => RpcClient | null,
  getHost: () => RpcClient | null,
): Promise<boolean> {
  let uncertain = false;
  const sidecar = getSidecar();
  if (sidecar) {
    let info: {
      subagents?: Array<{ status?: string }>;
      pendingDeliveryCount?: number;
      hasActiveOrPending?: boolean;
    } | null = null;
    try {
      info = await sidecar.call<{
        subagents?: Array<{ status?: string }>;
        pendingDeliveryCount?: number;
        hasActiveOrPending?: boolean;
      }>("agent.listSubagents", { sessionId });
    } catch {
      // A failed query is not proof that background work drained.
      uncertain = true;
    }
    if (
      info &&
      (info.hasActiveOrPending === true ||
        (info.pendingDeliveryCount ?? 0) > 0 ||
        info.subagents?.some((item) => item.status === "running"))
    ) {
      return true;
    }
  }
  const host = getHost();
  if (host) {
    const [listResult, pendingResult] = await Promise.allSettled([
      host.call<{ tasks?: Array<{ sessionId?: string; state?: string; kind?: string }> }>(
        "backgroundTasks.list",
      ),
      host.call<{ tasks?: Array<{ sessionId?: string }> }>("backgroundContinuations.list", {}),
    ]);
    if (listResult.status === "rejected" || pendingResult.status === "rejected") {
      uncertain = true;
    }
    const list = listResult.status === "fulfilled" ? listResult.value : null;
    const pendingContinuations = pendingResult.status === "fulfilled" ? pendingResult.value : null;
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
  return uncertain;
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
  onPausedSessionsChanged: () => void;
}) {
  const circuitBreaker = createContinuationCircuitBreaker();
  const paused = { bash: new Set<string>(), subagent: new Set<string>() };
  const isPaused = (sessionId: string) => paused.bash.has(sessionId) || paused.subagent.has(sessionId);
  const updatePaused = (source: keyof typeof paused, sessions: ReadonlySet<string>) => {
    const previous = paused[source];
    if (previous.size === sessions.size && [...previous].every((id) => sessions.has(id))) return;
    paused[source] = new Set(sessions);
    deps.onPausedSessionsChanged();
  };
  const readLimit = async (host: RpcClient) =>
    resolveBackgroundContinuationLimit((await host.call<AppSettings>("settings.get")).backgroundContinuationLimit);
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
    readLimit,
    onBudgetPaused: (sessions) => updatePaused("bash", sessions),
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
    readLimit,
    onBudgetPaused: (sessions) => updatePaused("subagent", sessions),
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

  const wake = () => {
    backgroundContinuations.wake();
    subagentContinuations.wake();
  };

  return {
    circuitBreaker,
    wake,
    isPaused,
    resume(sessionId: string): boolean {
      if (!isPaused(sessionId) || circuitBreaker.blockReason(sessionId) === "identical-failures") return false;
      paused.bash.delete(sessionId);
      paused.subagent.delete(sessionId);
      circuitBreaker.resetBudget(sessionId);
      deps.onPausedSessionsChanged();
      wake();
      return true;
    },
    hasPendingBackgroundWork,
    backgroundContinuations,
    subagentContinuations,
    dispose() {
      backgroundContinuations.dispose();
      subagentContinuations.dispose();
    },
  };
}
