import {
  capabilitiesFromModelConfig,
  capabilitiesFromModelInfo,
  clampThinkingLevel,
  genericModelConfig,
  modelConfigWithBinding,
  visionFromModelConfig,
  type ModelCapabilities,
} from "./model-capabilities.js";
import { describe, expect, it } from "vitest";
import type { ModelInfo, ThinkingLevel } from "@pi-desktop/shared";
import type { ModelConfig } from "./thinking-level.js";

function knownModel(): ModelConfig {
  return {
    ...genericModelConfig("claude-opus-4.6", "https://api.anthropic.com"),
    source: "models.dev" as const,
    name: "Claude 4.6 Opus",
    reasoning: true,
    supportedThinkingLevels: ["low", "medium", "high", "xhigh", "max"] as ThinkingLevel[],
    modalities: {
      input: ["text", "image", "pdf"],
      output: ["text"],
    },
  };
}

describe("main-supplied model capabilities", () => {
  it("uses models.dev modalities for visual transport", () => {
    expect(visionFromModelConfig(knownModel())).toBe(true);
    expect(
      visionFromModelConfig({
        ...genericModelConfig("text-only"),
        modalities: { input: ["text"], output: ["text"] },
      }),
    ).toBe(false);
  });

  it("uses the published reasoning levels without consulting a model catalog", () => {
    expect(capabilitiesFromModelConfig(knownModel())).toEqual({
      supportsReasoning: true,
      supportedThinkingLevels: ["low", "medium", "high", "xhigh", "max"],
    });
    expect(capabilitiesFromModelConfig(genericModelConfig("unknown"))).toEqual({
      supportsReasoning: false,
      supportedThinkingLevels: ["off"],
    });
  });

  it("projects a public models.dev row to the same capability shape", () => {
    const info: ModelInfo = {
      modelId: "model",
      displayName: "Model",
      providerId: "provider",
      modalities: { input: ["text"], output: ["text"] },
      reasoning: true,
      supportedThinkingLevels: ["off", "high"],
      capabilities: ["text", "reasoning"],
      source: "discovered",
      catalogSource: "models.dev",
    };
    expect(capabilitiesFromModelInfo(info)).toEqual({
      supportsReasoning: true,
      supportedThinkingLevels: ["off", "high"],
    });
  });

  it("keeps unknown models on the generic non-reasoning shape", () => {
    const config = genericModelConfig("unknown-model", "https://gateway.example/v1");
    expect(config).toMatchObject({
      source: "generic",
      name: "unknown-model",
      reasoning: false,
      modalities: { input: ["text"], output: ["text"] },
      limit: { context: 128_000, input: 128_000, output: 8_192 },
      contextWindow: 128_000,
      maxTokens: 8_192,
    });
  });

  it("uses the published long-context window when a binding marks its seed as catalog-owned", () => {
    const model = {
      ...knownModel(),
      contextWindow: 1_050_000,
      limit: { context: 1_050_000, input: 922_000, output: 128_000 },
    };
    const configured = modelConfigWithBinding(model, {
      contextWindow: 128_000,
      contextWindowSource: "catalog",
      maxTokens: 8_192,
      thinkingLevels: [],
    });
    expect(configured.contextWindow).toBe(1_050_000);
    expect(configured.limit?.context).toBe(1_050_000);
  });

  it("does not use a generic fallback to replace a catalog snapshot", () => {
    const configured = modelConfigWithBinding(genericModelConfig("gateway-model"), {
      contextWindow: 1_000_000,
      contextWindowSource: "catalog",
      maxTokens: 8_192,
      thinkingLevels: [],
    });
    expect(configured.contextWindow).toBe(1_000_000);
  });

  it("preserves a legacy stored context window without provenance", () => {
    const configured = modelConfigWithBinding(knownModel(), {
      contextWindow: 128_000,
      maxTokens: 8_192,
      thinkingLevels: [],
    });
    expect(configured.contextWindow).toBe(128_000);
  });

  it("applies binding limits and preserves explicit thinking levels", () => {
    const configured = modelConfigWithBinding(
      {
        ...knownModel(),
        thinkingLevelMap: { xhigh: null, max: null },
      },
      {
        contextWindow: 64_000,
        maxTokens: 4_000,
        thinkingLevels: ["off", "minimal", "low", "max"],
      },
    );
    expect(configured.contextWindow).toBe(64_000);
    expect(configured.maxTokens).toBe(4_000);
    expect(configured.reasoning).toBe(true);
    expect(configured.supportedThinkingLevels).toEqual([
      "off",
      "minimal",
      "low",
      "max",
    ]);
    expect(configured.thinkingLevelMap).toMatchObject({ max: "max" });

    const enlarged = modelConfigWithBinding(knownModel(), {
      contextWindow: 256_000,
      maxTokens: 8_192,
      thinkingLevels: [],
    });
    expect(enlarged.contextWindow).toBe(256_000);
    expect(enlarged.catalogContextWindow).toBe(128_000);

    const unknown = modelConfigWithBinding(genericModelConfig("unknown"), {
      contextWindow: 16_000,
      maxTokens: 2_000,
      thinkingLevels: ["high"],
    });
    expect(unknown.reasoning).toBe(true);
    expect(unknown.supportedThinkingLevels).toEqual(["high"]);

    const cataloguedNonReasoning = modelConfigWithBinding(
      {
        ...genericModelConfig("catalogued-chat"),
        source: "models.dev" as const,
        reasoning: false,
        supportedThinkingLevels: [],
      },
      {
        contextWindow: 16_000,
        maxTokens: 2_000,
        thinkingLevels: ["medium"],
      },
    );
    expect(cataloguedNonReasoning.reasoning).toBe(true);
    expect(cataloguedNonReasoning.supportedThinkingLevels).toEqual(["medium"]);
  });

  it("clamps sparse catalog capability lists using the nearest supported level", () => {
    const capabilities: ModelCapabilities = {
      supportsReasoning: true,
      supportedThinkingLevels: ["off", "low", "high"] as ThinkingLevel[],
    };
    expect(clampThinkingLevel(capabilities, "minimal")).toBe("low");
    expect(clampThinkingLevel(capabilities, "max")).toBe("high");
  });
});

