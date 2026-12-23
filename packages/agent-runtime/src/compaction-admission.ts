import type { UserMessage } from "@earendil-works/pi-ai";
import type { ContextCompactionReason } from "@pi-desktop/shared";
import { retainedUserTailTokens, shrinkRetainedUserTail } from "./checkpoint-users.js";

/**
 * Whether a finished checkpoint may replace the live context, and whether an
 * automatic compaction may start at all (issue #3099).
 *
 * Both decisions are made before anything is persisted, so a rejected
 * checkpoint never moves the compaction boundary.
 */

export type CheckpointAdmissionFailure =
  | "over_hard_limit"
  | "not_smaller"
  | "over_auto_threshold";

export type CheckpointAdmission =
  | { ok: true }
  | { ok: false; code: CheckpointAdmissionFailure; message: string };

export const CHECKPOINT_ADMISSION_MESSAGES: Record<CheckpointAdmissionFailure, string> = {
  over_hard_limit: "The checkpoint did not reduce context below the safe request budget",
  not_smaller: "The checkpoint would not make the context smaller",
  over_auto_threshold: "The checkpoint left the context above the automatic compaction threshold",
};

/**
 * `before` and `after` must come from the same estimator — the same model,
 * tool declarations, system messages, and reasoning replay — or the
 * comparison is meaningless. Every compaction must shrink the context and end
 * below the hard limit. Only threshold-triggered compaction must also end
 * below its trigger. Provider overflow retries the request directly.
 *
 * Overflow recovery runs because the provider rejected a context the
 * estimator thought would fit, so the estimate of `before` is known to be
 * low: the provider's verdict puts the real size at or above the hard limit.
 *
 * `shrinkRequired: false` is for plugin strategies: their model context is the
 * strategy's own projection, not the checkpoint, so only the hard limit
 * applies to the checkpoint they persist.
 */
export function admitCheckpoint(input: {
  reason: ContextCompactionReason;
  before: number;
  after: number;
  hardLimit: number;
  autoThreshold: number;
  shrinkRequired?: boolean;
}): CheckpointAdmission {
  const fail = (code: CheckpointAdmissionFailure): CheckpointAdmission =>
    ({ ok: false, code, message: CHECKPOINT_ADMISSION_MESSAGES[code] });
  const before = input.reason === "overflow" ? Math.max(input.before, input.hardLimit) : input.before;
  if (input.after >= input.hardLimit) return fail("over_hard_limit");
  if (input.shrinkRequired === false) return { ok: true };
  if (input.after >= before) return fail("not_smaller");
  if (input.reason === "threshold" && input.after >= input.autoThreshold) {
    return fail("over_auto_threshold");
  }
  return { ok: true };
}

/**
 * Smaller budgets for the optional retained user-message tail, tried in order
 * when a checkpoint fails admission. The last rung keeps only the newest
 * message — the request being worked on — and is never dropped.
 */
export function retainedTailBudgetLadder(initial: number): number[] {
  const rungs = [Math.floor(initial / 2), Math.floor(initial / 4), 0];
  return rungs.filter((rung, index) => rung < initial && rungs.indexOf(rung) === index);
}

/**
 * Admit a checkpoint, shrinking only its optional retained user-message tail
 * when the full checkpoint fails. The summary is never regenerated for this,
 * and the newest retained message is always kept. `measure` must use the
 * same estimator that produced `before`.
 */
export function admitWithRetainedTailLadder<C extends { retainedTail?: unknown[] }>(input: {
  checkpoint: C;
  measure: (checkpoint: C) => number;
  reason: ContextCompactionReason;
  before: number;
  hardLimit: number;
  autoThreshold: number;
  shrinkRequired?: boolean;
}): { ok: true; checkpoint: C; after: number; tailShrunk: boolean }
  | { ok: false; code: CheckpointAdmissionFailure; message: string; after: number } {
  const judge = (checkpoint: C) => {
    const after = input.measure(checkpoint);
    return { after, admission: admitCheckpoint({ ...input, after }) };
  };
  let attempt = judge(input.checkpoint);
  if (attempt.admission.ok) {
    return { ok: true, checkpoint: input.checkpoint, after: attempt.after, tailShrunk: false };
  }
  const tail = input.checkpoint.retainedTail ?? [];
  const users = tail.filter((message): message is UserMessage =>
    !!message && typeof message === "object" && (message as { role?: unknown }).role === "user");
  if (users.length === tail.length && users.length > 1) {
    for (const rung of retainedTailBudgetLadder(retainedUserTailTokens(users))) {
      const checkpoint = { ...input.checkpoint, retainedTail: shrinkRetainedUserTail(users, rung) };
      attempt = judge(checkpoint);
      if (attempt.admission.ok) return { ok: true, checkpoint, after: attempt.after, tailShrunk: true };
    }
  }
  const failure = attempt.admission as Extract<CheckpointAdmission, { ok: false }>;
  return { ok: false, code: failure.code, message: failure.message, after: attempt.after };
}

