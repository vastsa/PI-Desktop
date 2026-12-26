import assert from "node:assert/strict";
import test from "node:test";
import { fork } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, "..");
const hostProcessEntry = join(desktopRoot, "electron/main/plugin-host-process.mjs");

register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { createPluginCompletion, readPluginSessionContext, listReadyPluginModels, pluginCompleteContext, parsePluginModelKey } =
  await import("../electron/main/plugin-agent-complete.ts");
const { ModelsDevCatalog, catalogModelConfigFor } = await import("../electron/main/models-dev-catalog.ts");
const { capabilitiesFromModelConfig, clampThinkingLevel, modelConfigWithBinding } = await import("@pi-desktop/agent-runtime");

function forkPluginProcess({ entry }) {
  const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  return {
    postMessage: (message) => {
      if (child.connected) child.send(message);
    },
    onMessage: (handler) => child.on("message", handler),
    onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
    kill: () => child.kill(),
  };
}

function writePlugin({ permissions, main }) {
  const dir = mkdtempSync(join(tmpdir(), "pi-complete-plugin-"));
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "demo.complete",
      name: "Complete",
      version: "0.0.1",
      main: "main.js",
      permissions,
    }),
    "utf8",
  );
  writeFileSync(join(dir, "main.js"), main, "utf8");
  return dir;
}

test("listReadyPluginModels omits providers without credentials", () => {
  const models = listReadyPluginModels([
    {
      id: "p1",
      name: "Ready",
      hasSecret: true,
      models: [{ id: "m1", thinkingLevels: ["off", "high"] }],
    },
    { id: "p2", name: "Locked", hasSecret: false, defaultModelId: "secret-model" },
  ]);
  assert.deepEqual(
    models.map((row) => row.key),
    ["p1/m1"],
  );
  assert.equal(parsePluginModelKey("p1/org/model")?.modelId, "org/model");
});

test("the plugin model catalog projects aliases and explicit delegation opt-in", () => {
  const models = listReadyPluginModels([
    {
      id: "ready",
      name: "Ready provider",
      hasSecret: true,
      models: [
        { id: "org/fast", alias: " Quick review ", availableForSubagents: true },
        { id: "private", alias: "  ", availableForSubagents: false },
        { id: "not-opted-in" },
      ],
    },
    { id: "disabled", name: "Disabled", enabled: false, hasSecret: true, defaultModelId: "hidden" },
    { id: "locked", name: "Locked", models: [{ id: "hidden", availableForSubagents: true }] },
  ]);
  assert.deepEqual(models.map(({ key, alias, availableForSubagents }) => ({ key, alias, availableForSubagents })), [
    { key: "ready/org/fast", alias: "Quick review", availableForSubagents: true },
    { key: "ready/private", alias: undefined, availableForSubagents: false },
    { key: "ready/not-opted-in", alias: undefined, availableForSubagents: false },
  ]);
  assert.equal(models[0].label, "org/fast (Ready provider)");
});

test("only the configured provider and model are marked as the default", () => {
  const models = listReadyPluginModels([
    { id: "first", name: "First", authKind: "none", models: [{ id: "fast" }, { id: "chosen" }] },
    { id: "selected", name: "Selected", hasOauth: true, models: [{ id: "fast" }, { id: "chosen" }, { id: "chosen" }] },
  ], { defaultProviderId: "selected", defaultModelId: "chosen" });
  assert.deepEqual(models.filter((model) => model.isDefault).map((model) => model.key), ["selected/chosen"]);
  assert.equal(models.find((model) => model.isDefault).availableForSubagents, false);
});

