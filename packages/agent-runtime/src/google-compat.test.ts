import { afterEach, describe, expect, it, vi } from "vitest";
import { clampThinkingLevel as clampPiThinkingLevel, type Api, type Model } from "@earendil-works/pi-ai";

import { googleThinkingLevelMap, googleWireCompat } from "./google-compat.js";
import { genericModelConfig, modelConfigWithBinding } from "./model-capabilities.js";
import { completeOneShot } from "./one-shot-complete.js";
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

  it("derives level compat for rolling Gemini latest aliases only when options are absent", () => {
    for (const api of ["google-generative-ai", "google-vertex"]) {
      for (const modelId of [
        "gemini-pro-latest",
        "models/gemini-pro-latest",
        "models/gemini-flash-latest",
        "google/gemini-flash-lite-latest",
      ]) {
        expect(googleWireCompat({ reasoning: true }, api, modelId)).toEqual({
          thinkingConfig: "level",
          requiresToolCallId: true,
          supportsStrictMode: true,
        });
      }
    }
    expect(googleWireCompat({ reasoning: true }, "google-generative-ai", "my-gemini-pro-latest")).toBeUndefined();
    expect(googleWireCompat({ reasoning: false }, "google-generative-ai", "gemini-pro-latest")).toBeUndefined();
    expect(googleWireCompat({ reasoning: true }, "openai-completions", "gemini-pro-latest")).toBeUndefined();
    expect(
      googleWireCompat(
        { reasoning: true, compat: { thinkingConfig: "budget" } },
        "google-generative-ai",
        "gemini-pro-latest",
      ),
    ).toEqual({
      thinkingConfig: "budget",
      requiresToolCallId: true,
      supportsStrictMode: true,
    });
    expect(
      googleWireCompat(
        { reasoning: true, reasoningOptions: [effortLevels, budgetTokens] },
        "google-generative-ai",
        "gemini-pro-latest",
      ),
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

async function captureOneShotBody(
  provider: RuntimeProviderConfig,
  thinkingLevel: "off" | "minimal" | "high",
): Promise<Record<string, unknown>> {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return googleOkResponse();
  });
  await completeOneShot(
    provider,
    { messages: [{ role: "user", content: "Generate a short title.", timestamp: Date.now() }] },
    thinkingLevel,
  );
  expect(bodies).toHaveLength(1);
  return bodies[0];
}

async function captureDisabledStreamBody(
  provider: RuntimeProviderConfig,
): Promise<Record<string, unknown>> {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return googleOkResponse();
  });
  const model = buildProviderModel(provider);
  const models = createProviderModels(provider, model);
  const message = await models
    .streamSimple(model, { messages: [{ role: "user", content: "Say ok.", timestamp: Date.now() }] }, {})
    .result();
  expect(message.errorMessage).toBeUndefined();
  expect(message.stopReason).toBe("stop");
  expect(bodies).toHaveLength(1);
  return bodies[0];
}

