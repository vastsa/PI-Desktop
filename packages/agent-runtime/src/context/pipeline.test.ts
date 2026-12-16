import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it, vi } from "vitest";
import type { ContextBudget } from "../context-budget.js";
import { ContextPipeline, type ContextPipelineHost } from "./pipeline.js";
import { NativeContextStrategy } from "./strategy.js";

const HARD_LIMIT = 1_000;
// automaticCompactionThresholdFor: floor(hardLimit * 0.9)
const THRESHOLD = 900;

const budget = (tokens: number): ContextBudget => ({
  tokens,
  hardLimit: HARD_LIMIT,
  requestHeadroom: 100,
  keepRecentTokens: 200,
});

/**
 * A host whose estimates come from a queue, one per `budget` call, so each
 * test pins exactly how many estimates a trigger takes: every estimate is a
 * calibration step in the real runtime.
 */
function harness(options: {
  enabled?: boolean;
  estimates: number[];
  compacted?: boolean;
  aborted?: boolean;
}) {
  const estimates = [...options.estimates];
  const host = {
    budget: vi.fn((_messages: AgentMessage[]) => {
      const tokens = estimates.shift();
      if (tokens === undefined) throw new Error("unexpected extra estimate");
      return budget(tokens);
    }),
    compact: vi.fn(async () => options.compacted ?? true),
    compactionAborted: vi.fn(() => options.aborted ?? false),
  } satisfies ContextPipelineHost;
  const pipeline = new ContextPipeline(
    host,
    new NativeContextStrategy(options.enabled ?? true),
  );
  const remaining = () => estimates.length;
  return { host, pipeline, remaining };
}

const messages = () => [] as AgentMessage[];

describe("ContextPipeline before a prompt", () => {
  it("sends below the threshold with one estimate and no checkpoint", async () => {
    const { host, pipeline, remaining } = harness({ estimates: [THRESHOLD - 1] });

    await expect(pipeline.beforePrompt(messages)).resolves.toEqual({ kind: "ready" });

    expect(host.compact).not.toHaveBeenCalled();
    expect(remaining()).toBe(0);
  });

  it("checkpoints a completed turn at the threshold, then re-checks the hard limit", async () => {
    const { host, pipeline, remaining } = harness({ estimates: [THRESHOLD, 400] });

    await expect(pipeline.beforePrompt(messages)).resolves.toEqual({ kind: "ready" });

    expect(host.compact).toHaveBeenCalledExactlyOnceWith("threshold", false, "completed_turn");
    expect(remaining()).toBe(0);
  });

  it("rejects a request that a successful checkpoint left over the hard limit", async () => {
    const { pipeline } = harness({ estimates: [HARD_LIMIT, HARD_LIMIT] });

    await expect(pipeline.beforePrompt(messages)).resolves.toEqual({
      kind: "over_limit",
      afterCheckpoint: true,
    });
  });

  it("tolerates a failed soft checkpoint while the hard limit still has room", async () => {
    const { pipeline, remaining } = harness({
      estimates: [THRESHOLD, THRESHOLD],
      compacted: false,
    });

    await expect(pipeline.beforePrompt(messages)).resolves.toEqual({ kind: "ready" });
    expect(remaining()).toBe(0);
  });

  it("fails when the checkpoint failed and the request is over the hard limit", async () => {
    const { pipeline } = harness({
      estimates: [HARD_LIMIT, HARD_LIMIT],
      compacted: false,
    });

    await expect(pipeline.beforePrompt(messages)).resolves.toEqual({
      kind: "checkpoint_failed",
    });
  });

  it("reports a Stop during the checkpoint as an abort without re-estimating", async () => {
    const { pipeline, remaining } = harness({
      estimates: [HARD_LIMIT],
      compacted: false,
      aborted: true,
    });

    await expect(pipeline.beforePrompt(messages)).resolves.toEqual({ kind: "aborted" });
    expect(remaining()).toBe(0);
  });

  it("enforces the hard limit itself when automatic compaction is disabled", async () => {
    const { host, pipeline } = harness({
      enabled: false,
      estimates: [HARD_LIMIT, HARD_LIMIT],
    });

    await expect(pipeline.beforePrompt(messages)).resolves.toEqual({
      kind: "over_limit",
      afterCheckpoint: false,
    });
    expect(host.compact).not.toHaveBeenCalled();
  });
});

