import { afterEach, describe, expect, it } from "vitest";
import type { ContextCompactionRecord, UiMessage } from "@pi-desktop/shared";
import {
  createExactBudgetRuntime as createExactBudgetRuntimeShared,
  createRuntimeFixture as createRuntimeFixtureShared,
  historyWithAnchor,
  validSummary,
} from "./context-strategy-budget-fixture.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const createRuntimeFixture = (options: Parameters<typeof createRuntimeFixtureShared>[1]) =>
  createRuntimeFixtureShared(cleanups, options);

const createExactBudgetRuntime = (options: Parameters<typeof createExactBudgetRuntimeShared>[1]) =>
  createExactBudgetRuntimeShared(cleanups, options);

describe("272K / 105K exact threshold boundary matrix (#3114 AC §1, §2, §3)", () => {
  const nextPrompt = "Proceed with next step.";
  const matrix: Array<{ tokens: number; piDesktop: boolean; codex: boolean }> = [
    { tokens: 175_000, piDesktop: false, codex: false },
    { tokens: 183_600, piDesktop: false, codex: false },
    { tokens: 204_000, piDesktop: false, codex: false },
    { tokens: 231_199, piDesktop: false, codex: false },
    { tokens: 231_200, piDesktop: true, codex: false },
    { tokens: 231_201, piDesktop: true, codex: false },
    { tokens: 240_000, piDesktop: true, codex: false },
    { tokens: 244_799, piDesktop: true, codex: false },
    { tokens: 244_800, piDesktop: true, codex: true },
    { tokens: 244_801, piDesktop: true, codex: true },
  ];

  for (const strategy of ["pi-desktop", "codex"] as const) {
    it.each(matrix)(
      `${strategy} at exact runtime budget $tokens tokens`,
      async ({ tokens, piDesktop, codex }) => {
        const shouldCompact = strategy === "pi-desktop" ? piDesktop : codex;
        const f = await createExactBudgetRuntime({
          targetTokens: tokens,
          nextPrompt,
          contextWindow: 272_000,
          maxTokens: 105_000,
          contextStrategy: strategy,
          turn: () => ({ kind: "text", text: "Continued cleanly." }),
        });

        await f.prompt(nextPrompt);

        expect(f.errors()).toEqual([]);
        expect(f.turnBodies).toHaveLength(1);
        if (shouldCompact) {
          // Exactly one checkpoint installed during request preparation.
          expect(f.checkpoints).toHaveLength(1);
          expect(f.summaryBodies).toHaveLength(1);
          expect(f.timeline).toEqual(["summary", "checkpoint", "turn"]);
        } else {
          expect(f.checkpoints).toHaveLength(0);
          expect(f.summaryBodies).toHaveLength(0);
          expect(f.timeline).toEqual(["turn"]);
        }
      },
    );
  }
});

