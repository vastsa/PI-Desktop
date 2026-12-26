import assert from "node:assert/strict";
import { register } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSessionModelResolver } = await import("../electron/main/runtime/session-model-resolution.ts");
const { createProviderCatalogRuntime } = await import("../electron/main/runtime/provider-catalog.ts");
const { ModelsDevCatalog } = await import("../electron/main/models-dev-catalog.ts");

/** Published limits of gpt-6.1-sol in the bundled models.dev snapshot. */
const MODEL_ID = "gpt-6.1-sol";
const PUBLISHED_CONTEXT_WINDOW = 1_050_000;
const PUBLISHED_MAX_TOKENS = 128_000;

async function loadCatalog() {
  const catalog = new ModelsDevCatalog({
    catalogPath: fileURLToPath(new URL("../resources/models.dev/api.json", import.meta.url)),
  });
  await catalog.loadLocal();
  return catalog;
}

/** Resolve the session send path for a provider holding one stored binding. */
async function resolveSession(binding, liveWindow) {
  const catalog = await loadCatalog();
  const provider = {
    id: "provider-row",
    name: "OpenAI",
    vendorKey: "openai",
    baseUrl: "https://api.openai.com/v1",
    authKind: "api-key",
    hasSecret: true,
    models: [binding],
  };
  const resolve = createSessionModelResolver({
    runtimeState: {
      host: {
        async call(method) {
          if (method === "providers.list") return { providers: [provider] };
          if (method === "providers.getSecret") return { value: "key" };
          assert.fail(`Unexpected Rust RPC ${method}`);
        },
      },
    },
    modelsDevCatalog: catalog,
    vendorOAuth: { bindingFor: async () => undefined },
    bindingForModel: (item, modelId) => item.models?.find((entry) => entry.id === modelId),
    normalizeThinkingLevel: (level) => level ?? "off",
    discoveredContextWindow: async () => liveWindow,
  });
  return resolve(
    "session",
    { providerId: provider.id, modelId: MODEL_ID, thinkingLevel: "off", fastMode: false },
    { defaultProviderId: provider.id, defaultModelId: MODEL_ID },
  );
}

test("a remembered cap follows live/catalog limits without replacing user ceilings or output caps", async () => {
  const binding = { id: MODEL_ID, contextWindow: 1_000_000, contextWindowSource: "user", contextWindowPercent: 20,
    maxTokens: 32_000, maxTokensSource: "user", thinkingLevels: ["off"], defaultThinkingLevel: "off" };
  const pinned = await resolveSession(binding, 400_000);
  assert.equal(pinned.binding.modelConfig.contextWindow, 200_000);
  assert.equal(pinned.modelConfig.limit.context, 200_000);
  assert.equal(pinned.modelConfig.ceilingContextWindow, 1_000_000);
  assert.equal(pinned.modelConfig.maxTokens, 32_000);
  assert.equal(pinned.storedModel.contextWindow, 1_000_000);
  const inherited = { ...binding, contextWindowSource: "catalog" };
  for (const [live, expected] of [[undefined, 210_000], [800_000, 160_000], [400_000, 128_000], [64_000, 64_000]]) {
    const { modelConfig } = await resolveSession(inherited, live);
    assert.equal(modelConfig.contextWindow, expected);
  }
  const catalog = createProviderCatalogRuntime({ getHost: () => null, modelsDevCatalog: await loadCatalog() });
  const row = { id: "provider-row", name: "OpenAI", vendorKey: "openai", models: [binding] };
  assert.equal(catalog.effectiveSubagentModelConfig(row, MODEL_ID).modelConfig.contextWindow, 200_000);
  assert.equal(catalog.enrichProvider(row).models[0].contextWindow, 1_000_000);
  assert.equal(catalog.enrichProvider(row).models[0].contextWindowPercent, 20);
  assert.equal((await resolveSession({ ...binding, contextWindowPercent: null })).modelConfig.contextWindow, 1_000_000);
});

