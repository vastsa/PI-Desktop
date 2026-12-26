import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { repositoryRoot } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

test("session launch resolves the saved endpoint's context window", async (t) => {
  const temp = await mkdtemp(join(root, "apps/desktop/.discovered-context-launch-test-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const bundleDir = join(temp, "bundle");
  await build({
    entryPoints: [join(root, "apps/desktop/electron/main/runtime/session-launch.ts")],
    outdir: bundleDir,
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    splitting: true,
  });
  // Split output keeps the Electron certificate-retry chunk lazy: the entry
  // chunk never imports `electron`, so plain Node can load the production
  // launch code without an app runtime.
  const { createSessionLaunchRuntime } = await import(pathToFileURL(join(bundleDir, "session-launch.js")).href);

  const modelId = "relay/large-model";
  const binding = {
    id: modelId,
    contextWindow: 1_050_000,
    contextWindowSource: "catalog",
    maxTokens: 128_000,
    thinkingLevels: [],
    defaultThinkingLevel: null,
  };
  const provider = {
    id: "relay",
    name: "Relay",
    authKind: "none",
    baseUrl: "http://127.0.0.1:9/v1",
    apiStyle: "responses",
    models: [binding],
  };
  const discoveredModel = {
    providerId: provider.id,
    modelId,
    source: "discovered",
    discoveryState: "published",
    contextWindow: 500_000,
    reportedContextWindow: 500_000,
  };
  let cachedModels = [discoveredModel];
  let cacheError;
  const warnings = [];
  const shell = {
    id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true,
  };
  const host = {
    isAvailable: () => true,
    async call(method, params) {
      switch (method) {
        case "commandShells.list":
          return { configuredId: "bash", effective: shell, fallback: false, choices: [shell] };
        case "providers.list": return { providers: [provider] };
        case "providers.getSecret": return {};
        case "providers.listModels":
          assert.equal(params.providerId, provider.id);
          assert.deepEqual(params.endpoint, { baseUrl: provider.baseUrl, apiStyle: provider.apiStyle });
          if (cacheError) throw cacheError;
          return { models: cachedModels };
        case "skills.disabledBuiltins": return { disabled: [] };
        case "skills.active": return { skills: [] };
        case "mcp.active": return { servers: [] };
        case "agents.active": return { subagents: [] };
        case "agents.disabledBuiltins": return { disabled: [] };
        default: throw new Error(`Unexpected fixture Host method: ${method}`);
      }
    },
  };
  const launchRuntime = createSessionLaunchRuntime({
    runtimeState: { host, sidecar: { setVendorAuthBindings() {} }, agentHostBridge: null },
    logger: { app(...args) { warnings.push(args); } },
    userMcp: { setRecords() {}, async toolsForProject() { return []; } },
    plugins: { getTools: () => [], getSkills: () => [], listLoaded: () => [], getAgentExtensions: () => [] },
    sessionProjects: new Map(),
    dataDir: temp,
    vendorOAuth: { async bindingFor() { return undefined; } },
    modelsDevCatalog: {
      async ensureLoaded() {},
      configureAccount() {},
      modelConfigFor: () => ({
        source: "models.dev", name: "Large model", input: ["text"], reasoning: false,
        contextWindow: 1_050_000, catalogContextWindow: 1_050_000, maxTokens: 128_000,
      }),
    },
    getWorkspacePath: () => null,
    pluginActiveInProject: () => true,
    bindingForModel: (row, selectedId) => row.models?.find((entry) => entry.id === selectedId),
    effectiveSubagentModelConfig: () => ({ modelConfig: undefined, capabilities: {} }),
    normalizeThinkingLevel: () => "off",
  });
  async function launchModel() {
    const { sidecarParams } = await launchRuntime.resolveAgentRuntimeLaunch(
      "session-fixture", { providerId: provider.id, modelId }, { defaultMode: "agent" },
    );
    return sidecarParams.provider.modelConfig;
  }

  const discovered = await launchModel();
  assert.equal(discovered.contextWindow, 500_000);
  assert.equal(discovered.maxTokens, 128_000);

  await t.test("a user window takes precedence", async () => {
    provider.models = [{ ...binding, contextWindow: 300_000, contextWindowSource: "user" }];
    assert.equal((await launchModel()).contextWindow, 300_000);
    provider.models = [binding];
  });

  await t.test("a legacy binding keeps its saved window", async () => {
    provider.models = [{ ...binding, contextWindow: 350_000, contextWindowSource: undefined }];
    assert.equal((await launchModel()).contextWindow, 350_000);
    provider.models = [binding];
  });

  await t.test("an enriched cache row without a report leaves the catalog window in place", async () => {
    cachedModels = [{ ...discoveredModel, reportedContextWindow: undefined }];
    assert.equal((await launchModel()).contextWindow, 1_050_000);
  });

  await t.test("another route and an unlisted record leave the catalog window in place", async () => {
    cachedModels = [
      { ...discoveredModel, modelId: "another-relay/large-model" },
      { ...discoveredModel, discoveryState: "unlisted" },
    ];
    assert.equal((await launchModel()).contextWindow, 1_050_000);
  });

  await t.test("a cache read failure leaves the catalog window in place", async () => {
    cacheError = new Error("fixture cache read failure");
    assert.equal((await launchModel()).contextWindow, 1_050_000);
    assert.ok(warnings.some(([, level, message]) => level === "warn" && message.includes("cache")));
  });
});

test("session launch authenticates the local engine probe with the stored secret", async (t) => {
  const temp = await mkdtemp(join(root, "apps/desktop/.authenticated-engine-launch-test-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const bundleDir = join(temp, "bundle");
  await build({
    entryPoints: [join(root, "apps/desktop/electron/main/runtime/session-launch.ts")],
    outdir: bundleDir,
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    splitting: true,
  });
  // Split output keeps the Electron certificate-retry chunk lazy: the entry
  // chunk never imports `electron`, so plain Node can load the production
  // launch code without an app runtime.
  const { createSessionLaunchRuntime } = await import(pathToFileURL(join(bundleDir, "session-launch.js")).href);

  const fixtureKey = "local-engine-fixture-key";
  const modelId = "engine/local-model";
  const binding = {
    id: modelId,
    contextWindow: 1_050_000,
    contextWindowSource: "catalog",
    maxTokens: 128_000,
    thinkingLevels: [],
    defaultThinkingLevel: null,
  };

  // The engine starts at 1M tokens; the subtests below reconfigure it like an
  // engine restart reporting a new capacity, and rotate the stored secret.
  let engineReportedWindow = 1_048_576;
  let secretValue = fixtureKey;
  const authHeaders = [];
  const server = createServer((request, response) => {
    authHeaders.push(request.headers.authorization ?? null);
    if (request.url === "/v1/models" && request.headers.authorization === `Bearer ${fixtureKey}`) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: modelId, max_model_len: engineReportedWindow }] }));
      return;
    }
    response.writeHead(401, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "missing bearer token" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;

  const provider = {
    id: "local-engine",
    name: "Local engine",
    authKind: "api_key",
    hasSecret: true,
    baseUrl,
    apiStyle: "openai",
    models: [binding],
  };
  // Published cache row the fallback path reads when the probe cannot
  // authenticate; it stays stale through every assertion below.
  const cachedModels = [{
    providerId: provider.id,
    modelId,
    source: "discovered",
    discoveryState: "published",
    contextWindow: 500_000,
    reportedContextWindow: 500_000,
  }];
  const shell = {
    id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true,
  };
  const host = {
    isAvailable: () => true,
    async call(method, params) {
      switch (method) {
        case "commandShells.list":
          return { configuredId: "bash", effective: shell, fallback: false, choices: [shell] };
        case "providers.list": return { providers: [provider] };
        case "providers.getSecret":
          assert.equal(params.id, provider.id);
          return { value: secretValue };
        case "providers.listModels": return { models: cachedModels };
        case "skills.disabledBuiltins": return { disabled: [] };
        case "skills.active": return { skills: [] };
        case "mcp.active": return { servers: [] };
        case "agents.active": return { subagents: [] };
        case "agents.disabledBuiltins": return { disabled: [] };
        default: throw new Error(`Unexpected fixture Host method: ${method}`);
      }
    },
  };
  const launchRuntime = createSessionLaunchRuntime({
    runtimeState: { host, sidecar: { setVendorAuthBindings() {} }, agentHostBridge: null },
    logger: { app() {} },
    userMcp: { setRecords() {}, async toolsForProject() { return []; } },
    plugins: { getTools: () => [], getSkills: () => [], listLoaded: () => [], getAgentExtensions: () => [] },
    sessionProjects: new Map(),
    dataDir: temp,
    vendorOAuth: { async bindingFor() { return undefined; } },
    modelsDevCatalog: {
      async ensureLoaded() {},
      configureAccount() {},
      modelConfigFor: () => ({
        source: "models.dev", name: "Engine model", input: ["text"], reasoning: false,
        contextWindow: 1_050_000, catalogContextWindow: 1_050_000, maxTokens: 128_000,
      }),
    },
    getWorkspacePath: () => null,
    pluginActiveInProject: () => true,
    bindingForModel: (row, selectedId) => row.models?.find((entry) => entry.id === selectedId),
    effectiveSubagentModelConfig: () => ({ modelConfig: undefined, capabilities: {} }),
    normalizeThinkingLevel: () => "off",
  });
  async function launchModel() {
    const { sidecarParams } = await launchRuntime.resolveAgentRuntimeLaunch(
      "session-fixture", { providerId: provider.id, modelId }, { defaultMode: "agent" },
    );
    return sidecarParams.provider.modelConfig;
  }

  // Without the credential the host never exposes, the old probe sent
  // `Bearer unused`, got a 401, and silently kept the stale published window.
  const probed = await launchModel();
  assert.equal(probed.contextWindow, 1_048_576);
  assert.equal(authHeaders.at(-1), `Bearer ${fixtureKey}`);

  await t.test("a restarted engine reporting a new window wins on the next launch", async () => {
    engineReportedWindow = 2_097_152;
    assert.equal((await launchModel()).contextWindow, 2_097_152);
    assert.equal(authHeaders.at(-1), `Bearer ${fixtureKey}`);
  });

  await t.test("a rotated-away secret falls back to the published cache", async () => {
    secretValue = "wrong-key-after-rotation";
    authHeaders.length = 0;
    assert.equal((await launchModel()).contextWindow, 500_000);
    assert.equal(authHeaders.at(-1), "Bearer wrong-key-after-rotation");
  });
});
