#!/usr/bin/env node
// Real Host persistence, production IPC and Composer with a loopback service.
import assert from "node:assert/strict";
import { copyFile, cp, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { HostProcess } = await import("../packages/host-runtime/dist/index.js");
const { registerProviderIpc } = await import("../apps/desktop/electron/main/ipc/provider-ipc.ts");
const { ModelsDevCatalog } = await import("../apps/desktop/electron/main/models-dev-catalog.ts");
const { createProviderCatalogRuntime } = await import("../apps/desktop/electron/main/runtime/provider-catalog.ts");
const { createSessionLaunchRuntime } = await import("../apps/desktop/electron/main/runtime/session-launch.ts");
const { composerModelsForProvider } = await import("../apps/desktop/src/lib/composer-models.ts");
const { DesktopAgentRuntime } = await import("../packages/agent-runtime/dist/runtime.js");
const { bindingForCustomModel, IPC } = await import("../packages/shared/dist/index.js");
const root = fileURLToPath(new URL("..", import.meta.url));
const fixtureDir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "model-discovery-e2e-"));
const dataDir = join(fixtureDir, "profile");
const rollbackDir = join(fixtureDir, "rollback");
const hostBinary = join(root, "target/debug/pi-desktop-host-core");
const previousHostBinary = process.env.PI_DESKTOP_PREVIOUS_HOST_BIN;
let host;
let body = { data: [{ id: "alpha" }, { id: "beta" }] };
let otherBody = { data: [{ id: "other" }] };
let modelRedirect;
let localModelsMissing = false;
let offline = false;
let metadataRequests = 0;
let holdNextDiscovery;
const turnOrder = [];
const endpoint = createServer((req, res) => {
  assert.equal(req.headers.authorization, undefined, "anonymous provider does not send credentials");
  if (req.method === "POST" && req.url === "/v1/chat/completions") {
    turnOrder.push("chat");
    const chunk = {
      id: "fixture-reply", object: "chat.completion.chunk", created: 1, model: "claude-sonnet-4-5",
      choices: [{ index: 0, delta: { role: "assistant", content: "Resumed." }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 1, total_tokens: 101 },
    };
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    return;
  }
  if (req.method !== "GET" || !["/v1/models", "/other/v1/models", "/local/models", "/local/v1/models"].includes(req.url)) {
    res.writeHead(404).end();
    return;
  }
  metadataRequests++;
  if (modelRedirect && req.url === "/v1/models") {
    res.writeHead(307, { location: modelRedirect }).end();
    return;
  }
  if (localModelsMissing && req.url === "/local/models") {
    res.writeHead(404).end();
    return;
  }
  if (holdNextDiscovery) {
    const hold = holdNextDiscovery;
    holdNextDiscovery = undefined;
    hold(res);
    return;
  }
  if (offline) {
    req.socket.destroy();
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(["/other/v1/models", "/local/v1/models"].includes(req.url) ? otherBody : body));
});
try {
  await new Promise((resolve, reject) => {
    endpoint.once("error", reject);
    endpoint.listen(0, "127.0.0.1", resolve);
  });
  const origin = `http://127.0.0.1:${endpoint.address().port}`;
  const boot = async (binaryPath = hostBinary) => {
    host = new HostProcess({ binaryPath, dataDir, onStderr() {} });
    await host.handshake();
  };
  await boot(previousHostBinary);
  const { provider } = await host.call("providers.create", {
    name: "Discovery fixture", baseUrl: `${origin}/v1`, authKind: "none",
    apiStyle: "chat_completions", defaultModelId: "beta",
    models: ["alpha", "beta", "manual"].map(bindingForCustomModel),
  });
  const catalog = new ModelsDevCatalog({ catalogPath: join(root, "apps/desktop/resources/models.dev/api.json") });
  assert.equal(await catalog.loadLocal(), true);
  const wire = (providerId = provider.id, { getHost = () => host, logger = { app() {} } } = {}) => {
    const runtime = createProviderCatalogRuntime({ getHost: () => host, modelsDevCatalog: catalog });
    const handlers = new Map();
    registerProviderIpc({ registrar: { handle: (key, handler) => handlers.set(key, handler) },
      getHost, modelsDevCatalog: catalog, vendorOAuth: {}, logger, ...runtime });
    return (input = { source: "refresh" }) => handlers.get(IPC.invoke.providersListModels)({
      providerId, ...(typeof input === "string" ? { source: input } : input),
    });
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
  await boot(previousHostBinary);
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
  const fallbackWindow = 200_000;
  const binding = { ...bindingForCustomModel(modelId), contextWindow: fallbackWindow, contextWindowSource: "catalog" };
  body = { data: [{ id: modelId, context_length: reportedWindow }] };
  const { provider: windowProvider } = await host.call("providers.create", {
    name: "Reported window fixture", baseUrl: `${origin}/v1`, authKind: "none",
    apiStyle: "chat_completions", defaultModelId: modelId, models: [binding],
  });
  const { session } = await host.call("session.create", {
    title: "Saved context session", mode: "agent", providerId: windowProvider.id, modelId,
  });
  const readSession = (client = host) => client.call("session.get", { id: session.id });
  const history = [
    { id: "previous-user", role: "user", content: "Start the task.", createdAt: "2026-01-01T00:00:00Z" },
    { id: "previous-answer", role: "assistant", content: "Task started.", status: "complete",
      createdAt: "2026-01-01T00:00:01Z", usage: { inputTokens: 25_000, outputTokens: 20, totalTokens: 25_020 } },
  ];
  for (const message of history) await host.call("session.appendMessage", { sessionId: session.id, message });
  const assertHistory = async (client = host) => {
    const { session: saved } = await readSession(client);
    assert.equal(saved.modelId, modelId);
    assert.deepEqual(saved.messages.map((message) => message.content), history.map((message) => message.content));
    assert.equal(saved.messages[1].usage.totalTokens, 25_020);
  };
  if (previousHostBinary) {
    await host.call("providers.cacheModels", { providerId: windowProvider.id,
      models: [{ modelId, displayName: modelId, contextWindow: reportedWindow }] });
    await host.dispose();
    await cp(dataDir, rollbackDir, {
      recursive: true, filter: (path) => !basename(path).startsWith("pi.sqlite"),
    });
    await boot();
  }
  const launch = async () => {
    const { session: saved } = await readSession();
    return createSessionLaunchRuntime({
      ...createProviderCatalogRuntime({ getHost: () => host, modelsDevCatalog: catalog }),
      runtimeState: { host, sidecar: { setVendorAuthBindings() {} }, agentHostBridge: null },
      logger: { app() {} },
      userMcp: { setRecords() {}, async toolsForProject() { return []; } },
      plugins: { getTools: () => [], getSkills: () => [], listLoaded: () => [], getAgentExtensions: () => [] },
      sessionProjects: new Map(), dataDir, vendorOAuth: {}, modelsDevCatalog: catalog,
      getWorkspacePath: () => null, pluginActiveInProject: () => true, normalizeThinkingLevel: () => "off",
    }).resolveAgentRuntimeLaunch(saved.id, saved, { defaultMode: "agent" });
  };
  const expectWindow = async (window) => {
    const before = metadataRequests;
    const launchResult = await launch();
    const { provider } = launchResult.sidecarParams;
    assert.equal(provider.modelConfig.contextWindow, window);
    assert.equal(provider.modelId, modelId);
    assert.equal(provider.authKind, "none");
    assert.equal(provider.apiKey, "");
    assert.equal(metadataRequests, before, "launch does not probe the model endpoint");
    return launchResult;
  };
  const refresh = (data) => {
    body = { data };
    return wire(windowProvider.id)();
  };
  const report = [{ id: modelId, context_length: reportedWindow }];
  await expectWindow(fallbackWindow);
  const discovery = await refresh(report);
  assert.equal(discovery.source, "remote");
  assert.equal(discovery.models.find((model) => model.modelId === modelId)?.contextWindow, reportedWindow);
  await expectWindow(reportedWindow);
  assert.deepEqual((await host.call("providers.get", { id: windowProvider.id })).provider.models, windowProvider.models);
  await host.dispose();
  await boot();
  await assertHistory();
  const { sidecarParams } = await expectWindow(reportedWindow);
  const runtime = new DesktopAgentRuntime({
    ...sidecarParams, history: (await readSession()).session.messages, host, compactionStrategy: "fresh_window",
    onEvent: ({ event }) => { if (event.type === "compaction_end" && event.ok) turnOrder.push("checkpoint"); },
  });
  try {
    await runtime.prompt("Continue the saved task.");
    assert.deepEqual(turnOrder, ["checkpoint", "chat"]);
  } finally {
    await runtime.dispose();
  }
  console.log("PASS saved session after restart compacts before its next Chat Completions request");

  for (const unavailable of [
    [{ id: modelId }],
    [{ id: modelId.toUpperCase(), context_length: 4_294_967_296 }],
    [{ id: `other/${modelId}`, context_length: reportedWindow }],
  ]) {
    await refresh(unavailable);
    await expectWindow(fallbackWindow);
    await refresh(report);
    await expectWindow(reportedWindow);
  }
  offline = true;
  assert.equal((await wire(windowProvider.id)()).source, "cache");
  await expectWindow(fallbackWindow);
  offline = false;
  await refresh(report);
  await expectWindow(reportedWindow);
  console.log("PASS missing, invalid, unlisted and unreachable reports fall back; recovery reuses the endpoint limit");

  modelRedirect = "/other/v1/models";
  otherBody = { data: [{ id: modelId, context_length: 96_000 }, { id: "foreign" }] };
  const draftProbe = await wire(windowProvider.id)({ baseUrl: `${origin}/v1` });
  assert.equal(draftProbe.source, "remote", "Settings can still inspect the redirected model list");
  assert.equal(draftProbe.models.find((row) => row.modelId === modelId)?.contextWindow, 96_000);
  await expectWindow(fallbackWindow);
  const afterRedirect = await wire(windowProvider.id)("cache");
  assert.deepEqual(afterRedirect.models.map(({ modelId }) => modelId), [modelId]);
  assert.equal(afterRedirect.models[0].discoveryState, "published");
  assert.equal(afterRedirect.models[0].contextWindow, fallbackWindow);
  modelRedirect = undefined;
  await refresh(report);
  await expectWindow(reportedWindow);
  console.log("PASS a same-origin redirect cannot supply the saved route's window or membership");

  const { provider: local } = await host.call("providers.create", {
    name: "Alternative route fixture", baseUrl: `${origin}/local`, authKind: "none",
    apiStyle: "chat_completions", defaultModelId: modelId, models: [binding],
  });
  const listLocal = wire(local.id);
  await listLocal();
  const exactRows = (await listLocal("cache")).models;
  assert.equal(exactRows[0].contextWindow, reportedWindow);
  localModelsMissing = true;
  otherBody = { data: [{ id: "alternative", context_length: 96_000 }] };
  const suggestion = await listLocal({ baseUrl: local.baseUrl });
  assert.equal(suggestion.effectiveBaseUrl, `${origin}/local/v1`);
  assert.ok(suggestion.models.some((row) => row.modelId === "alternative"));
  const afterAlternate = await listLocal("cache");
  assert.deepEqual(afterAlternate.models.map(({ modelId }) => modelId), [modelId]);
  assert.equal(afterAlternate.models[0].discoveryState, "published");
  assert.equal(composerModelsForProvider(local, afterAlternate.models)[0]?.contextWindow, fallbackWindow);
  const automaticRefresh = await listLocal();
  assert.deepEqual(automaticRefresh.models.map(({ modelId }) => modelId), [modelId]);
  assert.equal(automaticRefresh.models[0].contextWindow, fallbackWindow);
  console.log("PASS an alternate route remains a Settings suggestion without changing saved models");

  const invokeSavedDiscovery = wire(windowProvider.id);
  const delayed = Promise.withResolvers();
  holdNextDiscovery = delayed.resolve;
  const lateRefresh = invokeSavedDiscovery();
  const delayedResponse = await Promise.race([
    delayed.promise,
    lateRefresh.then(() => { throw new Error("Delayed refresh did not reach the fixture"); }),
  ]);
  try {
    body = { data: [{ id: modelId }] };
    await invokeSavedDiscovery();
  } finally {
    delayedResponse.writeHead(200, { "content-type": "application/json" });
    delayedResponse.end(JSON.stringify({ data: report }));
    await lateRefresh;
  }
  await expectWindow(fallbackWindow);

  const firstWrite = Promise.withResolvers();
  const releaseWrite = Promise.withResolvers();
  const failedProbe = Promise.withResolvers();
  let invalidationSent = false;
  const gatedHost = {
    async call(method, params) {
      if (method === "providers.cacheModels") {
        if (params.discoveryFailed) {
          invalidationSent = true;
        } else {
          firstWrite.resolve();
          await releaseWrite.promise;
        }
      }
      return host.call(method, params);
    },
  };
  const refreshWithDelayedWrite = wire(windowProvider.id, {
    getHost: () => gatedHost,
    logger: { app(_scope, _level, message) {
      if (message === "model discovery failed") failedProbe.resolve();
    } },
  });
  body = { data: report };
  const inFlight = refreshWithDelayedWrite();
  await Promise.race([firstWrite.promise, inFlight.then(() => { throw new Error("Refresh did not cache"); })]);
  offline = true;
  const failedRefresh = refreshWithDelayedWrite();
  try {
    await Promise.race([failedProbe.promise, failedRefresh.then(() => { throw new Error("Expected a failed probe"); })]);
    assert.equal(invalidationSent, false, "the failed refresh must wait for the older cache write");
  } finally {
    releaseWrite.resolve();
    await Promise.all([inFlight, failedRefresh]);
    offline = false;
  }
  await expectWindow(fallbackWindow);

  await refresh(report);
  await host.call("providers.update", {
    id: windowProvider.id, headers: { "x-fixture-tenant": "other" },
  });
  await expectWindow(fallbackWindow);
  const cache = await wire(windowProvider.id)("cache");
  assert.equal(cache.models.find((row) => row.modelId === modelId)?.contextWindow, fallbackWindow);
  await refresh(report);
  await expectWindow(reportedWindow);
  console.log("PASS a late refresh cannot revive an old report; routing edits clear it without hiding the binding");

  await host.call("providers.update", { id: windowProvider.id,
    models: [{ ...binding, contextWindow: 64_000, contextWindowSource: undefined }] });
  await expectWindow(64_000);
  for (const manualWindow of [24_000, 64_000]) {
    await host.call("providers.update", {
      id: windowProvider.id, models: [{ ...binding, contextWindow: manualWindow, contextWindowSource: "user" }],
    });
    await expectWindow(manualWindow);
  }
  await host.dispose();
  await boot();
  await expectWindow(64_000);
  await host.call("providers.update", { id: windowProvider.id, models: [binding], baseUrl: `${origin}/other/v1` });
  await expectWindow(fallbackWindow);
  console.log("PASS hand-entered and legacy limits persist, and changing the endpoint drops the previous report");

  if (previousHostBinary) {
    await copyFile(join(dataDir, "pi.sqlite.v33.bak"), join(rollbackDir, "pi.sqlite"));
    const rollbackHost = new HostProcess({
      binaryPath: previousHostBinary, dataDir: rollbackDir, onStderr() {},
    });
    try {
      await rollbackHost.handshake();
      await assertHistory(rollbackHost);
      assert.deepEqual((await rollbackHost.call("providers.get", { id: windowProvider.id })).provider, windowProvider);
    } finally {
      await rollbackHost.dispose();
    }
    console.log("PASS v33 backup reopens in the previous Host with the original binding and conversation");
  }
} finally {
  await new Promise((resolve) => endpoint.close(resolve));
  if (host) await host.dispose();
  await rm(fixtureDir, { recursive: true, force: true });
}
