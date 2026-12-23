import type { AgentEventEnvelope, SubagentDeliveryItem, SubagentLiveSummary } from "@pi-desktop/shared";
import type { TrustedBackgroundContinuation } from "@pi-desktop/agent-host";
import { catalogs, resolveLocale } from "@pi-desktop/i18n";
import { createBackgroundContinuationCoordinator, createContinuationCircuitBreaker } from "./background-continuations";
import { bindReportBatch, newBatch, observePromptReceipt, type DeliveryClient, type ReportBatch } from "./subagent-handoff";
import { createSubagentRecovery } from "./subagent-recovery";

type CoordinatorDeps = {
  getSidecar: () => DeliveryClient | null;
  getHost: () => DeliveryClient | null;
  start: (sessionId: string, origin: TrustedBackgroundContinuation) => Promise<unknown>;
  isQuitting: () => boolean;
  log: (message: string, error: unknown) => void;
  onChanged?: (sessionId: string, rows: SubagentLiveSummary[]) => void;
  acquireSessionOperation?: (sessionId: string) => Promise<() => void>;
  onRecoveredTask?: (sessionId: string, message: import("@pi-desktop/shared").UiMessage) => void;
};
const permanent = new Set(["NOT_FOUND", "SESSION_NOT_FOUND", "PERMISSION_DENIED", "FORBIDDEN", "INVALID_ARGUMENT", "INVALID_PARAMS", "MODE_CONTINUATION_SKIPPED"]);
function errorCode(error: unknown) {
  const value = error as { errorCode?: string; code?: string | number; data?: { errorCode?: string } } | null;
  return value?.errorCode ?? value?.data?.errorCode ?? value?.code;
}
const backoff = (attempt: number) => Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));

/** The scheduler owns the queue and leases. Main owns attempted membership and
 * turn receipts. A lease expiring must never turn an ACK retry into a prompt. */
