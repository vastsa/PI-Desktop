import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { decodeBinaryStorage, encodeBinaryStorage } from "@pi-desktop/host-runtime";
import { ErrorCodes } from "@pi-desktop/shared";
import type { HostProcess } from "./host-process";

type MessageAppend = {
  key: string;
  sessionId: string;
  message?: unknown;
  usage?: unknown;
  turnId?: string;
};

/**
 * An append the outbox gave up on. The payload is kept verbatim so a user (or
 * a later build) can replay it by hand; quarantined appends are never replayed
 * automatically.
 */
type QuarantinedAppend = MessageAppend & {
  quarantinedAt: string;
  reason: string;
  quarantineId?: string;
};

type PendingQuarantine = QuarantinedAppend & { pendingQuarantineId: string };

type OutboxLogger = (level: "warn" | "error", message: string, data?: unknown) => void;

type OutboxOptions = {
  /** Current time in ms; a test seam for the retry backoff. */
  now?: () => number;
  /** Quarantined appends retained on disk, oldest discarded first. */
  maxDeadLetters?: number;
};

const MAX_ENTRIES = 1024;
/**
 * Consecutive unclassified failures allowed on one queued head before it is
 * quarantined. Bounded so an append the host rejects forever cannot starve
 * every later append from every session (#1560).
 */
const MAX_TRANSIENT_ATTEMPTS = 5;
/** First backoff step before the same head is retried; doubles per attempt. */
const RETRY_BACKOFF_MS = 5_000;
/** Upper bound for one backoff step. */
const MAX_RETRY_BACKOFF_MS = 60_000;
/** Quarantined appends retained for manual recovery. */
const MAX_DEAD_LETTERS = 256;

/**
 * Keeps transcript appends away from a dead host pipe. The file is an
 * application-owned outbox, while SQLite remains exclusively host-owned.
 * Message ids make replay idempotent after a host restart.
 */
export class PersistenceOutbox {
  private readonly path: string;
  private readonly tempPath: string;
  private readonly deadLetterPath: string;
  private readonly tempDeadLetterPath: string;
  private readonly logger: OutboxLogger;
  private readonly now: () => number;
  private readonly maxDeadLetters: number;
  private entries: MessageAppend[] = [];
  private finalAttempt: { entry: MessageAppend; recovery: PendingQuarantine } | null = null;
  private pendingQuarantine: PendingQuarantine | null = null;
  private deadLetters: QuarantinedAppend[] = [];
  private flushing: Promise<void> | null = null;
  private readonly mutationDrains = new Map<string, number>();
  private persistChain = Promise.resolve();
  private headRetry: {
    entry: MessageAppend;
    attempts: number;
    nextAttemptAt: number;
    host: HostProcess;
    reason: string;
  } | null = null;
  private readonly loaded: Promise<void>;

  constructor(dataDir: string, logger: OutboxLogger, options: OutboxOptions = {}) {
    this.path = join(dataDir, "session-message-outbox.json");
    this.tempPath = `${this.path}.tmp`;
    this.deadLetterPath = join(dataDir, "session-message-outbox.dead-letter.json");
    this.tempDeadLetterPath = `${this.deadLetterPath}.tmp`;
    this.logger = logger;
    this.now = options.now ?? Date.now;
    this.maxDeadLetters = options.maxDeadLetters ?? MAX_DEAD_LETTERS;
    this.loaded = this.load();
    // Observe startup failures immediately while preserving rejection for every caller.
    void this.loaded.catch((error: unknown) => {
      this.logger("error", "session persistence outbox recovery failed", String(error));
    });
  }

  async enqueue(
    entry: MessageAppend,
    getHost: () => HostProcess | null,
  ): Promise<void> {
    await this.loaded;
    const finalEntry = this.finalAttempt?.entry;
    const existing = this.entries.findLastIndex((item) => item.key === entry.key && item !== finalEntry);
    if (existing >= 0) this.entries[existing] = entry;
    else if (finalEntry?.key === entry.key && this.entries[0] === finalEntry) {
      // Keep both snapshots durable until the last attempt chooses whether to archive the older one.
      this.entries.splice(1, 0, entry);
    } else {
      if (this.entries.length >= MAX_ENTRIES) await this.flush(getHost);
      if (this.entries.length >= MAX_ENTRIES) {
        this.logger("error", "session persistence outbox is full", {
          key: entry.key,
          sessionId: entry.sessionId,
          size: this.entries.length,
          max: MAX_ENTRIES,
        });
        throw new Error("session persistence outbox is full");
      }
      this.entries.push(entry);
    }
    await this.persistQueue();
    void this.flush(getHost).catch((error: unknown) => {
      this.logger("error", "session persistence background flush failed", String(error));
    });
  }

