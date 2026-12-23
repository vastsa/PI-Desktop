import { describe, expect, it } from "vitest";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  AUTO_COMPACTION_TRIGGER_RATIO,
  automaticCompactionThresholdFor,
  COMPACTION_MAX_KEEP_RECENT_TOKENS,
  COMPACTION_MIN_KEEP_RECENT_TOKENS,
  COMPACTION_RETAINED_USER_MESSAGE_MAX_TOKENS,
  contextBudgetFor,
  contextBudgetLimitsFor,
  retainedUserMessageBudget,
} from "./context-budget.js";
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
} from "./provider-binding.js";

describe("contextBudgetFor", () => {
  it("derives separated hard limit and PI-Desktop automatic trigger independent of maxTokens", () => {
    expect(contextBudgetFor({ contextWindow: 256_000, maxTokens: 32_000 }, []))
      .toEqual({
        tokens: 0,
        contextWindow: 256_000,
        inputLimit: 256_000,
        hardLimit: 243_200,
        autoCompactAt: 217_600,
        requestHeadroom: 12_800,
        keepRecentTokens: 48_640,
      });
  });

  it("derives distinct PI-Desktop and Codex automatic compaction thresholds across windows", () => {
    const cases: Array<{ window: number; piDesktop: number; codex: number }> = [
      { window: 32_000, piDesktop: 24_000, codex: 28_800 },
      { window: 64_000, piDesktop: 48_000, codex: 57_600 },
      { window: 128_000, piDesktop: 108_800, codex: 115_200 },
      { window: 200_000, piDesktop: 170_000, codex: 180_000 },
      { window: 272_000, piDesktop: 231_200, codex: 244_800 },
      { window: 400_000, piDesktop: 340_000, codex: 360_000 },
      { window: 1_000_000, piDesktop: 850_000, codex: 900_000 },
    ];
    for (const { window, piDesktop, codex } of cases) {
      const defaultLimits = contextBudgetLimitsFor({ contextWindow: window, maxTokens: 105_000 });
      const piLimits = contextBudgetLimitsFor({ contextWindow: window, maxTokens: 105_000 }, "pi-desktop");
      const codexLimits = contextBudgetLimitsFor({ contextWindow: window, maxTokens: 105_000 }, "codex");

      expect(defaultLimits).toEqual(piLimits);
      expect(automaticCompactionThresholdFor(piLimits)).toBe(piDesktop);
      expect(automaticCompactionThresholdFor(codexLimits)).toBe(codex);
      expect(automaticCompactionThresholdFor(piLimits, "codex")).toBe(codex);
      expect(piLimits.autoCompactAt).toBeLessThan(piLimits.hardLimit);
      expect(codexLimits.autoCompactAt).toBeLessThan(codexLimits.hardLimit);
      // Host hard limit is strategy-independent.
      expect(piLimits.hardLimit).toBe(codexLimits.hardLimit);
    }
    expect(AUTO_COMPACTION_TRIGGER_RATIO).toBe(0.9);
    expect(automaticCompactionThresholdFor({ hardLimit: 1 })).toBe(1);
  });

  it.each([8_192, 16_384, 32_768, 65_536, 105_000, 500_000, undefined, Number.NaN, 0])(
    "keeps 272K auto-compaction thresholds and hard limit invariant for maxTokens=%s",
    (maxTokens) => {
      const piLimits = contextBudgetLimitsFor({ contextWindow: 272_000, maxTokens }, "pi-desktop");
      const codexLimits = contextBudgetLimitsFor({ contextWindow: 272_000, maxTokens }, "codex");
      expect(piLimits.autoCompactAt).toBe(231_200);
      expect(codexLimits.autoCompactAt).toBe(244_800);
      expect(piLimits.hardLimit).toBe(258_400);
      expect(codexLimits.hardLimit).toBe(258_400);
      expect(Number.isNaN(piLimits.autoCompactAt)).toBe(false);
      expect(Number.isNaN(piLimits.hardLimit)).toBe(false);
    },
  );

  it("handles non-round context windows and independent input limits accurately", () => {
    const nonRoundPi = contextBudgetLimitsFor({ contextWindow: 131_072, maxTokens: 32_768 }, "pi-desktop");
    const nonRoundCodex = contextBudgetLimitsFor({ contextWindow: 131_072, maxTokens: 32_768 }, "codex");
    expect(Number.isInteger(nonRoundPi.autoCompactAt)).toBe(true);
    expect(nonRoundPi.autoCompactAt).toBe(131_072 - Math.floor(131_072 * 0.15));
    expect(nonRoundCodex.autoCompactAt).toBe(Math.floor(131_072 * 0.9));

    // Independent input limit (e.g. models.dev limit.input < contextWindow)
    const inputCappedPi = contextBudgetLimitsFor(
      { contextWindow: 272_000, limit: { input: 200_000 }, maxTokens: 105_000 },
      "pi-desktop",
    );
    const inputCappedCodex = contextBudgetLimitsFor(
      { contextWindow: 272_000, inputLimit: 200_000, maxTokens: 105_000 },
      "codex",
    );
    expect(inputCappedPi.contextWindow).toBe(272_000);
    expect(inputCappedPi.inputLimit).toBe(200_000);
    expect(inputCappedPi.hardLimit).toBe(190_000);
    expect(inputCappedPi.autoCompactAt).toBe(170_000);
    expect(inputCappedCodex.hardLimit).toBe(190_000);
    expect(inputCappedCodex.autoCompactAt).toBe(180_000);

    // Published catalogContextWindow caps an enlarged user contextWindow override.
    const catalogCapped = contextBudgetLimitsFor(
      { contextWindow: 400_000, catalogContextWindow: 200_000, maxTokens: 64_000 },
      "pi-desktop",
    );
    expect(catalogCapped.contextWindow).toBe(200_000);
    expect(catalogCapped.autoCompactAt).toBe(170_000);
    expect(catalogCapped.hardLimit).toBe(190_000);
  });

  it("clamps the small-window reserve and retained tail for a 32K window", () => {
    expect(contextBudgetLimitsFor({ contextWindow: 32_000, maxTokens: 8_000 }))
      .toEqual({
        contextWindow: 32_000,
        inputLimit: 32_000,
        hardLimit: 29_440,
        autoCompactAt: 24_000,
        requestHeadroom: 2_560,
        keepRecentTokens: 8_000,
      });
  });

  it("keeps 75% usable on a 64K window under PI-Desktop and 90% under Codex", () => {
    expect(contextBudgetLimitsFor({ contextWindow: 64_000, maxTokens: 16_000 }))
      .toEqual({
        contextWindow: 64_000,
        inputLimit: 64_000,
        hardLimit: 59_904,
        autoCompactAt: 48_000,
        requestHeadroom: 4_096,
        keepRecentTokens: 11_980,
      });
    expect(contextBudgetLimitsFor({ contextWindow: 64_000, maxTokens: 16_000 }, "codex").autoCompactAt)
      .toBe(57_600);
  });

  it("falls back to the package defaults when the model reports no window", () => {
    const budget = contextBudgetLimitsFor({});
    const fallback = contextBudgetLimitsFor({
      contextWindow: DEFAULT_CONTEXT_WINDOW,
      maxTokens: DEFAULT_MAX_TOKENS,
    });

    expect(budget).toEqual(fallback);
    expect(budget.contextWindow).toBe(128_000);
    expect(budget.hardLimit).toBe(121_600);
    expect(budget.autoCompactAt).toBe(108_800);
    expect(budget.requestHeadroom).toBe(6_400);
    expect(budget.keepRecentTokens).toBe(24_320);
  });

  it("caps the retained tail on a very large window", () => {
    const budget = contextBudgetLimitsFor({
      contextWindow: 1_048_576,
      maxTokens: 64_000,
    });

    expect(budget.hardLimit).toBe(996_147);
    expect(budget.autoCompactAt).toBe(891_290);
    // Without the cap a 1M window would carry ~199K tokens forward.
    expect(budget.keepRecentTokens).toBe(COMPACTION_MAX_KEEP_RECENT_TOKENS);
  });

  it("never lets the retained tail exceed half of the hard limit", () => {
    for (const contextWindow of [
      1, 100, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 200_000, 256_000,
      1_048_576, 2_000_000,
    ]) {
      const budget = contextBudgetLimitsFor({ contextWindow });

      expect(budget.hardLimit).toBeGreaterThan(0);
      // A one-token window is degenerate: it can reserve nothing and still has
      // to leave a positive limit behind, so headroom may legitimately be zero.
      expect(budget.requestHeadroom).toBeGreaterThanOrEqual(0);
      expect(budget.requestHeadroom).toBeLessThan(contextWindow);
      expect(budget.keepRecentTokens).toBeGreaterThan(0);
      expect(budget.keepRecentTokens).toBeLessThanOrEqual(
        Math.max(1, Math.floor(budget.hardLimit * 0.5)),
      );
      expect(budget.keepRecentTokens).toBeLessThanOrEqual(
        COMPACTION_MAX_KEEP_RECENT_TOKENS,
      );
      // The minimum only applies while half the budget can still cover it.
      if (budget.hardLimit * 0.5 >= COMPACTION_MIN_KEEP_RECENT_TOKENS) {
        expect(budget.keepRecentTokens).toBeGreaterThanOrEqual(
          COMPACTION_MIN_KEEP_RECENT_TOKENS,
        );
      }
    }
  });

  it("counts the estimated tokens of the supplied context", () => {
    const messages: AgentMessage[] = [
      { role: "user", content: "count these tokens", timestamp: 1 },
    ];

    const empty = contextBudgetFor({ contextWindow: 256_000 }, []);
    const filled = contextBudgetFor({ contextWindow: 256_000 }, messages);

    expect(empty.tokens).toBe(0);
    expect(filled.tokens).toBeGreaterThan(0);
    // Only `tokens` depends on the messages; the thresholds are window-derived.
    expect({ ...filled, tokens: 0 }).toEqual(empty);
  });
});