test("default fallback matches enabled ready provider order and the first binding", () => {
  const providers = [
    { id: "disabled", name: "Disabled", enabled: false, hasSecret: true, defaultModelId: "unused" },
    { id: "locked", name: "Locked", defaultModelId: "unused" },
    { id: "ready", name: "Ready", authKind: "none", defaultModelId: "legacy", models: [{ id: "first" }, { id: "next" }] },
    { id: "later", name: "Later", hasSecret: true, defaultModelId: "later" },
  ];
  for (const settings of [{}, { defaultProviderId: "deleted", defaultModelId: "unused" }]) {
    const models = listReadyPluginModels(providers, settings);
    assert.deepEqual(models.filter((model) => model.isDefault).map((model) => model.key), ["ready/first"]);
  }
  const legacy = listReadyPluginModels([
    { id: "legacy", name: "Legacy", hasSecret: true, defaultModelId: "old-model", supportedThinkingLevels: ["off", "high"] },
  ]);
  assert.equal(legacy[0].key, "legacy/old-model");
  assert.equal(legacy[0].isDefault, true);
  assert.equal(legacy[0].availableForSubagents, false);
  assert.equal(legacy[0].supportsReasoning, true);
});

test("unavailable configured defaults do not silently label another model as default", () => {
  const providers = [
    { id: "locked", name: "Locked", defaultModelId: "unavailable" },
    { id: "ready", name: "Ready", hasSecret: true, models: [{ id: "real-model" }] },
  ];
  for (const settings of [
    { defaultProviderId: "locked", defaultModelId: "unavailable" },
    { defaultProviderId: "ready", defaultModelId: "removed-model" },
  ]) {
    const models = listReadyPluginModels(providers, settings);
    assert.deepEqual(models.map((model) => model.key), ["ready/real-model"]);
    assert.equal(models.some((model) => model.isDefault), false);
  }
});

test("explicit binding thinking levels take precedence over provider reasoning support", () => {
  const models = listReadyPluginModels([{
    id: "reasoning",
    name: "Reasoning provider",
    hasSecret: true,
    supportsReasoning: true,
    supportedThinkingLevels: ["off", "high"],
    models: [
      { id: "off", thinkingLevels: ["off"] },
      { id: "empty", thinkingLevels: [] },
      { id: "high", thinkingLevels: ["high"] },
      { id: "inherit" },
    ],
  }]);
  assert.deepEqual(models.map((model) => model.supportsReasoning), [false, false, true, true]);
  assert.deepEqual(models.map((model) => model.thinkingLevels), [["off"], [], ["high"], ["off", "high"]]);
});

test("pluginCompleteContext serializes session context and appends the default tail", () => {
  const context = pluginCompleteContext({
    modelKey: "p1/m1",
    includeSessionContext: true,
    sessionContext: {
      sessionId: "s1",
      modelKey: "p1/fast",
      messages: [{ role: "user", content: "Ship it" }],
      truncated: false,
    },
  });
  assert.match(String(context.systemPrompt ?? ""), /^$/);
  assert.equal(context.messages.length, 2);
  assert.match(context.messages[0].content, /Ship it/);
  assert.match(context.messages[1].content, /respond/);
});

test("session context and complete stay bound to an in-flight tool call", async (t) => {
  const completes = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    listModels: async () => [
      {
        key: "prov/model",
        providerId: "prov",
        providerName: "Prov",
        modelId: "model",
        label: "model (Prov)",
        supportsReasoning: true,
        thinkingLevels: ["off", "high"],
      },
    ],
    getSessionContext: async (sessionId, stripToolName) => ({
      sessionId,
      modelKey: "prov/fast",
      thinkingLevel: "low",
      messages: [{ role: "user", content: "context for " + stripToolName }],
      truncated: false,
    }),
    complete: async (input) => {
      completes.push(input);
      return { text: "ship smaller", modelKey: input.modelKey, thinkingLevel: "high" };
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });

  const dir = writePlugin({
    permissions: ["agent.tool.register", "models.list", "session.read", "agent.complete"],
    main: `
      module.exports = {
        async onLoad() {
          await pi.agent.registerTool({
            name: "review",
            description: "review",
            schema: { type: "object", properties: {} },
            execute: async () => {
              const models = await pi.models.list();
              const context = await pi.session.getLlmContext();
              const result = await pi.agent.complete({
                modelKey: "prov/model",
                includeSessionContext: true,
              });
              return { models: models.map((row) => row.key), context, result };
            },
          });
          await pi.commands.register({
            id: "peek",
            title: "Peek",
            run: async () => {
              await pi.session.getLlmContext();
            },
          });
        },
      };
    `,
  });
  await runtime.loadFromPath(dir, [
    "agent.tool.register",
    "models.list",
    "session.read",
    "agent.complete",
  ]);

  const peek = runtime.getCommands().find((command) => command.id === "peek");
  await assert.rejects(() => peek.run(), /session context is only available during tool execution/);

  const tool = runtime.getTools().find((entry) => entry.name === "review");
  const output = await tool.execute({}, { sessionId: "sess-1" });
  assert.deepEqual(output.models, ["prov/model"]);
  assert.equal(output.context.sessionId, "sess-1");
  assert.match(output.context.messages[0].content, /plugin_demo_complete_review/);
  assert.equal(output.result.text, "ship smaller");
  assert.equal(completes[0].includeSessionContext, true);
  assert.equal(completes[0].sessionId, "sess-1");
  assert.equal(typeof completes[0].signal?.aborted, "boolean");
});

