import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { latestTurnContextInspector } = await import(
  "../src/lib/latest-turn-context.ts"
);

const providerModels = {
  provider: [
    {
      modelId: "catalog-model",
      displayName: "Catalog model",
      providerId: "provider",
      contextWindow: 256_000,
      capabilities: ["text"],
      source: "discovered",
    },
  ],
};
const providers = [{ id: "provider", contextWindow: 64_000, models: [] }];

test("the same transcript follows the selected cap, reset, threshold and checkpoint occupancy", async () => {
  const { autoCompactLine, composerContextUsage, contextUsageLevel } = await import("../src/lib/context-usage.ts");
  const current = { providerId: "provider", modelId: "new" };
  const messages = [message("u", "user", "start"), message("a", "assistant", "done", {
    ...current, usage: { inputTokens: 167_000, outputTokens: 1_000, totalTokens: 168_000 },
  })];
  const inspect = (percent, compactions) => latestTurnContextInspector(messages, providerModels, [{
    id: "provider", models: [{ id: "new", contextWindow: 1_000_000, contextWindowSource: "catalog", contextWindowPercent: percent }],
  }], compactions, current);
  const narrowed = inspect(20);
  assert.equal(narrowed.ceilingContextWindow, 1_000_000);
  assert.equal(composerContextUsage(narrowed).remainingPercent, 16);
  const tight = inspect(15);
  assert.equal(contextUsageLevel(composerContextUsage(tight).remainingPercent), "critical");
  assert.equal(autoCompactLine(tight.inputLimit), 127_500);
  assert.equal(autoCompactLine(tight.inputLimit, "codex"), 135_000);
  assert.equal(autoCompactLine(tight.inputLimit, "codex", false), undefined);
  assert.equal(composerContextUsage(inspect(15, [{ throughMessageId: "a", contextTokens: 30_000 }])).remainingPercent, 80);
  assert.equal(inspect(100).contextWindow, 1_000_000);
  assert.equal(inspect(100).ceilingContextWindow, undefined);
});

test("a prior model's cap does not follow a switch to an uncapped model", () => {
  const messages = [message("a", "assistant", "done", {
    providerId: "provider", modelId: "old", usage: { inputTokens: 150_000, outputTokens: 500 },
  })];
  const result = latestTurnContextInspector(messages, providerModels, [{
    id: "provider", models: [{ id: "old", contextWindow: 1_000_000, contextWindowPercent: 20 }],
  }], undefined, { providerId: "provider", modelId: "catalog-model" });
  assert.equal(result.contextWindow, 256_000);
  assert.equal(result.contextWindowPercent, undefined);
});

function message(id, role, content, extra = {}) {
  return {
    id,
    role,
    content,
    createdAt: "2026-09-08T00:00:00.000Z",
    ...extra,
  };
}

test("latest turn inspector returns nothing without parent usage", () => {
  assert.equal(latestTurnContextInspector([], providerModels, providers), undefined);
  assert.equal(
    latestTurnContextInspector(
      [
        message("u1", "user", "hi"),
        message("a1", "assistant", "hello"),
        message("delegate", "assistant", "nested", {
          parentToolCallId: "task-1",
          usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
        }),
        message("nested", "assistant", "nested", {
          nestedParentToolCallId: "task-2",
          usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 },
        }),
      ],
      providerModels,
      providers,
    ),
    undefined,
  );
});

test("latest turn inspector keeps the newest usage-bearing turn", () => {
  const completed = message("a1", "assistant", "hello", {
    createdAt: "2026-09-08T00:00:01.000Z",
    providerId: "provider",
    modelId: "catalog-model",
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    responseDurationMs: 1000,
    responseOutputTokens: 5,
  });
  const streaming = message("a2", "assistant", "partial", {
    createdAt: "2026-09-08T00:00:03.000Z",
    status: "streaming",
  });
  const inspector = latestTurnContextInspector(
    [
      message("u1", "user", "hi", { createdAt: "2026-09-08T00:00:00.000Z" }),
      completed,
      message("u2", "user", "again", { createdAt: "2026-09-08T00:00:02.000Z" }),
      streaming,
    ],
    providerModels,
    providers,
  );

  assert.equal(inspector?.usage.totalTokens, 15);
  assert.equal(inspector?.turnUsage.totalTokens, 15);
  assert.equal(inspector?.contextWindow, 256_000);
  assert.equal(inspector?.responseDurationMs, 1000);
  assert.equal(inspector?.tools.length, 0);
});

