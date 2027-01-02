import assert from "node:assert/strict";
import test from "node:test";
import {
  apportionPercentages,
  calculateSessionTimingBreakdown,
  calculateSessionTiming,
  combineSessionTimingTotals,
  loadEarlierModelResponseDuration,
  loadEarlierSessionTiming,
  sumModelResponseDuration,
  sumSessionTiming,
} from "../src/lib/session-timing.ts";

test("session response duration sums top-level model responses only", () => {
  assert.equal(
    sumModelResponseDuration([
      { role: "assistant", responseDurationMs: 1_250 },
      { role: "assistant", responseDurationMs: 2_000, parentToolCallId: "task-1" },
      { role: "assistant", responseDurationMs: 3_000, nestedParentToolCallId: "call-1" },
      { role: "tool", responseDurationMs: 4_000 },
      { role: "assistant", responseDurationMs: Number.NaN },
      { role: "assistant", responseDurationMs: -50 },
    ]),
    1_250,
  );
});

test("session timing uses elapsed wall time and includes the live model request", () => {
  const messages = [
    { role: "assistant", responseDurationMs: 2_500 },
    { role: "assistant", responseDurationMs: 1_500 },
  ];
  const idle = calculateSessionTiming({
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:10.000Z",
    isRunning: false,
    messages,
    now: Date.parse("2026-10-01T00:00:12.000Z"),
  });
  assert.deepEqual(idle, {
    elapsedMs: 10_000,
    modelResponseMs: 4_000,
    modelResponsePercent: 40,
  });

  const running = calculateSessionTiming({
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:10.000Z",
    isRunning: true,
    messages,
    now: Date.parse("2026-10-01T00:00:12.000Z"),
    activeModelRequestStartedAt: Date.parse("2026-10-01T00:00:09.000Z"),
  });
  assert.deepEqual(running, {
    elapsedMs: 12_000,
    modelResponseMs: 7_000,
    modelResponsePercent: 58,
  });

  const streaming = calculateSessionTiming({
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:10.000Z",
    isRunning: true,
    messages: [
      ...messages,
      {
        role: "assistant",
        status: "streaming",
        createdAt: "2026-10-01T00:00:10.000Z",
      },
    ],
    now: Date.parse("2026-10-01T00:00:12.000Z"),
  });
  assert.equal(streaming?.modelResponseMs, 6_000);
  assert.equal(streaming?.modelResponsePercent, 50);
});

test("earlier response durations load through bounded transcript pages", async () => {
  const pages = new Map([
    [2_500, {
      messages: [{ role: "assistant", responseDurationMs: 1_000 }],
      messageStart: 1_500,
      hasMoreBefore: true,
    }],
    [1_500, {
      messages: [{ role: "assistant", responseDurationMs: 2_000 }],
      messageStart: 500,
      hasMoreBefore: true,
    }],
    [500, {
      messages: [{ role: "assistant", responseDurationMs: 3_000 }],
      messageStart: 0,
      hasMoreBefore: false,
    }],
  ]);
  const reads = [];

  const durationMs = await loadEarlierModelResponseDuration(2_500, async (options) => {
    reads.push(options);
    return pages.get(options.messageBefore) ?? null;
  });

  assert.equal(durationMs, 6_000);
  assert.deepEqual(reads.map((read) => read.messageBefore), [2_500, 1_500, 500]);
  assert.ok(reads.every((read) => read.messageLimit === 1_000));
  assert.ok(reads.every((read) => read.contentLimit === 256));
});

test("earlier timing pages fail visibly when their cursor does not advance", async () => {
  await assert.rejects(
    loadEarlierModelResponseDuration(250, async () => ({
      messages: [],
      messageStart: 250,
      hasMoreBefore: true,
    })),
    /did not advance/,
  );
});

