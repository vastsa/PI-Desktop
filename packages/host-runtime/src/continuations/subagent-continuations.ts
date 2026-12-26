import type { AgentEventEnvelope, SubagentDeliveryItem, SubagentLiveSummary } from "@pi-desktop/shared";
import type { TrustedBackgroundContinuation } from "@pi-desktop/agent-host";
import { createBackgroundContinuationCoordinator, createContinuationCircuitBreaker } from "./background-continuations.js";
import { bindReportBatch, newBatch, observePromptReceipt, type DeliveryClient, type ReportBatch } from "./subagent-handoff.js";
import { createSubagentRecovery } from "./subagent-recovery.js";

type CoordinatorDeps = {
  getSidecar: () => DeliveryClient | null;
  getHost: () => DeliveryClient | null;
  start: (sessionId: string, origin: TrustedBackgroundContinuation) => Promise<unknown>;
  isQuitting: () => boolean;
  log: (message: string, error: unknown) => void;
  onDeliveryFailed?: (sessionId: string, sourceTurnId?: string) => void;
  onChanged?: (sessionId: string, rows: SubagentLiveSummary[]) => void;
  acquireSessionOperation?: (sessionId: string) => Promise<() => void>;
  onRecoveredTask?: (sessionId: string, message: import("@pi-desktop/shared").UiMessage) => void;
};
const permanent = new Set(["NOT_FOUND", "SESSION_NOT_FOUND", "PERMISSION_DENIED", "FORBIDDEN", "INVALID_ARGUMENT", "INVALID_PARAMS",
  "MODE_CONTINUATION_SKIPPED", "MODEL_NOT_CONFIGURED", "PROVIDER_NOT_CONFIGURED", "MODEL_NOT_FOUND", "PROVIDER_NOT_FOUND"]);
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
        schedule(backoff(batch.receiptRetries++));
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
    if (batch.rejected) deps.onDeliveryFailed?.(batch.sessionId, batch.deliveries[0]?.originTurnId);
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
        schedule(backoff(batch.receiptRetries++));
        return;
      }
      batch.dispatch = undefined;
      const busy = code === "AGENT_BUSY";
      if (!busy && batch.deliveryRetries >= 5) {
        batch.rejected = typeof code === "string" ? code : "DELIVERY_RETRY_EXHAUSTED";
        deps.log("Subagent continuation retries exhausted", batch.rejected);
        return finish(batch);
      }
      if (!busy) {
        deps.log("Subagent continuation could not start; requeueing", code);
        recovery.show(batch, "delivery_unconfirmed");
      }
      const delay = busy ? 1000 : backoff(batch.deliveryRetries++);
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
  async function checkDispatch(batch: ReportBatch, sidecar: DeliveryClient) {
    const dispatch = batch.dispatch;
    if (!dispatch || dispatch.sidecar !== sidecar) return;
    const result = await sidecar.call<{ status?: { isRunning?: boolean } }>("agent.getStatus", { sessionId: batch.sessionId });
    if (!current(batch) || dispatch !== batch.dispatch || sidecar !== deps.getSidecar()) return;
    if (batch.acceptedTurnId) return finish(batch);
    if (result.status?.isRunning !== false) return schedule(backoff(batch.receiptRetries++));
    batch.rejected = "DELIVERY_UNCONFIRMED";
    deps.onDeliveryFailed?.(batch.sessionId, batch.deliveries[0]?.originTurnId);
    batch.dispatch = undefined;
    recovery.show(batch, "delivery_unconfirmed");
    await acknowledge(batch);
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
        else if (batch.dispatch) await checkDispatch(batch, sidecar).catch(error => {
          deps.log("Subagent receipt status unavailable", error);
          schedule(backoff(batch.receiptRetries++));
        });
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
        const groups = new Map<string | undefined, SubagentDeliveryItem[]>();
        for (const item of deliveries) {
          const group = groups.get(item.originTurnId) ?? [];
          group.push(item);
          groups.set(item.originTurnId, group);
        }
        for (const group of groups.values()) {
          if (!valid(sessionId)) break;
          const batch = newBatch(sessionId, sidecar, group);
          batches.set(batch.key, batch);
          deps.onSettledNotify?.(sessionId, group);
          await dispatch(batch, host, sidecar);
        }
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
    pending(sessionId: string, sources?: Set<string>) {
      let pending = recovery.recovering(sessionId);
      for (const batch of batches.values()) {
        if (batch.sessionId !== sessionId || batch.acceptedTurnId || batch.rejected) continue;
        pending = true;
        for (const item of batch.deliveries) if (item.originTurnId) sources?.add(item.originTurnId);
      }
      return pending;
    },
    received: (sessionId: string) => [...batches.values()].flatMap(batch =>
      batch.sessionId === sessionId && (batch.acceptedTurnId || batch.rejected) ? batch.ids : []),
    dispose() {
      disposed = true;
      clearTimeout(timer);
      for (const batch of batches.values()) batch.cancelled = true;
      batches.clear(); pendingAcks.clear(); fences.clear(); recovery.dispose();
    },
  };
}