test("latest turn inspector ignores later subagent usage", () => {
  const inspector = latestTurnContextInspector(
    [
      message("u1", "user", "delegate"),
      message("a1", "assistant", "working", {
        providerId: "provider",
        modelId: "catalog-model",
        usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
        responseDurationMs: 2000,
        responseOutputTokens: 20,
      }),
      message("task", "tool", "spawned", {
        toolName: "Task",
        toolCallId: "task-1",
      }),
      message("delegate", "assistant", "done", {
        parentToolCallId: "task-1",
        providerId: "provider",
        modelId: "catalog-model",
        usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 },
        responseDurationMs: 100,
        responseOutputTokens: 1,
      }),
    ],
    providerModels,
    providers,
  );

  assert.equal(inspector?.usage.totalTokens, 100);
  assert.equal(inspector?.responseDurationMs, 2000);
  assert.equal(inspector?.tools.map((tool) => tool.toolName).join(","), "Task");
});

test("latest turn inspector keeps the usage-bearing turn's tools over a later stream", () => {
  const inspector = latestTurnContextInspector(
    [
      message("u1", "user", "read it"),
      message("a1", "assistant", "reading", {
        providerId: "provider",
        modelId: "catalog-model",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        responseDurationMs: 1000,
        responseOutputTokens: 5,
      }),
      message("read", "tool", "ok", { toolName: "Read", toolCallId: "read-1" }),
      message("u2", "user", "again"),
      message("a2", "assistant", "partial", { status: "streaming" }),
      message("bash", "tool", "", {
        toolName: "Bash",
        toolCallId: "bash-1",
        toolStatus: "running",
      }),
    ],
    providerModels,
    providers,
  );

  assert.equal(inspector?.usage.totalTokens, 15);
  assert.equal(inspector?.tools.map((tool) => tool.toolName).join(","), "Read");
  assert.equal(inspector?.responseDurationMs, 1000);
});

test("latest turn inspector does not merge compaction-split assistant turns", () => {
  const inspector = latestTurnContextInspector(
    [
      message("u1", "user", "overflow"),
      message("a1", "assistant", "failed", {
        providerId: "provider",
        modelId: "catalog-model",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      }),
      message("a2", "assistant", "retried", {
        providerId: "provider",
        modelId: "catalog-model",
        usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28 },
        responseDurationMs: 1500,
        responseOutputTokens: 8,
      }),
    ],
    providerModels,
    providers,
    [
      {
        id: "mark-1",
        generation: 1,
        summaryTokens: 40,
        throughMessageId: "a1",
        summarized: true,
      },
    ],
  );

  assert.equal(inspector?.usage.totalTokens, 28);
  assert.equal(inspector?.turnUsage.totalTokens, 28);
  assert.equal(inspector?.responseDurationMs, 1500);
});

test("latest turn inspector keeps last-request usage beside the turn sum", () => {
  const inspector = latestTurnContextInspector(
    [
      message("u1", "user", "read it"),
      message("a1", "assistant", "reading", {
        providerId: "provider",
        modelId: "catalog-model",
        usage: {
          inputTokens: 50_000,
          outputTokens: 1_000,
          cacheReadTokens: 1_500,
          totalTokens: 52_500,
        },
      }),
      message("read", "tool", "ok", { toolName: "Read", toolCallId: "read-1" }),
      message("a2", "assistant", "done", {
        providerId: "provider",
        modelId: "catalog-model",
        usage: {
          inputTokens: 7_300,
          outputTokens: 800,
          cacheReadTokens: 50_000,
          totalTokens: 58_100,
        },
      }),
    ],
    providerModels,
    providers,
  );

  assert.equal(inspector?.usage.cacheReadTokens, 50_000);
  assert.equal(inspector?.usage.inputTokens, 7_300);
  assert.equal(inspector?.turnUsage.cacheReadTokens, 51_500);
  assert.equal(inspector?.turnUsage.inputTokens, 57_300);
});

