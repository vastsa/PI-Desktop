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

type SessionBucket<T extends ScheduledDelegation> = {
  delegations: Map<string, T>;
  pendingDeliveries: Map<string, SubagentDeliveryItem>;
  inFlightIds: Set<string>;
  suppressedIds: Set<string>;
};

export class SubagentScheduler<T extends ScheduledDelegation = ScheduledDelegation> {
  private readonly sessions = new Map<string, SessionBucket<T>>();
  private readonly hooks: SubagentSchedulerHooks;

  constructor(hooks: SubagentSchedulerHooks = {}) {
    this.hooks = hooks;
  }

  private bucket(sessionId: string): SessionBucket<T> {
    let entry = this.sessions.get(sessionId);
    if (!entry) {
      entry = {
        delegations: new Map<string, T>(),
        pendingDeliveries: new Map<string, SubagentDeliveryItem>(),
        inFlightIds: new Set<string>(),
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
    if (entry.pendingDeliveries.size > 0) return true;
    for (const record of entry.delegations.values()) {
      if (record.status === "running") return true;
    }
    return false;
  }

  listSummaries(sessionId: string): SubagentLiveSummary[] {
    const entry = this.sessions.get(sessionId);
    if (!entry) return [];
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
    const entry = this.bucket(sessionId);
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

  listPendingDeliveries(sessionId?: string): Array<{ sessionId: string; ids: string[] }> {
    const out: Array<{ sessionId: string; ids: string[] }> = [];
    for (const [sid, entry] of this.sessions) {
      if (sessionId && sid !== sessionId) continue;
      if (entry.pendingDeliveries.size > 0) {
        out.push({ sessionId: sid, ids: [...entry.pendingDeliveries.keys()] });
      }
    }
    return out;
  }

  /** Atomically claim pending deliveries for `sessionId` (one-shot). */
  claimDeliveries(sessionId: string, ids?: readonly string[]): SubagentDeliveryItem[] {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.pendingDeliveries.size === 0) return [];
    const targetIds = ids && ids.length > 0 ? ids : [...entry.pendingDeliveries.keys()];
    const claimed: SubagentDeliveryItem[] = [];
    for (const id of targetIds) {
      const item = entry.pendingDeliveries.get(id);
      if (!item) continue;
      entry.pendingDeliveries.delete(id);
      entry.inFlightIds.add(id);
      const record = entry.delegations.get(id);
      if (record) record.reportDelivered = true;
      claimed.push(item);
    }
    return claimed;
  }

  /** Re-enqueue unclaimed items when Main could not dispatch (e.g. `AGENT_BUSY`). */
  requeueDeliveries(sessionId: string, items: readonly SubagentDeliveryItem[]): void {
    if (items.length === 0) return;
    const entry = this.bucket(sessionId);
    const existing = [...entry.pendingDeliveries.entries()];
    const merged = new Map<string, SubagentDeliveryItem>();
    for (const item of items) {
      entry.inFlightIds.delete(item.delegationId);
      if (entry.suppressedIds.delete(item.delegationId)) continue;
      const record = entry.delegations.get(item.delegationId);
      if (record?.suppressDelivery) continue;
      merged.set(item.delegationId, item);
      if (record) record.reportDelivered = false;
    }
    for (const [id, item] of existing) {
      if (!merged.has(id)) merged.set(id, item);
    }
    entry.pendingDeliveries = merged;
    if (entry.pendingDeliveries.size > 0) {
      this.hooks.onDeliveriesReady?.(sessionId);
    }
  }

  suppressPendingDeliveries(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    for (const id of entry.inFlightIds) {
      entry.suppressedIds.add(id);
    }
    entry.pendingDeliveries.clear();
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
      for (const id of entry.inFlightIds) {
        entry.suppressedIds.add(id);
      }
      entry.pendingDeliveries.clear();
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
      }
      if (record.status === "running") {
        record.stopRequested = true;
        record.abort();
        active.push(record);
      }
    }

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
    await this.stop(sessionId, undefined, { suppressDelivery: true });
    entry.delegations.clear();
    entry.pendingDeliveries.clear();
    entry.suppressedIds.clear();
    this.sessions.delete(sessionId);
    this.hooks.onStatusChanged?.(sessionId, []);
  }
}
