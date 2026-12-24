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
import { delegationReport, safeDelegationFailure } from "./delegation-report.js";
import { DelegationChainRegistry } from "./delegation-chain.js";
import { DelegationRetryGate } from "./delegation-retry.js";

const SUBAGENT_STOP_SETTLE_MS = 2_000;
const SUBAGENT_DELIVERY_LEASE_MS = 30_000;
const SUBAGENT_DISPOSE_RETRY_LIMIT = 5;

export interface ScheduledDelegationResult {
  status: "completed" | "failed" | "aborted" | "timed_out";
  report: string;
  reportKind?: SubagentDeliveryItem["reportKind"];
  error?: SubagentDeliveryItem["error"];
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
  onLifecycle?: (event: {
    sessionId: string;
    phase: "started" | "settled";
    summary: SubagentLiveSummary;
    delivery?: SubagentDeliveryItem;
  }) => void;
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
  chains: DelegationChainRegistry;
  retries: DelegationRetryGate;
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
  private readonly tombstones = new Map<string, Set<SessionBucket<T>>>();
  private readonly hooks: SubagentSchedulerHooks;
  private readonly deliveryLeaseMs: number;
  private readonly now: () => number;
  private readonly started = new WeakSet<T>();
  private readonly settled = new WeakSet<T>();

  constructor(hooks: SubagentSchedulerHooks = {}, options: SubagentSchedulerOptions = {}) {
    this.hooks = hooks;
    this.deliveryLeaseMs = options.deliveryLeaseMs ?? SUBAGENT_DELIVERY_LEASE_MS;
    this.now = options.now ?? Date.now;
  }

  private bucket(sessionId: string): SessionBucket<T> {
    this.detachDisposingBucket(sessionId);
    let entry = this.sessions.get(sessionId);
    if (!entry) {
      entry = {
        delegations: new Map<string, T>(),
        pendingDeliveries: new Map<string, SubagentDeliveryItem>(),
        inFlight: new Map<string, InFlightDelivery>(),
        chains: new DelegationChainRegistry(),
        retries: new DelegationRetryGate(),
      };
      this.sessions.set(sessionId, entry);
    }
    return entry;
  }

  private detachDisposingBucket(sessionId: string): void {
    const existing = this.sessions.get(sessionId);
    if (!existing?.disposing) return;
    const tombstones = this.tombstones.get(sessionId) ?? new Set<SessionBucket<T>>();
    tombstones.add(existing);
    this.tombstones.set(sessionId, tombstones);
    this.sessions.delete(sessionId);
  }

  private sessionBuckets(sessionId: string): SessionBucket<T>[] {
    const buckets: SessionBucket<T>[] = [];
    const current = this.sessions.get(sessionId);
    if (current) buckets.push(current);
    for (const tombstone of this.tombstones.get(sessionId) ?? []) buckets.push(tombstone);
    return buckets;
  }

  private findTombstone(sessionId: string, record: T): SessionBucket<T> | undefined {
    for (const entry of this.tombstones.get(sessionId) ?? []) {
      if (entry.delegations.get(record.delegationId) === record) return entry;
    }
    return undefined;
  }

  /** Shared per-session delegation map preserved across `DesktopAgentRuntime` rebuilds. */
  sessionDelegations(sessionId: string): Map<string, T> {
    return this.bucket(sessionId).delegations;
  }

  /** The runtime that started a worker can settle it after a config rebuild. */
  sessionResumes(sessionId: string): Pick<SessionBucket<T>, "chains" | "retries"> {
    const { chains, retries } = this.bucket(sessionId);
    return { chains, retries };
  }

  activeCount(sessionId: string): number {
    let count = 0;
    for (const entry of this.sessionBuckets(sessionId)) {
      for (const record of entry.delegations.values()) {
        if (record.status === "running") count += 1;
      }
    }
    return count;
  }

