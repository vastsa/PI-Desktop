import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import {
  CODE_POINTS_PER_ESTIMATED_TOKEN,
  COMPOSER_TPS_AVERAGE_WINDOW,
  COMPOSER_TPS_REFRESH_MS,
  composerRuntimeMetrics,
  estimateOutputTokens,
  nextComposerTpsRefresh,
} from "../src/lib/composer-placeholder-metrics.ts";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("TPS refresh is capped at one second and fallback window is 5 requests", () => {
  assert.equal(nextComposerTpsRefresh(1_000, undefined), 1_000);
  assert.equal(nextComposerTpsRefresh(1_500, 1_000), undefined);
  assert.equal(nextComposerTpsRefresh(2_000, 1_000), 2_000);
  assert.equal(COMPOSER_TPS_REFRESH_MS, 1_000);
  assert.equal(COMPOSER_TPS_AVERAGE_WINDOW, 5);
});

test("streaming output tokens use the existing four code point estimate", () => {
  const message = { role: "assistant", content: "abcdefgh", thinking: "" };
  assert.equal(estimateOutputTokens(message), 2);
  assert.equal(CODE_POINTS_PER_ESTIMATED_TOKEN, 4);
});

test("round start defaults to 0s TTFT and 0 TPS before the first response arrives", () => {
  assert.deepEqual(
    composerRuntimeMetrics([
      {
        id: "u1",
        role: "user",
        content: "hello",
        createdAt: "2026-01-01T00:00:00.000Z",
        status: "complete",
      },
    ]),
    { ttftMs: 0, tps: 0, estimated: false },
  );
});

test("runtime metrics use exact output when provider usage is present", () => {
  const metrics = composerRuntimeMetrics([
    {
      id: "a",
      role: "assistant",
      content: "abcdefgh",
      createdAt: "2026-01-01T00:00:00.000Z",
      status: "streaming",
      providerWaitMs: 1_200,
      modelStreamDurationMs: 2_000,
      usage: { inputTokens: 10, outputTokens: 80, totalTokens: 90 },
    },
  ]);
  assert.deepEqual(metrics, { ttftMs: 1_200, tps: 40, estimated: false });
});

test("runtime metrics expose TTFT immediately and default TPS to 0 before first sample", () => {
  const createdAt = "2026-01-01T00:00:00.000Z";
  const metrics = composerRuntimeMetrics(
    [{
      id: "a",
      role: "assistant",
      content: "abcdefgh",
      createdAt,
      status: "streaming",
      providerWaitMs: 1_200,
    }],
    Date.parse(createdAt),
  );
  assert.deepEqual(metrics, { ttftMs: 1_200, tps: 0, estimated: false });
});

test("runtime metrics fall back to estimated output and mark it estimated", () => {
  const metrics = composerRuntimeMetrics([
    {
      id: "a",
      role: "assistant",
      content: "abcdefgh",
      createdAt: "2026-01-01T00:00:00.000Z",
      status: "streaming",
      providerWaitMs: 900,
      modelStreamDurationMs: 1_000,
    },
  ]);
  assert.deepEqual(metrics, { ttftMs: 900, tps: 2, estimated: true });
});

test("runtime metrics estimate live TPS from the streaming message creation time", () => {
  const createdAtMs = Date.parse("2026-01-01T00:00:00.000Z");
  const metrics = composerRuntimeMetrics(
    [
      {
        id: "a",
        role: "assistant",
        content: "abcdefghijklmnopqrstuvwxyz",
        createdAt: "2026-01-01T00:00:00.000Z",
        status: "streaming",
        providerWaitMs: 700,
      },
    ],
    createdAtMs + 5_000,
  );
  assert.deepEqual(metrics, { ttftMs: 700, tps: 1, estimated: true });
});

