import { randomUUID } from "node:crypto";
import { racpError } from "./errors.js";
import type { Principal, QueueReorderDirection, QueueStore, QueuedTurnRecord } from "./ports.js";
import type { TurnRecord } from "./turn-state.js";

/** A retry compares the original admission input, not a mutable Host preview. */
export function hashInput(input: { text: string } & Pick<QueuedTurnRecord, "attachments" | "startGoal" | "sessionMessageId">): string {
  const encoded = JSON.stringify({
    text: input.text,
    attachments: input.attachments ?? [],
    ...(input.startGoal ? { startGoal: true } : {}),
    ...(input.sessionMessageId ? { sessionMessageId: input.sessionMessageId } : {}),
  });
  let hash = 5381;
  for (let index = 0; index < encoded.length; index += 1) {
    hash = ((hash << 5) + hash + encoded.charCodeAt(index)) | 0;
  }
  return `${encoded.length}:${(hash >>> 0).toString(16)}`;
}

/**
 * Delivery order: promoted entries first in click order (ascending `priority`),
 * then the remaining entries in arrival order. Equal entries keep their
 * current index, so the mirror never reshuffles what it cannot order.
 */
function orderQueue(records: QueuedTurnRecord[]): QueuedTurnRecord[] {
  return records
    .map((record, index) => ({ record, index }))
    .sort((a, b) => {
      const left = a.record.priority;
      const right = b.record.priority;
      if (left === undefined && right === undefined) return a.index - b.index;
      if (left === undefined) return 1;
      if (right === undefined) return -1;
      return left - right || a.index - b.index;
    })
    .map((entry) => entry.record);
}

/** The next place in a session's priority block: promoted entries append. */
function nextPriority(records: QueuedTurnRecord[]): number {
  return records.reduce((highest, record) => Math.max(highest, record.priority ?? 0), 0) + 1;
}

/** Index of the adjacent neighbour that a reorder may swap with, or `-1`. */
function adjacentIndex(
  records: QueuedTurnRecord[],
  index: number,
  direction: QueueReorderDirection,
): number {
  const step = direction === "up" ? -1 : 1;
  for (let candidate = index + step; candidate >= 0 && candidate < records.length; candidate += step) {
    if (records[candidate]?.priority === undefined) return candidate;
  }
  return -1;
}

/**
 * The Host-owned per-session turn queue (spec §7.3, D375). Records are kept
 * in the injected store and mirrored in memory in delivery order: promoted
 * entries first in click order, then the rest in arrival order. A queue that
 * was restored from the store starts held: release resumes only after a
 * controller attaches, so a reboot never starts work unattended.
 */
export class TurnQueue {
  private readonly bySession = new Map<string, QueuedTurnRecord[]>();
  private readonly held = new Set<string>();

  constructor(
    private readonly store: QueueStore,
    private readonly maxPerSession: number,
  ) {}

  /** Load persisted records and hold every session that has any. */
  async restore(): Promise<number> {
    const records = await this.store.listAll();
    this.bySession.clear();
    this.held.clear();
    for (const record of records) {
      const restored = restoreRecord(record);
      const queue = this.bySession.get(restored.sessionId) ?? [];
      queue.push(restored);
      this.bySession.set(restored.sessionId, queue);
      this.held.add(restored.sessionId);
    }
    // A store that only preserves arrival order still restores the priority
    // block first.
    for (const sessionId of this.bySession.keys()) {
      const queue = this.bySession.get(sessionId) ?? [];
      this.bySession.set(sessionId, orderQueue(queue));
    }
    return records.length;
  }

  isHeld(sessionId: string): boolean {
    return this.held.has(sessionId);
  }

  hold(sessionId: string): void {
    this.held.add(sessionId);
  }

  /** A controller attached: the restored queue may drain again. */
  resume(sessionId: string): void {
    this.held.delete(sessionId);
  }

  list(sessionId: string): QueuedTurnRecord[] {
    return [...(this.bySession.get(sessionId) ?? [])];
  }

  /** Sessions that currently hold queued turns. */
  sessionIds(): string[] {
    return [...this.bySession.keys()];
  }

  size(sessionId: string): number {
    return this.bySession.get(sessionId)?.length ?? 0;
  }

  peek(sessionId: string): QueuedTurnRecord | undefined {
    return this.bySession.get(sessionId)?.[0];
  }

  position(sessionId: string, id: string): number | undefined {
    const index = (this.bySession.get(sessionId) ?? []).findIndex((record) => record.id === id);
    return index === -1 ? undefined : index + 1;
  }

  find(id: string): QueuedTurnRecord | undefined {
    for (const queue of this.bySession.values()) {
      const record = queue.find((candidate) => candidate.id === id);
      if (record) return record;
    }
    return undefined;
  }

  async push(record: QueuedTurnRecord): Promise<number> {
    const queue = this.bySession.get(record.sessionId) ?? [];
    if (queue.length >= this.maxPerSession) {
      throw racpError("AGENT_BUSY", "the session queue is full", {
        details: { queueFull: true, maxQueuedTurnsPerSession: this.maxPerSession },
      });
    }
    const stored = await this.store.push(record);
    // Collaboration previews come from the Host, including receipts that
    // arrived between the dispatcher's pre-read and durable admission.
    queue.push(stored ?? record);
    this.bySession.set(record.sessionId, queue);
    return queue.length;
  }

