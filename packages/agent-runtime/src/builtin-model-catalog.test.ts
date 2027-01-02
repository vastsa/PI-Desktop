import { describe, expect, it } from "vitest";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";

import { lookupBuiltinModelConfig } from "./builtin-model-catalog.js";

describe("lookupBuiltinModelConfig", () => {
  it("resolves built-in model capabilities by vendor, origin, and cross-provider fallback", () => {
    const sample = builtinProviders()
      .flatMap((provider) => provider.getModels().map((model) => ({ providerId: provider.id, model })))
      .find(({ model }) => model.reasoning && model.input.includes("image"));
    expect(sample).toBeDefined();

    const byVendor = lookupBuiltinModelConfig({ vendorKey: sample!.providerId }, sample!.model.id);
    expect(byVendor).toBeDefined();
    expect(byVendor?.reasoning).toBe(true);
    expect(byVendor?.modalities?.input).toContain("image");
    expect(byVendor?.contextWindow).toBe(sample!.model.contextWindow);

    const byProxy = lookupBuiltinModelConfig({ vendorKey: "custom", baseUrl: "https://relay.example.test/v1" }, sample!.model.id);
    expect(byProxy?.reasoning).toBe(true);
    expect(byProxy?.contextWindow).toBe(sample!.model.contextWindow);

    expect(lookupBuiltinModelConfig({ vendorKey: "custom" }, "nonexistent-custom-model-xyz")).toBeUndefined();
  });
});