describe("binding attachment capability overrides", () => {
  const baseBinding = {
    contextWindow: 200_000,
    maxTokens: 32_000,
    thinkingLevels: ["medium"] as ThinkingLevel[],
  };

  it("keeps generic models text-only without a stored image override", () => {
    const model = genericModelConfig("custom-model");
    for (const binding of [baseBinding, { ...baseBinding, supportsImages: null }, null, undefined]) {
      const config = modelConfigWithBinding(model, binding);
      expect(visionFromModelConfig(config)).toBe(false);
      expect(config.modalities?.input).toEqual(["text"]);
      expect(config.input).toEqual(["text"]);
    }
    expect(visionFromModelConfig(model)).toBe(false);
  });

  it("preserves text-only modalities for unbound generic models with explicit thinking levels", () => {
    const model: ModelConfig = {
      ...genericModelConfig("live-only-model"),
      supportedThinkingLevels: ["medium"],
    };
    const config = modelConfigWithBinding(model, null);
    expect(visionFromModelConfig(config)).toBe(false);
    expect(config.modalities?.input).toEqual(["text"]);
    expect(config.input).toEqual(["text"]);
  });

  it("preserves text-only modalities for bound generic models with explicit thinking levels", () => {
    const model: ModelConfig = {
      ...genericModelConfig("live-only-model"),
      supportedThinkingLevels: ["medium"],
    };
    const config = modelConfigWithBinding(model, baseBinding);
    expect(visionFromModelConfig(config)).toBe(false);
    expect(config.modalities?.input).toEqual(["text"]);
    expect(config.input).toEqual(["text"]);
  });

  it.each([false, true])("honors supportsImages=%s for generic models", (supportsImages) => {
    const config = modelConfigWithBinding(genericModelConfig("custom-model"), {
      ...baseBinding,
      supportsImages,
    });
    expect(visionFromModelConfig(config)).toBe(supportsImages);
    expect(config.modalities?.input.includes("image")).toBe(supportsImages);
    expect(config.input.includes("image")).toBe(supportsImages);
  });

  it("keeps catalog text-only models text-only without an image override", () => {
    const model: ModelConfig = {
      ...genericModelConfig("catalog-text-only"),
      source: "models.dev",
    };
    expect(modelConfigWithBinding(model, null)).toBe(model);
    const config = modelConfigWithBinding(model, baseBinding);
    expect(visionFromModelConfig(config)).toBe(false);
    expect(config.modalities?.input).toEqual(["text"]);
    expect(config.input).toEqual(["text"]);
  });

  it("follows the published modalities when no override is stored", () => {
    const config = modelConfigWithBinding(knownModel(), {
      ...baseBinding,
      supportsImages: null,
      supportsDocuments: null,
    });
    expect(config.modalities?.input).toEqual(["text", "image", "pdf"]);
    expect(visionFromModelConfig(config)).toBe(true);
  });

  it("turns image transport off for a vision model the user opted out of", () => {
    const config = modelConfigWithBinding(knownModel(), {
      ...baseBinding,
      supportsImages: false,
    });
    expect(config.modalities?.input).not.toContain("image");
    expect(config.input).not.toContain("image");
    expect(visionFromModelConfig(config)).toBe(false);
  });

  it("grants image transport to a model the catalog calls text-only", () => {
    // A proxied endpoint routinely accepts input its catalog entry omits, so the
    // override is applied rather than narrowed to the published capability.
    const textOnly = {
      ...genericModelConfig("proxy-model", "https://proxy.test/v1"),
      modalities: { input: ["text"] as const, output: ["text"] as const },
    };
    const config = modelConfigWithBinding(textOnly, {
      ...baseBinding,
      supportsImages: true,
    });
    expect(config.modalities?.input).toContain("image");
    expect(config.input).toContain("image");
    expect(visionFromModelConfig(config)).toBe(true);
  });

  it("records a document override without adding an untransportable modality to the adapter subset", () => {
    const config = modelConfigWithBinding(knownModel(), {
      ...baseBinding,
      supportsDocuments: false,
    });
    expect(config.modalities?.input).not.toContain("pdf");
    // pi-ai has no PDF content block, so the adapter subset never carried it.
    expect(config.input).toEqual(["text", "image"]);
  });

  it("keeps text input even when every override is off", () => {
    const config = modelConfigWithBinding(knownModel(), {
      ...baseBinding,
      supportsImages: false,
      supportsDocuments: false,
    });
    expect(config.modalities?.input).toEqual(["text"]);
    expect(config.input).toEqual(["text"]);
  });

  it("leaves limits and explicit thinking levels untouched by a capability override", () => {
    const config = modelConfigWithBinding(knownModel(), {
      ...baseBinding,
      thinkingLevels: ["medium", "off"] as ThinkingLevel[],
      supportsImages: true,
    });
    expect(config.contextWindow).toBe(200_000);
    expect(config.maxTokens).toBe(32_000);
    expect(config.supportedThinkingLevels).toEqual(["off", "medium"]);
  });
});