describe("retainedUserMessageBudget", () => {
  it("uses the flat cap when the budget can afford it", () => {
    expect(retainedUserMessageBudget({ hardLimit: 224_000 })).toBe(
      COMPACTION_RETAINED_USER_MESSAGE_MAX_TOKENS,
    );
  });

  it("clamps against half of the hard limit on a small window", () => {
    expect(retainedUserMessageBudget({ hardLimit: 16_000 })).toBe(8_000);
    expect(retainedUserMessageBudget({ hardLimit: 2_000 })).toBe(1_000);
  });

  it("stays positive when half the budget rounds to zero", () => {
    expect(retainedUserMessageBudget({ hardLimit: 1 })).toBe(1);
  });
});

describe("hosted search target model threading", () => {
  /** A Responses model carrying the identity an adapter stamps. */
  const model = (id: string): Model<"openai-responses"> => ({
    id,
    name: "test",
    api: "openai-responses",
    provider: "openai",
    baseUrl: "http://localhost",
    reasoning: false,
    input: ["text"],
    contextWindow: 200_000,
    maxTokens: 8_192,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });

  const searchHistory = (modelId: string, size: number): AssistantMessage => ({
    role: "assistant",
    api: "openai-responses",
    provider: "openai",
    model: modelId,
    content: [
      {
        type: "hostedSearch",
        phase: "web_search_call",
        blockId: "search_fixture",
        wire: {
          type: "web_search_call",
          id: "search_fixture",
          status: "completed",
          action: { type: "search", query: "a".repeat(size) },
        },
      },
    ],
    timestamp: 1,
    stopReason: "stop",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });

  it("charges the search history the target model replays", () => {
    const target = model("gpt-test");
    const small = contextBudgetFor(target, [searchHistory("gpt-test", 100)]).tokens;
    const large = contextBudgetFor(target, [searchHistory("gpt-test", 10_100)])
      .tokens;
    expect(small).toBeGreaterThan(0);
    expect(large - small).toBe(
      Math.ceil(10_100 / 3.5) - Math.ceil(100 / 3.5),
    );
  });

  it("charges nothing for search the target model cannot replay", () => {
    // The Responses adapter replays `web_search_call` items only for the model
    // that produced them: the request carries nothing for another id, so the
    // budget must not count it either.
    expect(
      contextBudgetFor(model("gpt-test"), [searchHistory("other-model", 10_000)])
        .tokens,
    ).toBe(0);
  });

  it("stays conservative when the caller has partial model facts", () => {
    // Window facts alone say nothing about which items the provider replays;
    // charging them keeps the hard limit safe.
    const tokens = contextBudgetFor(
      { contextWindow: 200_000, maxTokens: 8_192 },
      [searchHistory("other-model", 10_000)],
    ).tokens;
    expect(tokens).toBeGreaterThan(2_000);
  });

  it("derives the same thresholds from a full model as from its window facts", () => {
    const full = model("gpt-test");
    expect(contextBudgetLimitsFor(full)).toEqual(
      contextBudgetLimitsFor({
        contextWindow: full.contextWindow,
        maxTokens: full.maxTokens,
      }),
    );
  });
});
