#!/usr/bin/env node
// Real Host persistence, production IPC and Composer with a loopback service.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { HostProcess } = await import("../packages/host-runtime/dist/index.js");
const { registerProviderIpc } = await import("../apps/desktop/electron/main/ipc/provider-ipc.ts");
const { ModelsDevCatalog } = await import("../apps/desktop/electron/main/models-dev-catalog.ts");
const { createProviderCatalogRuntime } = await import("../apps/desktop/electron/main/runtime/provider-catalog.ts");
const { createSessionLaunchRuntime } = await import("../apps/desktop/electron/main/runtime/session-launch.ts");
const { composerModelsForProvider } = await import("../apps/desktop/src/lib/composer-models.ts");
const { bindingForCustomModel, IPC } = await import("../packages/shared/dist/index.js");
const root = fileURLToPath(new URL("..", import.meta.url));
const dataDir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "model-discovery-e2e-"));
let host;
let body = { data: [{ id: "alpha" }, { id: "beta" }] };
let offline = false;
const endpoint = createServer((req, res) => {
  assert.equal(req.headers.authorization, undefined, "anonymous discovery does not send credentials");
  if (req.method !== "GET" || !["/v1/models", "/other/v1/models"].includes(req.url)) {
    res.writeHead(404).end();
    return;
  }
  if (offline) {
    req.socket.destroy();
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(req.url === "/other/v1/models" ? { data: [{ id: "other" }] } : body));
});
try {
  await new Promise((resolve, reject) => {
    endpoint.once("error", reject);
    endpoint.listen(0, "127.0.0.1", resolve);
  });
  const origin = `http://127.0.0.1:${endpoint.address().port}`;
  const boot = async () => {
    host = new HostProcess({ binaryPath: join(root, "target/debug/pi-desktop-host-core"), dataDir, onStderr() {} });
    await host.handshake();
  };
  await boot();
  const { provider } = await host.call("providers.create", {
    name: "Discovery fixture", baseUrl: `${origin}/v1`, authKind: "none",
    apiStyle: "chat_completions", defaultModelId: "beta",
    models: ["alpha", "beta", "manual"].map(bindingForCustomModel),
  });
  const catalog = new ModelsDevCatalog({ catalogPath: join(root, "apps/desktop/resources/models.dev/api.json") });
  assert.equal(await catalog.loadLocal(), true);
  const wire = (providerId = provider.id) => {
    const runtime = createProviderCatalogRuntime({ getHost: () => host, modelsDevCatalog: catalog });
    const handlers = new Map();
    registerProviderIpc({ registrar: { handle: (key, handler) => handlers.set(key, handler) },
      getHost: () => host, modelsDevCatalog: catalog, vendorOAuth: {}, logger: { app() {} }, ...runtime });
    return (source = "refresh") => handlers.get(IPC.invoke.providersListModels)({ providerId, source });
  };
  let list = wire();
  const choices = result => composerModelsForProvider(provider, result.models).map(row => row.modelId);
  const live = await list();
  assert.equal(live.source, "remote");
  assert.deepEqual(choices(live), ["alpha", "beta", "manual"]);
  body = { data: [{ id: "alpha" }] };
  assert.deepEqual(choices(await list()), ["alpha", "manual"]);
  assert.equal((await host.call("providers.get", { id: provider.id })).provider.defaultModelId, provider.defaultModelId);
  assert.deepEqual((await host.call("providers.get", { id: provider.id })).provider.models, provider.models);
  offline = true;
  assert.deepEqual(choices(await list()), ["alpha", "manual"]);
  await host.dispose();
  await boot();
  list = wire();
  assert.deepEqual(choices(await list("cache")), ["alpha", "manual"]);
  offline = false;
  body = { data: [{ id: "alpha" }, { id: "beta" }] };
  assert.deepEqual(choices(await list()), ["alpha", "beta", "manual"]);
  body = { data: [{ id: "ALPHA" }, { id: "BETA" }] };
  assert.deepEqual(choices(await list()), ["alpha", "beta", "manual"]);
  assert.deepEqual(choices(await list("cache")), ["alpha", "beta", "manual"]);
  body = { data: [{ id: "alpha" }], has_more: true };
  assert.deepEqual(choices(await list()), ["alpha", "beta", "manual"]);
  body = { data: [{ id: "alpha" }, {}] };
  assert.deepEqual(choices(await list()), ["alpha", "beta", "manual"]);
  body = { data: [] };
  assert.deepEqual(choices(await list()), ["alpha", "beta", "manual"]);
  body = { data: [{ id: "alpha" }] };
  assert.deepEqual(choices(await list()), ["alpha", "manual"]);
  await host.call("providers.update", { id: provider.id, baseUrl: `${origin}/other/v1` });
  assert.deepEqual(choices(await list("cache")), ["alpha", "beta", "manual"]);
  const moved = await list();
  assert.equal(moved.source, "remote");
  assert.ok(moved.models.some((model) => model.modelId === "other" && model.discoveryState === "published"));
  const legacy = await host.call("providers.create", {
    name: "Legacy fixture", baseUrl: "https://legacy.example/v1", authKind: "none",
    defaultModelId: "legacy", apiStyle: "chat_completions",
  });
  await host.call("providers.cacheModels", { providerId: legacy.provider.id, complete: true,
    models: [{ modelId: "legacy", displayName: "Legacy" }] });
  const legacyCache = await host.call("providers.cacheModels", { providerId: legacy.provider.id, complete: true,
    models: [{ modelId: "new", displayName: "New" }] });
  assert.equal(legacyCache.models.find(row => row.modelId === "legacy").discoveryState, "unlisted");
  console.log("PASS real Host -> IPC -> Composer: removal, offline fallback, restart, recovery, partial/empty answers, manual bindings and endpoint isolation");

  const modelId = "claude-sonnet-4-5";
  const reportedWindow = 32_000;
  const binding = { ...bindingForCustomModel(modelId), contextWindow: 200_000, contextWindowSource: "catalog" };
  body = { data: [{ id: modelId, context_length: reportedWindow }] };
  const { provider: windowProvider } = await host.call("providers.create", {
    name: "Reported window fixture", baseUrl: `${origin}/v1`, authKind: "none",
    apiStyle: "chat_completions", defaultModelId: modelId, models: [binding],
  });
  const discovery = await wire(windowProvider.id)();
  assert.equal(discovery.source, "remote");
  assert.equal(discovery.models.find((model) => model.modelId === modelId)?.contextWindow, reportedWindow);
  const launchRuntime = createSessionLaunchRuntime({
    ...createProviderCatalogRuntime({ getHost: () => host, modelsDevCatalog: catalog }),
    runtimeState: { host, sidecar: { setVendorAuthBindings() {} }, agentHostBridge: null },
    logger: { app() {} },
    userMcp: { setRecords() {}, async toolsForProject() { return []; } },
    plugins: { getTools: () => [], getSkills: () => [], listLoaded: () => [], getAgentExtensions: () => [] },
    sessionProjects: new Map(), dataDir, vendorOAuth: {}, modelsDevCatalog: catalog,
    getWorkspacePath: () => null, pluginActiveInProject: () => true, normalizeThinkingLevel: () => "off",
  });
  const launch = () => launchRuntime.resolveAgentRuntimeLaunch(
    "window-fixture", { providerId: windowProvider.id, modelId }, { defaultMode: "agent" },
  );
  const auto = await launch();
  const sessionWindow = auto.sidecarParams.provider.modelConfig.contextWindow;
  assert.ok(sessionWindow > 0);
  console.log(JSON.stringify({ endpointWindowMismatch: sessionWindow !== reportedWindow, reportedWindow, sessionWindow }));
  for (const manualWindow of [24_000, 64_000]) {
    await host.call("providers.update", {
      id: windowProvider.id, models: [{ ...binding, contextWindow: manualWindow, contextWindowSource: "user" }],
    });
    const manual = (await launch()).sidecarParams.provider;
    assert.equal(manual.modelConfig.contextWindow, manualWindow);
    assert.equal(manual.modelId, modelId);
    assert.equal(manual.authKind, "none");
    assert.equal(manual.apiKey, "");
    console.log(`PASS real Host -> session launch: manual window ${manualWindow} overrides endpoint metadata`);
  }
} finally {
  await new Promise((resolve) => endpoint.close(resolve));
  if (host) await host.dispose();
  await rm(dataDir, { recursive: true, force: true });
}
