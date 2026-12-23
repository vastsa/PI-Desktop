import { describe, expect, it } from "vitest";
import {
  admitCheckpoint,
  admitWithRetainedTailLadder,
  checkpointRapidRefillStreak,
  CompactionCircuitBreaker,
  COMPACTION_PAUSED_MESSAGES,
  nextRapidRefillStreak,
  retainedTailBudgetLadder,
} from "./compaction-admission.js";

const limits = { hardLimit: 100_000, autoThreshold: 90_000 };

describe("admitCheckpoint (#3099)", () => {
  it("requires every checkpoint to shrink the context and stay under the hard limit", () => {
    expect(admitCheckpoint({ ...limits, reason: "manual", before: 50_000, after: 49_999 })).toEqual({ ok: true });
    expect(admitCheckpoint({ ...limits, reason: "manual", before: 50_000, after: 50_000 }))
      .toMatchObject({ ok: false, code: "not_smaller" });
    expect(admitCheckpoint({ ...limits, reason: "manual", before: 120_000, after: 100_000 }))
      .toMatchObject({ ok: false, code: "over_hard_limit" });
  });

  it("requires an automatic checkpoint to end below the threshold that started it", () => {
    expect(admitCheckpoint({ ...limits, reason: "threshold", before: 95_000, after: 90_000 }))
      .toMatchObject({ ok: false, code: "over_auto_threshold" });
    expect(admitCheckpoint({ ...limits, reason: "threshold", before: 95_000, after: 89_999 })).toEqual({ ok: true });
    expect(admitCheckpoint({ ...limits, reason: "manual", before: 95_000, after: 92_000 })).toEqual({ ok: true });
  });

  it("holds a plugin strategy's checkpoint to the hard limit only", () => {
    expect(admitCheckpoint({ ...limits, reason: "manual", before: 5_000, after: 9_000, shrinkRequired: false })).toEqual({ ok: true });
    expect(admitCheckpoint({ ...limits, reason: "threshold", before: 95_000, after: 100_000, shrinkRequired: false }))
      .toMatchObject({ ok: false, code: "over_hard_limit" });
  });

  it("trusts the provider's overflow verdict over a low estimate of the context before", () => {
    expect(admitCheckpoint({ ...limits, reason: "overflow", before: 2_000, after: 3_000 })).toEqual({ ok: true });
    for (const after of [90_000, 95_000, 99_999]) {
      expect(admitCheckpoint({ ...limits, reason: "overflow", before: 2_000, after })).toEqual({ ok: true });
    }
    expect(admitCheckpoint({ ...limits, reason: "overflow", before: 2_000, after: 100_000 }))
      .toMatchObject({ ok: false, code: "over_hard_limit" });
  });
});

describe("admitWithRetainedTailLadder", () => {
  const user = (text: string) => ({ role: "user" as const, content: text, timestamp: 1 });
  const tail = [user("a".repeat(7_000)), user("b".repeat(7_000)), user("current request")];
  const size = (checkpoint: { retainedTail?: unknown[] }) =>
    80_000 + JSON.stringify(checkpoint.retainedTail ?? []).length;

  it("admits the full checkpoint untouched when it passes", () => {
    const result = admitWithRetainedTailLadder({
      checkpoint: { retainedTail: tail }, measure: () => 50_000, reason: "threshold", before: 95_000, ...limits,
    });
    expect(result).toMatchObject({ ok: true, tailShrunk: false, after: 50_000 });
    if (result.ok) expect(result.checkpoint.retainedTail).toBe(tail);
  });

  it("shrinks only the optional tail, newest message first and kept whole", () => {
    const result = admitWithRetainedTailLadder({
      checkpoint: { retainedTail: tail, summary: "unchanged" },
      measure: size, reason: "threshold", before: 95_000, hardLimit: 100_000, autoThreshold: 88_000,
    });
    expect(result).toMatchObject({ ok: true, tailShrunk: true, checkpoint: { summary: "unchanged" } });
    if (!result.ok) return;
    const kept = result.checkpoint.retainedTail as Array<{ content: string }>;
    expect(kept.at(-1)?.content).toBe("current request");
    expect(kept.length).toBeLessThan(tail.length + 1);
    expect(result.after).toBeLessThan(88_000);
  });

  it("fails without dropping the current request when even that cannot pass", () => {
    const result = admitWithRetainedTailLadder({
      checkpoint: { retainedTail: tail }, measure: () => 99_000, reason: "threshold", before: 95_000, ...limits,
    });
    expect(result).toMatchObject({ ok: false, code: "not_smaller", after: 99_000 });
  });

  it("builds a strictly smaller ladder that ends at the current request alone", () => {
    expect(retainedTailBudgetLadder(20_000)).toEqual([10_000, 5_000, 0]);
    expect(retainedTailBudgetLadder(2)).toEqual([1, 0]);
    expect(retainedTailBudgetLadder(0)).toEqual([]);
  });
});