  private bucketHasActiveOrPending(entry: SessionBucket<T>): boolean {
    if (entry.pendingDeliveries.size > 0 || entry.inFlight.size > 0) return true;
    for (const record of entry.delegations.values()) {
      if (record.status === "running") return true;
    }
    return false;
  }

  hasActiveOrPending(sessionId: string, received?: ReadonlySet<string>, sources?: Set<string>): boolean {
    let pending = false;
    const include = (turnId?: string) => {
      pending = true;
      if (turnId) sources?.add(turnId);
    };
    for (const entry of this.sessionBuckets(sessionId)) {
      this.sweepExpiredLeases(sessionId, entry);
      for (const [id, item] of entry.pendingDeliveries) if (!received?.has(id)) include(item.originTurnId);
      for (const [id, lease] of entry.inFlight) if (!received?.has(id)) include(lease.item.originTurnId);
      for (const record of entry.delegations.values()) {
        if (record.status === "running") include(record.taskTurnId);
      }
    }
    return pending;
  }

  /** Read-only process-wide activity, including work in detached runtimes.
   * Expired claims are still outstanding, so a Quit probe need not sweep leases. */
  hasAnyActiveOrPending(): boolean {
    for (const sessionId of new Set([...this.sessions.keys(), ...this.tombstones.keys()])) {
      if (this.sessionBuckets(sessionId).some(entry => this.bucketHasActiveOrPending(entry))) return true;
    }
    return false;
  }

  listSummaries(sessionId: string): SubagentLiveSummary[] {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.disposing) return [];
    return Array.from(entry.delegations.values(), record => this.summary(sessionId, record))
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  private summary(sessionId: string, record: T): SubagentLiveSummary {
    const error = record.status === "failed" || record.status === "timed_out"
      ? safeDelegationFailure(record.result?.error ?? (record.status === "timed_out" ? { code: "SUBAGENT_TIMEOUT" } : undefined))
      : undefined;
    return {
      delegationId: record.delegationId, sessionId,
      agentName: record.agentName, status: record.status,
      modelId: record.modelId, thinkingLevel: record.thinkingLevel,
      turns: record.turns, toolCalls: record.toolCalls, startedAt: record.startedAt,
      ...(record.lastPhase ? { phase: record.lastPhase } : {}),
      ...(record.lastToolName ? { activeTool: record.lastToolName } : {}),
      ...(record.completedAt !== undefined ? { completedAt: record.completedAt } : {}),
      ...(record.parentToolCallId ? { parentToolCallId: record.parentToolCallId } : {}),
      ...(record.taskTurnId ? { taskTurnId: record.taskTurnId } : {}),
      ...(record.stopRequested || (record.status === "running" && record.suppressDelivery) ? { stopRequested: true } : {}),
      ...(error ? { error: error.message, errorCode: error.code } : {}),
    };
  }

  recordStarted(sessionId: string, record: T): void {
    if (record.status !== "running" || this.started.has(record) || this.settled.has(record) ||
        this.sessions.get(sessionId)?.delegations.get(record.delegationId) !== record) return;
    this.started.add(record);
    this.hooks.onLifecycle?.({ sessionId, phase: "started", summary: this.summary(sessionId, record) });
    this.notifyStatusChanged(sessionId);
  }