  async flush(getHost: () => HostProcess | null): Promise<void> {
    await this.loaded;
    if (this.flushing) return this.flushing;
    this.flushing = this.flushLoop(getHost).finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  /**
   * Drop queued appends for a session that the user deleted so a later
   * host-side stub recreate cannot resurrect it (D318). Its quarantined
   * appends go with it: they belong to the same deleted conversation.
   */
  async dropSession(sessionId: string): Promise<void> {
    await this.loaded;
    const next = this.entries.filter((entry) => entry.sessionId !== sessionId);
    const dropPending = this.pendingQuarantine?.sessionId === sessionId;
    if (this.headRetry?.entry.sessionId === sessionId) this.headRetry = null;
    if (this.finalAttempt?.entry.sessionId === sessionId) this.finalAttempt = null;
    if (dropPending) this.pendingQuarantine = null;
    if (next.length !== this.entries.length || dropPending) {
      this.entries = next;
      await this.persistQueue();
    }
    await this.persistDeadLetters((entries) => {
      const retained = entries.filter((entry) => entry.sessionId !== sessionId);
      return retained.length === entries.length ? entries : retained;
    });
  }

  /**
   * A transcript replacement must not be followed by an append that was
   * already in flight when its queued entries were dropped. Drain the current
   * flush first, then remove any entries that could not be written.
   */
  async prepareSessionReplacement(
    sessionId: string,
    getHost: () => HostProcess | null,
  ): Promise<void> {
    await this.flush(getHost);
    await this.dropSession(sessionId);
  }

  /** ID-based mutations require every earlier target-session append to be durable. */
  async prepareSessionMutation(
    sessionId: string,
    getHost: () => HostProcess | null,
  ): Promise<void> {
    // Register before awaiting an existing flush so its in-flight failure cannot
    // discard a target append while this caller waits for a durable acknowledgement.
    this.mutationDrains.set(sessionId, (this.mutationDrains.get(sessionId) ?? 0) + 1);
    try {
      await this.flush(getHost);
      if (this.pendingQuarantine?.sessionId === sessionId || this.entries.some((entry) => entry.sessionId === sessionId)) {
        throw Object.assign(new Error("Session mutation requires pending transcript appends to reach the host"), {
          errorCode: ErrorCodes.HOST_UNAVAILABLE,
        });
      }
    } finally {
      const remaining = (this.mutationDrains.get(sessionId) ?? 1) - 1;
      if (remaining) this.mutationDrains.set(sessionId, remaining);
      else this.mutationDrains.delete(sessionId);
    }
  }

  size(): number {
    return this.entries.length + (this.pendingQuarantine ? 1 : 0);
  }

  private async flushLoop(getHost: () => HostProcess | null): Promise<void> {
    if (this.pendingQuarantine) await this.finishQuarantine(this.pendingQuarantine);
    while (this.entries.length > 0) {
      const current = this.entries[0];
      const currentHost = getHost();
      if (!currentHost || !currentHost.isAvailable()) return;
      // Bounded backoff: a head that just failed is not retried on every
      // enqueue, so a struggling host is not hammered by a burst. A restarted
      // host is a new generation and retries at once (#1560).
      if (
        this.headRetry?.entry === current &&
        this.headRetry.host === currentHost &&
        this.headRetry.nextAttemptAt > this.now()
      ) {
        return;
      }
      if (!this.finalAttempt && !this.pendingQuarantine && this.headRetry?.entry === current &&
          this.headRetry.attempts >= MAX_TRANSIENT_ATTEMPTS - 1) {
        this.finalAttempt = {
          entry: current,
          recovery: {
            ...current,
            pendingQuarantineId: randomUUID(),
            quarantinedAt: new Date(this.now()).toISOString(),
            reason: `Final attempt interrupted after a same-key update; last refusal: ${this.headRetry.reason}`,
          },
        };
      }
      try {
        await currentHost.call(current.usage ? "session.recordUsage" : "session.appendMessage", {
          sessionId: current.sessionId,
          ...(current.usage ? { usage: current.usage } : { message: current.message }),
          turnId: current.turnId,
        });
      } catch (error) {
        if (this.mutationDrains.has(current.sessionId) && !isDuplicateMessageIdError(error)) {
          this.logger("warn", "session persistence mutation drain paused", {
            key: current.key,
            sessionId: current.sessionId,
            data: String(error),
          });
          return;
        }
        // A duplicate message id means the host already has the row; drop it
        // and keep draining (D318/#560).
        if (isDuplicateMessageIdError(error)) {
          this.logger("warn", "session persistence flush skipped duplicate message id", {
            key: current.key,
            data: String(error),
          });
        } else if (isPoisonMessageError(error)) {
          // The host will reject this row forever (provenance / permission
          // on this message). Drop only this entry and keep draining so one
          // poisoned head cannot starve later transcript rows (D597).
          this.logger("warn", "session persistence flush dropped poisoned message", {
            key: current.key,
            data: String(error),
          });
        } else if (isForeignKeyError(error)) {
          // The parent row (session or turn) was lost — typically after a
          // sidecar crash that restarted before the outbox could drain.
          // The host will never accept a child row whose parent is gone,
          // so drop it and keep draining (#996).
          this.logger("warn", "session persistence flush dropped orphaned message", {
            key: current.key,
            data: String(error),
          });
        } else {
          // The old result must not affect a deleted or superseded append.
          if (this.entries[0] !== current) continue;
          const reason = String(error);
          const attempts = this.noteTransientFailure(current, currentHost, reason);
          if (attempts < MAX_TRANSIENT_ATTEMPTS || this.pendingQuarantine) {
            // Transient failure (host busy/overloaded/pipe dead). Keep the head
            // for retry, also while an earlier archive transfer is blocked.
            this.logger("warn", "session persistence flush paused", {
              key: current.key,
              sessionId: current.sessionId,
              attempts,
              maxAttempts: MAX_TRANSIENT_ATTEMPTS,
              retryInMs: this.headRetry ? this.headRetry.nextAttemptAt - this.now() : 0,
              data: reason,
            });
            return;
          }
          // An error the outbox cannot classify as permanent or as a
          // duplicate recurs on every retry. Quarantine the head instead of
          // blocking the whole application queue behind it forever (#1560).
          await this.quarantine(current, reason);
          continue;
        }
      }
      // A newer snapshot may have replaced this key while the host wrote it.
      // Only remove the exact entry acknowledged by that write.
      if (this.entries[0] === current) this.entries.shift();
      this.headRetry = null;
      this.finalAttempt = null;
      await this.persistQueue();
    }
  }

  /** Count one failure of the given head and schedule its next attempt. */
  private noteTransientFailure(entry: MessageAppend, host: HostProcess, reason: string): number {
    const attempts = Math.min(
      (this.headRetry?.entry === entry ? this.headRetry.attempts : 0) + 1,
      MAX_TRANSIENT_ATTEMPTS,
    );
    const backoff = Math.min(RETRY_BACKOFF_MS * 2 ** (attempts - 1), MAX_RETRY_BACKOFF_MS);
    this.headRetry = { entry, attempts, nextAttemptAt: this.now() + backoff, host, reason };
    return attempts;
  }

  private async quarantine(entry: MessageAppend, reason: string): Promise<void> {
    const pending: PendingQuarantine = {
      ...entry,
      pendingQuarantineId: this.finalAttempt?.recovery.pendingQuarantineId ?? randomUUID(),
      quarantinedAt: new Date(this.now()).toISOString(),
      reason,
    };
    this.entries.shift();
    this.headRetry = null;
    this.finalAttempt = null;
    this.pendingQuarantine = pending;
    await this.finishQuarantine(pending);
  }

  private async finishQuarantine(entry: PendingQuarantine): Promise<void> {
    // Commit the transfer identity and payload to the source before archiving.
    await this.persistQueue();
    const { pendingQuarantineId, ...letter } = entry;
    let discarded: QuarantinedAppend[] = [];
    try {
      await this.persistDeadLetters((entries) => {
        if (this.pendingQuarantine !== entry || entries.some((item) => item.quarantineId === pendingQuarantineId)) {
          return entries;
        }
        const next = [...entries, { ...letter, quarantineId: pendingQuarantineId }];
        discarded = next.splice(0, Math.max(0, next.length - this.maxDeadLetters));
        return next;
      });
    } catch (error: unknown) {
      if (!(error instanceof Error) || !("syscall" in error)) throw error;
      // Only archive I/O can be deferred: the active queue already holds a durable copy.
      this.logger("error", "session persistence archive write failed; append retained", {
        key: entry.key,
        sessionId: entry.sessionId,
        file: this.deadLetterPath,
        data: String(error),
      });
      return;
    }
    for (const dropped of discarded) {
      this.logger("warn", "session persistence outbox dead letter discarded", {
        key: dropped.key,
        sessionId: dropped.sessionId,
        max: this.maxDeadLetters,
        file: this.deadLetterPath,
      });
    }
    if (this.pendingQuarantine !== entry) return; // The session was deleted during the write.
    await this.persistQueue(entry);
    this.logger("error", "session persistence flush quarantined entry", {
      key: entry.key,
      sessionId: entry.sessionId,
      file: this.deadLetterPath,
      data: entry.reason,
    });
  }

  private async load(): Promise<void> {
    await this.loadEntries();
    await this.loadDeadLetters();
  }

  private async quarantineCorruptFile(path: string, error: unknown): Promise<void> {
    // Never reuse a fixed `.corrupt` name: a second corruption would rename
    // over the first quarantine and destroy its evidence (#2284 review).
    // Timestamp the quarantine and fall back to incrementing suffixes. `link`
    // is refuse-if-exists, so concurrent loads can never silently overwrite
    // one another the way `rename` onto an existing target would.
    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, "-");
    for (let attempt = 0; attempt < 1000; attempt++) {
      const quarantinePath = attempt === 0 ? `${path}.corrupt.${stamp}` : `${path}.corrupt.${stamp}.${attempt}`;
      try {
        await link(path, quarantinePath);
      } catch (linkError: unknown) {
        const code = linkError instanceof Error && "code" in linkError ? String(linkError.code) : "";
        if (code === "EEXIST") continue;
        if (code === "ENOENT") {
          // The original vanished between the read and the link — almost
          // always a concurrent load that already quarantined (or removed)
          // it. There are no un-backed-up bytes left to protect, so an empty
          // queue cannot overwrite anything.
          this.logger(
            "warn",
            "session persistence outbox corrupt file vanished before quarantine; nothing to protect, starting with an empty queue",
            { file: path, data: String(linkError) },
          );
          return;
        }
        // Fail closed: the corrupted bytes are still in place but could not be
        // backed up (e.g. EISDIR/EACCES). Continuing here would boot with an
        // empty queue and the next persist would overwrite the un-backed-up
        // file. Surface the original parse error so the boot fails exactly
        // like before the resilient-load change and nothing is written over it.
        this.logger(
          "error",
          "session persistence outbox corrupt file could not be quarantined; failing boot to protect the original bytes",
          { file: path, quarantinePath, data: String(linkError) },
        );
        throw error;
      }
      // The corrupted bytes are now duplicated into the quarantine; only then
      // remove the original so the app can start writing a fresh queue.
      try {
        await unlink(path);
      } catch (unlinkError: unknown) {
        this.logger(
          "warn",
          "session persistence outbox corrupt file quarantined but the original could not be removed",
          { file: path, quarantinePath, data: String(unlinkError) },
        );
      }
      this.logger("warn", "session persistence outbox corrupt file quarantined, starting with an empty queue", {
        file: quarantinePath,
        data: String(error),
      });
      return;
    }
    throw error;
  }

