import { describe, expect, it } from "vitest";
import {
  compactionSummaryLimits,
  rejectSummaryText,
  SummaryCorrectionAllowance,
  summaryBodyBudget,
  summaryRequestPlan,
  summaryThinkingLevel,
} from "./compaction-summary-budget.js";

describe("compactionSummaryLimits (#3099)", () => {
  it("caps the reported 265K session at 8 192 tokens instead of 53 000", () => {
    // contextWindow 265 000, maxTokens 128 000 → headroom 66 250, hardLimit 198 750.
    const limits = compactionSummaryLimits({ hardLimit: 198_750, requestHeadroom: 66_250, modelMaxTokens: 128_000 });
    expect(limits).toEqual({ summaryCap: 8_192, fileCap: 1_024, legacyOutput: 53_000 });
    expect(summaryBodyBudget(limits, 1_024)).toEqual({ bodyCap: 7_168, target: 4_096 });
    expect(summaryBodyBudget(limits, 0).target).toBe(4_096);
  });

  it("scales with the window between the floor and the ceiling", () => {
    // 100K window: 5% of 83 616 is 4 180.
    expect(compactionSummaryLimits({ hardLimit: 83_616, requestHeadroom: 16_384, modelMaxTokens: 8_192 }))
      .toEqual({ summaryCap: 4_180, fileCap: 522, legacyOutput: 8_192 });
    expect(summaryBodyBudget({ summaryCap: 4_180, fileCap: 522, legacyOutput: 8_192 }, 200))
      .toEqual({ bodyCap: 3_980, target: 2_388 });
  });

  it("keeps a usable floor on a small window, but never exceeds the model's own output", () => {
    // 32K window: 5% of 15 616 is 780, below the 2 048 floor.
    expect(compactionSummaryLimits({ hardLimit: 15_616, requestHeadroom: 16_384, modelMaxTokens: 8_192 }).summaryCap)
      .toBe(2_048);
    expect(compactionSummaryLimits({ hardLimit: 15_616, requestHeadroom: 16_384, modelMaxTokens: 1_500 }))
      .toEqual({ summaryCap: 1_500, fileCap: 187, legacyOutput: 1_500 });
  });

  it("does not truncate summary output when normal request headroom is narrowed (#3114)", () => {
    // 32K window with decoupled 8% request safety headroom (2 560) still gets a 2 048 summary cap
    // and full 6 400-token output allowance (enough for bodyCap + low reasoning reserve).
    const small = compactionSummaryLimits({
      contextWindow: 32_000,
      hardLimit: 29_440,
      requestHeadroom: 2_560,
      modelMaxTokens: 8_192,
    });
    expect(small).toEqual({ summaryCap: 2_048, fileCap: 256, legacyOutput: 6_400 });

    // 272K / 105K with 5% request safety headroom (13 600) keeps full 8 192 summary cap.
    const large = compactionSummaryLimits({
      contextWindow: 272_000,
      hardLimit: 258_400,
      requestHeadroom: 13_600,
      modelMaxTokens: 105_000,
    });
    expect(large).toEqual({ summaryCap: 8_192, fileCap: 1_024, legacyOutput: 54_400 });
  });
});

describe("summary request output ceiling", () => {
  it("never asks for more than low reasoning", () => {
    expect(summaryThinkingLevel({ reasoning: true }, "xhigh")).toBe("low");
    expect(summaryThinkingLevel({ reasoning: true }, "high")).toBe("low");
    expect(summaryThinkingLevel({ reasoning: true }, "minimal")).toBe("minimal");
    expect(summaryThinkingLevel({ reasoning: true }, "off")).toBeUndefined();
    expect(summaryThinkingLevel({ reasoning: false }, "high")).toBeUndefined();
  });

  it("reserves reasoning on top of the body only where reasoning shares the ceiling", () => {
    const completions = { api: "openai-completions", reasoning: true } as const;
    expect(summaryRequestPlan(completions, "low", 7_168, 53_000)).toEqual({ thinking: "low", bodyCap: 7_168, maxTokens: 11_264 });
    expect(summaryRequestPlan({ api: "openai-responses", reasoning: true }, "minimal", 7_168, 53_000))
      .toEqual({ thinking: "minimal", bodyCap: 7_168, maxTokens: 9_216 });
    // pi-ai adds the thinking budget on top for these adapters.
    expect(summaryRequestPlan({ api: "anthropic-messages", reasoning: true }, "low", 7_168, 53_000))
      .toEqual({ thinking: "low", bodyCap: 7_168, maxTokens: 7_168 });
    expect(summaryRequestPlan({ api: "bedrock-converse-stream", reasoning: true }, "low", 7_168, 53_000).maxTokens).toBe(7_168);
    expect(summaryRequestPlan({ api: "openai-completions", reasoning: false }, undefined, 7_168, 53_000))
      .toEqual({ thinking: undefined, bodyCap: 7_168, maxTokens: 7_168 });
  });

  it("keeps the reasoning reserve when the model's own output limit is tight", () => {
    const completions = { api: "openai-completions", reasoning: true } as const;
    // An unconfigured model defaults to 8 192 output tokens: the body shrinks to make room.
    expect(summaryRequestPlan(completions, "low", 7_168, 8_192)).toEqual({ thinking: "low", bodyCap: 4_096, maxTokens: 8_192 });
    // Too little room for low: step down to minimal, then off — never a ceiling reasoning can fill.
    expect(summaryRequestPlan(completions, "low", 2_048, 4_500)).toEqual({ thinking: "minimal", bodyCap: 2_048, maxTokens: 4_096 });
    expect(summaryRequestPlan(completions, "low", 2_048, 2_500)).toEqual({ thinking: undefined, bodyCap: 2_048, maxTokens: 2_048 });
  });
});

describe("rejectSummaryText", () => {
  it("accepts a complete summary within the cap", () => {
    expect(rejectSummaryText("## Goal\nShip.", "stop", 100)).toBeUndefined();
  });

  it("rejects empty, length-truncated, and oversized summaries", () => {
    expect(rejectSummaryText("  ", "stop", 100)?.kind).toBe("empty");
    expect(rejectSummaryText("", "length", 100)?.kind).toBe("empty");
    expect(rejectSummaryText("## Goal\nShip the fix and then", "length", 100)?.kind).toBe("truncated");
    expect(rejectSummaryText("x".repeat(3_600), "stop", 1_000)).toEqual({ kind: "oversized", tokens: 1_029 });
  });

  it("charges CJK text at its real cost", () => {
    // 1 000 Han characters are ~1 000 tokens, not 1 000 / 3.5.
    expect(rejectSummaryText("压".repeat(1_000), "stop", 800)?.kind).toBe("oversized");
  });
});

describe("SummaryCorrectionAllowance", () => {
  it("grants exactly one correction per logical compaction", () => {
    const allowance = new SummaryCorrectionAllowance();
    expect(allowance.spent).toBe(false);
    expect(allowance.take()).toBe(true);
    expect(allowance.take()).toBe(false);
    expect(allowance.spent).toBe(true);
  });
});