export function createSubagentContinuationCoordinator(deps: CoordinatorDeps & {
  onSettledNotify?: (sessionId: string, deliveries: readonly SubagentDeliveryItem[]) => void;
  onSessionSettledWithoutStart?: (sessionId: string) => void;
  onAcknowledged?: (sessionId: string) => void;
  debounceMs?: number;
}) {
  const recovery = createSubagentRecovery(deps);
  const batches = new Map<string, ReportBatch>();
  const pendingAcks = new Map<ReportBatch, Set<string>>();
  const debounceMs = deps.debounceMs ?? 350;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scheduledAt = Infinity, next = Infinity, readFailures = 0;
  let running = false, disposed = false;
  // Invalidates a pending list/claim even when the session had no batch yet.
  const fences = new Map<string, number>();
  let revision = 0;
  function schedule(delay: number) {
    if (disposed || deps.isQuitting()) return;
    const at = Date.now() + Math.max(0, delay);
    if (running) { next = Math.min(next, at); return; }
    if (scheduledAt <= at) return;
    clearTimeout(timer);
    scheduledAt = at;
    timer = setTimeout(() => { scheduledAt = Infinity; void drain(); }, Math.max(0, delay));
  }
  const wake = () => schedule(debounceMs);
  function current(batch: ReportBatch) {
    return !disposed && !deps.isQuitting() && !batch.cancelled && batches.get(batch.key) === batch;
  }
  function cancel(sessionId: string, ids?: string[]) {
    fences.set(sessionId, ++revision);
    for (const batch of batches.values()) {
      if (batch.sessionId !== sessionId || (ids && !batch.ids.some(id => ids.includes(id)))) continue;
      batch.cancelled = true;
      pendingAcks.delete(batch);
      batches.delete(batch.key);
    }
    recovery.cancel(sessionId, ids);
  }
  async function acknowledge(batch: ReportBatch) {
    const remaining = pendingAcks.get(batch) ?? new Set(batch.ids);
    pendingAcks.set(batch, remaining);
    while (current(batch) && batch.source === deps.getSidecar() && remaining.size) {
      const chunk = [...remaining].slice(0, 100);
      for (let n = 0; n < 4 && current(batch) && batch.source === deps.getSidecar(); n++) {
        try {
          const result = await batch.source.call<{ ok?: boolean; acknowledged?: unknown }>(
            "agent.ackSubagentDeliveries", { sessionId: batch.sessionId, ids: chunk.filter(id => remaining.has(id)) },
          );
          if (result?.ok !== false && Array.isArray(result?.acknowledged)) {
            for (const id of result.acknowledged) if (chunk.includes(id)) remaining.delete(id);
          }
        } catch (error) { deps.log("Subagent acknowledgement failed", error); }
        if (chunk.every(id => !remaining.has(id))) break;
        if (n < 3) await new Promise(resolve => setTimeout(resolve, 50 * 2 ** n));
      }
      if (chunk.some(id => remaining.has(id))) {
        schedule(backoff(batch.attempts++));
        return;
      }
    }
    if (!current(batch)) return;
    pendingAcks.delete(batch);
    batches.delete(batch.key);
    if (batch.rejected) deps.onSessionSettledWithoutStart?.(batch.sessionId);
    else if (batch.acceptedTurnId) deps.onAcknowledged?.(batch.sessionId);
  }
  async function finish(batch: ReportBatch) {
    if (!current(batch)) return;
    recovery.show(batch, batch.rejected ? "delivery_rejected" : undefined);
    await acknowledge(batch);
  }
  async function dispatch(batch: ReportBatch, host: DeliveryClient, sidecar: DeliveryClient) {
    if (!current(batch) || host !== deps.getHost() || sidecar !== deps.getSidecar()) return;
    const { sessionId, deliveries } = batch;
    try {
      await deps.start(sessionId, bindReportBatch(batch, host, sidecar));
    } catch (error) {
      if (!current(batch)) return;
      if (batch.acceptedTurnId) return finish(batch);
      const code = errorCode(error);
      if (typeof code === "string" && permanent.has(code)) {
        deps.log("Subagent continuation was permanently rejected", code);
        batch.rejected = code;
        return finish(batch);
      }
      const rpc = error as { code?: unknown; data?: { promptAccepted?: unknown } } | null;
      const notStarted = typeof rpc?.code === "number" && rpc.data?.promptAccepted === false;
      if (batch.dispatch && !notStarted && code !== "AGENT_BUSY") {
        // Await a matching native event; a missing RPC response proves neither
        // success nor rejection. Ignore future lease replays of these IDs.
        recovery.show(batch, "delivery_unconfirmed");
        deps.log("Subagent continuation acceptance unconfirmed", code);
        return;
      }
      batch.dispatch = undefined;
      const busy = code === "AGENT_BUSY";
      if (!busy) {
        deps.log("Subagent continuation could not start; requeueing", code);
        recovery.show(batch, "delivery_unconfirmed");
      }
      const delay = busy ? 1000 : backoff(batch.attempts++);
      batch.retryAt = Date.now() + delay;
      if (batch.source === deps.getSidecar()) {
        try {
          const result = await batch.source.call<{ ok?: boolean }>("agent.requeueSubagentDeliveries", { sessionId, deliveries });
          if (result?.ok === false) deps.log("Subagent requeue rejected; awaiting lease", code);
        } catch (cause) { deps.log("Subagent requeue failed; awaiting lease", cause); }
      }
      schedule(delay);
      return;
    }
    await finish(batch);
  }
  async function drain() {
    if (disposed || deps.isQuitting() || running) return;
    running = true;
    const sidecar = deps.getSidecar(), host = deps.getHost(), readRevision = revision;
    const valid = (sid: string) => !disposed && !deps.isQuitting() && deps.getSidecar() === sidecar &&
      deps.getHost() === host && (fences.get(sid) ?? 0) <= readRevision;
    try {
      if (!sidecar || !host) return;
      for (const batch of [...batches.values()]) {
        if (pendingAcks.has(batch)) await acknowledge(batch);
        else if (batch.acceptedTurnId) await finish(batch);
      }
      const { sessions } = await sidecar.call<{ sessions: { sessionId: string; ids: string[] }[] }>("agent.listPendingSubagentDeliveries", {});
      readFailures = 0;
      const existing = [...batches.values()];
      const reserved = new Set(existing.flatMap(b => b.ids.map(id => recovery.key(b.sessionId, id))));
      const pending = new Map(sessions.map(s => [s.sessionId, new Set(s.ids)]));
      // New work is independent of retry backoff, including in the same session.
      for (const { sessionId, ids } of sessions) {
        if (!valid(sessionId)) continue;
        const fresh = ids.filter(id => !reserved.has(recovery.key(sessionId, id)));
        if (!fresh.length) continue;
        const { deliveries } = await sidecar.call<{ deliveries: SubagentDeliveryItem[] }>("agent.claimSubagentDeliveries", { sessionId, ids: fresh });
        if (!valid(sessionId) || !deliveries.length) continue;
        const batch = newBatch(sessionId, sidecar, deliveries);
        batches.set(batch.key, batch);
        deps.onSettledNotify?.(sessionId, deliveries);
        await dispatch(batch, host, sidecar);
      }
      for (const batch of existing) {
        const { sessionId, ids } = batch;
        if (!valid(sessionId) || !current(batch) || batch.dispatch || pendingAcks.has(batch)) continue;
        const delay = batch.retryAt - Date.now();
        if (delay > 0) { schedule(delay); continue; }
        if (!batch.recovered) {
          if (batch.source !== sidecar || !ids.every(id => pending.get(sessionId)?.has(id))) continue;
          const { deliveries } = await sidecar.call<{ deliveries: SubagentDeliveryItem[] }>("agent.claimSubagentDeliveries", { sessionId, ids });
          const claimed = new Set(deliveries.map(item => item.delegationId));
          if (!ids.every(id => claimed.has(id))) continue; // wait for lease expiry
        }
        await dispatch(batch, host, sidecar);
      }
    } catch (error) {
      const code = errorCode(error);
      if (code !== "METHOD_NOT_FOUND" && code !== -32601) {
        deps.log("Subagent continuation check failed", error);
        schedule(backoff(readFailures++));
      }
    } finally {
      running = false;
      fences.clear();
      const at = next;
      next = Infinity;
      if (Number.isFinite(at)) schedule(at - Date.now());
    }
  }
  async function exited(source: DeliveryClient, confirmed: boolean) {
    if (disposed || deps.isQuitting()) return;
    const claimed = new Set<string>();
    for (const batch of batches.values()) {
      const lostDispatch = confirmed && batch.dispatch?.sidecar === source;
      if (batch.source !== source && !lostDispatch) continue;
      for (const id of batch.ids) claimed.add(recovery.key(batch.sessionId, id));
      if (batch.acceptedTurnId || pendingAcks.has(batch)) continue;
      if (lostDispatch) {
        // No further receipt can arrive. Retain the result, not the dead
        // dispatch or permission to replay a possibly accepted prompt.
        batch.cancelled = true;
        batch.dispatch = undefined;
        batches.delete(batch.key);
        recovery.show(batch, "delivery_unconfirmed");
        continue;
      }
      batch.recovered = true;
      recovery.show(batch, "delivery_unconfirmed");
    }
    await recovery.exited(source, confirmed, claimed, (sessionId, delivery) => {
      const batch = newBatch(sessionId, source, [delivery]);
      batch.recovered = true;
      batches.set(batch.key, batch);
      recovery.show(batch, "delivery_unconfirmed");
    });
    wake();
  }
  return {
    wake, cancel, exited, lifecycle: recovery.lifecycle, status: recovery.status, list: recovery.list,
    observe(sidecar: DeliveryClient, event: AgentEventEnvelope) {
      for (const batch of batches.values()) if (observePromptReceipt(batch, sidecar, event)) wake();
    },
    hasOutstandingWork: () => batches.size > 0 || recovery.hasOutstandingWork(),
    pending: (sessionId: string) => [...batches.values()].some(b => b.sessionId === sessionId && !b.dispatch && !b.rejected),
    dispose() {
      disposed = true;
      clearTimeout(timer);
      for (const batch of batches.values()) batch.cancelled = true;
      batches.clear(); pendingAcks.clear(); fences.clear(); recovery.dispose();
    },
  };
}