/** A failed query is not proof that background work has drained. */
export async function sessionHasPendingBackgroundWork(sessionId: string, getSidecar: CoordinatorDeps["getSidecar"], getHost: CoordinatorDeps["getHost"], acceptedDeliveryIds: string[] = [], sources?: Set<string>) {
  const sidecar = getSidecar(), host = getHost();
  let pending = false;
  if (sidecar) {
    const info = await sidecar.call<{ subagents?: { status?: string }[]; pendingDeliveryCount?: number; pendingTurnIds?: string[]; hasActiveOrPending?: boolean }>(
      "agent.listSubagents", { sessionId, ...(acceptedDeliveryIds.length ? { acceptedDeliveryIds } : {}) },
    ).catch(() => { pending = true; return null; });
    for (const turnId of info?.pendingTurnIds ?? []) sources?.add(turnId);
    if (info?.hasActiveOrPending || (!acceptedDeliveryIds.length && (info?.pendingDeliveryCount ?? 0) > 0) ||
        info?.subagents?.some(item => item.status === "running")) pending = true;
  }
  if (host) {
    const [list, intents] = await Promise.allSettled([
      host.call<{ tasks?: { sessionId?: string; state?: string; kind?: string }[] }>("backgroundTasks.list"),
      host.call<{ tasks?: { sessionId?: string }[]; pending?: { sessionId: string; sourceTurnId?: string }[] }>("backgroundContinuations.list", {}),
    ]);
    if (list.status === "rejected" || intents.status === "rejected") return true;
    for (const task of intents.value?.pending ?? []) {
      if (task.sessionId === sessionId && task.sourceTurnId) sources?.add(task.sourceTurnId);
    }
    if (intents.value?.pending?.some(task => task.sessionId === sessionId) ||
        (!intents.value?.pending && list.value?.tasks?.some(task => task.sessionId === sessionId && task.state === "running" && task.kind === "yielded")) ||
        intents.value?.tasks?.some(task => task.sessionId === sessionId)) return true;
  }
  return pending;
}

export function createAsyncContinuationServices(deps: CoordinatorDeps & {
  onCircuitBreakerTripped: (sessionId: string) => void;
  onSessionDrained: (sessionId: string) => void;
}) {
  const circuitBreaker = createContinuationCircuitBreaker();
  const backgroundContinuations = createBackgroundContinuationCoordinator({
    ...deps, circuitBreaker,
    onSessionSettledWithoutStart: deps.onSessionDrained,
  });
  const subagentContinuations = createSubagentContinuationCoordinator({
    ...deps,
    onSessionSettledWithoutStart: deps.onSessionDrained,
    onAcknowledged: deps.onSessionDrained,
  });
  return {
    circuitBreaker, backgroundContinuations, subagentContinuations,
    /** Strict snapshot for hosts that expose per-request completion. A partial
     * read cannot establish that a particular request has drained. */
    async pendingSources(sessionId: string) {
      const sidecar = deps.getSidecar(), host = deps.getHost();
      if (!sidecar || !host) throw new Error("Runtime unavailable");
      const acceptedDeliveryIds = subagentContinuations.received(sessionId);
      const [jobs, reports] = await Promise.all([
        host.call<{ pending: { sessionId: string; sourceTurnId: string }[] }>("backgroundContinuations.list", {}),
        sidecar.call<{ pendingTurnIds: string[]; hasActiveOrPending: boolean }>(
          "agent.listSubagents", { sessionId, acceptedDeliveryIds }),
      ]);
      const bash = new Set(jobs.pending.filter(task => task.sessionId === sessionId).map(task => task.sourceTurnId));
      const delegates = new Set(reports.pendingTurnIds);
      const pending = subagentContinuations.pending(sessionId, delegates);
      if (sidecar !== deps.getSidecar() || host !== deps.getHost() ||
          typeof reports.hasActiveOrPending !== "boolean" ||
          ((pending || reports.hasActiveOrPending) && !delegates.size) ||
          [...bash, ...delegates].some(id => !id)) throw new Error("Incomplete background work snapshot");
      return { bash, delegates };
    },
    async hasPendingBackgroundWork(sessionId: string, sources?: Set<string>) {
      const sidecar = deps.getSidecar(), host = deps.getHost();
      const pending = await sessionHasPendingBackgroundWork(sessionId, deps.getSidecar, deps.getHost, subagentContinuations.received(sessionId), sources);
      return subagentContinuations.pending(sessionId, sources) || pending || sidecar !== deps.getSidecar() || host !== deps.getHost();
    },
    dispose() { backgroundContinuations.dispose(); subagentContinuations.dispose(); },
  };
}