test("session timing separates provider wait, streamed response, and overlapping tools", () => {
  const start = Date.parse("2026-10-01T00:00:00.000Z");
  const at = (offsetMs) => new Date(start + offsetMs).toISOString();

  assert.deepEqual(
    calculateSessionTimingBreakdown({
      elapsedMs: 20_000,
      now: start + 20_000,
      messages: [
        {
          role: "assistant",
          createdAt: at(0),
          providerWaitMs: 1_000,
          modelStreamDurationMs: 2_000,
        },
        {
          role: "assistant",
          createdAt: at(0),
          providerWaitMs: 500,
          modelStreamDurationMs: 1_000,
          parentToolCallId: "delegate-1",
        },
        {
          role: "tool",
          createdAt: at(5_000),
          toolCompletedAt: at(9_000),
          toolDurationMs: 4_000,
        },
        {
          role: "tool",
          createdAt: at(7_000),
          toolCompletedAt: at(11_000),
          toolDurationMs: 4_000,
        },
        {
          role: "tool",
          createdAt: at(5_000),
          toolCompletedAt: at(19_000),
          toolDurationMs: 14_000,
          nestedParentToolCallId: "delegate-1",
        },
      ],
    }),
    {
      networkRequestMs: 1_000,
      networkRequestPercent: 5,
      modelResponseMs: 2_000,
      modelResponsePercent: 10,
      toolCallMs: 6_000,
      toolCallPercent: 30,
      otherMs: 11_000,
      otherPercent: 55,
    },
  );
});

test("automatic completion rows do not make top-level tool time unavailable", () => {
  // #3237: Host-synthesized automatic completion rows reuse the BashOutput and
  // TaskReport tool names but never run through tool_start/tool_end, so they
  // carry no duration. They must stay out of the tool timing population while a
  // real BashOutput tool call keeps its duration.
  const start = Date.parse("2026-10-01T00:00:00.000Z");
  const at = (offsetMs) => new Date(start + offsetMs).toISOString();
  const timings = [
    { role: "assistant", createdAt: at(0), providerWaitMs: 1_000, modelStreamDurationMs: 2_000 },
    {
      role: "tool",
      createdAt: at(3_000),
      toolCompletedAt: at(6_000),
      toolDurationMs: 3_000,
      toolStatus: "success",
      toolCallId: "call-bash-output",
      toolName: "BashOutput",
    },
    {
      role: "tool",
      createdAt: at(6_000),
      toolStatus: "success",
      status: "complete",
      toolCallId: "background-completion-job-1",
      toolName: "BashOutput",
    },
    {
      role: "tool",
      createdAt: at(7_000),
      toolStatus: "success",
      status: "complete",
      toolCallId: "subagent-completion-delegation-1",
      toolName: "TaskReport",
    },
  ];
  const totals = sumSessionTiming(timings, start + 20_000);
  assert.equal(totals.toolMessageCount, 1);
  assert.equal(totals.toolTimingCount, 1);
  assert.deepEqual(
    calculateSessionTimingBreakdown({ elapsedMs: 20_000, now: start + 20_000, messages: timings }),
    {
      networkRequestMs: 1_000,
      networkRequestPercent: 5,
      modelResponseMs: 2_000,
      modelResponsePercent: 10,
      toolCallMs: 3_000,
      toolCallPercent: 15,
      otherMs: 14_000,
      otherPercent: 70,
    },
  );

  // A real top-level tool row without timing still leaves the tool share
  // unavailable instead of reporting an incomplete total.
  const incomplete = calculateSessionTimingBreakdown({
    elapsedMs: 20_000,
    now: start + 20_000,
    messages: [
      { role: "assistant", createdAt: at(0), providerWaitMs: 1_000, modelStreamDurationMs: 2_000 },
      {
        role: "tool",
        createdAt: at(3_000),
        toolCompletedAt: at(6_000),
        toolDurationMs: 3_000,
        toolStatus: "success",
        toolCallId: "call-bash",
        toolName: "Bash",
      },
      {
        role: "tool",
        createdAt: at(9_000),
        toolStatus: "success",
        toolCallId: "call-read",
        toolName: "Read",
      },
    ],
  });
  assert.equal(incomplete.toolCallMs, undefined);
  assert.equal(incomplete.toolCallPercent, undefined);
});