/** A failed query is not proof that background work has drained. */
export async function sessionHasPendingBackgroundWork(sessionId: string, getSidecar: CoordinatorDeps["getSidecar"], getHost: CoordinatorDeps["getHost"]) {
  const sidecar = getSidecar(), host = getHost();
  let uncertain = false;
  if (sidecar) {
    const info = await sidecar.call<{ subagents?: { status?: string }[]; pendingDeliveryCount?: number; hasActiveOrPending?: boolean }>(
      "agent.listSubagents", { sessionId },
    ).catch(() => { uncertain = true; return null; });
    if (info?.hasActiveOrPending || (info?.pendingDeliveryCount ?? 0) > 0 || info?.subagents?.some(item => item.status === "running")) return true;
  }
  if (host) {
    const [list, intents] = await Promise.allSettled([
      host.call<{ tasks?: { sessionId?: string; state?: string; kind?: string }[] }>("backgroundTasks.list"),
      host.call<{ tasks?: { sessionId?: string }[] }>("backgroundContinuations.list", {}),
    ]);
    if (list.status === "rejected" || intents.status === "rejected") return true;
    if (list.value?.tasks?.some(task => task.sessionId === sessionId && task.state === "running" && task.kind === "yielded") ||
        intents.value?.tasks?.some(task => task.sessionId === sessionId)) return true;
  }
  return uncertain;
}