  private notifySettlement(sessionId: string, record: T, delivery?: SubagentDeliveryItem): void {
    if (this.started.has(record)) {
      this.hooks.onLifecycle?.({
        sessionId, phase: "settled", summary: this.summary(sessionId, record), ...(delivery ? { delivery } : {}),
      });
    }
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
    if (record.status === "running" || this.settled.has(record)) return;
    const tombstone = this.findTombstone(sessionId, record);
    if (tombstone) {
      this.settled.add(record);
      this.notifySettlement(sessionId, record);
      tombstone.delegations.delete(record.delegationId);
      this.finalizeTombstone(sessionId, tombstone);
      return;
    }
    const entry = this.sessions.get(sessionId);
    if (entry?.delegations.get(record.delegationId) !== record) return;
    this.settled.add(record);
    if (entry.disposing) {
      this.notifySettlement(sessionId, record);
      entry.delegations.delete(record.delegationId);
      this.finalizeDisposedSession(sessionId, entry);
      return;
    }
    const suppressed =
      record.suppressDelivery === true ||
      record.reportDelivered;

    let delivery: SubagentDeliveryItem | undefined;
    if (!suppressed) {
      const completedAt = record.completedAt ?? this.now();
      const result = record.result;
      const payload = delegationReport(record.status === "stopped" ? "aborted" : record.status,
        result?.reportKind === "diagnostic" ? "" : result?.report ?? "", result?.error);
      if (result?.reportKind === "diagnostic" && result.report) payload.report = result.report;
      if (record.status === "stopped" && !result?.report) payload.report = "The subagent was stopped by the user before completion.";
      delivery = {
        delegationId: record.delegationId,
        agentName: record.agentName,
        status: record.status,
        ...payload,
        turns: record.turns,
        toolCalls: record.toolCalls,
        durationMs: Math.max(0, completedAt - record.startedAt),
        modelId: record.modelId,
        ...(record.parentToolCallId ? { parentToolCallId: record.parentToolCallId } : {}),
        ...(record.taskTurnId ? { originTurnId: record.taskTurnId } : {}),
      };
      entry.pendingDeliveries.set(record.delegationId, delivery);
    }
    this.notifySettlement(sessionId, record, delivery);
    if (delivery) this.hooks.onDeliveriesReady?.(sessionId);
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
      // The caller returns a lease, not a replacement terminal result. A
      // late RPC after ACK, suppression or lease expiry has no lease to return.
      const lease = entry.inFlight.get(item.delegationId);
      if (!lease) continue;
      entry.inFlight.delete(item.delegationId);
      const record = entry.delegations.get(item.delegationId);
      if (record?.suppressDelivery || entry.disposing) continue;
      merged.set(item.delegationId, lease.item);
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
    const requested = ids && ids.length > 0 ? [...ids] : undefined;
    if (!entry) return requested ?? [];
    const targets = requested ?? [...entry.inFlight.keys()];
    const acknowledged: string[] = [];
    for (const id of targets) {
      const hadInFlight = entry.inFlight.delete(id);
      const hadPending = entry.pendingDeliveries.delete(id);
      if (hadInFlight || hadPending) {
        const record = entry.delegations.get(id);
        if (record) record.reportDelivered = true;
      }
      // Idempotent: already acknowledged or lease-requeued IDs are consumed too.
      acknowledged.push(id);
    }
    this.scheduleLeaseTimer(sessionId, entry);
    if (entry.disposing) this.finalizeDisposedSession(sessionId, entry);
    return acknowledged;
  }

  suppressPendingDeliveries(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    this.suppressBucketDeliveries(entry);
    this.scheduleLeaseTimer(sessionId, entry);
  }