test("latest turn inspector includes filtered placeholder-thinking replies in turn totals (#2999)", () => {
  const placeholder = "[reasoning not retained for this turn]";
  const mixed = latestTurnContextInspector(
    [
      message("u1", "user", "investigate"),
      message("h1", "assistant", "", {
        thinking: placeholder,
        providerId: "provider",
        modelId: "catalog-model",
        status: "complete",
        responseDurationMs: 1_200,
        usage: { operationId: "op-1", aggregation: "operation", inputTokens: 100, outputTokens: 300, totalTokens: 400 },
      }),
      message("read", "tool", "ok", { toolName: "Read", toolCallId: "read-1" }),
      message("a1", "assistant", "done", {
        providerId: "provider",
        modelId: "catalog-model",
        status: "complete",
        responseDurationMs: 800,
        usage: { operationId: "op-2", aggregation: "operation", inputTokens: 200, outputTokens: 50, totalTokens: 250 },
      }),
    ],
    providerModels,
    providers,
  );
  assert.equal(mixed?.usage.totalTokens, 250);
  assert.equal(mixed?.turnUsage.totalTokens, 650);
  assert.equal(mixed?.turnUsage.outputTokens, 350);
  assert.equal(mixed?.responseDurationMs, 2_000);

  // Hidden-only turn with multiple placeholder-thinking replies aggregates all of them.
  const hiddenOnly = latestTurnContextInspector(
    [
      message("u1", "user", "first"),
      message("old", "assistant", "earlier", {
        providerId: "provider",
        modelId: "catalog-model",
        status: "complete",
        responseDurationMs: 100,
        usage: { operationId: "op-old", aggregation: "operation", inputTokens: 5, outputTokens: 5, totalTokens: 10 },
      }),
      message("u2", "user", "second"),
      message("h1", "assistant", "", {
        thinking: placeholder,
        providerId: "provider",
        modelId: "catalog-model",
        status: "complete",
        responseDurationMs: 700,
        usage: { operationId: "op-h1", aggregation: "operation", inputTokens: 50, outputTokens: 120, totalTokens: 170 },
      }),
      message("h2", "assistant", "", {
        thinking: placeholder,
        providerId: "provider",
        modelId: "catalog-model",
        status: "complete",
        responseDurationMs: 300,
        usage: { operationId: "op-h2", aggregation: "operation", inputTokens: 60, outputTokens: 80, totalTokens: 140 },
      }),
    ],
    providerModels,
    providers,
  );
  assert.equal(hiddenOnly?.usage.totalTokens, 140);
  assert.equal(hiddenOnly?.turnUsage.totalTokens, 310);
  assert.equal(hiddenOnly?.turnUsage.outputTokens, 200);
  assert.equal(hiddenOnly?.responseDurationMs, 1_000);
});

test("live probed window overrides catalog binding, not a user override", () => {
  const completed = message("a1", "assistant", "hello", {
    createdAt: "2026-09-08T00:00:01.000Z",
    providerId: "provider",
    modelId: "catalog-model",
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  });
  const messages = [message("u1", "user", "hi"), completed];
  const autoProviders = [{ id: "provider", contextWindow: 64_000, models: [{ id: "catalog-model", contextWindow: 1_048_576, contextWindowSource: "catalog" }] }];
  const manualProviders = [{ id: "provider", contextWindow: 64_000, models: [{ id: "catalog-model", contextWindow: 1_048_576, contextWindowSource: "user" }] }];
  assert.equal(latestTurnContextInspector(messages, providerModels, autoProviders, undefined, undefined, { "provider:catalog-model": 800_000 }).contextWindow, 800_000);
  assert.equal(latestTurnContextInspector(messages, providerModels, manualProviders, undefined, undefined, { "provider:catalog-model": 800_000 }).contextWindow, 1_048_576);
});