function formatTemplate(template: string, params: Record<string, string | number>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_match, key: string) => String(params[key] ?? ""));
}

export function createAsyncContinuationServices(deps: CoordinatorDeps & {
  shouldNotifySession: (sessionId: string) => boolean;
  sendToast: (message: string) => void;
  getLocale: () => string;
  onSessionDrained: (sessionId: string) => void;
}) {
  const circuitBreaker = createContinuationCircuitBreaker();
  const catalog = () => catalogs[resolveLocale(deps.getLocale())].taskDock;
  const backgroundContinuations = createBackgroundContinuationCoordinator({
    ...deps, circuitBreaker,
    onSettledNotify: (sessionId, count) => {
      if (!deps.shouldNotifySession(sessionId)) return;
      const t = catalog();
      deps.sendToast(count === 1 ? t.toastBashFinishedOne : formatTemplate(t.toastBashFinishedMany, { count }));
    },
    onCircuitBreakerTripped(sessionId) {
      if (deps.shouldNotifySession(sessionId)) deps.sendToast(catalog().toastCircuitBreakerTripped);
    },
    onSessionSettledWithoutStart: deps.onSessionDrained,
  });
  const subagentContinuations = createSubagentContinuationCoordinator({
    ...deps,
    onSettledNotify: (sessionId, deliveries) => {
      if (!deps.shouldNotifySession(sessionId)) return;
      const t = catalog();
      deps.sendToast(deliveries.length === 1
        ? formatTemplate(t.toastSubagentFinishedOne, { name: deliveries[0].agentName })
        : formatTemplate(t.toastSubagentFinishedMany, { count: deliveries.length }));
    },
    onSessionSettledWithoutStart: deps.onSessionDrained,
    onAcknowledged: deps.onSessionDrained,
  });
  return {
    circuitBreaker, backgroundContinuations, subagentContinuations,
    hasPendingBackgroundWork: async (sessionId: string) => subagentContinuations.pending(sessionId) ||
      sessionHasPendingBackgroundWork(sessionId, deps.getSidecar, deps.getHost),
    dispose() { backgroundContinuations.dispose(); subagentContinuations.dispose(); },
  };
}
