/**
 * Process-level Subagent Scheduler owned by the agent sidecar.
 *
 * Decouples subagent execution lifetime from any individual main-agent turn
 * or `DesktopAgentRuntime` instance:
 * - Running subagents survive main turn completion, main turn abort (`scope: "turn"`),
 *   and `DesktopAgentRuntime` rebuilds (e.g. model / thinking / mode changes).
 * - Settled subagents (completed, failed, or single-item user stopped) queue
 *   a one-shot delivery item and notify Electron Main so the main AI resumes
 *   automatically once the session is idle (or merges concurrent completions).
 * - Explicit `Stop All` (`suppressDelivery: true`) or `disposeSession` aborts
 *   running subagents and suppresses any pending automatic delivery.
 */
import type { SubagentDeliveryItem, SubagentLiveSummary } from "@pi-desktop/shared";

const SUBAGENT_STOP_SETTLE_MS = 2_000;
const SUBAGENT_DELIVERY_LEASE_MS = 30_000;
const SUBAGENT_DISPOSE_RETRY_LIMIT = 5;

export interface ScheduledDelegationResult {
  status: "completed" | "failed" | "aborted" | "timed_out";
  report: string;
  error?: { code?: string; message: string; resumeId?: string };
}

/** Minimal structural shape shared with `runtime.ts`'s `DelegationRecord`. */
export interface ScheduledDelegation {
  delegationId: string;
  parentToolCallId?: string;
  taskTurnId?: string;
  agentName: string;
  modelId: string;
  thinkingLevel: string;
  status: "running" | "completed" | "failed" | "stopped" | "aborted" | "timed_out";
  startedAt: number;
  completedAt?: number;
  result?: ScheduledDelegationResult;
  completion: Promise<void>;
  abort: () => void;
  stopRequested: boolean;
  /** Set by `Stop All` / `disposeSession` / transcript truncate to silence auto-delivery. */
  suppressDelivery?: boolean;
  turns: number;
  toolCalls: number;
  lastToolName?: string;
  lastPhase?: string;
  reportDelivered: boolean;
}

export type SubagentSchedulerHooks = {
  onStatusChanged?: (sessionId: string, subagents: SubagentLiveSummary[]) => void;
  onDeliveriesReady?: (sessionId: string) => void;
};

type InFlightDelivery = {
  item: SubagentDeliveryItem;
  claimedAt: number;
};

type SessionBucket<T extends ScheduledDelegation> = {
  delegations: Map<string, T>;
  pendingDeliveries: Map<string, SubagentDeliveryItem>;
  inFlight: Map<string, InFlightDelivery>;
  suppressedIds: Set<string>;
  disposing?: boolean;
  disposeAttempts?: number;
  disposeTimer?: ReturnType<typeof setTimeout>;
  leaseTimer?: ReturnType<typeof setTimeout>;
};

export type SubagentSchedulerOptions = {
  /** How long a claimed delivery may stay unacknowledged before it is requeued. */
  deliveryLeaseMs?: number;
  now?: () => number;
};

export class SubagentScheduler<T extends ScheduledDelegation = ScheduledDelegation> {
  private readonly sessions = new Map<string, SessionBucket<T>>();
  private readonly disposedSessions = new Set<string>();
  private readonly hooks: SubagentSchedulerHooks;
  private readonly deliveryLeaseMs: number;
  private readonly now: () => number;

  constructor(hooks: SubagentSchedulerHooks = {}, options: SubagentSchedulerOptions = {}) {
    this.hooks = hooks;
    this.deliveryLeaseMs = options.deliveryLeaseMs ?? SUBAGENT_DELIVERY_LEASE_MS;
    this.now = options.now ?? Date.now;
  }

  private bucket(sessionId: string): SessionBucket<T> {
    let entry = this.sessions.get(sessionId);
    if (!entry) {
      this.disposedSessions.delete(sessionId);
      entry = {
        delegations: new Map<string, T>(),
        pendingDeliveries: new Map<string, SubagentDeliveryItem>(),
        inFlight: new Map<string, InFlightDelivery>(),
        suppressedIds: new Set<string>(),
      };
      this.sessions.set(sessionId, entry);
    }
    return entry;
  }

  /** Shared per-session delegation map preserved across `DesktopAgentRuntime` rebuilds. */
  sessionDelegations(sessionId: string): Map<string, T> {
    return this.bucket(sessionId).delegations;
  }

  activeCount(sessionId: string): number {
    const entry = this.sessions.get(sessionId);
    if (!entry) return 0;
    let count = 0;
    for (const record of entry.delegations.values()) {
      if (record.status === "running") count += 1;
    }
    return count;
  }

