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

  // JSON escaping doubles every quote, so a quote-heavy request serializes
  // to the same length as a far longer plain one. The rewrite must be charged
  // for the content the provider tokenizes, not for its escaped form.
  it("charges a rewrite for decoded content, not JSON escaping", () => {
    const quoted = `${'"'.repeat(79_000)}${"q".repeat(39_500)}`;
    const plain = "w".repeat(197_500);
    expect(JSON.stringify(plain).length).toBe(JSON.stringify(quoted).length);
    const gate = new StrategyRequestGate(model);
    gate.admitMessages([{ role: "user", content: quoted, timestamp: 1 }]);
    expect(() => gate.admitRewrite(
      { messages: [{ role: "user", content: quoted }] },
      { messages: [{ role: "user", content: plain }] },
    )).toThrow(/^CONTEXT_TOO_LARGE:/);
    // The same final text submitted directly is rejected as well.
    expect(() => new StrategyRequestGate(model).admitMessages([{ role: "user", content: plain, timestamp: 1 }]))
      .toThrow(/^CONTEXT_TOO_LARGE:/);
  });

  it("charges an image swapped for text of the same serialized length", () => {
    const image = `data:image/png;base64,${"A".repeat(300_000)}`;
    const gate = new StrategyRequestGate(model);
    gate.admitMessages(messages);
    expect(() => gate.admitRewrite(
      { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: image } }] }] },
      { messages: [{ role: "user", content: [{ type: "text", text: "w".repeat(image.length) }] }] },
    )).toThrow(/^CONTEXT_TOO_LARGE:/);
  });

  it("charges a data URL in a text field as the text the provider reads", () => {
    const gate = new StrategyRequestGate(model);
    gate.admitMessages(messages);
    expect(() => gate.admitRewrite(
      { messages: [] },
      { messages: [{ role: "user", content: [{ type: "text", text: `data:image/png;base64,${"A".repeat(300_000)}` }] }] },
    )).toThrow(/^CONTEXT_TOO_LARGE:/);
  });

  it("does not charge a rewrite that leaves the content unchanged", () => {
    const near = "n".repeat(160_000);
    const payload = { messages: [{ role: "user", content: near }] };
    const gate = new StrategyRequestGate(model);
    gate.admitMessages([{ role: "user", content: near, timestamp: 1 }]);
    expect(() => gate.admitRewrite(payload, structuredClone(payload))).not.toThrow();
  });
});
