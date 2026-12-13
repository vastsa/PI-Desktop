import {
  createAssistantMessageEventStream, type Api, type AssistantMessage, type Message, type Model,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { classifyAgentError } from "./agent-errors.js";
import { StrategyRequestGate } from "./strategy-request-gate.js";

const model: Model<Api> = {
  id: "fixture", name: "Fixture", api: "anthropic-messages", provider: "fixture",
  baseUrl: "http://127.0.0.1:1", reasoning: false, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 64_000, maxTokens: 8192,
};
const messages: Message[] = [{ role: "user", content: "hello", timestamp: 1 }];

// Anthropic and Responses adapters turn an `onPayload` throw into this generic
// local preparation failure, which would hide the budget reason.
function preparationFailure(): AssistantMessage {
  return {
    role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "error", errorMessage: "Local request preparation failed",
    errorDetails: { code: "LOCAL_REQUEST_ERROR", phase: "request-preparation", message: "Local request preparation failed" },
    timestamp: Date.now(),
  } as AssistantMessage;
}

async function settle(gate: StrategyRequestGate): Promise<AssistantMessage> {
  const inner = createAssistantMessageEventStream();
  const outer = gate.surface(inner);
  const failure = preparationFailure();
  inner.push({ type: "error", reason: "error", error: failure });
  inner.end(failure);
  for await (const event of outer) void event;
  return outer.result();
}

describe("StrategyRequestGate", () => {
  it("admits a rewrite that stays under the hard limit", () => {
    const gate = new StrategyRequestGate(model);
    gate.admitMessages(messages);
    expect(() => gate.admitRewrite({ messages: [] }, { messages: ["w".repeat(350)] })).not.toThrow();
  });

  it("reports an over-budget rewrite as a local CONTEXT_TOO_LARGE", async () => {
    const gate = new StrategyRequestGate(model);
    gate.admitMessages(messages);
    expect(() => gate.admitRewrite({ messages: [] }, { messages: ["w".repeat(400_000)] }))
      .toThrow(/^CONTEXT_TOO_LARGE:/);
    const result = await settle(gate);
    expect(classifyAgentError(new Error(result.errorMessage))).toMatchObject({
      code: "CONTEXT_TOO_LARGE", retriable: false, details: { origin: "local" },
    });
  });

  it("leaves adapter failures alone when the budget did not reject", async () => {
    const gate = new StrategyRequestGate(model);
    gate.admitMessages(messages);
    expect((await settle(gate)).errorMessage).toBe("Local request preparation failed");
  });

  it("rejects over-budget messages before an attempt opens", () => {
    const gate = new StrategyRequestGate(model);
    expect(() => gate.admitMessages([{ role: "user", content: "m".repeat(400_000), timestamp: 1 }]))
      .toThrow(/^CONTEXT_TOO_LARGE:/);
  });
});
