import { createHash } from "node:crypto";

import { RacpError } from "@pi-desktop/shared/racp";

type Entry = { fingerprint: string; result: Promise<unknown>; settled: boolean; createdAt: number };

export type IdempotencyLedgerOptions = { maxEntries?: number; maxAgeMs?: number; now?: () => number };

/**
 * Results of keyed mutations (spec §6.2.2). A repeat with the same device,
 * operation and key gets the first result, also while that one still runs.
 * Failures are not kept, so the caller may retry. In memory only: a Host
 * restart starts new epochs, and clients then ask instead of retrying.
 */
export class IdempotencyLedger {
  private readonly entries = new Map<string, Entry>();
  private readonly maxEntries: number;
  private readonly maxAgeMs: number;
  private readonly now: () => number;

  constructor(options: IdempotencyLedgerOptions = {}) {
    this.maxEntries = options.maxEntries ?? 1_000;
    this.maxAgeMs = options.maxAgeMs ?? 24 * 60 * 60 * 1000;
    this.now = options.now ?? (() => Date.now());
  }

  run<T>(scope: { subject: string; operation: string; key: string }, params: unknown, execute: () => Promise<T>): Promise<T> {
    const id = JSON.stringify([scope.subject, scope.operation, scope.key]);
    // Only a digest is kept: parameters may hold private data.
    const fingerprint = createHash("sha256").update(canonicalJson(params)).digest("hex");
    const known = this.entries.get(id);
    if (known && !(known.settled && this.expired(known))) {
      if (known.fingerprint !== fingerprint) {
        return Promise.reject(new RacpError("IDEMPOTENCY_CONFLICT", "the idempotency key was reused with different input"));
      }
      return known.result as Promise<T>;
    }
    this.entries.delete(id);
    this.evict();
    const result = execute();
    const entry: Entry = { fingerprint, result, settled: false, createdAt: this.now() };
    this.entries.set(id, entry);
    result.then(
      () => { entry.settled = true; },
      () => { if (this.entries.get(id) === entry) this.entries.delete(id); },
    );
    return result;
  }

  private expired(entry: Entry): boolean {
    return this.now() - entry.createdAt >= this.maxAgeMs;
  }

  /** Entries are in insertion order; a running one is never dropped. */
  private evict(): void {
    let excess = this.entries.size - this.maxEntries + 1;
    for (const [id, entry] of this.entries) {
      if (excess <= 0 && !this.expired(entry)) return;
      if (!entry.settled) continue;
      this.entries.delete(id);
      excess -= 1;
    }
  }
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, nested: unknown) =>
    nested && typeof nested === "object" && !Array.isArray(nested)
      ? Object.fromEntries(Object.entries(nested).sort(([a], [b]) => (a < b ? -1 : 1)))
      : nested) ?? "";
}
