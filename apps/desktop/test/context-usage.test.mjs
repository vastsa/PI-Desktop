import assert from "node:assert/strict";
import test from "node:test";
import {
  aggregateToolTokenUsage,
  calculateCacheRate,
  calculateTokenRate,
  calculateContextUsage,
  contextOccupancyTokens,
  contextUsageLevel,
  contextUsageView,
  estimateResponseOutputTokens,
  estimateToolTokenUsage,
  modelContextCapacity,
  resolveContextUsageDisplay,
  resolveContextWindow,
  toolTokenUsage,
  turnUsageBreakdown,
  usageTokenTotal,
  settleStoppedAssistantMetrics,
} from "../src/lib/context-usage.ts";

test("context usage exposes the remaining ring percentage", () => {
  const context = calculateContextUsage(
    {
      inputTokens: 80,
      outputTokens: 20,
      totalTokens: 100,
    },
    128,
  );

  assert.equal(context.usedTokens, 100);
  assert.equal(context.remainingTokens, 28);
  assert.equal(context.usedPercent, 78);
  assert.equal(context.remainingPercent, 22);
  assert.equal(context.remainingRatio, 28 / 128);
});

test("context usage display preference picks the ring's leading figure", () => {
  const context = calculateContextUsage(
    { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
    128,
  );

  const remaining = contextUsageView(context, "remaining");
  assert.equal(remaining.percent, 22);
  assert.equal(remaining.tokens, 28);
  assert.equal(remaining.ratio, 28 / 128);

  const used = contextUsageView(context, "used");
  assert.equal(used.percent, 78);
  assert.equal(used.tokens, 100);
  assert.equal(used.ratio, 100 / 128);
});

test("an absent or unrecognised display value keeps the remaining default", () => {
  assert.equal(resolveContextUsageDisplay(undefined), "remaining");
  assert.equal(resolveContextUsageDisplay("used"), "used");
  assert.equal(resolveContextUsageDisplay("remaining"), "remaining");
  assert.equal(resolveContextUsageDisplay("bogus"), "remaining");
  assert.equal(resolveContextUsageDisplay(null), "remaining");
});

test("contextUsageLevel maps exact remaining-percentage boundaries to four severity tiers (#3114)", () => {
  assert.equal(contextUsageLevel(100), "comfortable");
  assert.equal(contextUsageLevel(31), "comfortable");
  assert.equal(contextUsageLevel(30), "caution");
  assert.equal(contextUsageLevel(16), "caution");
  assert.equal(contextUsageLevel(15), "warning");
  assert.equal(contextUsageLevel(11), "warning");
  assert.equal(contextUsageLevel(10), "critical");
  assert.equal(contextUsageLevel(1), "critical");
  assert.equal(contextUsageLevel(0), "critical");
  assert.equal(contextUsageLevel(-1), "critical");
  assert.equal(contextUsageLevel(Number.NaN), "comfortable");
});

test("context window prefers the selected model catalog over provider fallback", () => {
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
      {
        modelId: "gpt-5.6-luna",
        displayName: "GPT-5.6 Luna",
        providerId: "provider",
        contextWindow: 1_050_000,
        capabilities: ["text"],
        source: "discovered",
      },
    ],
  };
  const providers = [
    {
      id: "provider",
      contextWindow: 64_000,
      models: [
        {
          id: "gpt-5.6-luna",
          contextWindow: 128_000,
          contextWindowSource: "catalog",
          maxTokens: 8_192,
          thinkingLevels: [],
        },
      ],
    },
  ];

  assert.equal(
    resolveContextWindow("provider", "catalog-model", providerModels, providers),
    256_000,
  );
  assert.equal(
    resolveContextWindow("provider", "gpt-5.6-luna", providerModels, providers),
    1_050_000,
  );
  assert.equal(
    resolveContextWindow("provider", "unknown-model", providerModels, providers),
    128_000,
  );
});