  private async loadEntries(): Promise<void> {
    try {
      const raw = await readFile(this.path, "utf8");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (parseError: unknown) {
        // A 0-byte or torn write (e.g. the process is force-killed between
        // truncate and write) is recoverable data loss, not a boot failure:
        // quarantining the file and starting with an empty queue lets the
        // backend boot instead of failing every launch (#2272).
        await this.quarantineCorruptFile(this.path, parseError);
        return;
      }
      if (!Array.isArray(parsed)) throw new Error("Invalid session persistence outbox: expected an array");
      for (const value of parsed) {
        const entry = decodeAppend(value);
        if ("pendingQuarantineId" in entry) {
          if (this.pendingQuarantine || !isPendingQuarantine(entry)) {
            throw new Error("Invalid session persistence pending quarantine");
          }
          this.pendingQuarantine = entry;
        } else {
          this.entries.push(entry);
        }
      }
    } catch (error: unknown) {
      if (!isMissingFile(error)) {
        this.logger("warn", "session persistence outbox load failed", String(error));
        throw error;
      }
    }
  }

  private async loadDeadLetters(): Promise<void> {
    try {
      const raw = await readFile(this.deadLetterPath, "utf8");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (parseError: unknown) {
        // Same reasoning as loadEntries: a torn dead-letter file must not
        // fail the backend boot (#2272).
        await this.quarantineCorruptFile(this.deadLetterPath, parseError);
        return;
      }
      if (!Array.isArray(parsed)) throw new Error("Invalid session persistence dead letters: expected an array");
      this.deadLetters = parsed.map((value) => {
        const entry = decodeAppend(value);
        if (!isQuarantinedAppend(entry)) {
          throw new Error("Invalid session persistence dead letter entry");
        }
        return entry;
      });
    } catch (error: unknown) {
      if (!isMissingFile(error)) {
        this.logger("warn", "session persistence outbox dead letter load failed", String(error));
        throw error;
      }
    }
  }