test("session timing uses legacy model durations and live request/stream timers", () => {
  const start = Date.parse("2026-10-01T00:00:00.000Z");
  const breakdown = calculateSessionTimingBreakdown({
    elapsedMs: 10_000,
    now: start + 10_000,
    activeNetworkRequestStartedAt: start + 8_000,
    messages: [
      {
        role: "assistant",
        createdAt: new Date(start + 7_000).toISOString(),
        status: "streaming",
        providerWaitMs: 250,
        modelStreamDurationMs: 500,
      },
      {
        role: "assistant",
        createdAt: new Date(start).toISOString(),
        responseDurationMs: 1_000,
      },
    ],
  });

  assert.deepEqual(breakdown, {
    networkRequestMs: 2_250,
    networkRequestPercent: 23,
    modelResponseMs: 4_500,
    modelResponsePercent: 45,
    toolCallMs: 0,
    toolCallPercent: 0,
    otherMs: 3_250,
    otherPercent: 32,
  });
});

test("timing shares always cover the whole session and add up to 100", () => {
  const start = Date.parse("2026-10-01T00:00:00.000Z");
  const at = (offsetMs) => new Date(start + offsetMs).toISOString();
  const breakdown = calculateSessionTimingBreakdown({
    elapsedMs: 10_000,
    now: start + 10_000,
    messages: [
      { role: "assistant", createdAt: at(0), providerWaitMs: 1_000, modelStreamDurationMs: 2_000 },
      { role: "tool", createdAt: at(3_000), toolCompletedAt: at(6_000), toolDurationMs: 3_000 },
    ],
  });
  const percents = [
    breakdown.networkRequestPercent,
    breakdown.modelResponsePercent,
    breakdown.toolCallPercent,
    breakdown.otherPercent,
  ];
  assert.equal(breakdown.otherMs, 4_000);
  assert.equal(percents.reduce((sum, value) => sum + value, 0), 100);
  assert.deepEqual(percents, [10, 20, 30, 40]);

  // Overlapping timers never claim more than the elapsed window; the split
  // still closes at 100 with no other time left over.
  const overlapping = calculateSessionTimingBreakdown({
    elapsedMs: 5_000,
    now: start + 5_000,
    messages: [
      { role: "assistant", createdAt: at(0), providerWaitMs: 3_000, modelStreamDurationMs: 3_000 },
    ],
  });
  assert.equal(overlapping.otherMs, 0);
  assert.deepEqual(
    [
      overlapping.networkRequestPercent,
      overlapping.modelResponsePercent,
      overlapping.toolCallPercent,
      overlapping.otherPercent,
    ],
    [50, 50, 0, 0],
  );

  // A session without any measured activity has no timing signal: the zero
  // placeholder tool row keeps a zero share, but no other-time row and no
  // closed 100% split may be invented for it.
  const empty = calculateSessionTimingBreakdown({
    elapsedMs: 5_000,
    now: start + 5_000,
    messages: [],
  });
  assert.deepEqual(empty, {
    toolCallMs: 0,
    toolCallPercent: 0,
  });
  for (const message of [
    { role: "user", createdAt: at(0) },
    { role: "assistant", createdAt: at(0) },
  ]) {
    const legacy = calculateSessionTimingBreakdown({
      elapsedMs: 5_000,
      now: start + 5_000,
      messages: [message],
    });
    assert.deepEqual(legacy, { toolCallMs: 0, toolCallPercent: 0 });
  }
});