test("context window does not use metadata for a different full wire id", () => {
  const providerModels = {
    provider: [{
      modelId: "model",
      displayName: "Bare model",
      providerId: "provider",
      contextWindow: 512_000,
      capabilities: ["text"],
      source: "discovered",
    }],
  };
  const providers = [{
    id: "provider",
    models: [{ id: "tenant/model", thinkingLevels: [] }],
  }];

  assert.equal(
    resolveContextWindow("provider", "tenant/model", providerModels, providers),
    128_000,
  );
  assert.equal(
    resolveContextWindow("provider", "model", providerModels, providers),
    512_000,
  );
});

test("context window matches full wire ids when provider is not selected", () => {
  const providerModels = {
    first: [{
      modelId: "model",
      displayName: "Bare model",
      providerId: "first",
      contextWindow: 512_000,
      capabilities: ["text"],
      source: "discovered",
    }],
    second: [{
      modelId: "tenant/model",
      displayName: "Routed model",
      providerId: "second",
      contextWindow: 256_000,
      capabilities: ["text"],
      source: "discovered",
    }],
  };

  assert.equal(resolveContextWindow(undefined, "tenant/model", providerModels, []), 256_000);
});

test("context window uses the selected binding before the model list loads", () => {
  const providers = [
    {
      id: "provider",
      contextWindow: 128_000,
      models: [
        {
          id: "gpt-5.6-luna",
          contextWindow: 1_050_000,
          maxTokens: 128_000,
          thinkingLevels: [],
        },
      ],
    },
  ];

  assert.equal(
    resolveContextWindow("provider", "gpt-5.6-luna", {}, providers),
    1_050_000,
  );
});

test("context window does not borrow a sibling route's configured binding", () => {
  const providers = [{
    id: "provider",
    contextWindow: 64_000,
    models: [
      { id: "model", contextWindow: 16_000, contextWindowSource: "user" },
      { id: " PROXY/MODEL ", contextWindow: 32_000, contextWindowSource: "user" },
    ],
  }];
  assert.equal(resolveContextWindow("provider", "proxy/model", {}, providers), 32_000);
  assert.equal(resolveContextWindow("provider", "model", {}, providers), 16_000);
  providers[0].models = [providers[0].models[0]];
  assert.equal(resolveContextWindow("provider", "proxy/model", {}, providers), 128_000);
  assert.equal(resolveContextWindow("other-provider", "model", {}, providers), 128_000);
});

test("context usage falls back to input and output when total is absent", () => {
  assert.equal(
    usageTokenTotal({ inputTokens: 12, outputTokens: 8, totalTokens: 0 }),
    20,
  );
});

test("occupancy sums last-request input, output, and cache, not reasoning twice", () => {
  const usage = {
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 80,
    cacheWriteTokens: 2,
    reasoningTokens: 3,
    totalTokens: 15,
  };
  // `outputTokens` already includes `reasoningTokens`, so occupancy is 97.
  assert.equal(contextOccupancyTokens(usage), 97);
  assert.equal(calculateContextUsage(usage, 200).usedTokens, 97);
  assert.equal(usageTokenTotal(usage), 15);
});

test("turn usage breakdown returns zeros for an absent usage", () => {
  assert.deepEqual(turnUsageBreakdown(undefined), {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
  });
});

test("turn usage breakdown sums the visual turn instead of the reported total", () => {
  const breakdown = turnUsageBreakdown({
    inputTokens: 3_214,
    outputTokens: 1_824,
    cacheReadTokens: 12_096,
    totalTokens: 17_000,
  });
  assert.deepEqual(breakdown, {
    inputTokens: 3_214,
    outputTokens: 1_824,
    cacheReadTokens: 12_096,
    cacheWriteTokens: 0,
    totalTokens: 17_134,
  });
});