describe("unmatched model effective thinking policy", () => {
  it("keeps every manually selected level without inventing published metadata", () => {
    const levels: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
    const published = genericModelConfig("route/unknown");
    for (const binding of [undefined, { contextWindow: 128_000, maxTokens: 8_192, thinkingLevels: [] }]) {
      const effective = modelConfigWithBinding(published, binding);
      const capabilities = capabilitiesFromModelConfig(effective);
      expect(capabilities.supportedThinkingLevels).toEqual(levels);
      for (const level of levels) expect(clampThinkingLevel(capabilities, level)).toBe(level);
      expect(effective.thinkingLevelMap).toMatchObject({ xhigh: "xhigh", max: "max" });
    }
    expect(published.reasoning).toBe(false);
    expect(published.supportedThinkingLevels).toEqual([]);
  });

  it("preserves explicit restrictions and trusted non-reasoning records", () => {
    const generic = genericModelConfig("route/unknown");
    const binding = { contextWindow: 128_000, maxTokens: 8_192, thinkingLevels: ["off"] as ThinkingLevel[] };
    expect(capabilitiesFromModelConfig(modelConfigWithBinding(generic, binding)).supportsReasoning).toBe(false);
    const trusted = { ...generic, source: "models.dev" as const };
    expect(capabilitiesFromModelConfig(modelConfigWithBinding(trusted)).supportsReasoning).toBe(false);
    expect(capabilitiesFromModelConfig(modelConfigWithBinding(trusted, { ...binding, thinkingLevels: [] })).supportsReasoning).toBe(false);
  });
});

it("keeps native Pi null and absent extended mappings unavailable", () => {
  const configured = modelConfigWithBinding({ ...knownModel(), source: "pi",
    supportedThinkingLevels: ["low", "high"], thinkingLevelMap: { off: null, xhigh: null } }, {
    contextWindow: 64_000, maxTokens: 4_000, thinkingLevels: ["low", "xhigh", "max"],
  });
  expect(configured.supportedThinkingLevels).toEqual(["low"]);
  expect(configured.thinkingLevelMap?.xhigh).toBeNull();
  expect(configured.thinkingLevelMap?.max).toBeUndefined();
});
describe("unsigned thinking signature model binding", () => {
  const model = {
    ...genericModelConfig("relay-model", "https://relay.example"),
    reasoning: true,
    compat: { supportsStrictTools: true, allowEmptySignature: false },
  };
  const base = {
    contextWindow: 128_000,
    maxTokens: 8_192,
    thinkingLevels: ["off", "high"] as ThinkingLevel[],
  };

  it("preserves catalog compat when the binding is absent", () => {
    const config = modelConfigWithBinding(model, base);
    expect(config.compat).toEqual({ supportsStrictTools: true, allowEmptySignature: false });
  });

  it.each([true, false])("lets the explicit binding value %s override catalog compat", (value) => {
    const config = modelConfigWithBinding(model, {
      ...base,
      allowEmptyThinkingSignature: value,
    });
    expect(config.compat).toEqual({ supportsStrictTools: true, allowEmptySignature: value });
  });
});