  private async persistQueue(completedQuarantine?: PendingQuarantine): Promise<void> {
    const write = this.persistChain.then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      // A superseded snapshot is recovery-only until its host outcome is known.
      const finalAttempt = this.finalAttempt;
      const superseded = finalAttempt && this.entries[0] === finalAttempt.entry &&
        this.entries[1]?.key === finalAttempt.entry.key ? finalAttempt.recovery : null;
      const pending = this.pendingQuarantine ?? superseded;
      const active = superseded ? this.entries.slice(1) : this.entries;
      const entries = pending && pending !== completedQuarantine ? [...active, pending] : active;
      await writeFile(this.tempPath, `${JSON.stringify(entries.map(encodeBinaryStorage))}\n`, "utf8");
      await rename(this.tempPath, this.path);
      // A failed cleanup must stay visible to a later flush or session deletion.
      if (completedQuarantine && this.pendingQuarantine === completedQuarantine) this.pendingQuarantine = null;
    });
    this.persistChain = write.catch(() => undefined);
    await write;
  }

  private async persistDeadLetters(
    update: (entries: QuarantinedAppend[]) => QuarantinedAppend[],
  ): Promise<void> {
    const write = this.persistChain.then(async () => {
      const entries = update(this.deadLetters);
      if (entries === this.deadLetters) return;
      await mkdir(dirname(this.deadLetterPath), { recursive: true });
      await writeFile(this.tempDeadLetterPath, `${JSON.stringify(entries.map(encodeBinaryStorage))}\n`, "utf8");
      await rename(this.tempDeadLetterPath, this.deadLetterPath);
      this.deadLetters = entries;
    });
    this.persistChain = write.catch(() => undefined);
    await write;
  }
}

