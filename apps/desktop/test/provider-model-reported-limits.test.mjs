/**
 * Endpoint-reported limits stay visible in Settings.
 *
 * #3251: after Fetch list on a custom Anthropic Messages endpoint, the service
 * pane treated every discovered row without a models.dev record as unknown
 * (showing "— · —") and preferred catalog limits over a known model's endpoint
 * report. The live report now outranks the catalog per field, and an omitted
 * field falls back to the catalog and then to an em dash without presenting
 * the generic runtime fallback as a published limit.
 */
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
const { formatTokenCount, IPC } = await import("@pi-desktop/shared");

const catalogPath = fileURLToPath(new URL("../resources/models.dev/api.json", import.meta.url));

function jsonResponse(body) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function listRow(overrides = {}) {
  return {
    id: "relay",
    name: "Relay",
    vendorKey: "custom",
    enabled: true,
    authKind: "api_key_and_base_url",
    hasSecret: true,
    apiStyle: "anthropic_messages",
    baseUrl: "https://relay.example/v1",
    headers: {},
    models: [],
    ...overrides,
  };
}

async function registerDiscovery(t, row, body) {
  const catalog = new ModelsDevCatalog({ catalogPath });
  assert.equal(await catalog.ensureLoaded(), true, "the bundled snapshot must load");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => jsonResponse(body);
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const handlers = new Map();
  let cachedModels = [];
  const cacheWrites = [];
  registerProviderIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => ({
      call: async (method, params) => {
        if (method === "providers.list") return { providers: [row] };
        if (method === "providers.get") return { provider: row };
        if (method === "providers.getSecret") return { value: "sk-secret" };
        if (method === "providers.listModels") return { models: cachedModels };
        if (method === "providers.cacheModels") {
          cacheWrites.push(params);
          cachedModels = params.models.map((model) => ({
            modelId: model.modelId,
            displayName: model.displayName,
            capabilities: model.capabilities,
            contextWindow: model.contextWindow,
            reportedContextWindow: model.reportedContextWindow,
            source: model.source,
            discoveryState: model.discoveryState,
          }));
          return { models: cachedModels };
        }
        return {};
      },
    }),
    modelsDevCatalog: catalog,
    vendorOAuth: {},
    logger: { app() {} },
    enrichProvider: (provider) => provider,
    listRuntimeProviders: async () => [row],
    enrichProviderList: (result) => result,
    bindingForModel: () => undefined,
  });
  return { handlers, cacheWrites };
}