/** Model rounds after a checkpoint at or below which the context "refilled". */
export const COMPACTION_RAPID_REFILL_MAX_ROUNDS = 3;
/** Consecutive rapid refills after which automatic compaction pauses. */
export const COMPACTION_RAPID_REFILL_STREAK_LIMIT = 3;
/** Consecutive automatic failures after which automatic compaction pauses. */
export const COMPACTION_FAILURE_STREAK_LIMIT = 3;

export const COMPACTION_PAUSED_MESSAGES = {
  failures:
    `Automatic context compaction is paused after ${COMPACTION_FAILURE_STREAK_LIMIT} consecutive failures. Run /compact to retry, or switch models.`,
  rapid_refill:
    `Automatic context compaction is paused because the context refilled within ${COMPACTION_RAPID_REFILL_MAX_ROUNDS} model requests after each of the last ${COMPACTION_RAPID_REFILL_STREAK_LIMIT} compactions. Send a new message to continue, or run /compact.`,
} as const;

export type CompactionPauseKind = keyof typeof COMPACTION_PAUSED_MESSAGES;

/** The rapid-refill streak a new checkpoint records in its details. */
export function nextRapidRefillStreak(input: {
  reason: ContextCompactionReason;
  hadCheckpoint: boolean;
  previousStreak: number;
  roundsSinceCheckpoint: number;
}): number {
  if (input.reason === "manual" || !input.hadCheckpoint) return 0;
  return input.roundsSinceCheckpoint <= COMPACTION_RAPID_REFILL_MAX_ROUNDS
    ? input.previousStreak + 1
    : 0;
}

/** Reads the streak a checkpoint recorded; absent or malformed reads as 0. */
export function checkpointRapidRefillStreak(details: unknown): number {
  if (!details || typeof details !== "object" || Array.isArray(details)) return 0;
  const value = (details as { rapidRefillStreak?: unknown }).rapidRefillStreak;
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;
}

/**
 * Circuit breakers for automatic compaction. Neither limits how often a long
 * turn may compact; they stop the two loops that never converge.
 *
 * - Rapid refill: the streak lives in checkpoint details and the rounds are
 *   counted from the transcript, so it survives a runtime restart. The first
 *   automatic compaction after each user prompt is allowed; a checkpoint that
 *   again refills at once re-opens the breaker for the rest of the turn.
 * - Failures: consecutive automatic failures for one model binding, kept for
 *   the runtime's lifetime. A manual compaction or a different model resets
 *   it; a new prompt does not, since each failure already ended its turn.
 *
 * A user's Stop is not a failure, and manual `/compact` is never blocked.
 */
export class CompactionCircuitBreaker {
  private failureStreak = 0;
  private failureBinding: string | undefined;
  private probe = false;

  noteUserPrompt(): void {
    this.probe = true;
  }

  check(input: {
    reason: ContextCompactionReason;
    bindingKey: string;
    hasCheckpoint: boolean;
    rapidRefillStreak: number;
    roundsSinceCheckpoint: number;
  }): { ok: true } | { ok: false; kind: CompactionPauseKind; message: string } {
    if (input.reason === "manual") return { ok: true };
    if (
      this.failureStreak >= COMPACTION_FAILURE_STREAK_LIMIT &&
      this.failureBinding === input.bindingKey
    ) {
      return { ok: false, kind: "failures", message: COMPACTION_PAUSED_MESSAGES.failures };
    }
    // The first automatic compaction after a user prompt is always allowed.
    const probe = this.probe;
    this.probe = false;
    const refilling =
      input.hasCheckpoint &&
      input.rapidRefillStreak >= COMPACTION_RAPID_REFILL_STREAK_LIMIT &&
      input.roundsSinceCheckpoint <= COMPACTION_RAPID_REFILL_MAX_ROUNDS;
    if (refilling && !probe) {
      return { ok: false, kind: "rapid_refill", message: COMPACTION_PAUSED_MESSAGES.rapid_refill };
    }
    return { ok: true };
  }

  recordSuccess(): void {
    this.failureStreak = 0;
    this.failureBinding = undefined;
  }

  recordFailure(reason: ContextCompactionReason, bindingKey: string): void {
    if (reason === "manual") return;
    if (this.failureBinding !== bindingKey) {
      this.failureBinding = bindingKey;
      this.failureStreak = 0;
    }
    this.failureStreak += 1;
  }
}