function isQuarantinedAppend(entry: MessageAppend): entry is QuarantinedAppend {
  return "quarantinedAt" in entry && typeof entry.quarantinedAt === "string" &&
    "reason" in entry && typeof entry.reason === "string" &&
    (!("quarantineId" in entry) || typeof entry.quarantineId === "string");
}

function isPendingQuarantine(entry: MessageAppend): entry is PendingQuarantine {
  return "pendingQuarantineId" in entry && typeof entry.pendingQuarantineId === "string" &&
    isQuarantinedAppend(entry);
}

function isDuplicateMessageIdError(error: unknown): boolean {
  return /UNIQUE constraint failed: messages\.id/i.test(String(error));
}

/**
 * The host will reject this message on every retry. Match the host-core
 * provenance prefix in the JSON-RPC message body (append maps those failures
 * as INTERNAL). Do not treat PLUGIN_PERMISSION_DENIED or schema
 * INVALID_PARAMS as poison — those are a different surface, and serde
 * failures do not even put INVALID_PARAMS in the message text.
 */
function isPoisonMessageError(error: unknown): boolean {
  return /(?<![A-Z_])PERMISSION_DENIED:/i.test(String(error));
}

/**
 * The parent row (session or turn) no longer exists. This happens after a
 * sidecar or host-core crash where the parent was deleted or never committed.
 * Retrying is pointless — the FK will never be satisfied.
 */
function isForeignKeyError(error: unknown): boolean {
  return /FOREIGN KEY constraint failed/i.test(String(error));
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function decodeAppend(value: unknown): MessageAppend {
  const entry = decodeBinaryStorage(value);
  if (!entry || typeof entry !== "object" ||
      !("key" in entry) || typeof entry.key !== "string" ||
      !("sessionId" in entry) || typeof entry.sessionId !== "string" ||
      !("message" in entry || ("usage" in entry && "turnId" in entry && typeof entry.turnId === "string"))) {
    throw new Error("Invalid session persistence outbox entry");
  }
  return entry as MessageAppend;
}
