import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalRequestError, type AssistantMessage, type Models } from "@earendil-works/pi-ai";
import type { MessageUsage } from "@pi-desktop/shared";
import { withCompactionRequestHeaders } from "./compaction-request.js";
import { createSummaryRequestBudget } from "./compaction-summary-budget.js";
import { generateChunkedSummary } from "./compaction-summary-plan.js";
import { completeAutomaticSummary, type AutomaticSummaryRetry } from "./compaction-summary-retry.js";
import { compact, generateSummaryWithUsage } from "./pi-runtime-compaction-summary.js";
import { buildProviderModel, type RuntimeProviderConfig } from "./provider-binding.js";
import { prepareDelegateTurnContext } from "./subagent-context.js";
import type { RetryWaitActivity } from "./retry-outage.js";

const provider: RuntimeProviderConfig = {
  id: "bound-row", name: "Fixture", modelId: "model", apiKey: "fixture",
  apiStyle: "responses", baseUrl: "https://example.invalid/v1", vendorKey: "custom",
  supportsReasoning: false, supportedThinkingLevels: ["off"],
};
const model = buildProviderModel(provider);
const retry: AutomaticSummaryRetry = { provider, sessionId: "session", turnId: "turn" };
const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
const budget = () => createSummaryRequestBudget({ hardLimit: 83_616, requestHeadroom: 16_384, modelMaxTokens: 8_192 });
function reply(text: string, errorMessage?: string): AssistantMessage {
  return {
    role: "assistant", model: model.id, provider: model.provider, api: model.api, timestamp: 1,
    content: text ? [{ type: "text", text }] : [], stopReason: errorMessage ? "error" : "stop", errorMessage,
    usage: { input: 10, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 13,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}
function collection(completeSimple: Models["completeSimple"]) {
  return { completeSimple } as Models;
}

afterEach(() => { vi.useRealTimers(); });

describe("automatic summary recovery", () => {
  it("replays just the failed chunk with the same prompt, cache key and its own usage per attempt", async () => {
    vi.useFakeTimers();
    const prompts: string[] = [];
    const payloads: unknown[] = [];
    const reports: MessageUsage[] = [];
    const waits: RetryWaitActivity[] = [];
    const models = withCompactionRequestHeaders(collection(async (requestModel, context, options) => {
      prompts.push(JSON.stringify(context.messages));
      payloads.push(await options?.onPayload?.({}, requestModel));
      if (prompts.length === 1) return reply("first checkpoint");
      if (prompts.length === 2) throw new TypeError("fetch failed");
      if (prompts.length <= 5) return reply("partial", "stream terminated");
      return reply("completed");
    }), provider, retry.sessionId, usage => reports.push(usage));
    const limits = budget();
    const pending = generateChunkedSummary({
      messagesToSummarize: [], retainedTail: [], turnPrefixMessages: [], isSplitTurn: false, tokensBefore: 100_000,
      settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
      fileOps: { read: new Set(), written: new Set(), edited: new Set() },
    }, [[user("first")], [user("second")]], chunk => compact(chunk, models, model, limits, undefined, undefined,
      { ...retry, onWait: activity => waits.push(activity) }, undefined, new AbortController().signal));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await pending).toMatchObject({ ok: true, value: { summary: "completed", usage: { totalTokens: 26 } } });
    expect(waits.map(wait => wait.attempt)).toEqual([1, 2, 3, 4]);
    expect(prompts).toHaveLength(6);
    expect(prompts[1]).toContain("first checkpoint");
    expect(new Set(prompts.slice(1)).size).toBe(1);
    expect(payloads).toEqual(Array(6).fill({ prompt_cache_key: retry.sessionId }));
    expect(new Set(reports.map(report => report.operationId)).size).toBe(5);
    expect(limits.correction.spent).toBe(false);
  });

  it.each([true, false])("uses the captured 402 and server deadline only on the exact row (matches: %s)", async matches => {
    vi.useFakeTimers();
    const waits: RetryWaitActivity[] = [];
    const http = vi.fn(async () => new Response(null, { status: 402, headers: { "Retry-After": "120" } }));
    const optionsSeen: Array<number | undefined> = [];
    const models = collection(async (_model, _context, options) => {
      optionsSeen.push(options?.maxRetries);
      if (optionsSeen.length > 1) return reply("paid");
      await options?.fetch?.("https://example.invalid");
      return reply("", "gateway denied");
    });
    const pending = completeAutomaticSummary(models, model, { messages: [] }, { fetch: http }, {
      ...retry, onWait: activity => waits.push(activity), providerRetryRules: [{
        providerId: matches ? provider.id : "other", statusCode: 402, keyword: "DENIED",
      }],
    });
    await vi.advanceTimersByTimeAsync(119_999);
    expect(optionsSeen).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).stopReason).toBe(matches ? "stop" : "error");
    expect(waits.map(wait => wait.retryDelayMs)).toEqual(matches ? [120_000] : []);
    expect(optionsSeen).toEqual(matches ? [0, 0] : [0]);
  });

  it("recovers a delegate instead of degrading or dropping its active task", async () => {
    vi.useFakeTimers();
    const taskBrief = "Keep working";
    const responses = [reply("", "402 payment required"), reply("delegate recovered")];
    const pending = prepareDelegateTurnContext({
      messages: [user(taskBrief), { ...reply("done"), usage: { ...reply("").usage, input: 110_000, totalTokens: 110_003 } }],
      model: { ...model, contextWindow: 128_000, maxTokens: 8_192 }, taskBrief, retentionMode: "active_turn",
      summaryModels: () => collection(async () => responses.shift()!), signal: new AbortController().signal,
      summaryRetry: { ...retry, parentToolCallId: "task-1", providerRetryRules: [{ providerId: provider.id, statusCode: 402 }] },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await pending).toMatchObject({ kind: "compacted", messages: [
      { role: "compactionSummary", summary: "delegate recovered" }, user(taskBrief),
    ] });
  });

  it("cancels a waiting summary without dispatching another attempt", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const send = vi.fn(async () => reply("", "503 Service unavailable"));
    const pending = generateSummaryWithUsage([user("one")], collection(send), model, budget(), undefined, undefined,
      undefined, retry, undefined, controller.signal);
    await vi.advanceTimersByTimeAsync(1);
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, error: { code: "aborted" } });
    await vi.runAllTimersAsync();
    expect(send).toHaveBeenCalledOnce();
  });

  it.each(["host RPC unavailable", "context window exceeded", "Request aborted", "Invalid API key"])(
    "does not treat %s as transient", async message => {
      const send = vi.fn(async () => reply("", message));
      const result = await completeAutomaticSummary(collection(send), model, { messages: [] }, {}, {
        ...retry, providerRetryRules: [{ providerId: provider.id, keyword: message === "Invalid API key" ? "other" : message }],
      });
      expect(result.stopReason).toBe(message === "Request aborted" ? "aborted" : "error");
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it.each(["payload", "usage"])("does not replay a local %s observer failure", async phase => {
    const observer = () => { throw new Error("503 local observer failure"); };
    const calls: string[] = [];
    const models = withCompactionRequestHeaders(collection(async (requestModel, _context, options) => {
      calls.push(requestModel.id);
      try {
        await options?.onPayload?.({}, requestModel);
      } catch {
        // Some SDKs report the callback error as a provider failure without its cause.
        return reply("", "503 service unavailable");
      }
      return reply("already paid");
    }), provider, retry.sessionId, phase === "usage" ? observer : undefined, phase === "payload" ? observer : undefined);
    await expect(completeAutomaticSummary(models, model, { messages: [] }, {}, retry)).rejects.toBeInstanceOf(LocalRequestError);
    expect(calls).toEqual([model.id]);
  });

  it("does not let a custom rule override local errors or the one quality correction", async () => {
    const policy = { ...retry, providerRetryRules: [{ providerId: provider.id, keyword: "request" }] };
    const local = new LocalRequestError("context-validation");
    const send = vi.fn(async () => { throw local; });
    await expect(completeAutomaticSummary(collection(send), model, { messages: [] }, {}, policy)).rejects.toBe(local);
    expect(send).toHaveBeenCalledOnce();
    const empty = vi.fn(async () => reply(""));
    const result = await generateSummaryWithUsage([user("one")], collection(empty), model, budget(), undefined, undefined,
      undefined, policy, undefined, new AbortController().signal);
    expect(result).toMatchObject({ ok: false, error: { code: "summary_rejected" } });
    expect(empty).toHaveBeenCalledTimes(2);
  });
});