describe("ContextPipeline before an approved plan", () => {
  it("checkpoints the active turn and always re-checks the hard limit", async () => {
    const { host, pipeline, remaining } = harness({ estimates: [THRESHOLD, HARD_LIMIT] });

    await expect(pipeline.beforeApprovedPlan(messages)).resolves.toEqual({
      kind: "over_limit",
      afterCheckpoint: true,
    });
    expect(host.compact).toHaveBeenCalledExactlyOnceWith("threshold", false, "active_turn");
    expect(remaining()).toBe(0);
  });

  it("re-checks the hard limit after a tolerated soft checkpoint failure", async () => {
    const { pipeline, remaining } = harness({
      estimates: [THRESHOLD, THRESHOLD, THRESHOLD],
      compacted: false,
    });

    await expect(pipeline.beforeApprovedPlan(messages)).resolves.toEqual({ kind: "ready" });
    expect(remaining()).toBe(0);
  });
});

describe("ContextPipeline between turns", () => {
  const context = () => ({ messages: [] as AgentMessage[] });

  it("keeps the context and returns the budget for the reminder", async () => {
    const { pipeline } = harness({ estimates: [500] });
    const rebuild = vi.fn(context);

    const outcome = await pipeline.beforeNextTurn(rebuild, "active_turn");

    expect(outcome).toMatchObject({ kind: "ready", reminderBudget: budget(500) });
    expect(rebuild).toHaveBeenCalledOnce();
  });

  it("honours a model-requested window once, below the threshold", async () => {
    const { host, pipeline } = harness({ estimates: [500, 100, 100] });
    const rebuild = vi.fn(context);
    pipeline.requestModelCompaction();

    const first = await pipeline.beforeNextTurn(rebuild, "completed_turn");
    expect(host.compact).toHaveBeenCalledExactlyOnceWith("threshold", false, "completed_turn");
    expect(first).toEqual({ kind: "ready", context: { messages: [] } });
    expect(rebuild).toHaveBeenCalledTimes(2);

    await pipeline.beforeNextTurn(rebuild, "completed_turn");
    expect(host.compact).toHaveBeenCalledOnce();
  });

  it("continues without a reminder when a soft checkpoint fails", async () => {
    const { pipeline } = harness({ estimates: [THRESHOLD], compacted: false });

    await expect(pipeline.beforeNextTurn(context, "active_turn")).resolves.toEqual({
      kind: "ready",
      context: { messages: [] },
    });
  });

  it("fails a required checkpoint at the hard limit, or aborts on Stop", async () => {
    const failed = harness({ estimates: [HARD_LIMIT], compacted: false });
    await expect(failed.pipeline.beforeNextTurn(context, "active_turn")).resolves.toEqual({
      kind: "checkpoint_failed",
    });

    const stopped = harness({ estimates: [HARD_LIMIT], compacted: false, aborted: true });
    await expect(stopped.pipeline.beforeNextTurn(context, "active_turn")).resolves.toEqual({
      kind: "aborted",
    });
  });

  it("drops a model request and only enforces the hard limit when disabled", async () => {
    const { host, pipeline } = harness({ enabled: false, estimates: [500, HARD_LIMIT] });
    pipeline.requestModelCompaction();

    await expect(pipeline.beforeNextTurn(context, "active_turn")).resolves.toEqual({
      kind: "ready",
      context: { messages: [] },
    });
    await expect(pipeline.beforeNextTurn(context, "active_turn")).resolves.toEqual({
      kind: "over_limit",
      afterCheckpoint: false,
    });
    expect(host.compact).not.toHaveBeenCalled();
  });

  it("clears a pending model request when the setting changes", async () => {
    const { host, pipeline } = harness({ estimates: [500] });
    pipeline.requestModelCompaction();
    pipeline.setCompactionEnabled(true);

    await pipeline.beforeNextTurn(context, "active_turn");

    expect(host.compact).not.toHaveBeenCalled();
  });
});

describe("ContextPipeline overflow recovery", () => {
  it("recovers once per run without estimating", async () => {
    const { host, pipeline } = harness({ estimates: [] });

    expect(pipeline.canRecoverOverflow()).toBe(true);
    await expect(pipeline.recoverOverflow()).resolves.toBe("recovered");
    expect(host.compact).toHaveBeenCalledExactlyOnceWith("overflow", true, "active_turn");
    expect(pipeline.canRecoverOverflow()).toBe(false);

    pipeline.resetRun();
    expect(pipeline.canRecoverOverflow()).toBe(true);
  });

  it("distinguishes a Stop from a failed recovery", async () => {
    await expect(
      harness({ estimates: [], compacted: false, aborted: true }).pipeline.recoverOverflow(),
    ).resolves.toBe("aborted");
    await expect(
      harness({ estimates: [], compacted: false }).pipeline.recoverOverflow(),
    ).resolves.toBe("failed");
  });

  it("is not offered when automatic compaction is disabled", () => {
    const { pipeline } = harness({ enabled: false, estimates: [] });

    expect(pipeline.canRecoverOverflow()).toBe(false);
    expect(pipeline.autoCompactAt(budget(0))).toBeNull();
  });
});