  hasActiveOrPending(sessionId: string): boolean {
    const entry = this.sessions.get(sessionId);
    if (!entry) return false;
    this.sweepExpiredLeases(sessionId, entry);
    if (entry.pendingDeliveries.size > 0 || entry.inFlight.size > 0) return true;
    for (const record of entry.delegations.values()) {
      if (record.status === "running") return true;
    }
    return false;
  }

  listSummaries(sessionId: string): SubagentLiveSummary[] {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.disposing) return [];
    const summaries: SubagentLiveSummary[] = [];
    for (const record of entry.delegations.values()) {
      summaries.push({
        delegationId: record.delegationId,
        sessionId,
        agentName: record.agentName,
        status: record.status,
        modelId: record.modelId,
        thinkingLevel: record.thinkingLevel,
        turns: record.turns,
        toolCalls: record.toolCalls,
        ...(record.lastPhase ? { phase: record.lastPhase } : {}),
        ...(record.lastToolName ? { activeTool: record.lastToolName } : {}),
        startedAt: record.startedAt,
        ...(record.completedAt !== undefined ? { completedAt: record.completedAt } : {}),
        ...(record.parentToolCallId ? { parentToolCallId: record.parentToolCallId } : {}),
        ...(record.taskTurnId ? { taskTurnId: record.taskTurnId } : {}),
        ...(record.stopRequested ? { stopRequested: true } : {}),
        ...(record.result?.error?.message ? { error: record.result.error.message } : {}),
      });
    }
    summaries.sort((a, b) => b.startedAt - a.startedAt);
    return summaries;
  }

  notifyStatusChanged(sessionId: string): void {
    this.hooks.onStatusChanged?.(sessionId, this.listSummaries(sessionId));
  }

  /**
   * Record that a subagent reached its terminal state. Unless delivery was
   * explicitly suppressed (e.g. `Stop All`, session deletion, or transcript
   * truncation), queues a delivery payload and wakes the continuation coordinator.
   */
  recordSettled(sessionId: string, record: T): void {
    const existing = this.sessions.get(sessionId);
    if (!existing && this.disposedSessions.has(sessionId)) return;
    const entry = existing ?? this.bucket(sessionId);
    if (entry.disposing) {
      entry.delegations.delete(record.delegationId);
      entry.suppressedIds.delete(record.delegationId);
      this.finalizeDisposedSession(sessionId, entry);
      return;
    }
    const wasSuppressed = entry.suppressedIds.delete(record.delegationId);
    const suppressed =
      record.suppressDelivery === true ||
      wasSuppressed ||
      record.reportDelivered;

    if (!suppressed && record.status !== "running") {
      const completedAt = record.completedAt ?? Date.now();
      const defaultReport =
        record.status === "stopped"
          ? `Subagent ${record.agentName} (${record.delegationId}) was stopped by the user before completion.`
          : `(${record.status} without a report)`;
      const report = record.result?.report?.trim()
        ? record.status === "stopped"
          ? `Subagent ${record.agentName} (${record.delegationId}) was stopped by the user.\n\nPartial output:\n${record.result.report}`
          : record.result.report
        : defaultReport;

      entry.pendingDeliveries.set(record.delegationId, {
        delegationId: record.delegationId,
        agentName: record.agentName,
        status: record.status,
        report,
        turns: record.turns,
        toolCalls: record.toolCalls,
        durationMs: Math.max(0, completedAt - record.startedAt),
        modelId: record.modelId,
        ...(record.parentToolCallId ? { parentToolCallId: record.parentToolCallId } : {}),
        ...(record.taskTurnId ? { originTurnId: record.taskTurnId } : {}),
        ...(record.result?.error ? { error: record.result.error } : {}),
      });
      this.hooks.onDeliveriesReady?.(sessionId);
    }

    this.notifyStatusChanged(sessionId);
  }

  /** Counts pending deliveries and claimed-but-unacknowledged deliveries. */
  outstandingDeliveryCount(sessionId: string): number {
    const entry = this.sessions.get(sessionId);
    if (!entry) return 0;
    this.sweepExpiredLeases(sessionId, entry);
    return entry.pendingDeliveries.size + entry.inFlight.size;
  }

  listPendingDeliveries(sessionId?: string): Array<{ sessionId: string; ids: string[] }> {
    const out: Array<{ sessionId: string; ids: string[] }> = [];
    for (const [sid, entry] of [...this.sessions]) {
      if (sessionId && sid !== sessionId) continue;
      this.sweepExpiredLeases(sid, entry);
      if (entry.pendingDeliveries.size > 0) {
        out.push({ sessionId: sid, ids: [...entry.pendingDeliveries.keys()] });
      }
    }
    return out;
  }

  /** Atomically claim pending deliveries for `sessionId` (one-shot until acknowledged). */
  claimDeliveries(sessionId: string, ids?: readonly string[]): SubagentDeliveryItem[] {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.disposing) return [];
    this.sweepExpiredLeases(sessionId, entry);
    if (entry.pendingDeliveries.size === 0) return [];
    const targetIds = ids && ids.length > 0 ? ids : [...entry.pendingDeliveries.keys()];
    const claimed: SubagentDeliveryItem[] = [];
    const claimedAt = this.now();
    for (const id of targetIds) {
      const item = entry.pendingDeliveries.get(id);
      if (!item) continue;
      entry.pendingDeliveries.delete(id);
      entry.inFlight.set(id, { item, claimedAt });
      const record = entry.delegations.get(id);
      if (record) record.reportDelivered = true;
      claimed.push(item);
    }
    this.scheduleLeaseTimer(sessionId, entry);
    return claimed;
  }

  /** Re-enqueue unclaimed items when Main could not dispatch (e.g. `AGENT_BUSY`). */
  requeueDeliveries(sessionId: string, items: readonly SubagentDeliveryItem[]): void {
    if (items.length === 0) return;
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    const existing = [...entry.pendingDeliveries.entries()];
    const merged = new Map<string, SubagentDeliveryItem>();
    for (const item of items) {
      entry.inFlight.delete(item.delegationId);
      if (entry.suppressedIds.delete(item.delegationId)) continue;
      const record = entry.delegations.get(item.delegationId);
      if (record?.suppressDelivery || entry.disposing) continue;
      merged.set(item.delegationId, item);
      if (record) record.reportDelivered = false;
    }
    for (const [id, item] of existing) {
      if (!merged.has(id)) merged.set(id, item);
    }
    entry.pendingDeliveries = merged;
    this.scheduleLeaseTimer(sessionId, entry);
    if (entry.pendingDeliveries.size > 0 && !entry.disposing) {
      this.hooks.onDeliveriesReady?.(sessionId);
    }
  }

  /**
   * Confirm that claimed deliveries were handed off to a continuation turn or
   * permanently discarded. Unacknowledged claims are requeued after the lease.
   */
  ackDeliveries(sessionId: string, ids?: readonly string[]): string[] {
    const entry = this.sessions.get(sessionId);
    if (!entry) return [];
    const targets = ids && ids.length > 0 ? ids : [...entry.inFlight.keys()];
    const acknowledged: string[] = [];
    for (const id of targets) {
      entry.suppressedIds.delete(id);
      if (!entry.inFlight.delete(id)) continue;
      acknowledged.push(id);
    }
    this.scheduleLeaseTimer(sessionId, entry);
    if (entry.disposing) this.finalizeDisposedSession(sessionId, entry);
    return acknowledged;
  }

  suppressPendingDeliveries(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    for (const id of entry.inFlight.keys()) {
      entry.suppressedIds.add(id);
    }
    entry.inFlight.clear();
    entry.pendingDeliveries.clear();
    this.scheduleLeaseTimer(sessionId, entry);
  }

  private scheduleLeaseTimer(sessionId: string, entry: SessionBucket<T>): void {
    if (entry.leaseTimer) {
      clearTimeout(entry.leaseTimer);
      entry.leaseTimer = undefined;
    }
    if (entry.inFlight.size === 0 || entry.disposing) return;
    let nextExpiry = Number.POSITIVE_INFINITY;
    for (const lease of entry.inFlight.values()) {
      nextExpiry = Math.min(nextExpiry, lease.claimedAt + this.deliveryLeaseMs);
    }
    const delay = Math.max(0, nextExpiry - this.now());
    entry.leaseTimer = setTimeout(() => {
      entry.leaseTimer = undefined;
      this.sweepExpiredLeases(sessionId, entry);
    }, delay);
    entry.leaseTimer.unref?.();
  }

  private sweepExpiredLeases(sessionId: string, entry: SessionBucket<T>): void {
    if (entry.inFlight.size === 0) return;
    const now = this.now();
    let requeued = false;
    for (const [id, lease] of [...entry.inFlight]) {
      if (now - lease.claimedAt < this.deliveryLeaseMs) continue;
      entry.inFlight.delete(id);
      if (entry.suppressedIds.delete(id)) continue;
      const record = entry.delegations.get(id);
      if (record?.suppressDelivery) continue;
      if (!entry.pendingDeliveries.has(id)) {
        entry.pendingDeliveries.set(id, lease.item);
        if (record) record.reportDelivered = false;
        requeued = true;
      }
    }
    this.scheduleLeaseTimer(sessionId, entry);
    if (requeued && !entry.disposing) this.hooks.onDeliveriesReady?.(sessionId);
  }

  private finalizeDisposedSession(sessionId: string, entry: SessionBucket<T>): boolean {
    if (!entry.disposing) return false;
    if ([...entry.delegations.values()].some((record) => record.status === "running")) {
      return false;
    }
    if (entry.pendingDeliveries.size > 0 || entry.inFlight.size > 0) return false;
    if (entry.leaseTimer) clearTimeout(entry.leaseTimer);
    if (entry.disposeTimer) clearTimeout(entry.disposeTimer);
    entry.leaseTimer = undefined;
    entry.disposeTimer = undefined;
    entry.delegations.clear();
    entry.pendingDeliveries.clear();
    entry.inFlight.clear();
    entry.suppressedIds.clear();
    this.sessions.delete(sessionId);
    this.disposedSessions.add(sessionId);
    return true;
  }

  private scheduleDisposeRetry(sessionId: string, entry: SessionBucket<T>): void {
    if (entry.disposeTimer || (entry.disposeAttempts ?? 0) >= SUBAGENT_DISPOSE_RETRY_LIMIT) return;
    entry.disposeTimer = setTimeout(() => {
      entry.disposeTimer = undefined;
      const current = this.sessions.get(sessionId);
      if (!current?.disposing) return;
      current.disposeAttempts = (current.disposeAttempts ?? 0) + 1;
      void this.stop(sessionId, undefined, { suppressDelivery: true }).then(() => {
        const latest = this.sessions.get(sessionId);
        if (!latest?.disposing) return;
        if (this.finalizeDisposedSession(sessionId, latest)) return;
        this.scheduleDisposeRetry(sessionId, latest);
      });
    }, SUBAGENT_STOP_SETTLE_MS);
    entry.disposeTimer.unref?.();
  }

  /**
   * Stop running subagents for `sessionId`.
   * - Single-item stop (`suppressDelivery: false`, default): stops target(s) and
   *   allows automatic `"stopped"` delivery back to the main AI.
   * - Stop All (`suppressDelivery: true`): stops target(s), suppresses their
   *   automatic delivery, and clears any already-pending deliveries for the session.
   */
  async stop(
    sessionId: string,
    delegationIds?: readonly string[],
    options: { suppressDelivery?: boolean } = {},
  ): Promise<{
    stopped: string[];
    stopPending: Array<{ delegationId: string; status: string }>;
    notFound: string[];
  }> {
    const entry = this.sessions.get(sessionId);
    const suppress = options.suppressDelivery === true;
    if (!entry) {
      return { stopped: [], stopPending: [], notFound: delegationIds ? [...delegationIds] : [] };
    }
    if (suppress && (!delegationIds || delegationIds.length === 0)) {
      this.suppressPendingDeliveries(sessionId);
    }

    const targets: T[] = [];
    const notFound: string[] = [];
    if (delegationIds && delegationIds.length > 0) {
      for (const id of delegationIds) {
        const record = entry.delegations.get(id);
        if (!record) {
          notFound.push(id);
        } else {
          targets.push(record);
        }
      }
    } else {
      for (const record of entry.delegations.values()) {
        if (record.status === "running") targets.push(record);
      }
    }

    const active: T[] = [];
    for (const record of targets) {
      if (suppress) {
        record.suppressDelivery = true;
        entry.suppressedIds.add(record.delegationId);
        entry.pendingDeliveries.delete(record.delegationId);
        entry.inFlight.delete(record.delegationId);
      }
      if (record.status === "running") {
        record.stopRequested = true;
        record.abort();
        active.push(record);
      }
    }
    this.scheduleLeaseTimer(sessionId, entry);

    if (active.length > 0) {
      await Promise.race([
        Promise.allSettled(active.map((record) => record.completion)),
        new Promise<void>((resolve) => setTimeout(resolve, SUBAGENT_STOP_SETTLE_MS)),
      ]);
    }

    const stopped: string[] = [];
    const stopPending: Array<{ delegationId: string; status: string }> = [];
    for (const record of active) {
      if (record.status === "running") {
        stopPending.push({ delegationId: record.delegationId, status: record.status });
      } else {
        stopped.push(record.delegationId);
      }
    }

    this.notifyStatusChanged(sessionId);
    return { stopped, stopPending, notFound };
  }

  /** Permanently tear down all subagents for a deleted or closed session. */
  async disposeSession(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    entry.disposing = true;
    await this.stop(sessionId, undefined, { suppressDelivery: true });
    if (this.finalizeDisposedSession(sessionId, entry)) return;
    // Cooperative abort did not settle every delegate yet. Keep a disposing
    // tombstone that still tracks and retries the stop, and finalizes when the
    // last running record settles; late settlements must not resurrect a bucket.
    this.scheduleDisposeRetry(sessionId, entry);
  }
}