test("a catalog-sourced output cap follows the published record on the session send path", async () => {
  const resolved = await resolveSession({
    id: MODEL_ID,
    contextWindow: 128_000,
    contextWindowSource: "catalog",
    maxTokens: 8_192,
    maxTokensSource: "catalog",
    thinkingLevels: ["off"],
    defaultThinkingLevel: "off",
  });
  // Settings already shows the published limits; the send path must agree
  // instead of keeping the stale 8.2k seed from the stored binding.
  assert.equal(resolved.modelConfig.maxTokens, PUBLISHED_MAX_TOKENS);
  assert.equal(resolved.modelConfig.contextWindow, PUBLISHED_CONTEXT_WINDOW);
  assert.equal(resolved.binding.modelConfig.maxTokens, PUBLISHED_MAX_TOKENS);
});

test("a user-pinned output cap stays authoritative on the session send path", async () => {
  const resolved = await resolveSession({
    id: MODEL_ID,
    contextWindow: 128_000,
    contextWindowSource: "catalog",
    maxTokens: 8_192,
    maxTokensSource: "user",
    thinkingLevels: ["off"],
    defaultThinkingLevel: "off",
  });
  assert.equal(resolved.modelConfig.maxTokens, 8_192);
  assert.equal(resolved.modelConfig.contextWindow, PUBLISHED_CONTEXT_WINDOW);
});

test("a catalog-sourced output cap follows the published record for a subagent binding", async () => {
  const runtime = createProviderCatalogRuntime({
    getHost: () => null,
    modelsDevCatalog: await loadCatalog(),
  });
  const provider = {
    id: "provider-row",
    name: "OpenAI",
    vendorKey: "openai",
    baseUrl: "https://api.openai.com/v1",
    models: [{
      id: MODEL_ID,
      contextWindow: 128_000,
      contextWindowSource: "catalog",
      maxTokens: 8_192,
      maxTokensSource: "catalog",
      thinkingLevels: ["off"],
      defaultThinkingLevel: "off",
    }],
  };
  const effective = runtime.effectiveSubagentModelConfig(provider, MODEL_ID);
  assert.equal(effective.modelConfig.maxTokens, PUBLISHED_MAX_TOKENS);
  assert.equal(effective.modelConfig.contextWindow, PUBLISHED_CONTEXT_WINDOW);
});

test("gpt-6.3-astra on openai-codex honors a user 1M window while catalog bindings keep 272K", async () => {
  const catalog = await loadCatalog();
  const codexModelId = "gpt-6.3-astra";
  const resolveCodex = async (binding) => {
    const provider = {
      id: "codex-row",
      name: "OpenAI (ChatGPT)",
      vendorKey: "openai-codex",
      baseUrl: "https://chatgpt.com/backend-api",
      authKind: "api-key",
      hasSecret: true,
      models: [binding],
    };
    const resolve = createSessionModelResolver({
      runtimeState: {
        host: {
          async call(method) {
            if (method === "providers.list") return { providers: [provider] };
            if (method === "providers.getSecret") return { value: "key" };
            assert.fail(`Unexpected Rust RPC ${method}`);
          },
        },
      },
      modelsDevCatalog: catalog,
      vendorOAuth: { bindingFor: async () => undefined },
      bindingForModel: (item, modelId) => item.models?.find((entry) => entry.id === modelId),
      normalizeThinkingLevel: (level) => level ?? "off",
      discoveredContextWindow: async () => undefined,
    });
    return resolve(
      "session",
      { providerId: provider.id, modelId: codexModelId, thinkingLevel: "off", fastMode: false },
      { defaultProviderId: provider.id, defaultModelId: codexModelId },
    );
  };

  const base = {
    id: codexModelId,
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    maxTokensSource: "user",
    thinkingLevels: ["off"],
    defaultThinkingLevel: "off",
  };
  const userFull = await resolveCodex({ ...base, contextWindowSource: "user" });
  assert.equal(userFull.modelConfig.contextWindow, 1_000_000);
  const userHalf = await resolveCodex({ ...base, contextWindowSource: "user", contextWindowPercent: 50 });
  assert.equal(userHalf.modelConfig.contextWindow, 500_000);
  const catalogBound = await resolveCodex({ ...base, contextWindowSource: "catalog" });
  assert.equal(catalogBound.modelConfig.contextWindow, 272_000);
});
