import assert from "node:assert/strict";
import { register } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { registerProviderIpc } = await import("../electron/main/ipc/provider-ipc.ts");
const { ModelsDevCatalog } = await import("../electron/main/models-dev-catalog.ts");
const { createProviderCatalogRuntime } = await import("../electron/main/runtime/provider-catalog.ts");
const { bindingForCustomModel, formatTokenCount, IPC, NAMED_ENDPOINT_PRESETS } = await import("@pi-desktop/shared");

test("a named preset offers live models first and never persists a catalog guess", async (t) => {
  const preset = NAMED_ENDPOINT_PRESETS.find(({ id }) => id === "openai");
  const row = {
    id: "saved-preset", name: preset.name, vendorKey: preset.vendorKey, enabled: true,
    authKind: "api_key_and_base_url", baseUrl: preset.baseUrl, apiStyle: preset.apiStyle,
    updatedAt: "2026-10-13T00:00:00.000Z", models: [bindingForCustomModel("configured-id")],
  };
  const handlers = new Map();
  const writes = [];
  const requests = [];
  let online = true;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push({ url: String(url), authorization: new Headers(options.headers).get("authorization") });
    return online ? Response.json({ data: [{ id: "gpt-6-sol" }] }) : new Response(null, { status: 401 });
  });
  registerProviderIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => ({ call: async (method, input) => {
      if (method === "providers.getSecret") return { value: "saved-fixture-token" };
      if (method === "providers.listModels") return { models: [] };
      if (method === "providers.cacheModels") writes.push(input);
      return {};
    } }),
    modelsDevCatalog: new ModelsDevCatalog({
      catalogPath: fileURLToPath(new URL("../resources/models.dev/api.json", import.meta.url)),
      allowRemoteRefresh: false,
    }),
    vendorOAuth: {}, logger: { app() {} }, listRuntimeProviders: async () => [row],
  });
  const discover = handlers.get(IPC.invoke.providersListModels);
  const input = { providerId: row.id, presetId: preset.id, baseUrl: row.baseUrl, apiStyle: row.apiStyle };
  const live = await discover(input);
  assert.equal(live.source, "remote");
  assert.equal(live.effectiveBaseUrl, row.baseUrl);
  assert.deepEqual(live.models.map(({ modelId }) => modelId), ["gpt-6-sol", "configured-id"]);
  assert.equal(live.models[0].displayName, "GPT-6 Sol");
  assert.equal(live.models[0].catalogSource, "models.dev");
  assert.deepEqual(requests, [{ url: `${row.baseUrl}/models`, authorization: "Bearer saved-fixture-token" }]);
  assert.deepEqual(writes.map(({ models }) => models.map(({ modelId }) => modelId)), [["gpt-6-sol"]]);

  online = false;
  const fallback = await discover(input);
  assert.equal(fallback.source, "catalog");
  assert.match(fallback.error, /\b401\b/);
  assert.ok(fallback.models.some(({ modelId, catalogSource }) => modelId === "gpt-6-astra" && catalogSource === "models.dev"));
  assert.ok(fallback.models.some(({ modelId }) => modelId === "configured-id"));
  assert.deepEqual(writes.slice(1).map(({ discoveryFailed, models }) => ({ discoveryFailed, models })), [
    { discoveryFailed: true, models: [] },
  ]);
});

test("offline discovery does not send a saved provider's credentials to an unsaved origin", async (t) => {
  const row = {
    id: "relay", name: "Relay", vendorKey: "openai", enabled: true,
    authKind: "api_key_and_base_url", apiStyle: "responses",
    updatedAt: "2026-10-13T00:00:00.000Z",
    baseUrl: "https://relay.example/v1", headers: { "x-test-auth": "saved-fixture-header" },
    models: [bindingForCustomModel("manual-id")],
  };
  const handlers = new Map();
  const hostCalls = [];
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    return new Response(JSON.stringify({ data: [{ id: "fixture" }] }));
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const catalog = new ModelsDevCatalog({
    catalogPath: fileURLToPath(new URL("../resources/models.dev/api.json", import.meta.url)),
    allowRemoteRefresh: false,
  });
  registerProviderIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => ({ call: async (method) => {
      hostCalls.push(method);
      if (method === "providers.getSecret") return { value: "saved-fixture-token" };
      return { models: [] };
    } }),
    modelsDevCatalog: catalog, vendorOAuth: {}, logger: { app() {} },
    enrichProvider: () => row, listRuntimeProviders: async () => [row],
    enrichProviderList: () => ({}), bindingForModel: () => undefined,
  });
  const discover = handlers.get(IPC.invoke.providersListModels);
  const edited = await discover({
    providerId: row.id, baseUrl: "https://different.example/v1", headers: row.headers,
  });
  assert.equal(edited.error, "PROVIDER_ENDPOINT_CHANGED");
  assert.deepEqual(edited.models.map(({ modelId }) => modelId), ["manual-id"]);
  assert.deepEqual(requests, []);
  assert.deepEqual(hostCalls, []);
  const saved = await discover({ providerId: row.id, baseUrl: row.baseUrl });
  assert.equal(saved.models[0].modelId, "fixture");
  assert.ok(hostCalls.includes("providers.getSecret"));
  assert.ok(requests.length > 0);
  assert.ok(requests.every((url) => new URL(url).origin === new URL(row.baseUrl).origin));
});