  private suppressBucketDeliveries(entry: SessionBucket<T>): void {
    entry.inFlight.clear();
    entry.pendingDeliveries.clear();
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

  private settledBucket(entry: SessionBucket<T>): boolean {
    if (entry.pendingDeliveries.size > 0 || entry.inFlight.size > 0) return false;
    return ![...entry.delegations.values()].some((record) => record.status === "running");
  }

  private clearBucket(entry: SessionBucket<T>): void {
    if (entry.leaseTimer) clearTimeout(entry.leaseTimer);
    if (entry.disposeTimer) clearTimeout(entry.disposeTimer);
    entry.leaseTimer = undefined;
    entry.disposeTimer = undefined;
    entry.delegations.clear();
    entry.pendingDeliveries.clear();
    entry.inFlight.clear();
  }

  private finalizeDisposedSession(sessionId: string, entry: SessionBucket<T>): boolean {
    if (!entry.disposing || !this.settledBucket(entry)) return false;
    this.clearBucket(entry);
    if (this.sessions.get(sessionId) === entry) this.sessions.delete(sessionId);
    return true;
  }

  private finalizeTombstone(sessionId: string, entry: SessionBucket<T>): boolean {
    if (!entry.disposing || !this.settledBucket(entry)) return false;
    this.clearBucket(entry);
    const tombstones = this.tombstones.get(sessionId);
    tombstones?.delete(entry);
    if (tombstones && tombstones.size === 0) this.tombstones.delete(sessionId);
    return true;
  }

  private scheduleDisposeRetry(sessionId: string, entry: SessionBucket<T>): void {
    if (entry.disposeTimer || (entry.disposeAttempts ?? 0) >= SUBAGENT_DISPOSE_RETRY_LIMIT) return;
    entry.disposeTimer = setTimeout(() => {
      entry.disposeTimer = undefined;
      if (!entry.disposing) return;
      const isCurrent = this.sessions.get(sessionId) === entry;
      const isTombstone = this.tombstones.get(sessionId)?.has(entry) ?? false;
      if (!isCurrent && !isTombstone) return;
      entry.disposeAttempts = (entry.disposeAttempts ?? 0) + 1;
      void this.stopEntry(sessionId, entry, undefined, true)
        .then(() => {
          if (!entry.disposing) return;
          const finalized = this.sessions.get(sessionId) === entry
            ? this.finalizeDisposedSession(sessionId, entry)
            : this.finalizeTombstone(sessionId, entry);
          if (!finalized) this.scheduleDisposeRetry(sessionId, entry);
        })
        .catch(() => this.scheduleDisposeRetry(sessionId, entry));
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
    if (!entry) {
      return { stopped: [], stopPending: [], notFound: delegationIds ? [...delegationIds] : [] };
    }
    return this.stopEntry(sessionId, entry, delegationIds, options.suppressDelivery === true);
  }

  private async stopEntry(
    sessionId: string,
    entry: SessionBucket<T>,
    delegationIds: readonly string[] | undefined,
    suppress: boolean,
  ): Promise<{
    stopped: string[];
    stopPending: Array<{ delegationId: string; status: string }>;
    notFound: string[];
  }> {
    if (!delegationIds?.length) entry.retries.invalidate();
    if (suppress && (!delegationIds || delegationIds.length === 0)) {
      this.suppressBucketDeliveries(entry);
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
        entry.pendingDeliveries.delete(record.delegationId);
        entry.inFlight.delete(record.delegationId);
      }
      if (record.status === "running") {
        record.stopRequested = true;
        active.push(record);
      }
    }
    this.scheduleLeaseTimer(sessionId, entry);

    if (active.length > 0) {
      if (!entry.disposing && this.sessions.get(sessionId) === entry) this.notifyStatusChanged(sessionId);
      for (const record of active) record.abort();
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

    if (!entry.disposing && this.sessions.get(sessionId) === entry) {
      this.notifyStatusChanged(sessionId);
    }
    return { stopped, stopPending, notFound };
  }

  /** Permanently tear down all subagents for a deleted or closed session. */
  async disposeSession(sessionId: string): Promise<void> {
    const current = this.sessions.get(sessionId);
    if (current) {
      current.disposing = true;
      // Hide the closing session immediately; late settlements never re-emit it.
      this.notifyStatusChanged(sessionId);
      await this.stopEntry(sessionId, current, undefined, true);
      // Cooperative abort did not settle every delegate yet. Keep a disposing
      // tombstone that still tracks and retries the stop, and finalizes when the
      // last running record settles; late settlements must not resurrect a bucket.
      if (!this.finalizeDisposedSession(sessionId, current)) {
        this.scheduleDisposeRetry(sessionId, current);
      }
    }
    for (const tombstone of [...(this.tombstones.get(sessionId) ?? [])]) {
      tombstone.disposing = true;
      this.scheduleDisposeRetry(sessionId, tombstone);
    }
  }
}