test("an endpoint's reported limits outrank catalog limits per field in Settings", async (t) => {
  // #3251: the anonymous row reports 1M / 128K; deepseek-v4-pro is in the
  // catalog with different limits and reports only its context window;
  // example-output-only reports only its output limit; claude-sonnet-4-5
  // reports neither and keeps its catalog baseline.
  const row = listRow();
  const body = {
    data: [
      {
        type: "model",
        id: "example-chat-1m",
        display_name: "Example Chat",
        context_length: 1_000_000,
        max_input_tokens: 1_000_000,
        max_output_tokens: 128_000,
        max_tokens: 128_000,
      },
      { type: "model", id: "deepseek-v4-pro", context_length: 1_000_000 },
      { type: "model", id: "example-output-only", max_output_tokens: 64_000 },
      { type: "model", id: "claude-sonnet-4-5" },
    ],
    has_more: false,
  };
  const { handlers, cacheWrites } = await registerDiscovery(t, row, body);

  const result = await handlers.get(IPC.invoke.providersListModels)({
    providerId: row.id,
    source: "refresh",
  });
  assert.equal(result.source, "remote");
  const byId = new Map(result.models.map((model) => [model.modelId, model]));
  const anonymous = byId.get("example-chat-1m");
  assert.equal(anonymous.contextWindow, 1_000_000);
  assert.equal(anonymous.maxTokens, 128_000);
  assert.equal(anonymous.reportedContextWindow, 1_000_000);
  assert.equal(anonymous.reportedMaxTokens, 128_000);
  assert.equal(
    cacheWrites[0].models.find((model) => model.modelId === "example-chat-1m").reportedContextWindow,
    1_000_000,
  );

  const partial = byId.get("deepseek-v4-pro");
  assert.equal(partial.reportedContextWindow, 1_000_000);
  assert.equal(partial.reportedMaxTokens, undefined);
  assert.equal(partial.contextWindow, 1_000_000, "the reported window replaces the catalog window");

  const outputOnly = byId.get("example-output-only");
  assert.equal(outputOnly.reportedContextWindow, undefined);
  assert.equal(outputOnly.reportedMaxTokens, 64_000);

  const catalogOnly = byId.get("claude-sonnet-4-5");
  assert.equal(catalogOnly.reportedContextWindow, undefined);
  assert.equal(catalogOnly.reportedMaxTokens, undefined);

  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    logLevel: "silent",
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  t.after(() => server.close());
  const { ModelSelectionPanes, useModelSelection, applyVisibleModelSelection } =
    await server.ssrLoadModule("/src/components/settings/ModelSelectionPanes.tsx");
  const i18n = createInstance();
  await i18n.init({ lng: "en", resources: { en: { translation: {} } } });

  const discovery = { status: "ready", ...result };
  let chosenModels = [];
  let selectionSnapshot;
  function Picker() {
    const selection = useModelSelection(discovery, chosenModels, () => {});
    selectionSnapshot = selection;
    return createElement(ModelSelectionPanes, {
      discovery,
      selection,
      listTitle: "Service models",
    });
  }
  const render = () =>
    renderToStaticMarkup(createElement(I18nextProvider, { i18n }, createElement(Picker)));
  const limitsFor = (html, idClass, limitClass, modelId) => {
    const listed = [...html.matchAll(/<li\b[\s\S]*?<\/li>/g)]
      .map((match) => match[0])
      .find(
        (item) => item.includes(`class="${idClass}`) && item.includes(`>${modelId}</span>`),
      );
    return listed?.match(new RegExp(`class="${limitClass}">([^<]*)`))?.[1];
  };
  const expected = {
    "example-chat-1m": `${formatTokenCount(1_000_000)} · ${formatTokenCount(128_000)}`,
    "deepseek-v4-pro": `${formatTokenCount(1_000_000)} · ${formatTokenCount(393_216)}`,
    "example-output-only": `— · ${formatTokenCount(64_000)}`,
    "claude-sonnet-4-5": `${formatTokenCount(200_000)} · ${formatTokenCount(64_000)}`,
  };
  const initialHtml = render();
  for (const [modelId, limits] of Object.entries(expected)) {
    assert.equal(
      limitsFor(initialHtml, "provider-models-row-id", "provider-models-row-limits", modelId),
      limits,
      `${modelId} shows endpoint reports before its catalog fallback`,
    );
  }

  // Choosing the rows seeds bindings from those published values; the chosen
  // pane must agree with the service pane.
  chosenModels = applyVisibleModelSelection([], selectionSnapshot.rows, true);
  const chosenHtml = render();
  for (const [modelId, limits] of Object.entries(expected)) {
    assert.equal(
      limitsFor(chosenHtml, "provider-chosen-row-id", "provider-chosen-row-limits", modelId),
      limits,
      `${modelId} keeps the same limits after choosing`,
    );
  }
  const chosenRowHtml = (html, modelId) =>
    [...html.matchAll(/<li\b[\s\S]*?<\/li>/g)]
      .map((match) => match[0])
      .find(
        (item) =>
          item.includes('class="provider-chosen-row-id') &&
          item.includes(`>${modelId}</span>`),
      );
  assert.match(
    chosenRowHtml(chosenHtml, "claude-sonnet-4-5"),
    /settings\.contextWindowCatalogHint/,
    "a catalog-only window still shows the models.dev hint",
  );
  for (const modelId of ["example-chat-1m", "deepseek-v4-pro"]) {
    assert.doesNotMatch(
      chosenRowHtml(chosenHtml, modelId),
      /settings\.contextWindowCatalogHint/,
      `${modelId} does not describe an endpoint-reported window as a models.dev baseline`,
    );
  }

  // An explicit Advanced override stays authoritative and does not rewrite the
  // service pane's report.
  chosenModels = chosenModels.map((binding) =>
    binding.id === "example-chat-1m"
      ? { ...binding, contextWindow: 500_000, contextWindowSource: "user" }
      : binding,
  );
  const overriddenHtml = render();
  assert.equal(
    limitsFor(
      overriddenHtml,
      "provider-models-row-id",
      "provider-models-row-limits",
      "example-chat-1m",
    ),
    expected["example-chat-1m"],
  );
  assert.equal(
    limitsFor(
      overriddenHtml,
      "provider-chosen-row-id",
      "provider-chosen-row-limits",
      "example-chat-1m",
    ),
    `${formatTokenCount(500_000)} · ${formatTokenCount(128_000)}`,
    "the user override displays instead of the published window",
  );

  // Cache hydration keeps the reported context window the host stores.
  const cached = await handlers.get(IPC.invoke.providersListModels)({
    providerId: row.id,
    source: "cache",
  });
  assert.equal(
    cached.models.find((model) => model.modelId === "example-chat-1m").reportedContextWindow,
    1_000_000,
  );
});