describe("maxTokens invariance and dynamic output budget (#3114 AC §4)", () => {
  it.each([8_192, 16_384, 32_768, 65_536, 105_000])(
    "triggers PI-Desktop at 231,200 (not 231,199) regardless of maxTokens=%d and preserves user config",
    async (maxTokens) => {
      const nextPrompt = "Check boundary.";
      const below = await createExactBudgetRuntime({
        targetTokens: 231_199,
        nextPrompt,
        contextWindow: 272_000,
        maxTokens,
        contextStrategy: "pi-desktop",
        turn: () => ({ kind: "text", text: "Below trigger." }),
      });
      await below.prompt(nextPrompt);
      expect(below.checkpoints).toHaveLength(0);
      expect(below.errors()).toEqual([]);
      // User model configuration is never mutated.
      expect(below.provider.modelConfig?.maxTokens).toBe(maxTokens);
      expect(below.provider.modelConfig?.contextWindow).toBe(272_000);
      // Wire output cap honors configured maxTokens when remaining window is ample.
      const wireMaxTokens = Number(
        below.turnBodies[0]!.max_completion_tokens ?? below.turnBodies[0]!.max_tokens,
      );
      expect(wireMaxTokens).toBeLessThanOrEqual(maxTokens);
      expect(wireMaxTokens).toBeGreaterThan(0);

      const at = await createExactBudgetRuntime({
        targetTokens: 231_200,
        nextPrompt,
        contextWindow: 272_000,
        maxTokens,
        contextStrategy: "pi-desktop",
        turn: () => ({ kind: "text", text: "At trigger." }),
      });
      await at.prompt(nextPrompt);
      expect(at.checkpoints).toHaveLength(1);
      expect(at.errors()).toEqual([]);
    },
  );

  it("shrinks wire max_tokens dynamically when remaining context is tight, including on tool follow-up and retry", async () => {
    // 64K window, 32K maxTokens: send ~38K tokens of real text (+ ~5K system/tools = ~43K < 48K PI-Desktop trigger).
    // Remaining context is ~21K, so wire max_tokens must dynamically shrink below 32K and
    // keep input + output safely under 64K across retry and tool continuation.
    const largeUserPrompt = "module specification details ".repeat(4_500);
    let turnAttempt = 0;
    const f = await createRuntimeFixture({
      contextWindow: 64_000,
      maxTokens: 32_768,
      contextStrategy: "pi-desktop",
      turn: () => {
        turnAttempt += 1;
        if (turnAttempt === 1) return { kind: "status", status: 503, message: "transient overload" };
        if (turnAttempt === 2) {
          return {
            kind: "tools",
            calls: [{ id: "c-read", name: "Read", args: { path: "src/index.ts" } }],
            usage: 42_000,
          };
        }
        return { kind: "text", text: "Completed after retry and tool." };
      },
      toolResult: () => "line of code\n".repeat(400),
    });

    await f.prompt(largeUserPrompt);

    expect(f.errors()).toEqual([]);
    expect(f.turnBodies).toHaveLength(3);
    for (const body of f.turnBodies) {
      const sentMax = Number(body.max_completion_tokens ?? body.max_tokens);
      expect(sentMax).toBeLessThan(32_768);
      expect(sentMax).toBeGreaterThan(0);
    }
    // Tool follow-up request has larger input, so its output cap shrinks further or stays <= initial.
    const firstCap = Number(f.turnBodies[0]!.max_completion_tokens ?? f.turnBodies[0]!.max_tokens);
    const followUpCap = Number(f.turnBodies[2]!.max_completion_tokens ?? f.turnBodies[2]!.max_tokens);
    expect(followUpCap).toBeLessThanOrEqual(firstCap);
  });
});

describe("tool bursts, hard-limit safety, and pairing integrity (#3114 AC §6)", () => {
  it("compacts before next request when parallel tool outputs cross auto threshold, without re-executing tools", async () => {
    const f = await createRuntimeFixture({
      contextWindow: 64_000,
      maxTokens: 16_384,
      contextStrategy: "pi-desktop",
      turn: (index) => {
        if (index === 1) {
          return {
            kind: "tools",
            calls: [
              { id: "call-read", name: "Read", args: { path: "big-file.ts" } },
              { id: "call-bash", name: "Bash", args: { command: "grep -rn budget src" } },
            ],
            usage: 30_000,
          };
        }
        return { kind: "text", text: "Analyzed both tool outputs." };
      },
      // Two tool outputs together add ~22K tokens -> ~52K >= 48K PI-Desktop threshold.
      toolResult: (name) => `${name} output: ${"token payload data ".repeat(2_000)}`,
    });

    await f.prompt("Inspect big-file.ts and search budget references.");

    expect(f.errors()).toEqual([]);
    expect(f.toolExecutions).toHaveLength(2);
    expect(f.checkpoints).toHaveLength(1);
    expect(f.timeline).toEqual(["turn", "tool:Read", "tool:Bash", "summary", "checkpoint", "turn"]);
    // Post-compaction request preserves active task and has no orphaned tool messages.
    const secondMessages = f.turnBodies[1]!.messages as Array<{ role: string; content: unknown }>;
    expect(secondMessages.some((m) => m.role === "tool")).toBe(false);
    expect(JSON.stringify(secondMessages)).toContain("Inspect big-file.ts");
    expect(JSON.stringify(secondMessages)).toContain("Checkpoint 1");
  });

  it("compacts before dispatching when a single tool output crosses hardLimit directly", async () => {
    const f = await createRuntimeFixture({
      contextWindow: 64_000,
      maxTokens: 16_384,
      contextStrategy: "codex",
      turn: (index) => {
        if (index === 1) {
          return {
            kind: "tools",
            calls: [{ id: "call-huge", name: "Read", args: { path: "huge.log" } }],
            usage: 25_000,
          };
        }
        return { kind: "text", text: "Handled huge output safely." };
      },
      // ~40K tokens -> total ~65K > 59,904 hardLimit! Must compact first, never send 65K turn.
      toolResult: () => "log entry record ".repeat(8_500),
    });

    await f.prompt("Summarize huge.log.");

    expect(f.errors()).toEqual([]);
    expect(f.checkpoints).toHaveLength(1);
    expect(f.timeline).toEqual(["turn", "tool:Read", "summary", "checkpoint", "turn"]);
    // Turn 2 only runs after compaction reduced the context well below hardLimit.
    expect(JSON.stringify(f.turnBodies[1]!.messages)).not.toContain("log entry record ".repeat(20));
  });
});

