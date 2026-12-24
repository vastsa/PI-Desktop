import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pluginStrategyKey, type TrustedExtensionSpec } from "@pi-desktop/shared";
import { automaticCompactionThresholdFor, contextBudgetLimitsFor } from "./context-budget.js";
import { genericModelConfig, modelConfigWithBinding } from "./model-capabilities.js";
import { clearTrustedExtensionCache } from "./extensions/runner.js";
import { SubagentRun } from "./subagent.js";
import {
  createExactBudgetRuntime,
  createRuntimeFixture,
  historyWithAnchor,
  isSummaryRequest,
  validSummary,
  writeReply,
  type Body,
} from "./context-strategy-budget-fixture.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const createRuntime = (options: Parameters<typeof createRuntimeFixture>[1]) =>
  createRuntimeFixture(cleanups, options);

const createExactRuntime = (options: Parameters<typeof createExactBudgetRuntime>[1]) =>
  createExactBudgetRuntime(cleanups, options);

describe("model switching, subagent isolation, plugins, input limits, and abort/dispose races (#3114 AC §5, §8, §9, §10, §11, §12)", () => {
  it("only expands mirrored generic input limits when rebinding the window", () => {
    const model = genericModelConfig("gateway-model");
    const binding = { contextWindow: 272_000, maxTokens: 105_000, thinkingLevels: [] };
    expect(modelConfigWithBinding(model, binding).limit?.input).toBe(272_000);
    const limited = modelConfigWithBinding({
      ...model, limit: { ...model.limit, context: model.contextWindow, input: 64_000 },
    }, binding);
    expect(contextBudgetLimitsFor(limited, "pi-desktop")).toMatchObject({
      inputLimit: 64_000, hardLimit: 59_904, autoCompactAt: 48_000,
    });
  });

  it("recalculates thresholds and dynamic output cap when switching models across windows and maxTokens (#3114 AC §9)", async () => {
    const history55k = historyWithAnchor(55_000);
    const oldSmall = await createRuntime({
      contextWindow: 64_000,
      maxTokens: 8_192,
      contextStrategy: "pi-desktop",
      history: history55k,
      turn: () => ({ kind: "text", text: "Unused." }),
    });
    expect(oldSmall.runtime.matches({
      mode: "agent",
      provider: { ...oldSmall.provider, modelId: "fixture-large-272k" },
      contextStrategy: "pi-desktop",
    } as never)).toBe(false);

    const switchedLarge = await createRuntime({
      contextWindow: 272_000,
      maxTokens: 65_536,
      contextStrategy: "pi-desktop",
      history: history55k,
      turn: () => ({ kind: "text", text: "Large model handled without compaction." }),
    });
    await switchedLarge.prompt("Run on 272K.");
    expect(switchedLarge.checkpoints).toHaveLength(0);
    expect(switchedLarge.errors()).toEqual([]);
    const largeCap = Number(switchedLarge.turnBodies[0]!.max_completion_tokens ?? switchedLarge.turnBodies[0]!.max_tokens);
    expect(largeCap).toBe(65_536);

    let toolSeen = false;
    const liveSwitch = await createRuntime({
      contextWindow: 272_000,
      maxTokens: 105_000,
      contextStrategy: "pi-desktop",
      turn: (index) => {
        if (index === 1) {
          return {
            kind: "tools",
            calls: [{ id: "c-mid", name: "Read", args: { path: "notes.md" } }],
            usage: 52_000,
          };
        }
        return { kind: "text", text: "Compacted mid-turn for 64K." };
      },
      toolResult: () => {
        toolSeen = true;
        liveSwitch.runtime.queueModelSelection({
          turnId: "t-1",
          version: 1,
          provider: {
            ...liveSwitch.provider,
            modelId: "fixture-small-64k",
            modelConfig: { ...liveSwitch.provider.modelConfig!, contextWindow: 64_000, maxTokens: 16_384 },
          },
          thinkingLevel: "off",
          fastMode: false,
        });
        return "Short note content.";
      },
    });
    await liveSwitch.prompt("Read notes and continue.");
    expect(toolSeen).toBe(true);
    expect(liveSwitch.checkpoints).toHaveLength(1);
    expect(liveSwitch.errors()).toEqual([]);
    const smallCap = Number(liveSwitch.turnBodies[1]!.max_completion_tokens ?? liveSwitch.turnBodies[1]!.max_tokens);
    expect(smallCap).toBeLessThanOrEqual(16_384);

    const sameWindow = await createExactRuntime({
      targetTokens: 231_199,
      nextPrompt: "Same window switch.",
      contextWindow: 272_000,
      maxTokens: 8_192,
      contextStrategy: "pi-desktop",
      turn: () => ({ kind: "text", text: "Same threshold, new output cap." }),
    });
    await sameWindow.prompt("Same window switch.");
    expect(sameWindow.checkpoints).toHaveLength(0);
    expect(sameWindow.errors()).toEqual([]);
    const capped8k = Number(sameWindow.turnBodies[0]!.max_completion_tokens ?? sameWindow.turnBodies[0]!.max_tokens);
    expect(capped8k).toBe(8_192);
  });

  it("evaluates subagent budgets independently on each subagent's own model window under both strategies (#3114 AC §10)", async () => {
    const server = createServer(async (request, response) => {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw) as Body;
      const summary = isSummaryRequest(body);
      writeReply(response, { kind: "text", text: summary ? validSummary("Subagent handoff") : "Subagent report." }, 1);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing address");
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;

    const makeSubagent = (contextWindow: number, maxTokens: number, contextStrategy: string) => {
      const limits = contextBudgetLimitsFor({ contextWindow, maxTokens }, contextStrategy);
      expect(automaticCompactionThresholdFor(limits)).toBe(
        contextStrategy === "codex"
          ? Math.floor(contextWindow * 0.9)
          : contextWindow - Math.min(Math.max(16_000, Math.floor(contextWindow * 0.15)), Math.floor(contextWindow * 0.25)),
      );
      return new SubagentRun({
        definition: { name: `worker-${contextWindow}`, description: "Worker", tools: [], prompt: "Be concise.", source: "builtin" },
        sessionId: "parent-272k",
        parentToolCallId: `call-${contextWindow}-${contextStrategy}`,
        contextStrategy,
        task: "Return a concise report.",
        provider: {
          id: `sub-${contextWindow}`,
          name: `Sub ${contextWindow}`,
          baseUrl,
          modelId: `model-${contextWindow}`,
          apiKey: "key",
          supportsReasoning: false,
          supportedThinkingLevels: ["off"],
          modelConfig: {
            source: "generic",
            name: `Model ${contextWindow}`,
            baseUrl,
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow,
            maxTokens,
          },
        },
        thinkingLevel: "off",
        systemPrompt: "You are a concise subagent.",
        tools: [],
        onEvent: () => {},
      });
    };

    const [r64Pi, r400Codex] = await Promise.all([
      makeSubagent(64_000, 16_384, "pi-desktop").run(),
      makeSubagent(400_000, 105_000, "codex").run(),
    ]);
    expect(r64Pi.status).toBe("completed");
    expect(r64Pi.contextCompactions ?? 0).toBe(0);
    expect(r400Codex.status).toBe("completed");
    expect(r400Codex.contextCompactions ?? 0).toBe(0);
  });

  it("compacts multi-turn subagents on their own 64K window under PI-Desktop (48K) while keeping Codex (57.6K) uncompacted without system/tool double-counting (#3114 AC §10)", async () => {
    const turnCounts = new Map<string, number>();
    const server = createServer(async (request, response) => {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw) as Body;
      if (isSummaryRequest(body)) {
        writeReply(response, { kind: "text", text: validSummary("Subagent mid-run checkpoint") }, 99);
        return;
      }
      const key = String(body.model ?? "sub");
      const turn = (turnCounts.get(key) ?? 0) + 1;
      turnCounts.set(key, turn);
      if (turn === 1) {
        writeReply(response, {
          kind: "tools",
          calls: [{ id: `sub-read-${key}`, name: "Read", args: { path: "chunk.txt" } }],
          usage: 12_000,
        }, turn);
      } else {
        writeReply(response, { kind: "text", text: `Done for ${key}.`, usage: 1_200 }, turn);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing address");
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;

    const largePrompt = "Subagent system instructions. ".repeat(1_300);
    const readTool = {
      name: "Read",
      label: "Read",
      description: "Read file contents. ".repeat(350),
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as never,
      execute: async () => ({
        content: [{ type: "text" as const, text: "payload-line ".repeat(11_500) }],
        details: {},
      }),
    };

    const runMultiTurn = (contextStrategy: "pi-desktop" | "codex") =>
      new SubagentRun({
        definition: { name: `multi-${contextStrategy}`, description: "Worker", tools: ["Read"], prompt: largePrompt, source: "builtin" },
        sessionId: "parent-272k",
        parentToolCallId: `call-multi-${contextStrategy}`,
        contextStrategy,
        task: "Inspect chunk.txt and summarize findings.",
        provider: {
          id: `sub-${contextStrategy}`,
          name: `Sub ${contextStrategy}`,
          baseUrl,
          modelId: `model-64k-${contextStrategy}`,
          apiKey: "key",
          supportsReasoning: false,
          supportedThinkingLevels: ["off"],
          modelConfig: {
            source: "generic",
            name: "Model 64K",
            baseUrl,
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 64_000,
            maxTokens: 16_384,
          },
        },
        thinkingLevel: "off",
        systemPrompt: largePrompt,
        tools: [readTool],
        onEvent: () => {},
      }).run();

    const [piResult, codexResult] = await Promise.all([
      runMultiTurn("pi-desktop"),
      runMultiTurn("codex"),
    ]);
    expect(piResult.status).toBe("completed");
    expect(piResult.contextCompactions).toBe(1);
    expect(codexResult.status).toBe("completed");
    expect(codexResult.contextCompactions ?? 0).toBe(0);
  });

  it("re-evaluates parent budget when a pinned-model subagent returns a large report (#3114 AC §10)", async () => {
    const bigReport = "Subagent detailed analysis line.\n".repeat(1_200);
    let parentTurn = 0;
    const fx = await createRuntime({
      contextWindow: 272_000,
      maxTokens: 105_000,
      contextStrategy: "pi-desktop",
      history: historyWithAnchor(225_000),
      subagents: [{
        name: "analyst",
        description: "Runs on 64K model.",
        tools: ["Read"],
        prompt: "Analyze and report.",
        model: { providerId: "sub-64k", modelId: "model-64k" },
        source: "builtin",
      }],
      subagentProviders: (baseUrl) => ({
        "sub-64k/model-64k": {
          id: "sub-64k",
          name: "Sub 64K",
          baseUrl,
          modelId: "model-64k",
          apiKey: "fixture-key",
          supportsReasoning: false,
          supportedThinkingLevels: ["off"],
          modelConfig: {
            source: "generic",
            name: "Sub 64K",
            baseUrl,
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 64_000,
            maxTokens: 16_384,
          },
        },
      }),
      turn: (_index, body) => {
        if (body.model === "model-64k") {
          return { kind: "text", text: bigReport, usage: 600 };
        }
        parentTurn += 1;
        if (parentTurn === 1) {
          return {
            kind: "tools",
            calls: [{ id: "call-task-1", name: "Task", args: { agent: "analyst", task: "Produce full analysis." } }],
            usage: 225_500,
          };
        }
        return { kind: "text", text: "Parent synthesized report after compaction.", usage: 1_500 };
      },
    });
    await fx.prompt("Delegate the analysis.");
    expect(fx.turnBodies.some((body) => body.model === "model-64k")).toBe(true);
    expect(fx.checkpoints).toHaveLength(1);
    expect(fx.errors()).toEqual([]);
    const parentBodies = fx.turnBodies.filter((body) => body.model === "fixture-272k");
    expect(parentBodies).toHaveLength(2);
  });

  it("does not preempt third-party plugin strategies between 85%/90% and hardLimit, and still enforces host hardLimit (#3114 AC §11)", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-3114-plugin-"));
    cleanups.push(async () => {
      clearTrustedExtensionCache();
      rmSync(root, { recursive: true, force: true });
    });
    const capturedBudgets: Array<{ tokens: number; hardLimit: number; compactAt: number }> = [];
    const entry = join(root, "strategy.mjs");
    writeFileSync(
      entry,
      `export default function(pi) {
        pi.registerContextStrategy({
          id: "custom-window",
          async project(request) {
            globalThis.__pi3114PluginBudgets.push(request.budget);
            if (globalThis.__pi3114OversizeProjection) {
              return { operations: [{ type: "replace", target: request.entries[0].id, text: "x".repeat(1_200_000) }] };
            }
            return { operations: [] };
          },
        });
      }`,
    );
    (globalThis as Record<string, unknown>).__pi3114PluginBudgets = capturedBudgets;
    (globalThis as Record<string, unknown>).__pi3114OversizeProjection = false;
    cleanups.push(async () => {
      delete (globalThis as Record<string, unknown>).__pi3114PluginBudgets;
      delete (globalThis as Record<string, unknown>).__pi3114OversizeProjection;
    });

    const spec: TrustedExtensionSpec = {
      id: entry,
      entry,
      root,
      source: "plugin",
      pluginId: "demo-plugin",
      label: "Demo",
      contextStrategies: [{ apiVersion: 1, id: "custom-window", name: "Custom Window" }],
    };

    const fx = await createRuntime({
      contextWindow: 272_000,
      maxTokens: 105_000,
      contextStrategy: pluginStrategyKey("demo-plugin", "custom-window"),
      history: historyWithAnchor(240_000),
      trustedExtensions: [spec],
      turn: () => ({ kind: "text", text: "Plugin handled 240K cleanly." }),
    });
    await fx.runtime.loadTrustedExtensions();
    await fx.prompt("Proceed via plugin.");
    expect(fx.summaryBodies).toHaveLength(0);
    expect(fx.checkpoints).toHaveLength(0);
    expect(fx.turnBodies).toHaveLength(1);
    expect(fx.errors()).toEqual([]);
    expect(capturedBudgets).toHaveLength(1);
    expect(capturedBudgets[0]!.hardLimit).toBe(258_400);
    expect(capturedBudgets[0]!.compactAt).toBe(231_200);

    (globalThis as Record<string, unknown>).__pi3114OversizeProjection = true;
    await fx.prompt("Trigger oversized plugin projection.");
    expect(fx.turnBodies).toHaveLength(1);
    expect(fx.errors().some((error) => error.code === "CONTEXT_COMPACTION_FAILED")).toBe(true);
  });

  it("enforces independent limit.input < limit.context end-to-end in DesktopAgentRuntime (#3114 AC §5)", async () => {
    const piFx = await createRuntime({
      contextWindow: 400_000,
      maxTokens: 128_000,
      limit: { context: 400_000, input: 272_000, output: 128_000 },
      contextStrategy: "pi-desktop",
      history: historyWithAnchor(232_000),
      turn: () => ({ kind: "text", text: "Input-limited PI-Desktop reply." }),
    });
    await piFx.prompt("Check input limit.");
    expect(piFx.checkpoints).toHaveLength(1);

    const codexFx = await createRuntime({
      contextWindow: 400_000,
      maxTokens: 128_000,
      limit: { context: 400_000, input: 272_000, output: 128_000 },
      contextStrategy: "codex",
      history: historyWithAnchor(232_000),
      turn: () => ({ kind: "text", text: "Input-limited Codex reply." }),
    });
    await codexFx.prompt("Check input limit.");
    expect(codexFx.checkpoints).toHaveLength(0);
  });

  it("does not commit when disposed mid-summary, but honors a durable append despite abort (#3114 AC §12)", async () => {
    let releaseDisposeSummary!: () => void;
    const disposeGate = new Promise<void>((resolve) => { releaseDisposeSummary = resolve; });
    const disposedFx = await createRuntime({
      contextWindow: 272_000,
      maxTokens: 105_000,
      contextStrategy: "pi-desktop",
      history: historyWithAnchor(235_000),
      summary: () => ({ kind: "hold", until: disposeGate }),
      turn: () => ({ kind: "text", text: "Never reached." }),
    });
    const disposePrompt = disposedFx.prompt("Compact then dispose.");
    await new Promise((resolve) => setTimeout(resolve, 40));
    await disposedFx.runtime.dispose();
    releaseDisposeSummary();
    await disposePrompt.catch(() => {});
    expect(disposedFx.checkpoints).toHaveLength(0);
    expect(disposedFx.events.some(({ event }) => event.type === "compaction_end" && event.ok)).toBe(false);

    let releasePersist!: () => void;
    const persistGate = new Promise<void>((resolve) => { releasePersist = resolve; });
    let persistStarted!: () => void;
    const persistStartedPromise = new Promise<void>((resolve) => { persistStarted = resolve; });
    const history = historyWithAnchor(235_000);
    const abortPersistFx = await createRuntime({
      contextWindow: 272_000,
      maxTokens: 105_000,
      contextStrategy: "pi-desktop",
      history,
      onPersistCompaction: async () => {
        persistStarted();
        await persistGate;
      },
      turn: () => ({ kind: "text", text: "Continued." }),
    });
    const abortPrompt = abortPersistFx.prompt("Compact then abort during persist.");
    await persistStartedPromise;
    const aborting = abortPersistFx.runtime.abort();
    releasePersist();
    await aborting;
    await abortPrompt.catch(() => {});
    expect(abortPersistFx.events.filter(({ event }) => event.type === "compaction_end"))
      .toMatchObject([{ event: { ok: true } }]);
    expect(abortPersistFx.turnBodies).toHaveLength(0);
    expect(abortPersistFx.checkpoints).toHaveLength(1);
    const compaction = abortPersistFx.checkpoints[0]!;
    const restored = await createRuntime({
      history, compaction, contextStrategy: "pi-desktop",
      turn: () => ({ kind: "text", text: "Continued." }),
    });
    for (const fx of [abortPersistFx, restored]) {
      await fx.prompt("Continue after abort.");
      expect(JSON.stringify(fx.turnBodies[0]!.messages)).toContain("Checkpoint 1");
    }
    expect(abortPersistFx.checkpoints).toHaveLength(1);
    expect(restored.checkpoints).toHaveLength(0);
  });

  it("rejects runtime reuse when switching between pi-desktop and codex strategies (#3114 AC §8)", async () => {
    const fx = await createRuntime({
      contextWindow: 272_000,
      maxTokens: 105_000,
      contextStrategy: "pi-desktop",
      turn: () => ({ kind: "text", text: "ok" }),
    });
    const baseMatch = {
      mode: "agent" as const,
      provider: fx.provider,
      thinkingLevel: "off" as const,
      commandShell: { id: "bash" as const, label: "Bash", dialect: "posix" as const, available: true, isDefault: true },
    };
    expect(fx.runtime.matches({ ...baseMatch, contextStrategy: "pi-desktop" })).toBe(true);
    expect(fx.runtime.matches({ ...baseMatch, contextStrategy: "codex" })).toBe(false);
    expect(fx.runtime.firstMismatch({ ...baseMatch, contextStrategy: "codex" })).toContain("contextStrategy");
  });
});