test("a model chosen before the live answer adopts the limits the endpoint reports", async (t) => {
  // #3251 review: the cached paint carries only the reported context window,
  // so a model chosen in that gap seeds its output cap from the catalog or the
  // generic fallback. When the live answer reports a cap, the chosen pane and
  // the saved binding take it unless the user overrode that field.
  const row = listRow();
  const body = {
    data: [
      {
        type: "model",
        id: "example-chat-1m",
        display_name: "Example Chat",
        context_length: 1_000_000,
        max_output_tokens: 128_000,
      },
      {
        type: "model",
        id: "deepseek-v4-pro",
        context_length: 1_000_000,
        max_output_tokens: 64_000,
      },
    ],
    has_more: false,
  };
  const { handlers } = await registerDiscovery(t, row, body);
  const live = await handlers.get(IPC.invoke.providersListModels)({
    providerId: row.id,
    source: "refresh",
  });
  const cached = await handlers.get(IPC.invoke.providersListModels)({
    providerId: row.id,
    source: "cache",
  });
  const cachedInfo = cached.models.find((model) => model.modelId === "example-chat-1m");
  assert.equal(cachedInfo.reportedContextWindow, 1_000_000);
  assert.equal(cachedInfo.reportedMaxTokens, undefined, "the host cache stores no output cap");

  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    logLevel: "silent",
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  t.after(() => server.close());
  const { ModelSelectionPanes, useModelSelection, applyVisibleModelSelection } =
    await server.ssrLoadModule("/src/components/settings/ModelSelectionPanes.tsx");
  const i18n = createInstance();
  await i18n.init({ lng: "en", resources: { en: { translation: {} } } });

  // Rows as the picker builds them from the cached paint, then the tick.
  const cachedRows = cached.models.map((model) => ({
    id: model.modelId,
    displayName: model.displayName,
    info: model,
  }));
  let chosen = applyVisibleModelSelection([], cachedRows, true);
  const seeded = chosen.find((binding) => binding.id === "example-chat-1m");
  assert.notEqual(seeded.maxTokens, 128_000, "the cached paint seeds a fallback output cap");
  assert.equal(seeded.maxTokensSource, "catalog");

  const discovery = { status: "ready", ...live };
  let selectionSnapshot;
  function Picker() {
    const selection = useModelSelection(discovery, chosen, () => {});
    selectionSnapshot = selection;
    return createElement(ModelSelectionPanes, {
      discovery,
      selection,
      listTitle: "Service models",
    });
  }
  const render = () =>
    renderToStaticMarkup(createElement(I18nextProvider, { i18n }, createElement(Picker)));
  const limitsFor = (html, idClass, limitClass, modelId) => {
    const listed = [...html.matchAll(/<li\b[\s\S]*?<\/li>/g)]
      .map((match) => match[0])
      .find(
        (item) => item.includes(`class="${idClass}`) && item.includes(`>${modelId}</span>`),
      );
    return listed?.match(new RegExp(`class="${limitClass}">([^<]*)`))?.[1];
  };

  // The live answer arrives after the tick: both panes agree on the reports,
  // and the saved binding carries the reported output cap.
  const liveHtml = render();
  for (const [modelId, limits] of Object.entries({
    "example-chat-1m": `${formatTokenCount(1_000_000)} · ${formatTokenCount(128_000)}`,
    "deepseek-v4-pro": `${formatTokenCount(1_000_000)} · ${formatTokenCount(64_000)}`,
  })) {
    assert.equal(
      limitsFor(liveHtml, "provider-models-row-id", "provider-models-row-limits", modelId),
      limits,
      `${modelId} keeps the endpoint report in the service pane`,
    );
    assert.equal(
      limitsFor(liveHtml, "provider-chosen-row-id", "provider-chosen-row-limits", modelId),
      limits,
      `${modelId} shows the reported limits in the chosen pane after the live answer`,
    );
  }
  assert.equal(
    selectionSnapshot.bindingsToPersist.find((binding) => binding.id === "example-chat-1m").maxTokens,
    128_000,
    "the persisted binding adopts the reported output cap",
  );
  assert.equal(
    selectionSnapshot.bindingsToPersist.find((binding) => binding.id === "deepseek-v4-pro").maxTokens,
    64_000,
    "a catalog-seeded cap follows the endpoint report",
  );

  // An explicit user cap is never rewritten by the report.
  chosen = chosen.map((binding) =>
    binding.id === "deepseek-v4-pro"
      ? { ...binding, maxTokens: 50_000, maxTokensSource: "user" }
      : binding,
  );
  const overriddenHtml = render();
  assert.equal(
    limitsFor(overriddenHtml, "provider-chosen-row-id", "provider-chosen-row-limits", "deepseek-v4-pro"),
    `${formatTokenCount(1_000_000)} · ${formatTokenCount(50_000)}`,
    "the user's output cap stays authoritative",
  );
});