test("multi-request round keeps round-average TTFT and falls back to recent average TPS when not streaming", () => {
  const now = Date.parse("2026-01-01T00:00:10.000Z");
  const baseRound = [
    {
      id: "u1",
      role: "user",
      content: "run checks",
      createdAt: "2026-01-01T00:00:00.000Z",
      status: "complete",
    },
    {
      id: "a1",
      role: "assistant",
      content: "checking",
      createdAt: "2026-01-01T00:00:01.000Z",
      status: "complete",
      providerWaitMs: 1_200,
      modelStreamDurationMs: 2_000,
      usage: { inputTokens: 10, outputTokens: 80, totalTokens: 90 },
    },
    {
      id: "t1",
      role: "tool",
      content: "ok",
      createdAt: "2026-01-01T00:00:03.000Z",
      toolStatus: "running",
    },
  ];

  // During tool execution / waiting for request #2: keep request #1's TTFT and TPS.
  assert.deepEqual(composerRuntimeMetrics(baseRound, now), {
    ttftMs: 1_200,
    tps: 40,
    estimated: false,
  });

  // When request #2 starts streaming at t=0 (no live TPS yet):
  // TTFT updates to the round average (1200+800)/2 = 1000, TPS falls back to request #1's average (40).
  const req2Start = [
    ...baseRound,
    {
      id: "a2",
      role: "assistant",
      content: "",
      createdAt: new Date(now).toISOString(),
      status: "streaming",
      providerWaitMs: 800,
    },
  ];
  assert.deepEqual(composerRuntimeMetrics(req2Start, now), {
    ttftMs: 1_000,
    tps: 40,
    estimated: false,
  });

  // Once request #2 streams text, live TPS takes over while TTFT remains the round average.
  const req2Streaming = [
    ...baseRound,
    {
      id: "a2",
      role: "assistant",
      content: "a".repeat(100), // 25 estimated tokens
      createdAt: new Date(now).toISOString(),
      status: "streaming",
      providerWaitMs: 800,
    },
  ];
  assert.deepEqual(composerRuntimeMetrics(req2Streaming, now + 1_000), {
    ttftMs: 1_000,
    tps: 25,
    estimated: true,
  });

  // When request #2 completes and tool #2 runs, fallback TPS is token-weighted across completed requests.
  const req2Complete = [
    ...baseRound,
    {
      id: "a2",
      role: "assistant",
      content: "done",
      createdAt: new Date(now).toISOString(),
      status: "complete",
      providerWaitMs: 800,
      modelStreamDurationMs: 3_000,
      usage: { inputTokens: 10, outputTokens: 90, totalTokens: 100 },
    },
  ];
  // (80 + 90) / (2s + 3s) = 34 tokens/s
  assert.deepEqual(composerRuntimeMetrics(req2Complete, now + 4_000), {
    ttftMs: 1_000,
    tps: 34,
    estimated: false,
  });
});

test("long rounds average TTFT across the full round and cap fallback TPS at the last 5 completed requests", () => {
  const messages = [
    {
      id: "u1",
      role: "user",
      content: "long task",
      createdAt: "2026-01-01T00:00:00.000Z",
      status: "complete",
    },
    // First 2 requests: slow TTFT (2000ms), fast TPS (100 tok/s) -> included in TTFT avg, outside last-5 TPS window
    ...[0, 1].map((idx) => ({
      id: `early-${idx}`,
      role: "assistant",
      content: "early",
      createdAt: "2026-01-01T00:00:01.000Z",
      status: "complete",
      providerWaitMs: 2_000,
      modelStreamDurationMs: 1_000,
      usage: { inputTokens: 10, outputTokens: 100, totalTokens: 110 },
    })),
    // Last 5 requests: TTFT 600ms, TPS 20 tok/s -> defines the last-5 TPS average
    ...[0, 1, 2, 3, 4].map((idx) => ({
      id: `recent-${idx}`,
      role: "assistant",
      content: "recent",
      createdAt: "2026-01-01T00:00:02.000Z",
      status: "complete",
      providerWaitMs: 600,
      modelStreamDurationMs: 2_000,
      usage: { inputTokens: 10, outputTokens: 40, totalTokens: 50 },
    })),
  ];
  // TTFT average across all 7 requests: (2*2000 + 5*600) / 7 = 7000 / 7 = 1000
  // Fallback TPS across last 5 requests: (5*40) / (5*2s) = 200 / 10 = 20
  assert.deepEqual(composerRuntimeMetrics(messages), {
    ttftMs: 1_000,
    tps: 20,
    estimated: false,
  });
});