test("turn usage breakdown includes cache writes but never adds reasoning again", () => {
  const breakdown = turnUsageBreakdown({
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 200,
    cacheWriteTokens: 25,
    reasoningTokens: 12,
    totalTokens: 150,
  });
  // Reasoning is already inside output, and the provider total is ignored.
  assert.deepEqual(breakdown, {
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 200,
    cacheWriteTokens: 25,
    totalTokens: 375,
  });
});

test("turn usage breakdown normalizes negative and fractional values", () => {
  const breakdown = turnUsageBreakdown({
    inputTokens: -5,
    outputTokens: 10.6,
    cacheReadTokens: 2.4,
    cacheWriteTokens: Number.NaN,
    totalTokens: 999,
  });
  assert.deepEqual(breakdown, {
    inputTokens: 0,
    outputTokens: 11,
    cacheReadTokens: 2,
    cacheWriteTokens: 0,
    totalTokens: 13,
  });
});

test("generation throughput uses provider output and stream duration", () => {
  assert.equal(calculateTokenRate(1_200, 4_000), 300);
  assert.equal(calculateTokenRate(0, 4_000), undefined);
  assert.equal(calculateTokenRate(1_200, undefined), undefined);
  assert.equal(calculateTokenRate(80, 800, {
    inputTokens: 20, outputTokens: 80, totalTokens: 100, modelCall: { durationMs: 1500 },
  }), 53.3);
});

test("stopped responses get immediate estimated output and duration metadata", () => {
  const message = {
    id: "assistant-1",
    role: "assistant",
    content: "Partial answer",
    thinking: "Reasoning",
    createdAt: "2026-08-11T00:00:00.000Z",
    status: "streaming",
  };
  assert.equal(estimateResponseOutputTokens(message), 6);
  assert.deepEqual(
    settleStoppedAssistantMetrics(message, Date.parse("2026-08-11T00:00:02.500Z")),
    {
      ...message,
      responseDurationMs: 2_500,
      responseOutputTokens: 6,
    },
  );
});

test("cache rate measures cached prompt tokens against the full prompt", () => {
  assert.equal(calculateCacheRate(100, 300), 75);
  assert.equal(calculateCacheRate(100, 300, 100), 60);
  assert.equal(calculateCacheRate(100, 0), 0);
  assert.equal(calculateCacheRate(0, 100), 100);
  assert.equal(calculateCacheRate(100, undefined), undefined);
  assert.equal(calculateCacheRate(0, 0), undefined);
});

test("tool usage exposes argument and result estimates", () => {
  const message = {
    id: "tool-1",
    role: "tool",
    content: "result text",
    createdAt: new Date().toISOString(),
    toolName: "read",
    toolArgs: { path: "src/index.ts" },
    toolResult: { content: [{ type: "text", text: "result text" }] },
  };
  const usage = estimateToolTokenUsage(message);

  assert.ok(usage.argumentTokens > 0);
  assert.ok(usage.resultTokens > 0);
  assert.equal(usage.totalTokens, usage.argumentTokens + usage.resultTokens);
  assert.equal(usage.estimated, true);
  assert.deepEqual(toolTokenUsage({ ...message, toolUsage: usage }), usage);
});

test("tool usage aggregates repeated calls in first-seen order", () => {
  const messages = [
    {
      id: "tool-1",
      role: "tool",
      content: "first result",
      createdAt: new Date().toISOString(),
      toolName: "read",
      toolUsage: {
        argumentTokens: 10,
        resultTokens: 20,
        totalTokens: 30,
        estimated: true,
      },
      toolDurationMs: 100,
    },
    {
      id: "tool-2",
      role: "tool",
      content: "second result",
      createdAt: new Date().toISOString(),
      toolName: "bash",
      toolUsage: {
        argumentTokens: 4,
        resultTokens: 6,
        totalTokens: 10,
        estimated: true,
      },
      toolDurationMs: 250,
    },
    {
      id: "tool-3",
      role: "tool",
      content: "third result",
      createdAt: new Date().toISOString(),
      toolName: "read",
      toolUsage: {
        argumentTokens: 7,
        resultTokens: 13,
        totalTokens: 20,
        estimated: true,
      },
      toolDurationMs: 300,
    },
  ];

  assert.deepEqual(aggregateToolTokenUsage(messages), [
    {
      toolName: "read",
      callCount: 2,
      argumentTokens: 17,
      resultTokens: 33,
      totalTokens: 50,
      durationMs: 400,
      estimated: true,
    },
    {
      toolName: "bash",
      callCount: 1,
      argumentTokens: 4,
      resultTokens: 6,
      totalTokens: 10,
      durationMs: 250,
      estimated: true,
    },
  ]);
});