// Run the real IPC discovery and settings picker; mock only HTTP and host persistence.
test("refresh hides unlisted chat choices and preserves editable configured bindings", async (t) => {
  const row = {
    id: "relay", name: "Relay", vendorKey: "custom", enabled: true,
    authKind: "none", hasSecret: false, apiStyle: "chat_completions",
    baseUrl: "https://relay.example/v1", updatedAt: "2026-10-13T00:00:00.000Z",
    models: ["gpt-6-sol", "claude-sonnet-4-5"].map(bindingForCustomModel),
  };
  row.models[1] = { ...row.models[1], alias: "Saved alias", contextWindow: 190_000, contextWindowSource: "user" };
  row.models.push({
    ...bindingForCustomModel("gpt-6-astra"),
    contextWindow: 1_000_000,
    contextWindowSource: "user",
  });
  let served = ["claude-sonnet-4-5", "gpt-6-sol", "gpt-6-astra"];
  let failed = false;
  const requests = t.mock.method(globalThis, "fetch", async () => failed ? new Response(null, { status: 401 }) :
    Response.json({ data: served.map((id) => ({ id })) }));
  const catalog = new ModelsDevCatalog({
    catalogPath: fileURLToPath(new URL("../resources/models.dev/api.json", import.meta.url)),
    allowRemoteRefresh: false,
  });
  assert.equal(await catalog.ensureLoaded(), true);
  const runtime = createProviderCatalogRuntime({ getHost: () => null, modelsDevCatalog: catalog });
  const handlers = new Map();
  let cachedModels = [];
  registerProviderIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => ({ call: async (method, input) => {
      if (method === "providers.list") return { providers: [row] };
      if (method === "providers.get") return { provider: row };
      if (method === "providers.listModels") return { models: cachedModels };
      if (method === "providers.cacheModels") {
        const byId = new Map(cachedModels.map(model => [model.modelId, {
          ...model, discoveryState: input.complete ? "unlisted" : model.discoveryState,
        }]));
        for (const model of input.models) byId.set(model.modelId, { ...model, discoveryState: "published" });
        cachedModels = [...byId.values()];
        return { models: cachedModels };
      }
      return {};
    } }),
    modelsDevCatalog: catalog, vendorOAuth: {}, logger: { app() {} },
    enrichProvider: runtime.enrichProvider,
    listRuntimeProviders: async () => [runtime.enrichProvider(row)],
    enrichProviderList: runtime.enrichProviderList,
    bindingForModel: () => undefined,
  });
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    logLevel: "silent", server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  t.after(() => server.close());
  const { ModelSelectionPanes, useModelSelection } = await server.ssrLoadModule(
    "/src/components/settings/ModelSelectionPanes.tsx",
  );
  const { probeOutcome } = await server.ssrLoadModule("/src/components/settings/useProbeFeedback.ts");
  const { composerModelsForProvider } = await server.ssrLoadModule("/src/lib/composer-models.ts");
  const { resolveContextWindow } = await server.ssrLoadModule("/src/lib/context-usage.ts");
  const i18n = createInstance();
  await i18n.init({ lng: "en", resources: { en: { translation: {} } } });
  let discovery;
  let persisted;
  let selectionSnapshot;
  function Picker() {
    const selection = useModelSelection(discovery, row.models, () => {});
    persisted = selection.bindingsToPersist;
    selectionSnapshot = selection;
    return createElement(ModelSelectionPanes, { discovery, selection, listTitle: "Service models" });
  }
  const render = () => renderToStaticMarkup(createElement(I18nextProvider, { i18n }, createElement(Picker)));
  const ids = (html, className) => [...html.matchAll(new RegExp(`<span class="${className}[^"]*">([^<]*)</span>`, "g"))].map((match) => match[1]);
  const limitsFor = (html, idClass, limitClass, modelId) => {
    const row = [...html.matchAll(/<li\b[\s\S]*?<\/li>/g)]
      .map((match) => match[0])
      .find((item) =>
        item.includes(`class="${idClass}`) && item.includes(`>${modelId}</span>`),
      );
    return row?.match(new RegExp(`class="${limitClass}">([^<]*)`))?.[1];
  };
  const refresh = async () => {
    const result = await handlers.get(IPC.invoke.providersListModels)({ providerId: row.id, source: "refresh" });
    discovery = { status: "ready", ...result };
    return render();
  };
  const cachedBeforeProbe = await handlers.get(IPC.invoke.providersListModels)({ providerId: row.id, source: "cache" });
  assert.equal(requests.mock.callCount(), 0, "hydrating saved bindings does not probe either service or catalog");
  assert.deepEqual(cachedBeforeProbe.models.map(({ modelId }) => modelId), row.models.map(({ id }) => id));
  const initialHtml = await refresh();
  assert.deepEqual(ids(initialHtml, "provider-models-row-id").sort(), [...served].sort());
  assert.ok(initialHtml.includes(`${formatTokenCount(1_050_000)} · ${formatTokenCount(128_000)}`),
    "the discovery pane presents the models.dev baseline");
  assert.ok(initialHtml.includes(`${formatTokenCount(1_000_000)} · ${formatTokenCount(row.models[2].maxTokens)}`),
    "the chosen-model pane presents the pinned user value");
  const catalogAstra = discovery.models.find((model) => model.modelId === "gpt-6-astra");
  assert.equal(catalogAstra.contextWindow, 1_050_000, "discovery exposes the models.dev value");
  const cachedAstra = cachedModels.find((model) => model.modelId === "gpt-6-astra");
  assert.ok(cachedAstra, "the endpoint metadata cache includes the served model");
  assert.equal(cachedAstra.contextWindow, 1_050_000, "the endpoint metadata cache stores the raw catalog value");
  const enrichedAstra = runtime.enrichProvider(row).models.find((model) => model.id === "gpt-6-astra");
  assert.equal(enrichedAstra.contextWindow, 1_000_000, "runtime keeps the explicit user binding");
  assert.equal(enrichedAstra.contextWindowSource, "user");
  assert.equal(selectionSnapshot.rows.find((model) => model.id === "gpt-6-astra").binding.contextWindow, 1_000_000,
    "the selected settings row keeps the user's effective value");
  assert.equal(resolveContextWindow(
    row.id,
    "gpt-6-astra",
    { [row.id]: discovery.models },
    [runtime.enrichProvider(row)],
  ), 1_000_000, "context usage follows the selected account binding");
  served = ["gpt-6-sol", "new-model"];
  row.models.push(bindingForCustomModel("new-model"));
  const html = await refresh();
  assert.deepEqual(ids(html, "provider-models-row-id"), served);
  assert.deepEqual(persisted, row.models);
  assert.deepEqual(ids(html, "provider-chosen-row-id"), [
    "gpt-6-sol", "claude-sonnet-4-5", "gpt-6-astra", "new-model",
  ]);
  assert.deepEqual(
    composerModelsForProvider(row, discovery.models).map((model) => model.modelId),
    ["gpt-6-sol", "new-model"],
  );
  const hydrated = await handlers.get(IPC.invoke.providersListModels)({ providerId: row.id, source: "cache" });
  assert.deepEqual(composerModelsForProvider(row, hydrated.models).map(model => model.modelId), ["gpt-6-sol", "new-model"]);
  assert.equal(hydrated.models.find(model => model.modelId === "claude-sonnet-4-5").discoveryState, "unlisted");
  for (const result of [discovery, hydrated]) {
    const omitted = result.models.find(({ modelId }) => modelId === "claude-sonnet-4-5");
    assert.equal(omitted?.catalogSource, "models.dev", "the unlisted row keeps its published metadata");
    assert.deepEqual(omitted.modalities.input, ["text", "image", "pdf"]);
    assert.equal(omitted.contextWindow, 200_000, "published metadata stays separate from the saved 190,000-token binding");
  }
  assert.equal(
    limitsFor(html, "provider-models-row-id", "provider-models-row-limits", "new-model"),
    "— · —",
    "an undiscovered model does not present generic runtime defaults as catalog limits",
  );
  assert.equal(
    limitsFor(html, "provider-chosen-row-id", "provider-chosen-row-limits", "new-model"),
    "— · —",
    "an unknown configured model is labeled unknown until its limits are published or overridden",
  );
  assert.equal(probeOutcome({ status: "ready", ...hydrated }, false, i18n.t), null);
  failed = true;
  const failedRefreshHtml = await refresh();
  assert.deepEqual(ids(failedRefreshHtml, "provider-models-row-id"), served);
  assert.deepEqual(probeOutcome(discovery, false, i18n.t), {
    message: "errors.PROVIDER_UNAUTHORIZED",
    variant: "error",
  });
  // Offline/manual fallbacks must still expose configured entries for editing.
  discovery = { ...discovery, source: "fallback", models: [] };
  assert.deepEqual(ids(render(), "provider-models-row-id"), [
    "gpt-6-sol", "claude-sonnet-4-5", "gpt-6-astra", "new-model",
  ]);
});
