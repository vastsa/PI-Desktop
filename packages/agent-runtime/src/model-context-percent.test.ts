import { afterEach, describe, expect, it } from "vitest";
import { contextBudgetLimitsFor } from "./context-budget.js";
import { createExactBudgetRuntime, createRuntimeFixture } from "./context-strategy-budget-fixture.js";
import { genericModelConfig, modelConfigWithBinding, modelConfigWithContextPercent } from "./model-capabilities.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function configured(ceiling: number, percent: number) {
  const model = modelConfigWithBinding(genericModelConfig("fixture-272k"), {
    contextWindow: ceiling, contextWindowSource: "user", maxTokens: 32_000, thinkingLevels: [],
  });
  return modelConfigWithContextPercent(model, percent);
}

describe("request preparation after a per-model cap", () => {
  for (const [ceiling, percent, window, desktop, codex] of [
    [1_000_000, 20, 200_000, 170_000, 180_000], [400_000, 32, 128_000, 108_800, 115_200],
    [200_000, 20, 128_000, 108_800, 115_200], [64_000, 20, 64_000, 48_000, 57_600],
    [1_000_000, 100, 1_000_000, 850_000, 900_000],
  ] as const) {
    for (const [strategy, threshold] of [["pi-desktop", desktop], ["codex", codex]] as const) {
      it(`${ceiling} at ${percent}%: ${strategy} compacts at ${threshold}, not one token earlier`, async () => {
        const model = configured(ceiling, percent);
        const limits = contextBudgetLimitsFor(model, strategy);
        expect(limits).toEqual(contextBudgetLimitsFor({ contextWindow: window }, strategy));
        expect(limits.autoCompactAt).toBe(threshold);
        const nextPrompt = "Continue.";
        for (const targetTokens of [threshold - 1, threshold]) {
          const fixture = await createExactBudgetRuntime(cleanups, {
            targetTokens, nextPrompt, contextWindow: model.contextWindow, maxTokens: model.maxTokens,
            contextStrategy: strategy, turn: () => ({ kind: "text", text: "Done." }),
          });
          await fixture.prompt(nextPrompt);
          expect(fixture.errors()).toEqual([]);
          expect(fixture.timeline).toEqual(targetTokens < threshold ? ["turn"] : ["summary", "checkpoint", "turn"]);
        }
      });
    }
  }

  it("retains a published independent input limit and never expands the catalog ceiling", () => {
    const config = { ...configured(1_000_000, 100), catalogContextWindow: 400_000, limit: { context: 400_000, input: 64_000 } };
    const capped = modelConfigWithContextPercent(config, 50);
    expect(contextBudgetLimitsFor(capped)).toMatchObject({ contextWindow: 200_000, inputLimit: 64_000, autoCompactAt: 48_000 });
  });

  it.each([20, 15, 100])("applies a %i%% change to the same model after the running tool, without replay", async percent => {
    const fixture = await createRuntimeFixture(cleanups, {
      contextWindow: 1_000_000, maxTokens: 32_000,
      turn: index => index === 1 ? { kind: "tools", usage: 175_000,
        calls: [{ id: "read-once", name: "Read", args: { path: "notes.md" } }] } : { kind: "text", text: "Done." },
      toolResult: () => {
        fixture.runtime.queueModelSelection({ turnId: "t-1", version: 1,
          provider: { ...fixture.provider, modelConfig: modelConfigWithContextPercent(fixture.provider.modelConfig!, percent) },
          thinkingLevel: "off", fastMode: false });
        return "One result";
      },
    });
    await fixture.prompt("Read notes and continue.");
    expect(fixture.errors()).toEqual([]);
    expect(fixture.toolExecutions).toHaveLength(1);
    expect(fixture.turnBodies).toHaveLength(2);
    expect(fixture.checkpoints).toHaveLength(percent === 100 ? 0 : 1);
    expect(fixture.timeline.at(-1)).toBe("turn");
  });
});