test("live probe wins for catalog-owned bindings, manual override wins for user bindings", () => {
  const providerModels = { infernix: [{ modelId: "muse", contextWindow: 800_000 }] };
  const autoProvider = { id: "infernix", models: [{ id: "muse", contextWindow: 1_048_576, contextWindowSource: "catalog" }] };
  const manualProvider = { id: "infernix", models: [{ id: "muse", contextWindow: 1_048_576, contextWindowSource: "user" }] };
  assert.equal(resolveContextWindow("infernix", "muse", providerModels, [autoProvider]), 800_000);
  assert.equal(resolveContextWindow("infernix", "muse", providerModels, [manualProvider]), 1_048_576);
});

test("user and legacy context windows above models.dev metadata are honored without clamping", () => {
  const astraMeta = {
    modelId: "gpt-6.3-astra",
    catalogSource: "models.dev",
    contextWindow: 272_000,
    limit: { context: 272_000, input: 272_000, output: 128_000 },
  };
  const providerModels = { codex: [astraMeta] };
  const userProvider = {
    id: "codex",
    models: [{ id: "gpt-6.3-astra", contextWindow: 1_000_000, contextWindowSource: "user" }],
  };
  const userCap = modelContextCapacity(userProvider, "gpt-6.3-astra", astraMeta);
  assert.equal(userCap?.ceiling, 1_000_000);
  assert.equal(userCap?.effectiveWindow, 1_000_000);
  assert.equal(userCap?.inputLimit, 1_000_000);
  assert.equal(resolveContextWindow("codex", "gpt-6.3-astra", providerModels, [userProvider]), 1_000_000);

  const userPercentProvider = {
    id: "codex",
    models: [{ id: "gpt-6.3-astra", contextWindow: 1_000_000, contextWindowSource: "user", contextWindowPercent: 50 }],
  };
  const percentCap = modelContextCapacity(userPercentProvider, "gpt-6.3-astra", astraMeta);
  assert.equal(percentCap?.ceiling, 1_000_000);
  assert.equal(percentCap?.effectiveWindow, 500_000);
  assert.equal(percentCap?.inputLimit, 500_000);

  const catalogProvider = {
    id: "codex",
    models: [{ id: "gpt-6.3-astra", contextWindow: 1_000_000, contextWindowSource: "catalog" }],
  };
  const catalogCap = modelContextCapacity(catalogProvider, "gpt-6.3-astra", astraMeta);
  assert.equal(catalogCap?.ceiling, 272_000);
  assert.equal(catalogCap?.effectiveWindow, 272_000);
  assert.equal(resolveContextWindow("codex", "gpt-6.3-astra", providerModels, [catalogProvider]), 272_000);

  const legacyProvider = {
    id: "codex",
    models: [{ id: "gpt-6.3-astra", contextWindow: 1_000_000 }],
  };
  const legacyCap = modelContextCapacity(legacyProvider, "gpt-6.3-astra", astraMeta);
  assert.equal(legacyCap?.ceiling, 1_000_000);
  assert.equal(legacyCap?.effectiveWindow, 1_000_000);
  assert.equal(resolveContextWindow("codex", "gpt-6.3-astra", providerModels, [legacyProvider]), 1_000_000);
});