describe("googleThinkingLevelMap", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("pins omitted base levels for effort-published Google models while leaving explicit entries and other APIs intact", () => {
    const proEffort = { type: "effort", values: ["low", "medium", "high"] };
    expect(
      googleThinkingLevelMap(
        { reasoning: true, reasoningOptions: [proEffort], thinkingLevelMap: { low: "low", medium: "medium", high: "high" } },
        "gemini-3.1-pro-preview",
        "google-generative-ai",
      ),
    ).toEqual({ off: null, minimal: null, low: "low", medium: "medium", high: "high" });

    // Explicit string mappings always win.
    const explicit = { minimal: "minimal", low: "low", high: "high" };
    expect(
      googleThinkingLevelMap(
        { reasoning: true, thinkingLevelMap: explicit },
        "gemini-3-pro-preview",
        "google-generative-ai",
      ),
    ).toEqual({ off: null, minimal: "minimal", low: "low", high: "high" });

    // Non-Google APIs and budget-only models are returned untouched.
    const nonGoogle = { low: "low", high: "high" };
    for (const api of ["openai-completions", "anthropic-messages", "openai-responses"]) {
      expect(
        googleThinkingLevelMap(
          { reasoning: true, reasoningOptions: [proEffort], thinkingLevelMap: nonGoogle },
          "claude-opus-4.6",
          api,
        ),
      ).toBe(nonGoogle);
    }
    const budgetMap = { off: "none", medium: "medium" };
    expect(
      googleThinkingLevelMap(
        { reasoning: true, reasoningOptions: [budgetTokens], thinkingLevelMap: budgetMap },
        "gemini-2.5-pro",
        "google-generative-ai",
      ),
    ).toBe(budgetMap);

    // Hybrid effort + budget options leave non-level models untouched while still guarding Pro IDs.
    expect(
      googleThinkingLevelMap(
        { reasoning: true, reasoningOptions: [proEffort, budgetTokens], thinkingLevelMap: budgetMap },
        "gemini-2.5-pro",
        "google-generative-ai",
      ),
    ).toBe(budgetMap);
    expect(
      googleThinkingLevelMap(
        { reasoning: true, reasoningOptions: [proEffort, budgetTokens], thinkingLevelMap: { low: "low" } },
        "gemini-3.1-pro-preview",
        "google-generative-ai",
      ),
    ).toEqual({ off: null, minimal: null, low: "low" });

    // compat.thinkingConfig: "budget" and reasoning: false override Pro IDs; compat.thinkingConfig: "level" covers versionless IDs.
    const rawMap = { low: "low", high: "high" };
    expect(
      googleThinkingLevelMap(
        { reasoning: true, compat: { thinkingConfig: "budget" }, thinkingLevelMap: rawMap },
        "gemini-3-pro-preview",
        "google-generative-ai",
      ),
    ).toBe(rawMap);
    expect(
      googleThinkingLevelMap(
        { reasoning: false, thinkingLevelMap: rawMap },
        "gemini-3-pro-preview",
        "google-generative-ai",
      ),
    ).toBe(rawMap);
    expect(
      googleThinkingLevelMap(
        { reasoning: true, compat: { thinkingConfig: "level" }, thinkingLevelMap: { low: "low" } },
        "gemini-custom",
        "google-generative-ai",
      ),
    ).toEqual({ off: null, low: "low" });

    // Malformed effort ladders with no recognized level never null out all five base levels.
    expect(
      googleThinkingLevelMap(
        { reasoning: true, reasoningOptions: [{ type: "effort", values: ["auto"] }] },
        "gemini-3-flash-preview",
        "google-generative-ai",
      ),
    ).toBeUndefined();

    // Two-digit Gemini Pro major versions match pi-ai's version parsing.
    expect(
      googleThinkingLevelMap(
        { reasoning: true },
        "gemini-10-pro-preview",
        "google-vertex",
      ),
    ).toEqual({ off: null, minimal: null });
  });

  it("keeps catalog and custom Gemini 3+ Pro models off THINKING_LEVEL_MINIMAL and thinkingBudget: 0", async () => {
    const catalogPro = modelsDevConfig("gemini-3.1-pro-preview", [
      { type: "effort", values: ["low", "medium", "high"] },
    ]);
    // Even with a legacy binding that still advertises "off", effort-ladder null pins prevent MINIMAL.
    const catalogProvider = googleProvider("gemini-3.1-pro-preview", catalogPro);
    for (const thinking of [
      thinkingConfigOf(await captureOneShotBody(catalogProvider, "off")),
      thinkingConfigOf(await captureOneShotBody(catalogProvider, "minimal")),
      thinkingConfigOf(await captureDisabledStreamBody(catalogProvider)),
    ]) {
      expect(thinking?.thinkingLevel).toBe("LOW");
      expect(thinking).not.toHaveProperty("thinkingBudget");
    }

    // Custom/unlisted Gemini 3 Pro and custom-gateway Gemini 3.1 Pro bypass models.dev.
    for (const modelId of ["gemini-3-pro-preview", "gemini-3.1-pro-preview", "gemini-4-pro-preview", "gemini-pro-latest"]) {
      const generic = modelConfigWithBinding(genericModelConfig(modelId, "https://generativelanguage.googleapis.com/v1beta"));
      const provider = googleProvider(modelId, generic);
      for (const thinking of [
        thinkingConfigOf(await captureOneShotBody(provider, "off")),
        thinkingConfigOf(await captureOneShotBody(provider, "minimal")),
        thinkingConfigOf(await captureDisabledStreamBody(provider)),
      ]) {
        expect(thinking?.thinkingLevel).toBe("LOW");
        expect(thinking).not.toHaveProperty("thinkingBudget");
      }

      const vertexMap = googleThinkingLevelMap(generic, modelId, "google-vertex");
      expect(vertexMap?.off).toBeNull();
      expect(vertexMap?.minimal).toBeNull();
      const vertexModel = {
        ...buildProviderModel(provider),
        api: "google-vertex" as const,
        thinkingLevelMap: vertexMap,
      } as Model<Api>;
      expect(clampPiThinkingLevel(vertexModel, "off")).toBe("low");
    }
  });

  it("never empties supported levels when a custom Pro binding only lists minimal or unmapped extended levels", () => {
    const narrow = modelConfigWithBinding(
      genericModelConfig("gemini-3-pro-preview", "https://generativelanguage.googleapis.com/v1beta"),
      { contextWindow: 128_000, maxTokens: 8_192, thinkingLevels: ["minimal"] },
    );
    const model = buildProviderModel(googleProvider("gemini-3-pro-preview", narrow));
    expect(model.thinkingLevelMap?.off).toBeNull();
    expect(model.thinkingLevelMap?.minimal).toBeNull();
    expect(model.thinkingLevelMap?.low).toBeUndefined();
    expect(clampPiThinkingLevel(model, "off")).toBe("low");
    expect(clampPiThinkingLevel(model, "minimal")).toBe("low");

    const unmappedExtended = googleThinkingLevelMap(
      { reasoning: true, supportedThinkingLevels: ["xhigh"] },
      "gemini-3-pro-preview",
      "google-generative-ai",
    );
    expect(unmappedExtended).toEqual({ off: null, minimal: null });
    const preNulled = googleThinkingLevelMap(
      {
        reasoning: true,
        supportedThinkingLevels: ["low", "medium", "high"],
        thinkingLevelMap: { low: null, medium: null, high: null },
      },
      "gemini-3-pro-preview",
      "google-generative-ai",
    );
    expect(preNulled).toEqual({ off: null, minimal: null, low: null, medium: null, high: null });
  });

  it("keeps Gemini 3 Flash supporting MINIMAL and Gemini 2.5 models on thinkingBudget", async () => {
    const catalogFlash = {
      ...modelsDevConfig("gemini-3-flash-preview", [
        { type: "effort", values: ["minimal", "low", "medium", "high"] },
      ]),
      supportedThinkingLevels: ["minimal", "low", "medium", "high"] as ModelConfig["supportedThinkingLevels"],
    };
    const customFlash = modelConfigWithBinding(
      genericModelConfig("gemini-3-flash-preview", "https://generativelanguage.googleapis.com/v1beta"),
    );
    for (const config of [catalogFlash, customFlash]) {
      const provider = googleProvider("gemini-3-flash-preview", config);
      expect(thinkingConfigOf(await captureOneShotBody(provider, "off"))?.thinkingLevel).toBe("MINIMAL");
      expect(thinkingConfigOf(await captureOneShotBody(provider, "minimal"))?.thinkingLevel).toBe("MINIMAL");
      expect(thinkingConfigOf(await captureDisabledStreamBody(provider))?.thinkingLevel).toBe("MINIMAL");
    }

    for (const modelId of ["gemini-2.5-pro", "gemini-2.5-flash"]) {
      const catalogBudget = modelsDevConfig(modelId, [budgetTokens]);
      const customBudget = modelConfigWithBinding(
        genericModelConfig(modelId, "https://generativelanguage.googleapis.com/v1beta"),
      );
      for (const config of [catalogBudget, customBudget]) {
        const provider = googleProvider(modelId, config);
        for (const offThinking of [
          thinkingConfigOf(await captureOneShotBody(provider, "off")),
          thinkingConfigOf(await captureDisabledStreamBody(provider)),
        ]) {
          expect(offThinking?.thinkingBudget).toBe(0);
          expect(offThinking).not.toHaveProperty("thinkingLevel");
        }
        const highThinking = thinkingConfigOf(await captureOneShotBody(provider, "high"));
        expect(highThinking?.thinkingBudget).toEqual(expect.any(Number));
        expect(highThinking).not.toHaveProperty("thinkingLevel");
      }
    }
  });
});