test("percent apportionment closes at 100 or reports no split", () => {
  // Largest remainder: tenths of a percent decide the extra points, ties by
  // row order; the shares always add up to 100.
  assert.deepEqual(apportionPercentages([1_000, 2_000, 3_000, 4_000], 10_000), [10, 20, 30, 40]);
  assert.deepEqual(apportionPercentages([22.5, 45, 0, 32.5], 100), [23, 45, 0, 32]);
  assert.deepEqual(apportionPercentages([1, 1, 1], 3), [34, 33, 33]);
  // Overlapping or over-budget timers scale down to the elapsed window first.
  assert.deepEqual(apportionPercentages([3_000, 3_000, 0], 5_000), [50, 50, 0]);
  assert.deepEqual(apportionPercentages([30, 0, 0], 10), [100, 0, 0]);
  // No elapsed span or no closing weights: no closed split is reported.
  assert.equal(apportionPercentages([1_000], 0), undefined);
  assert.equal(apportionPercentages([1_000], -5), undefined);
  assert.equal(apportionPercentages([], 1_000), undefined);
  assert.equal(apportionPercentages([0, 0, 0], 1_000), undefined);
  assert.equal(apportionPercentages([10], 1_000), undefined);
  assert.equal(apportionPercentages([1, 1, 1], 1_000), undefined);
  assert.equal(apportionPercentages([100, 100], 1_000), undefined);
  assert.equal(apportionPercentages([100], Infinity), undefined);
  assert.equal(apportionPercentages([100], NaN), undefined);
  assert.deepEqual(apportionPercentages([NaN, 1_000], 1_000), [0, 100]);
  assert.deepEqual(apportionPercentages([-5, 600, 400], 1_000), [0, 60, 40]);
});

test("earlier timing pages include request, response, and tool metadata", async () => {
  const pages = new Map([
    [2_000, {
      messages: [{
        role: "assistant",
        createdAt: "2026-10-01T00:00:00.000Z",
        providerWaitMs: 700,
        modelStreamDurationMs: 1_200,
        usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125, operationId: "one" },
      }],
      messageStart: 1_000,
      hasMoreBefore: true,
    }],
    [1_000, {
      messages: [{
        role: "tool",
        createdAt: "2026-10-01T00:00:01.000Z",
        toolCompletedAt: "2026-10-01T00:00:03.000Z",
        toolDurationMs: 2_000,
      }],
      messageStart: 0,
      hasMoreBefore: false,
    }],
  ]);
  const reads = [];

  const totals = await loadEarlierSessionTiming(2_000, async (options) => {
    reads.push(options);
    return pages.get(options.messageBefore) ?? null;
  });

  assert.equal(totals.providerWaitMs, 700);
  assert.equal(totals.usage.totalTokens, 125);
  assert.equal(totals.modelResponseMs, 1_200);
  assert.equal(totals.toolMessageCount, 1);
  assert.equal(totals.toolTimingCount, 1);
  assert.deepEqual(totals.toolIntervals, [{
    start: Date.parse("2026-10-01T00:00:01.000Z"),
    end: Date.parse("2026-10-01T00:00:03.000Z"),
  }]);
  assert.deepEqual(reads.map((read) => read.messageBefore), [2_000, 1_000]);
});

test("an earlier history page of automatic completion rows aggregates into the tool totals (#3237)", () => {
  const start = Date.parse("2026-10-01T00:00:00.000Z");
  const at = (offsetMs) => new Date(start + offsetMs).toISOString();
  const earlierPage = [
    { role: "assistant", createdAt: at(0), providerWaitMs: 1_000, modelStreamDurationMs: 2_000 },
    {
      role: "tool",
      createdAt: at(3_000),
      toolStatus: "success",
      status: "complete",
      toolCallId: "background-completion-job-1",
      toolName: "BashOutput",
    },
  ];
  const recentPage = [
    {
      role: "tool",
      createdAt: at(10_000),
      toolCompletedAt: at(13_000),
      toolDurationMs: 3_000,
      toolStatus: "success",
      toolCallId: "call-bash",
      toolName: "Bash",
    },
  ];
  // The consumer folds pages with combineSessionTimingTotals after summing
  // each page separately; an automatic row on the earlier page must not make
  // the combined tool row unavailable.
  const combined = combineSessionTimingTotals(
    sumSessionTiming(earlierPage, start + 4_000),
    sumSessionTiming(recentPage, start + 15_000),
  );
  assert.equal(combined.toolMessageCount, 1);
  assert.equal(combined.toolTimingCount, 1);
});