test("runtime metrics isolate rounds, preserve steering input, and ignore error/aborted/subagent rows", () => {
  const prevRound = [
    {
      id: "u1",
      role: "user",
      content: "round 1",
      createdAt: "2026-01-01T00:00:00.000Z",
      status: "complete",
    },
    {
      id: "a1",
      turnId: "turn-1",
      role: "assistant",
      content: "reply 1",
      createdAt: "2026-01-01T00:00:01.000Z",
      status: "complete",
      providerWaitMs: 2_000,
      modelStreamDurationMs: 1_000,
      usage: { inputTokens: 10, outputTokens: 100, totalTokens: 110 },
    },
  ];

  // Starting a new round resets to 0 defaults.
  assert.deepEqual(
    composerRuntimeMetrics([
      ...prevRound,
      {
        id: "u2",
        role: "user",
        content: "round 2",
        createdAt: "2026-01-01T00:00:10.000Z",
        status: "complete",
      },
    ]),
    { ttftMs: 0, tps: 0, estimated: false },
  );

  // Starting a new turnId without a new user message also resets to 0 defaults.
  assert.deepEqual(composerRuntimeMetrics(prevRound, Date.now(), "turn-2"), {
    ttftMs: 0,
    tps: 0,
    estimated: false,
  });

  // Steering user messages stay in the same round; error, aborted, and subagent rows are ignored.
  assert.deepEqual(
    composerRuntimeMetrics([
      ...prevRound,
      {
        id: "u-steer",
        role: "user",
        steering: true,
        content: "focus on tests",
        createdAt: "2026-01-01T00:00:02.000Z",
        status: "complete",
      },
      {
        id: "sub-a",
        turnId: "turn-1",
        role: "assistant",
        parentToolCallId: "task-1",
        content: "subagent",
        createdAt: "2026-01-01T00:00:03.000Z",
        status: "complete",
        providerWaitMs: 100,
        modelStreamDurationMs: 1_000,
        usage: { inputTokens: 10, outputTokens: 500, totalTokens: 510 },
      },
      {
        id: "err-a",
        turnId: "turn-1",
        role: "assistant",
        content: "abc",
        createdAt: "2026-01-01T00:00:04.000Z",
        status: "streaming",
        providerWaitMs: 5_000,
        error: { code: "TURN_ABORTED", message: "aborted", retriable: false },
      },
    ]),
    { ttftMs: 2_000, tps: 100, estimated: false },
  );
});

test("composer wires throttled metrics without flicker keys or measuring placeholders", async () => {
  const [composer, composerInput, composerStyles] = await Promise.all([
    read("../src/components/Composer.tsx"),
    read("../src/features/chat/composer/ComposerInput.tsx"),
    read("../src/styles/composer.css"),
  ]);
  assert.match(composer, /useComposerPlaceholder\(/);
  assert.match(composer, /placeholderRuntimeMetrics/);
  assert.doesNotMatch(composer, /placeholderRuntimeWaiting/);
  assert.doesNotMatch(composer, /placeholderRuntimeMetricsTpsWaiting/);
  assert.match(composer, /isRunning\s*\?\s*`\$\{variant\}-runtime`/);
  assert.match(composerInput, /composer-placeholder-rotation/);
  assert.match(composerInput, /data-placeholder-index/);
  assert.match(composerStyles, /@keyframes composer-placeholder-rotate-in/);
  assert.match(composerStyles, /@keyframes composer-placeholder-rotate-out/);
  assert.match(composerStyles, /prefers-reduced-motion/);
});
