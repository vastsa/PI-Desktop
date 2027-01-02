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

type AppendWaiter = {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
};

type OutboxLogger = (level: "warn" | "error", message: string, data?: unknown) => void;

type OutboxOptions = {
  /** Current time in ms; a test seam for the retry backoff. */
  now?: () => number;
  onSteeringAppendSettled?: (sessionId: string) => void;
  /** Schedule the next outbox flush attempt. */
  scheduleRetry?: (callback: () => void, delayMs: number) => () => void;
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
/** Longest a turn end waits for its own transcript rows. */
const SETTLE_TIMEOUT_MS = 5_000;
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
  private readonly scheduleRetry: NonNullable<OutboxOptions["scheduleRetry"]>;
  private readonly maxDeadLetters: number;
  private readonly onSteeringAppendSettled?: OutboxOptions["onSteeringAppendSettled"];
  private entries: MessageAppend[] = [];
  private deadLetters: QuarantinedAppend[] = [];
  private persistedEntries = new Map<string, MessageAppend>();
  private readonly appendWaiters = new Map<string, AppendWaiter>();
  private cancelRetry: (() => void) | undefined;
  private flushing: Promise<void> | null = null;
  private readonly mutationDrains = new Map<string, number>();
  private persistChain = Promise.resolve();
  private headRetry: {
    entry: MessageAppend;
    attempts: number;
    nextAttemptAt: number;
    host: HostProcess;
  } | null = null;
  private readonly loaded: Promise<void>;

  constructor(dataDir: string, logger: OutboxLogger, options: OutboxOptions = {}) {
    this.path = join(dataDir, "session-message-outbox.json");
    this.tempPath = `${this.path}.tmp`;
    this.deadLetterPath = join(dataDir, "session-message-outbox.dead-letter.json");
    this.tempDeadLetterPath = `${this.deadLetterPath}.tmp`;
    this.logger = logger;
    this.now = options.now ?? Date.now;
    this.scheduleRetry = options.scheduleRetry ?? ((callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref?.();
      return () => clearTimeout(timer);
    });
    this.maxDeadLetters = options.maxDeadLetters ?? MAX_DEAD_LETTERS;
    this.onSteeringAppendSettled = options.onSteeringAppendSettled;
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
    const existing = this.entries.findIndex((item) => item.key === entry.key && !isPendingQuarantine(item));
    const previous = existing >= 0 ? this.entries[existing] : undefined;
    if (existing >= 0) this.entries[existing] = entry;
    else {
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
    try {
      await this.persist();
    } catch (error) {
      if (this.persistedEntries.get(entry.key) !== entry) {
        const index = this.entries.indexOf(entry);
        if (index >= 0) {
          if (previous) this.entries[index] = previous;
          else this.entries.splice(index, 1);
        }
      }
      throw error;
    }
    void this.flush(getHost).catch((error: unknown) => {
      this.logger("error", "session persistence background flush failed", String(error));
    });
  }

  async enqueueAndConfirm(
    entry: MessageAppend,
    getHost: () => HostProcess | null,
  ): Promise<void> {
    const waiter = this.appendWaiters.get(entry.key) ?? this.createAppendWaiter(entry.key);
    try {
      await this.enqueue(entry, getHost);
    } catch (error) {
      this.rejectAppend(entry.key, error);
      throw error;
    }
    return waiter.promise;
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
    const nextDeadLetters = this.deadLetters.filter((entry) => entry.sessionId !== sessionId);
    const removedKeys = [...this.entries, ...this.deadLetters]
      .filter((entry) => entry.sessionId === sessionId)
      .map((entry) => entry.key);
    const entriesChanged = next.length !== this.entries.length;
    const deadLettersChanged = nextDeadLetters.length !== this.deadLetters.length;
    if (!entriesChanged && !deadLettersChanged) return;
    this.entries = next;
    this.deadLetters = nextDeadLetters;
    if (this.headRetry?.entry.sessionId === sessionId) {
      this.headRetry = null;
    }
    if (entriesChanged) await this.persist();
    if (deadLettersChanged) await this.persistDeadLetters();
    for (const key of removedKeys) this.rejectAppend(key, new Error("session deleted before transcript append"));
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
      if (this.entries.some((entry) => entry.sessionId === sessionId)) {
        throw Object.assign(new Error("Session mutation requires pending transcript appends to reach the host"), {
          errorCode: ErrorCodes.HOST_UNAVAILABLE,
        });
      }
    } finally {
      const remaining = (this.mutationDrains.get(sessionId) ?? 1) - 1;
      if (remaining) this.mutationDrains.set(sessionId, remaining);
      else this.mutationDrains.delete(sessionId);
      if (!remaining && this.entries.length > 0) {
        const head = this.entries[0];
        const retryAt = this.headRetry?.entry === head
          ? this.headRetry.nextAttemptAt
          : this.now() + RETRY_BACKOFF_MS;
        this.scheduleFlushRetry(getHost, Math.max(0, retryAt - this.now()));
      }
    }
  }

  /**
   * Wait until this session's queued rows reached the host, so a turn does not
   * end before its final reply can be read. Bounded: rows that stay queued are
   * still delivered later, and must not keep the turn open.
   */
  async settleSession(sessionId: string, getHost: () => HostProcess | null, timeoutMs = SETTLE_TIMEOUT_MS): Promise<void> {
    await this.loaded;
    const drain = async () => {
      // A flush that was already finishing may miss the newest row; ask once more.
      for (let pass = 0; pass < 2 && this.entries.some((entry) => entry.sessionId === sessionId); pass++) await this.flush(getHost);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([drain(), new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); })]);
    } finally {
      clearTimeout(timer);
    }
  }

  size(): number {
    return this.entries.length;
  }

  async hasPendingMessage(sessionId: string, messageId: string): Promise<boolean> {
    await this.loaded;
    const key = `message:${sessionId}:${messageId}`;
    return this.entries.some((entry) => entry.key === key) || this.deadLetters.some((entry) => entry.key === key);
  }

  async hasPendingAppend(sessionId: string, messageId: string): Promise<boolean> {
    await this.loaded;
    return this.entries.some((entry) => entry.key === `message:${sessionId}:${messageId}`);
  }

  private async flushLoop(getHost: () => HostProcess | null): Promise<void> {
    while (this.entries.length > 0) {
      const current = this.entries[0];
      if (isPendingQuarantine(current)) {
        await this.finishQuarantine(current);
        continue;
      }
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
        this.scheduleFlushRetry(getHost, this.headRetry.nextAttemptAt - this.now());
        return;
      }
      this.cancelRetry?.();
      this.cancelRetry = undefined;
      try {
        const receipt = await currentHost.call<{ insertedUserMessageId?: string | null }>(
          current.usage ? "session.recordUsage" : "session.appendMessage",
          {
            sessionId: current.sessionId,
            ...(current.usage ? { usage: current.usage } : { message: current.message }),
            turnId: current.turnId,
          },
        );
        // A steering delivery owns its server-minted message id. A null or
        // remapped receipt means this append did not insert that row.
        if (isSteeringAppend(current) &&
            receipt?.insertedUserMessageId !== (current.message as { id?: string } | undefined)?.id) {
          throw new Error("UNIQUE constraint failed: messages.id");
        }
        this.resolveAppend(current.key);
      } catch (error) {
        if (this.mutationDrains.has(current.sessionId) && !isDuplicateMessageIdError(error)) {
          if (!isPoisonMessageError(error) && !isForeignKeyError(error)) {
            this.noteTransientFailure(current, currentHost);
          }
          this.logger("warn", "session persistence mutation drain paused", {
            key: current.key,
            sessionId: current.sessionId,
            data: String(error),
          });
          return;
        }
        // A duplicate message id means the host already has the row; drop it
        // and keep draining (D318/#560). Steering deliveries cannot treat that
        // as their own confirmation, so their waiter is rejected instead.
        if (isDuplicateMessageIdError(error)) {
          if (isSteeringAppend(current)) {
            this.rejectAppend(current.key, error);
            this.logger("warn", "session persistence steering append not confirmed", {
              key: current.key,
              data: String(error),
            });
          } else {
            this.resolveAppend(current.key);
            this.logger("warn", "session persistence flush skipped duplicate message id", {
              key: current.key,
              data: String(error),
            });
          }
        } else if (isPoisonMessageError(error)) {
          this.rejectAppend(current.key, error);
          // The host will reject this row forever (provenance / permission
          // on this message). Drop only this entry and keep draining so one
          // poisoned head cannot starve later transcript rows (D597).
          this.logger("warn", "session persistence flush dropped poisoned message", {
            key: current.key,
            data: String(error),
          });
        } else if (isForeignKeyError(error)) {
          this.rejectAppend(current.key, error);
          // The parent row (session or turn) was lost — typically after a
          // sidecar crash that restarted before the outbox could drain.
          // The host will never accept a child row whose parent is gone,
          // so drop it and keep draining (#996).
          this.logger("warn", "session persistence flush dropped orphaned message", {
            key: current.key,
            data: String(error),
          });
        } else {
          // A deleted session can be enqueued under the same key before its old call settles.
          if (this.entries[0] !== current && this.headRetry?.entry !== current) continue;
          const attempts = this.noteTransientFailure(current, currentHost);
          if (attempts < MAX_TRANSIENT_ATTEMPTS) {
            // Transient failure (host busy/overloaded/pipe dead). Keep the head
            // and retry it after this attempt's backoff.
            this.scheduleFlushRetry(getHost, this.headRetry!.nextAttemptAt - this.now());
            this.logger("warn", "session persistence flush paused", {
              key: current.key,
              sessionId: current.sessionId,
              attempts,
              maxAttempts: MAX_TRANSIENT_ATTEMPTS,
              retryInMs: this.headRetry ? this.headRetry.nextAttemptAt - this.now() : 0,
              data: String(error),
            });
            return;
          }
          // An error the outbox cannot classify as permanent or as a
          // duplicate recurs on every retry. Quarantine the head instead of
          // blocking the whole application queue behind it forever (#1560).
          this.stageQuarantine(current, error);
          continue;
        }
      }
      // A newer snapshot may have replaced this key while the host wrote it.
      // Only remove the exact entry acknowledged by that write.
      if (this.entries[0] === current) this.entries.shift();
      this.headRetry = null;
      await this.persist();
      if (isSteeringAppend(current)) {
        // A duplicate is settled too; the Host must reconcile by message id.
        this.onSteeringAppendSettled?.(current.sessionId);
      }
    }
  }

  /** Count one failure of the given head and schedule its next attempt. */
  private noteTransientFailure(entry: MessageAppend, host: HostProcess): number {
    const attempts = (this.headRetry?.entry === entry ? this.headRetry.attempts : 0) + 1;
    const backoff = Math.min(RETRY_BACKOFF_MS * 2 ** (attempts - 1), MAX_RETRY_BACKOFF_MS);
    this.headRetry = { entry, attempts, nextAttemptAt: this.now() + backoff, host };
    return attempts;
  }

  private scheduleFlushRetry(getHost: () => HostProcess | null, delayMs: number): void {
    if (this.cancelRetry) return;
    this.cancelRetry = this.scheduleRetry(() => {
      this.cancelRetry = undefined;
      void this.flush(getHost).catch((error: unknown) => {
        this.logger("error", "session persistence background retry failed", String(error));
      });
    }, delayMs);
  }

  private stageQuarantine(entry: MessageAppend, error: unknown): void {
    const pending: PendingQuarantine = {
      ...entry,
      pendingQuarantineId: randomUUID(),
      quarantinedAt: new Date(this.now()).toISOString(),
      reason: String(error),
    };
    if (this.entries[0] === entry) {
      this.entries[0] = pending;
    } else {
      // Keep the newer snapshot that replaced this one during the host call.
      this.entries.unshift(pending);
    }
    this.headRetry = null;
  }

  private async finishQuarantine(entry: PendingQuarantine): Promise<void> {
    // Commit the decision and its identity in the source before touching the archive.
    // A restart can then resume the transfer without sending this snapshot to the host.
    await this.persist();
    if (this.entries[0] !== entry) return; // The session was deleted during the write.
    const { pendingQuarantineId, ...letter } = entry;
    if (!this.deadLetters.some((item) => item.quarantineId === pendingQuarantineId)) {
      this.deadLetters.push({ ...letter, quarantineId: pendingQuarantineId });
      while (this.deadLetters.length > this.maxDeadLetters) {
        const dropped = this.deadLetters.shift();
        this.logger("warn", "session persistence outbox dead letter discarded", {
          key: dropped?.key,
          sessionId: dropped?.sessionId,
          max: this.maxDeadLetters,
          file: this.deadLetterPath,
        });
      }
    }
    // An earlier archive write may have failed after updating the in-memory list.
    await this.persistDeadLetters();
    if (this.entries[0] !== entry) return;
    await this.persist(entry);
    this.rejectAppend(entry.key, new Error(entry.reason));
    const message = entry.message as { role?: unknown; steering?: unknown } | undefined;
    if (message?.role === "user" && message.steering === true) {
      this.onSteeringAppendSettled?.(entry.sessionId);
    }
    this.logger("error", "session persistence flush quarantined entry", {
      key: entry.key,
      sessionId: entry.sessionId,
      attempts: MAX_TRANSIENT_ATTEMPTS,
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
      this.entries = parsed.map(decodeAppend);
      this.persistedEntries = new Map(this.entries.map((entry) => [entry.key, entry]));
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
        if (!isDeadLetter(entry)) {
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

  private async persist(archived?: PendingQuarantine): Promise<void> {
    const write = this.persistChain.then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      const entries = (archived ? this.entries.filter((entry) => entry !== archived) : this.entries).slice();
      await writeFile(this.tempPath, `${JSON.stringify(entries.map(encodeBinaryStorage))}\n`, "utf8");
      await rename(this.tempPath, this.path);
      this.persistedEntries = new Map(entries.map((entry) => [entry.key, entry]));
      // Keep a failed cleanup visible to a later flush or session deletion.
      if (archived && this.entries[0] === archived) this.entries.shift();
    });
    this.persistChain = write.catch(() => undefined);
    await write;
  }

  private async persistDeadLetters(): Promise<void> {
    const write = this.persistChain.then(async () => {
      await mkdir(dirname(this.deadLetterPath), { recursive: true });
      const entries = this.deadLetters.slice();
      await writeFile(this.tempDeadLetterPath, `${JSON.stringify(entries.map(encodeBinaryStorage))}\n`, "utf8");
      await rename(this.tempDeadLetterPath, this.deadLetterPath);
    });
    this.persistChain = write.catch(() => undefined);
    await write;
  }

  private createAppendWaiter(key: string): AppendWaiter {
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    void promise.catch(() => {});
    const waiter = { promise, resolve, reject };
    this.appendWaiters.set(key, waiter);
    return waiter;
  }

  private resolveAppend(key: string): void {
    const waiter = this.appendWaiters.get(key);
    if (!waiter) return;
    this.appendWaiters.delete(key);
    waiter.resolve();
  }

  private rejectAppend(key: string, error: unknown): void {
    const waiter = this.appendWaiters.get(key);
    if (!waiter) return;
    this.appendWaiters.delete(key);
    waiter.reject(error);
  }
}

function isDeadLetter(entry: MessageAppend): entry is QuarantinedAppend {
  return "quarantinedAt" in entry && typeof entry.quarantinedAt === "string" &&
    "reason" in entry && typeof entry.reason === "string";
}

function isPendingQuarantine(entry: MessageAppend): entry is PendingQuarantine {
  return "pendingQuarantineId" in entry && typeof entry.pendingQuarantineId === "string" && isDeadLetter(entry);
}

function isDuplicateMessageIdError(error: unknown): boolean {
  return /UNIQUE constraint failed: messages\.id/i.test(String(error));
}

function isSteeringAppend(entry: MessageAppend): boolean {
  const message = entry.message as { role?: unknown; steering?: unknown } | undefined;
  return message?.role === "user" && message.steering === true;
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
