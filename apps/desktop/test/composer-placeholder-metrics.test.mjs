import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import {
  CODE_POINTS_PER_ESTIMATED_TOKEN,
  COMPOSER_TPS_REFRESH_MS,
  composerRuntimeMetrics,
  estimateOutputTokens,
  nextComposerTpsRefresh,
} from "../src/lib/composer-placeholder-metrics.ts";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("TPS refresh is capped at one second", () => {
  assert.equal(nextComposerTpsRefresh(1_000, undefined), 1_000);
  assert.equal(nextComposerTpsRefresh(1_500, 1_000), undefined);
  assert.equal(nextComposerTpsRefresh(2_000, 1_000), 2_000);
  assert.equal(COMPOSER_TPS_REFRESH_MS, 1_000);
});

test("streaming output tokens use the existing four code point estimate", () => {
  const message = { role: "assistant", content: "abcdefgh", thinking: "" };
  assert.equal(estimateOutputTokens(message), 2);
  assert.equal(CODE_POINTS_PER_ESTIMATED_TOKEN, 4);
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

test("runtime metrics expose TTFT before stream timing is available", () => {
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
  assert.deepEqual(metrics, { ttftMs: 1_200, estimated: true });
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

test("runtime metrics ignore completed turns and error rows", () => {
  assert.equal(
    composerRuntimeMetrics([
      {
        id: "a",
        role: "assistant",
        content: "abc",
        createdAt: "2026-01-01T00:00:00.000Z",
        status: "complete",
      },
    ]),
    undefined,
  );
  assert.equal(
    composerRuntimeMetrics([
      {
        id: "a",
        role: "assistant",
        content: "abc",
        createdAt: "2026-01-01T00:00:00.000Z",
        status: "streaming",
        error: { code: "TURN_ABORTED", message: "aborted", retriable: false },
      },
    ]),
    undefined,
  );
});

test("composer wires throttled metrics and vertical-rotation placeholder into the input", async () => {
  const [composer, composerInput, composerStyles] = await Promise.all([
    read("../src/components/Composer.tsx"),
    read("../src/features/chat/composer/ComposerInput.tsx"),
    read("../src/styles/composer.css"),
  ]);
  assert.match(composer, /useComposerPlaceholder\(/);
  assert.match(composer, /placeholderRuntimeMetrics/);
  assert.match(composerInput, /composer-placeholder-rotation/);
  assert.match(composerInput, /data-placeholder-index/);
  assert.match(composerStyles, /@keyframes composer-placeholder-rotate-in/);
  assert.match(composerStyles, /@keyframes composer-placeholder-rotate-out/);
  assert.match(composerStyles, /prefers-reduced-motion/);
});
