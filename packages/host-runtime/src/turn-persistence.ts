import { ErrorCodes, type MessageUsage, type UiMessage } from "@pi-desktop/shared";

import type { HostRpc } from "./host-ports.js";

export type TurnPersistenceLogger = (
  level: "warn" | "error",
  message: string,
  data?: Record<string, unknown>,
) => void;

export type MessageAppend = {
  sessionId: string;
  message?: UiMessage;
  usage?: MessageUsage;
  turnId?: string;
};

export type MessageAppendOptions = {
  /**
   * Ordinary rows treat an existing id as an idempotent write. Steering
   * delivery confirmation requires its own row, so a collision stays unknown.
   */
  duplicateIsSuccess?: boolean;
};

type HostAvailability = HostRpc & { isAvailable?(): boolean };

/** Bounded wait between retries while host-core is restarting. */
const RETRY_DELAYS_MS = [100, 250, 500, 1_000, 2_000, 4_000, 8_000] as const;

function isHostUnavailable(error: unknown): boolean {
  return (error as { errorCode?: string } | null)?.errorCode === ErrorCodes.HOST_UNAVAILABLE;
}

function isDuplicateMessageIdError(error: unknown): boolean {
  return /UNIQUE constraint failed: messages\.id/i.test(String(error));
}

/**
 * Transcript appends for the headless Host. Rows of one session are written
 * in order, a write that only failed because host-core was restarting is
 * retried with a bounded backoff, and a duplicate message id counts as
 * written for ordinary rows (the host already has the row). Steering
 * confirmations opt out because a collision cannot prove that row is theirs.
 * The queue is process memory: the desktop keeps a file-backed outbox because
 * a window can close mid-turn, whereas a `pi-host` process ends only with its
 * supervisor.
 */
export class TurnPersistence {
  private readonly chains = new Map<string, Promise<boolean>>();
  private readonly pendingMessages = new Map<string, number>();
  private readonly failedTurns = new Set<string>();
  private pendingCount = 0;
  private disposed = false;

  constructor(
    private readonly deps: {
      getHost: () => HostAvailability | null;
      log: TurnPersistenceLogger;
      sleep?: (ms: number) => Promise<void>;
    },
  ) {}

  /** Number of appends not yet acknowledged by host-core. */
  size(): number {
    return this.pendingCount;
  }

  hasPendingMessage(sessionId: string, messageId: string): boolean {
    return (this.pendingMessages.get(JSON.stringify([sessionId, messageId])) ?? 0) > 0;
  }

  /** Queue one append behind the session's earlier ones; true means Host acknowledged it. */
  append(entry: MessageAppend, options: MessageAppendOptions = {}): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    this.pendingCount += 1;
    const messageKey = entry.message ? JSON.stringify([entry.sessionId, entry.message.id]) : undefined;
    if (messageKey) this.pendingMessages.set(messageKey, (this.pendingMessages.get(messageKey) ?? 0) + 1);
    const previous = this.chains.get(entry.sessionId) ?? Promise.resolve(true);
    const run = previous
      .then(() => this.write(entry, options))
      .then(written => {
        if (!written && entry.message && entry.turnId) this.failedTurns.add(entry.turnId);
        return written;
      })
      .finally(() => {
        this.pendingCount -= 1;
        if (messageKey) {
          const remaining = this.pendingMessages.get(messageKey)! - 1;
          if (remaining) this.pendingMessages.set(messageKey, remaining);
          else this.pendingMessages.delete(messageKey);
        }
        if (this.chains.get(entry.sessionId) === run) this.chains.delete(entry.sessionId);
      });
    this.chains.set(entry.sessionId, run);
    return run;
  }

  async finish(sessionId: string, turnId: string): Promise<boolean> {
    await this.chains.get(sessionId);
    return !this.failedTurns.delete(turnId);
  }

  /** Wait until every queued append has been attempted. */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.chains.values()]);
  }

  dispose(): void {
    this.disposed = true;
  }

  private async write(entry: MessageAppend, options: MessageAppendOptions): Promise<boolean> {
    for (let attempt = 0; ; attempt += 1) {
      if (this.disposed) return false;
      const host = this.deps.getHost();
      if (host && (host.isAvailable?.() ?? true)) {
        try {
          const receipt = await host.call<{ insertedUserMessageId?: string | null }>(
            entry.usage ? "session.recordUsage" : "session.appendMessage",
            {
              sessionId: entry.sessionId,
              ...(entry.usage ? { usage: entry.usage } : { message: entry.message }),
              ...(entry.turnId ? { turnId: entry.turnId } : {}),
            },
          );
          if (
            options.duplicateIsSuccess === false &&
            receipt?.insertedUserMessageId !== entry.message?.id
          ) {
            this.deps.log("warn", "transcript append did not insert steering message", {
              sessionId: entry.sessionId,
              messageId: entry.message?.id,
              insertedUserMessageId: receipt?.insertedUserMessageId ?? null,
            });
            return false;
          }
          return true;
        } catch (error) {
          if (isDuplicateMessageIdError(error)) {
            if (options.duplicateIsSuccess === false) {
              this.deps.log("warn", "transcript append duplicate message id", {
                sessionId: entry.sessionId,
                messageId: entry.message?.id,
              });
              return false;
            }
            return true;
          }
          if (!isHostUnavailable(error)) {
            this.deps.log("warn", "transcript append failed", {
              sessionId: entry.sessionId,
              messageId: entry.message?.id,
              error: String(error),
            });
            return false;
          }
        }
      }
      const delay = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
      if (attempt >= RETRY_DELAYS_MS.length * 2) {
        this.deps.log("error", "transcript append abandoned: host unavailable", {
          sessionId: entry.sessionId,
          messageId: entry.message?.id,
        });
        return false;
      }
      await (this.deps.sleep ?? defaultSleep)(delay);
    }
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
