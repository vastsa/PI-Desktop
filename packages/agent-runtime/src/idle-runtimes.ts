import { CACHE_WARMING_MAX_IDLE_AGE_MS } from "@earendil-works/pi-ai";

/**
 * Releases session runtimes that sit idle (#2798).
 *
 * A runtime holds its session's model context in memory: the messages, the
 * images inlined into them (up to `MAX_INLINED_IMAGE_HISTORY_BYTES`), and the
 * delegation records. The sidecar used to keep one per session until the
 * session was deleted or the app quit, so a long-running app grew with every
 * conversation the user had opened. A released session rebuilds from its
 * transcript on its next request, the path every session takes after an app
 * restart.
 *
 * A runtime is never released while it runs a turn, compacts, or waits for
 * delegates, while a sidecar request for its session is in flight, or while the
 * caller pins it.
 */

/**
 * A session idle this long is released. Cache warming stops at the same age, so
 * a released runtime had nothing left to keep warm.
 */
export const IDLE_RUNTIME_TTL_MS = CACHE_WARMING_MAX_IDLE_AGE_MS;
/** How often the sidecar looks for idle runtimes. */
export const IDLE_RUNTIME_SWEEP_MS = 60_000;

export type ReleasableRuntime = {
  getStatus(): { isRunning: boolean };
  /** Releases the runtime; provider-side session state (prompt-cache threads, strict-tool fallbacks) is kept. */
  dispose(options: { keepProviderState: true }): Promise<void>;
};

export type IdleRuntimeOptions<R extends ReleasableRuntime> = {
  /** A pinned runtime is kept regardless of age (the foreground session, extension state). */
  isPinned(sessionId: string, runtime: R): boolean;
  now?: () => number;
  log?: (message: string) => void;
};

export class IdleRuntimes<R extends ReleasableRuntime> {
  private readonly runtimes: Map<string, R>;
  private readonly options: IdleRuntimeOptions<R>;
  private readonly lastUsed = new Map<string, number>();
  private readonly holds = new Map<string, number>();
  private readonly disposals = new Map<string, Promise<void>>();

  constructor(runtimes: Map<string, R>, options: IdleRuntimeOptions<R>) {
    this.runtimes = runtimes;
    this.options = options;
  }

  isDisposing(sessionId: string): boolean {
    return this.disposals.has(sessionId);
  }

  /** A retry after an RPC timeout must join, not race, the outstanding cleanup. */
  disposeSession(sessionId: string, dispose: (runtime: R | undefined) => Promise<void>): Promise<void> {
    const pending = this.disposals.get(sessionId);
    if (pending) return pending;
    const runtime = this.runtimes.get(sessionId);
    const cleanup = this.during(sessionId, async () => {
      try {
        await dispose(runtime);
      } finally {
        if (runtime && this.runtimes.get(sessionId) === runtime) this.runtimes.delete(sessionId);
      }
    }).finally(() => this.disposals.delete(sessionId));
    this.disposals.set(sessionId, cleanup);
    return cleanup;
  }

  /** Keeps the session's runtime from being released until `operation` settles. */
  async during<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    this.holds.set(sessionId, (this.holds.get(sessionId) ?? 0) + 1);
    try {
      return await operation();
    } finally {
      const left = (this.holds.get(sessionId) ?? 1) - 1;
      if (left > 0) this.holds.set(sessionId, left);
      else this.holds.delete(sessionId);
      this.lastUsed.set(sessionId, this.now());
    }
  }

  /** Releases the runtimes that have been idle for `ttlMs`. */
  async release(ttlMs = IDLE_RUNTIME_TTL_MS): Promise<string[]> {
    const now = this.now();
    for (const sessionId of this.lastUsed.keys()) {
      if (!this.runtimes.has(sessionId) && !this.holds.has(sessionId)) this.lastUsed.delete(sessionId);
    }
    const expired: Array<{ sessionId: string; runtime: R; usedAt: number }> = [];
    for (const [sessionId, runtime] of this.runtimes) {
      if (!this.releasable(sessionId, runtime)) {
        this.lastUsed.set(sessionId, now);
        continue;
      }
      let usedAt = this.lastUsed.get(sessionId);
      if (usedAt === undefined) this.lastUsed.set(sessionId, usedAt = now);
      if (now - usedAt >= ttlMs) expired.push({ sessionId, runtime, usedAt });
    }
    const released: string[] = [];
    for (const { sessionId, runtime, usedAt } of expired) {
      // Earlier releases awaited; the session may have been used since.
      if (this.runtimes.get(sessionId) !== runtime || !this.releasable(sessionId, runtime)) continue;
      if (this.lastUsed.get(sessionId) !== usedAt) continue;
      this.runtimes.delete(sessionId);
      this.lastUsed.delete(sessionId);
      released.push(sessionId);
      const idleSeconds = Math.round((now - usedAt) / 1000);
      this.options.log?.(`[runtime] released idle ${sessionId} after ${idleSeconds}s; it rebuilds from its transcript on next use`);
      await runtime.dispose({ keepProviderState: true }).catch((error: unknown) => {
        this.options.log?.(`[runtime] releasing ${sessionId} failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    return released;
  }

  private releasable(sessionId: string, runtime: R): boolean {
    return !this.holds.has(sessionId) && !runtime.getStatus().isRunning && !this.options.isPinned(sessionId, runtime);
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}