test("agent.complete is rate-limited per plugin", async (t) => {
  let calls = 0;
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    complete: async (input) => {
      calls += 1;
      return { text: "ok", modelKey: input.modelKey };
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writePlugin({
    permissions: ["agent.tool.register", "agent.complete"],
    main: `
      module.exports = {
        async onLoad() {
          await pi.agent.registerTool({
            name: "burn",
            description: "burn",
            schema: { type: "object", properties: {} },
            execute: async () => {
              const errors = [];
              for (let i = 0; i < 9; i++) {
                try {
                  await pi.agent.complete({ modelKey: "prov/model", messages: [{ role: "user", content: "x" }] });
                } catch (error) {
                  errors.push(error.code || error.message);
                }
              }
              return { errors };
            },
          });
        },
      };
    `,
  });
  await runtime.loadFromPath(dir, ["agent.tool.register", "agent.complete"]);
  const tool = runtime.getTools().find((entry) => entry.name === "burn");
  const output = await tool.execute({}, { sessionId: "s" });
  assert.equal(calls, 8);
  assert.ok(output.errors.some((entry) => String(entry).includes("RATE_LIMITED") || String(entry).includes("rate")));
});

test("agent.complete keeps the classified provider code for the plugin", async (t) => {
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    complete: async () => {
      // Exactly the shape `completeOneShot` throws: `errorCode` (+ `data.errorCode`),
      // never `code`. A plugin must be able to tell a rate limit from a network fault.
      throw Object.assign(new Error("429: provider rate limited"), {
        errorCode: "PROVIDER_RATE_LIMITED",
        data: { retriable: true, errorCode: "PROVIDER_RATE_LIMITED" },
      });
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writePlugin({
    permissions: ["agent.tool.register", "agent.complete"],
    main: `
      module.exports = {
        async onLoad() {
          await pi.agent.registerTool({
            name: "ask",
            description: "ask",
            schema: { type: "object", properties: {} },
            execute: async () => {
              try {
                await pi.agent.complete({
                  modelKey: "prov/model",
                  messages: [{ role: "user", content: "x" }],
                });
                return { code: null, message: null };
              } catch (error) {
                return { code: error.code || null, message: error.message || null };
              }
            },
          });
        },
      };
    `,
  });
  await runtime.loadFromPath(dir, ["agent.tool.register", "agent.complete"]);
  const tool = runtime.getTools().find((entry) => entry.name === "ask");
  const output = await tool.execute({}, { sessionId: "s" });
  assert.equal(output.code, "PROVIDER_RATE_LIMITED");
  assert.match(output.message, /429/);
});

test("the public plugin completion only reads transcript context when requested", async (t) => {
  const launchMetadata = { id: "large-session", providerId: "prov", modelId: "model", projectPath: "/fixture", fastMode: true, remoteWorkspace: { hostKey: "fixture", path: "/fixture" } };
  const calls = [];
  const prompts = [];
  let rewritten = false;
  let rejectRewrittenSnapshot = false;
  const row = (id, content) => ({ id, role: "user", content, status: "complete", createdAt: "2026-11-26T00:00:00Z" });
  const host = { async call(method, params) {
    calls.push([method, params]);
    if (method === "settings.get") return {};
    if (method === "session.getMetadata") return { session: launchMetadata };
    if (method === "session.get" && params?.messageLimit > 0) {
      if (rejectRewrittenSnapshot) {
        const start = params.messageBefore === undefined ? 32 : 0;
        const revision = rewritten ? "rewritten" : "original";
        assert.equal(params.messageRevision, start === 32 ? null : "original");
        rewritten = true;
        return { session: { messages: Array.from({ length: 32 }, (_, i) => row(`m-${start + i}`, revision)),
          messageRevision: revision, messageStart: start, messageEnd: start + 32, hasMoreBefore: start === 32 } };
      }
      if (params.messageBefore === 3) {
        assert.equal(params.messageRevision, "original");
        return { session: { messages: [row("old", "compacted text"), row("boundary", "checkpoint boundary"), row("updated", "superseded text")], messageRevision: "original", messageStart: 0, messageEnd: 3, hasMoreBefore: false } };
      }
      assert.equal(params.messageRevision, null);
      return { session: { messages: [row("updated", "latest version"), row("recent", "earlier session text")], messageRevision: "original", messageStart: 3, messageEnd: 5, hasMoreBefore: true,
        compaction: { throughMessageId: "boundary", summary: "durable summary", tokensBefore: 100 } } };
    }
    throw Object.assign(new Error("unexpected full history request"), { errorCode: "LIMIT_EXCEEDED" });
  } };
  const complete = createPluginCompletion({
    getHost: () => host,
    async resolveAgentRuntimeLaunch(sessionId, metadata, _settings, overrides) {
      assert.equal(sessionId, launchMetadata.id);
      assert.deepEqual(metadata.remoteWorkspace, launchMetadata.remoteWorkspace);
      assert.equal(metadata.projectPath, launchMetadata.projectPath);
      assert.equal(metadata.fastMode, true);
      assert.equal(overrides.modelId, "model");
      return { providerId: "prov", modelId: "model", sidecarParams: { provider: { authKind: "none" }, thinkingLevel: "off" } };
    },
    vendorOAuth: {},
  }, async (_provider, context, _thinkingLevel, options) => {
    assert.equal(options.sessionId, launchMetadata.id);
    assert.equal(options.emptyErrorCode, "INVALID_ARGUMENT");
    prompts.push(context.messages.map(row => row.content));
    return { text: "fixture answer" };
  });
  const runtime = new PluginRuntime({ hostEntry: hostProcessEntry, spawnProcess: forkPluginProcess, complete,
    getSessionContext: (sessionId, stripToolName) => readPluginSessionContext(host, sessionId, stripToolName),
  });
  const permissions = ["agent.tool.register", "agent.complete", "session.read"];
  const dir = writePlugin({ permissions, main: `
    module.exports = { async onLoad() {
      await pi.agent.registerTool({ name: "complete", description: "complete", schema: { type: "object", properties: {} },
        execute: async () => {
          const run = includeSessionContext => pi.agent.complete({ modelKey: "prov/model", includeSessionContext, messages: [{ role: "user", content: "new prompt" }] });
          return { answers: [(await run(false)).text, (await run(true)).text], context: await pi.session.getLlmContext() };
        },
      });
    } };
  ` });
  t.after(async () => {
    await runtime.disposeAll();
    rmSync(dir, { recursive: true, force: true });
  });
  await runtime.loadFromPath(dir, permissions);
  const tool = runtime.getTools().find((entry) => entry.name === "complete");
  const result = await tool.execute({}, { sessionId: launchMetadata.id });
  assert.deepEqual(result.answers, ["fixture answer", "fixture answer"]);
  assert.equal(result.context.modelKey, "prov/model");
  assert.deepEqual(result.context.messages.map(row => row.content), ["Conversation summary (100 tokens before checkpoint):\ndurable summary", "latest version", "earlier session text"]);
  assert.deepEqual(calls.map(([method]) => method), ["settings.get", "session.getMetadata", "settings.get", "session.getMetadata", "session.get", "session.get", "session.getMetadata", "session.get", "session.get"]);
  assert.deepEqual(prompts[0], ["new prompt"]);
  assert.match(prompts[1][0], /earlier session text/);
  assert.match(prompts[1][0], /durable summary/);
  assert.match(prompts[1][0], /latest version/);
  assert.doesNotMatch(prompts[1][0], /superseded text|compacted text/);
  assert.equal(prompts[1][1], "new prompt");
  rejectRewrittenSnapshot = true;
  await assert.rejects(complete({ modelKey: "prov/model", sessionId: launchMetadata.id, includeSessionContext: true }), /changed transcript window/);
  assert.equal(prompts.length, 2);
});

test("plugin completion with omitted thinkingLevel avoids THINKING_LEVEL_MINIMAL on Gemini Pro", async () => {
  const catalog = new ModelsDevCatalog({
    catalogPath: join(desktopRoot, "resources/models.dev/api.json"),
  });
  assert.equal(await catalog.ensureLoaded(), true);

  const bindingsByModel = {
    "gemini-3.1-pro-preview": {
      contextWindow: 1_048_576,
      maxTokens: 65_536,
      // Legacy binding shape that still lists "off" alongside effort levels.
      thinkingLevels: ["off", "low", "medium", "high"],
    },
    "gemini-3-pro-preview": {
      contextWindow: 1_048_576,
      maxTokens: 65_536,
      // google has no bundled models.dev entry for this id (only third-party relays);
      // the explicit binding enables reasoning without a catalog thinkingLevelMap.
      thinkingLevels: ["off", "low", "medium", "high"],
    },
    "gemini-3-pro-custom": {
      contextWindow: 128_000,
      maxTokens: 8_192,
      thinkingLevels: [],
    },
    "gemini-3-flash-preview": {
      contextWindow: 1_048_576,
      maxTokens: 65_536,
      thinkingLevels: ["minimal", "low", "medium", "high"],
    },
  };

  const capturedBodies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    capturedBodies.push(JSON.parse(String(init?.body)));
    const chunk = (body) => `data: ${JSON.stringify(body)}\n\n`;
    return new Response(
      chunk({ candidates: [{ content: { role: "model", parts: [{ text: "Short Title" }] }, index: 0 }] }) +
        chunk({
          candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP", index: 0 }],
          usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
        }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  };

  try {
    const complete = createPluginCompletion({
      getHost: () => ({
        async call(method) {
          if (method === "settings.get") return {};
          if (method === "session.getMetadata") return { session: null };
          throw new Error(`unexpected host call: ${method}`);
        },
      }),
      async resolveAgentRuntimeLaunch(_sessionId, _session, _settings, overrides) {
        const modelId = overrides.modelId;
        const catalogConfig = catalogModelConfigFor(catalog, {
          providerId: "google",
          vendorKey: modelId === "gemini-3-pro-custom" ? "custom" : "google",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta",
          apiStyle: "google_generative_ai",
          modelId,
        });
        const modelConfig = modelConfigWithBinding(catalogConfig, bindingsByModel[modelId]);
        const caps = capabilitiesFromModelConfig(modelConfig);
        return {
          providerId: "google",
          modelId,
          sidecarParams: {
            provider: {
              id: "google",
              name: "Google Gemini",
              vendorKey: "google",
              apiStyle: "google_generative_ai",
              baseUrl: "https://generativelanguage.googleapis.com/v1beta",
              modelId,
              apiKey: "AIza-test",
              authKind: "api_key",
              ...caps,
              modelConfig,
            },
            thinkingLevel: clampThinkingLevel(caps, overrides.thinkingLevel ?? "off"),
          },
        };
      },
      vendorOAuth: {},
    });

    for (const [modelId, expectedLevel] of [
      ["gemini-3.1-pro-preview", "LOW"],
      ["gemini-3-pro-preview", "LOW"],
      ["gemini-3-pro-custom", "LOW"],
      ["gemini-3-flash-preview", "MINIMAL"],
    ]) {
      const before = capturedBodies.length;
      const result = await complete({
        modelKey: `google/${modelId}`,
        messages: [{ role: "user", content: "Summarize this conversation." }],
      });
      assert.equal(result.text, "Short Title");
      assert.equal(capturedBodies.length, before + 1);
      const thinking = capturedBodies.at(-1)?.generationConfig?.thinkingConfig;
      assert.equal(thinking?.thinkingLevel, expectedLevel, modelId);
      assert.equal(thinking?.thinkingBudget, undefined, modelId);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
