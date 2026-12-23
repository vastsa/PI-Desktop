import { afterEach, describe, expect, it, vi } from "vitest";

import { googleWireCompat } from "./google-compat.js";
import { genericModelConfig } from "./model-capabilities.js";
import { buildProviderModel, createProviderModels, type RuntimeProviderConfig } from "./provider-binding.js";
import type { ModelConfig } from "./thinking-level.js";

const effortLevels = { type: "effort", values: ["minimal", "low", "medium", "high", "xhigh"] };
const budgetTokens = { type: "budget_tokens", min: 128, max: 32768 };

describe("googleWireCompat", () => {
  it("gives effort-published Google models thinking levels, tool-call ids and strict tools", () => {
    expect(googleWireCompat({ reasoning: true, reasoningOptions: [effortLevels] }, "google-generative-ai")).toEqual({
      thinkingConfig: "level",
      requiresToolCallId: true,
      supportsStrictMode: true,
    });
    expect(googleWireCompat({ reasoning: true, reasoningOptions: [effortLevels] }, "google-vertex")).toMatchObject({
      thinkingConfig: "level",
    });
  });

  it("keeps the token budget for budget-published models", () => {
    expect(googleWireCompat({ reasoning: true, reasoningOptions: [budgetTokens] }, "google-generative-ai")).toEqual({
      thinkingConfig: "budget",
    });
  });

  it("lets explicit compat win and leaves everything else untouched", () => {
    expect(
      googleWireCompat(
        { reasoning: true, reasoningOptions: [effortLevels], compat: { supportsStrictMode: false, supportsMidConvoSystemMessages: true } },
        "google-generative-ai",
      ),
    ).toEqual({
      thinkingConfig: "level",
      requiresToolCallId: true,
      supportsStrictMode: false,
      supportsMidConvoSystemMessages: true,
    });
    // Other wire APIs, non-reasoning models, and unpublished or ambiguous options keep pi-ai's own detection.
    expect(googleWireCompat({ reasoning: true, reasoningOptions: [effortLevels] }, "openai-completions")).toBeUndefined();
    expect(googleWireCompat({ reasoning: false, reasoningOptions: [effortLevels] }, "google-generative-ai")).toBeUndefined();
    expect(googleWireCompat({ reasoning: true }, "google-generative-ai")).toBeUndefined();
    expect(
      googleWireCompat({ reasoning: true, reasoningOptions: [effortLevels, budgetTokens] }, "google-generative-ai"),
    ).toBeUndefined();
  });
});

function googleOkResponse(): Response {
  const chunk = (body: unknown) => `data: ${JSON.stringify(body)}\n\n`;
  return new Response(
    chunk({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, index: 0 }] }) +
      chunk({
        candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP", index: 0 }],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
      }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

/** The catalog shape Desktop builds from a models.dev Google record. */
function modelsDevConfig(modelId: string, reasoningOptions: ModelConfig["reasoningOptions"]): ModelConfig {
  return {
    ...genericModelConfig(modelId, "https://generativelanguage.googleapis.com/v1beta"),
    source: "models.dev",
    reasoning: true,
    reasoningOptions,
    supportedThinkingLevels: ["off", "low", "medium", "high"],
  };
}

function googleProvider(modelId: string, modelConfig: ModelConfig): RuntimeProviderConfig {
  return {
    id: "google",
    name: "Google Gemini",
    vendorKey: "google",
    apiStyle: "google_generative_ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    modelId,
    apiKey: "AIza-test",
    authKind: "api_key",
    supportsReasoning: true,
    supportedThinkingLevels: ["off", "low", "medium", "high"],
    modelConfig,
  };
}

/** Desktop's runtime request path: binding → account models → pi-ai's Google adapter. */
async function sendOneTurn(provider: RuntimeProviderConfig): Promise<Record<string, unknown>> {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return googleOkResponse();
  });
  const model = buildProviderModel(provider);
  const models = createProviderModels(provider, model);
  const stream = models.streamSimple(
    model,
    { messages: [{ role: "user", content: "Say ok.", timestamp: Date.now() }] },
    { reasoning: "high" },
  );
  const message = await stream.result();
  expect(message.errorMessage).toBeUndefined();
  expect(message.stopReason).toBe("stop");
  expect(bodies).toHaveLength(1);
  return bodies[0];
}

function thinkingConfigOf(body: Record<string, unknown>): Record<string, unknown> | undefined {
  const generation = body.generationConfig as { thinkingConfig?: Record<string, unknown> } | undefined;
  return generation?.thinkingConfig;
}

describe("Gemini requests from a models.dev catalog", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends Gemini Helium's thinking level instead of a token budget", async () => {
    const body = await sendOneTurn(
      googleProvider("gemini-helium", modelsDevConfig("gemini-helium", [effortLevels])),
    );
    const thinking = thinkingConfigOf(body);
    expect(thinking?.thinkingLevel).toBe("HIGH");
    expect(thinking).not.toHaveProperty("thinkingBudget");
  });

  it("keeps Gemini 2.5 Pro on its token budget", async () => {
    const body = await sendOneTurn(
      googleProvider("gemini-2.5-pro", modelsDevConfig("gemini-2.5-pro", [budgetTokens])),
    );
    const thinking = thinkingConfigOf(body);
    expect(thinking?.thinkingBudget).toEqual(expect.any(Number));
    expect(thinking).not.toHaveProperty("thinkingLevel");
  });
});