  /** Only Rust changes these previews outside Agent Host admission. Never
   * restore, re-admit or release a held session while refreshing its mirror. */
  async refreshDeliveries(sessionId: string): Promise<{ changed: boolean; removed: QueuedTurnRecord[] }> {
    const queue = this.bySession.get(sessionId) ?? [];
    const deliveries = queue.filter((record) => record.sessionMessageId);
    const removed: QueuedTurnRecord[] = [];
    let changed = false;
    if (deliveries.length) {
      const stored = new Map((await this.store.listAll(sessionId)).map((r) => [r.id, r]));
      for (const record of deliveries) {
        const current = stored.get(record.id);
        if (!current) {
          queue.splice(queue.indexOf(record), 1);
          removed.push(record);
        } else if (current.content !== record.content) {
          record.content = current.content;
          changed = true;
        }
      }
      if (!queue.length) this.bySession.delete(sessionId);
    }
    return { changed: changed || !!removed.length, removed };
  }

  async remove(sessionId: string, id: string): Promise<QueuedTurnRecord | undefined> {
    const queue = this.bySession.get(sessionId);
    if (!queue) return undefined;
    const index = queue.findIndex((record) => record.id === id);
    if (index === -1) return undefined;
    await this.store.remove(id);
    const [record] = queue.splice(index, 1);
    if (queue.length === 0) this.bySession.delete(sessionId);
    return record;
  }

  /** Collaboration entries remain durable until Host claim removes them in
   * the same transaction as the turn. A crash before claim restores them held. */
  async shift(sessionId: string): Promise<QueuedTurnRecord | undefined> {
    const head = this.peek(sessionId);
    if (!head) return undefined;
    if (head.sessionMessageId && this.store.claimRemovesDelivery) {
      const queue = this.bySession.get(sessionId)!;
      queue.shift();
      if (!queue.length) this.bySession.delete(sessionId);
      return head;
    }
    return this.remove(sessionId, head.id);
  }

  /**
   * Promote one entry to the end of its session's priority block ("send now").
   * `false` when the entry is not queued or already promoted: promotion is
   * one-way, so the mirror never moves a promoted entry again.
   */
  async promote(sessionId: string, id: string): Promise<boolean> {
    const queue = this.bySession.get(sessionId);
    if (!queue) return false;
    const record = queue.find((candidate) => candidate.id === id);
    if (!record || record.priority !== undefined) return false;
    const stored = this.store.prioritize ? await this.store.prioritize(id) : undefined;
    record.steeringMessageId = stored?.steeringMessageId ?? randomUUID();
    record.userMessageId ??= id;
    record.steerAttempted ??= false;
    record.priority = nextPriority(queue);
    this.bySession.set(sessionId, orderQueue(queue));
    return true;
  }

  async promoteTurn(
    sessionId: string, turn: TurnRecord | undefined, principal: Principal, source: "existing" | "new-draft",
  ): Promise<"promoted" | "degraded"> {
    if (!turn || turn.deliveryPending || turn.deliveredIntoTurnId || turn.status !== "queued") {
      throw racpError("CONFLICT", "only a queued turn can be prioritized");
    }
    let promoted: boolean;
    try {
      promoted = await this.promote(sessionId, turn.id);
    } catch (error) {
      // Only the external queue store can fail here. The push is already
      // durable, so rejecting it would restore a duplicate draft: retain the
      // row as an ordinary queue entry and report the degraded promotion.
      if (source === "existing") throw error;
      console.warn("Draft saved but immediate promotion failed", {
        sessionId,
        turnId: turn.id,
        reason: error instanceof Error ? error.message : String(error),
      });
      return "degraded";
    }
    if (!promoted) throw racpError("CONFLICT", "the turn is already prioritized");
    turn.priorityPrincipal = { subject: principal.subject, pairedDevice: principal.pairedDevice };
    return "promoted";
  }

  /** Remember whether this promoted row was handed to steering delivery. */
  async markSteering(sessionId: string, id: string, attempted: boolean): Promise<void> {
    const record = this.bySession.get(sessionId)?.find((candidate) => candidate.id === id);
    if (!record) return;
    if (this.store.markSteering) await this.store.markSteering(id, attempted);
    record.steerAttempted = attempted;
  }

  /**
   * Swap one plain-queue entry with its adjacent non-prioritized neighbour.
   * `false` when the entry is missing, promoted, or already at that edge; a
   * promoted entry is never used as a neighbour.
   */
  async reorder(sessionId: string, id: string, direction: QueueReorderDirection): Promise<boolean> {
    const queue = this.bySession.get(sessionId);
    if (!queue) return false;
    const index = queue.findIndex((record) => record.id === id);
    if (index === -1 || queue[index]?.priority !== undefined) return false;
    const neighbourIndex = adjacentIndex(queue, index, direction);
    if (neighbourIndex === -1) return false;
    if (this.store.reorder && !(await this.store.reorder(id, direction))) return false;
    const current = queue[index];
    const neighbour = queue[neighbourIndex];
    if (!current || !neighbour) return false;
    queue[neighbourIndex] = current;
    queue[index] = neighbour;
    return true;
  }
}

function restoreRecord(record: QueuedTurnRecord): QueuedTurnRecord {
  if (record.priority === undefined || record.startGoal || record.sessionMessageId) return record;
  // New rows carry an explicit attempt flag: only steering that actually
  // started can be in flight. Pre-v41 rows lack that proof, so restore them
  // uncertain for manual confirmation.
  if (record.steerAttempted === false) return record;
  return { ...record, deliveryUncertain: true };
}