describe("strategy retention, switching, recovery, model switch, and disabled auto-compaction (#3114 AC §7, §8, §9, §11, §12)", () => {
  it("preserves strategy-specific retention and restores checkpoints cleanly across strategy switches", async () => {
    const createdAt = "2026-12-01T00:00:00.000Z";
    const history: UiMessage[] = [
      { id: "u1", role: "user", content: "First completed user request.", createdAt, status: "complete" },
      { id: "a1", role: "assistant", content: `First reply. ${"work ".repeat(400)}`, createdAt, status: "complete" },
      { id: "u2", role: "user", content: "Second completed user request.", createdAt, status: "complete" },
      {
        id: "a2",
        role: "assistant",
        content: `Second reply. ${"work ".repeat(400)}`,
        createdAt,
        status: "complete",
        usage: { inputTokens: 250_000, outputTokens: 100, totalTokens: 250_100 },
      },
    ];

    // 1. Run with Codex: compacts at 244,800 and keeps recent user messages in retainedTail.
    const codexRun = await createRuntimeFixture({
      contextWindow: 272_000,
      maxTokens: 105_000,
      contextStrategy: "codex",
      history,
      turn: () => ({ kind: "text", text: "Codex turn done." }),
    });
    await codexRun.prompt("Third task under Codex.");
    expect(codexRun.checkpoints).toHaveLength(1);
    const codexCheckpoint = codexRun.checkpoints[0]!;
    expect(codexCheckpoint.details).toMatchObject({ retainedTailShape: "codex-users-v1" });
    expect(JSON.stringify(codexCheckpoint.retainedTail)).toContain("First completed user request.");
    expect(JSON.stringify(codexCheckpoint.retainedTail)).toContain("Second completed user request.");

    // 2. Reopen session under PI-Desktop with that existing Codex checkpoint:
    //    recognizes codex-users-v1 shape without deleting history or re-running old tasks.
    const restoredUnderPi = await createRuntimeFixture({
      contextWindow: 272_000,
      maxTokens: 105_000,
      contextStrategy: "pi-desktop",
      history,
      compaction: codexCheckpoint,
      turn: () => ({ kind: "text", text: "Restored cleanly under PI-Desktop." }),
    });
    await restoredUnderPi.prompt("Fourth task after switching to PI-Desktop.");
    expect(restoredUnderPi.errors()).toEqual([]);
    expect(restoredUnderPi.checkpoints).toHaveLength(0);
    const restoredMessages = JSON.stringify(restoredUnderPi.turnBodies[0]!.messages);
    expect(restoredMessages).toContain("First completed user request.");
    expect(restoredMessages).toContain("Fourth task after switching to PI-Desktop.");

    // 3. Run fresh PI-Desktop compaction on completed_turn: retains NO completed historical user prompt.
    const piRun = await createRuntimeFixture({
      contextWindow: 272_000,
      maxTokens: 105_000,
      contextStrategy: "pi-desktop",
      history,
      turn: () => ({ kind: "text", text: "PI-Desktop turn done." }),
    });
    await piRun.prompt("New independent task.");
    expect(piRun.checkpoints).toHaveLength(1);
    expect(piRun.checkpoints[0]!.retainedTail).toEqual([]);
  });

  it("enforces hardLimit with terminal CONTEXT_TOO_LARGE when auto-compaction is disabled, without blocking below hardLimit", async () => {
    // At 240,000 tokens on 272K window (above PI-Desktop 231,200, below 258,400 hardLimit):
    // disabled auto-compaction must NOT compact and must ALLOW the safe request.
    const belowHard = await createExactBudgetRuntime({
      targetTokens: 240_000,
      nextPrompt: "Safe request.",
      contextWindow: 272_000,
      maxTokens: 105_000,
      contextStrategy: "pi-desktop",
      compactionEnabled: false,
      turn: () => ({ kind: "text", text: "Allowed safely." }),
    });
    await belowHard.prompt("Safe request.");
    expect(belowHard.checkpoints).toHaveLength(0);
    expect(belowHard.turnBodies).toHaveLength(1);
    expect(belowHard.errors()).toEqual([]);

    // At 258,400 tokens (hardLimit): must block locally with CONTEXT_TOO_LARGE and send NO request.
    const atHard = await createExactBudgetRuntime({
      targetTokens: 258_400,
      nextPrompt: "Unsafe request.",
      contextWindow: 272_000,
      maxTokens: 105_000,
      contextStrategy: "pi-desktop",
      compactionEnabled: false,
      turn: () => ({ kind: "text", text: "Must not be reached." }),
    });
    await atHard.prompt("Unsafe request.");
    expect(atHard.turnBodies).toHaveLength(0);
    expect(atHard.checkpoints).toHaveLength(0);
    expect(atHard.errors()).toEqual([
      expect.objectContaining({ code: "CONTEXT_TOO_LARGE", retriable: false }),
    ]);
  });

  it("triggers compaction via new_context tool below percentage threshold and recovers from provider overflow", async () => {
    const newContextRun = await createRuntimeFixture({
      contextWindow: 272_000,
      maxTokens: 105_000,
      contextStrategy: "codex",
      turn: (index) => {
        if (index === 1) {
          return { kind: "tools", calls: [{ id: "nc-1", name: "new_context", args: {} }], usage: 5_000 };
        }
        return { kind: "text", text: "Fresh window ready." };
      },
    });
    await newContextRun.prompt("Start fresh context proactively.");
    expect(newContextRun.errors()).toEqual([]);
    expect(newContextRun.checkpoints).toHaveLength(1);

    // Provider overflow recovery when local estimate underestimated actual context.
    let overflowAttempts = 0;
    const overflowRun = await createRuntimeFixture({
      contextWindow: 272_000,
      maxTokens: 105_000,
      contextStrategy: "codex",
      history: historyWithAnchor(50_000),
      turn: () => {
        overflowAttempts += 1;
        if (overflowAttempts === 1) {
          return { kind: "status", status: 400, message: "This model's maximum context length is 272000 tokens" };
        }
        return { kind: "text", text: "Recovered after overflow." };
      },
    });
    await overflowRun.prompt("Retry on overflow.");
    expect(overflowRun.errors()).toEqual([]);
    expect(overflowRun.checkpoints).toHaveLength(1);
    expect(overflowRun.turnBodies).toHaveLength(2);
  });

  it("preserves prior checkpoint on summary failure and commits nothing on user abort", async () => {
    const createdAt = "2026-12-01T00:00:00.000Z";
    const prior: ContextCompactionRecord = {
      id: "prior-cp",
      summary: validSummary("Prior valid checkpoint"),
      throughMessageId: "hist-a-0",
      firstKeptMessageId: "hist-u-0",
      retainedTail: [],
      tokensBefore: 100_000,
      details: { strategy: "summary", generation: 1 },
      createdAt,
    };
    const historyAfterPrior: UiMessage[] = [
      { id: "hist-u-0", role: "user", content: "Old task.", createdAt, status: "complete" },
      { id: "hist-a-0", role: "assistant", content: "Old answer.", createdAt, status: "complete" },
      ...historyWithAnchor(235_000),
    ];

    const failedSummary = await createRuntimeFixture({
      contextWindow: 272_000,
      maxTokens: 105_000,
      contextStrategy: "pi-desktop",
      compaction: prior,
      history: historyAfterPrior,
      turn: () => ({ kind: "text", text: "Should not run." }),
      summary: () => ({ kind: "text", text: "   " }), // empty summary rejected
    });
    await failedSummary.prompt("Trigger compaction.");
    expect(failedSummary.checkpoints).toHaveLength(0);
    expect(failedSummary.turnBodies).toHaveLength(0);
    expect(failedSummary.errors()).toEqual([
      expect.objectContaining({ code: "CONTEXT_COMPACTION_FAILED", retriable: false }),
    ]);

    // User Stop during in-flight compaction commits no checkpoint.
    let releaseSummary!: () => void;
    const summaryGate = new Promise<void>((resolve) => { releaseSummary = resolve; });
    const abortRun = await createRuntimeFixture({
      contextWindow: 272_000,
      maxTokens: 105_000,
      contextStrategy: "pi-desktop",
      history: historyWithAnchor(235_000),
      turn: () => ({ kind: "text", text: "Should not run." }),
      summary: () => ({ kind: "hold", until: summaryGate }),
    });
    const pending = abortRun.prompt("Stop mid-compaction.");
    await new Promise((resolve) => setTimeout(resolve, 30));
    await abortRun.runtime.abort();
    releaseSummary();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(abortRun.checkpoints).toHaveLength(0);
    expect(abortRun.turnBodies).toHaveLength(0);
    expect(abortRun.events.some(({ event }) => event.type === "compaction_end" && event.error?.code === "TURN_ABORTED")).toBe(true);
  });
});