describe("rapid-refill streak", () => {
  it("counts consecutive checkpoints that followed the last one within three rounds", () => {
    expect(nextRapidRefillStreak({ reason: "threshold", hadCheckpoint: false, previousStreak: 0, roundsSinceCheckpoint: 1 })).toBe(0);
    expect(nextRapidRefillStreak({ reason: "threshold", hadCheckpoint: true, previousStreak: 2, roundsSinceCheckpoint: 3 })).toBe(3);
    expect(nextRapidRefillStreak({ reason: "threshold", hadCheckpoint: true, previousStreak: 2, roundsSinceCheckpoint: 4 })).toBe(0);
    expect(nextRapidRefillStreak({ reason: "manual", hadCheckpoint: true, previousStreak: 2, roundsSinceCheckpoint: 1 })).toBe(0);
  });

  it("reads the persisted streak defensively", () => {
    expect(checkpointRapidRefillStreak({ rapidRefillStreak: 3 })).toBe(3);
    for (const details of [undefined, null, [], { rapidRefillStreak: "3" }, { rapidRefillStreak: -1 }, { rapidRefillStreak: 1.5 }]) {
      expect(checkpointRapidRefillStreak(details)).toBe(0);
    }
  });
});

describe("CompactionCircuitBreaker", () => {
  const refill = { reason: "threshold" as const, bindingKey: "A", hasCheckpoint: true, rapidRefillStreak: 3, roundsSinceCheckpoint: 2 };

  it("pauses automatic compaction after three rapid refills, allowing one attempt per new prompt", () => {
    const breaker = new CompactionCircuitBreaker();
    expect(breaker.check(refill)).toEqual({ ok: false, kind: "rapid_refill", message: COMPACTION_PAUSED_MESSAGES.rapid_refill });
    breaker.noteUserPrompt();
    expect(breaker.check(refill)).toEqual({ ok: true });
    expect(breaker.check(refill)).toMatchObject({ ok: false, kind: "rapid_refill" });
    // The prompt's attempt belongs to its first compaction, refilling or not.
    breaker.noteUserPrompt();
    expect(breaker.check({ ...refill, rapidRefillStreak: 0 })).toEqual({ ok: true });
    expect(breaker.check(refill)).toMatchObject({ ok: false, kind: "rapid_refill" });
    expect(breaker.check({ ...refill, roundsSinceCheckpoint: 4 })).toEqual({ ok: true });
    expect(breaker.check({ ...refill, rapidRefillStreak: 2 })).toEqual({ ok: true });
    expect(breaker.check({ ...refill, reason: "manual" })).toEqual({ ok: true });
  });

  it("pauses after three consecutive automatic failures on one binding", () => {
    const breaker = new CompactionCircuitBreaker();
    const first = { ...refill, rapidRefillStreak: 0 };
    for (let i = 0; i < 2; i += 1) breaker.recordFailure("threshold", "A");
    expect(breaker.check(first)).toEqual({ ok: true });
    breaker.recordFailure("overflow", "A");
    expect(breaker.check(first)).toMatchObject({ ok: false, kind: "failures" });
    // A new prompt does not reset it; a different model or a manual run does.
    breaker.noteUserPrompt();
    expect(breaker.check(first)).toMatchObject({ ok: false, kind: "failures" });
    expect(breaker.check({ ...first, bindingKey: "B" })).toEqual({ ok: true });
    expect(breaker.check({ ...first, reason: "manual" })).toEqual({ ok: true });
    breaker.recordSuccess();
    expect(breaker.check(first)).toEqual({ ok: true });
  });

  it("restarts the failure count when the binding changes and ignores manual failures", () => {
    const breaker = new CompactionCircuitBreaker();
    breaker.recordFailure("threshold", "A");
    breaker.recordFailure("threshold", "A");
    breaker.recordFailure("threshold", "B");
    breaker.recordFailure("manual", "B");
    expect(breaker.check({ ...refill, rapidRefillStreak: 0, bindingKey: "B" })).toEqual({ ok: true });
    expect(breaker.check({ ...refill, rapidRefillStreak: 0, bindingKey: "A" })).toEqual({ ok: true });
  });
});
