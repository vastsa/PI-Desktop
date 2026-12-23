import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const hostProcessEntry = join(here, "../electron/main/plugin-host-process.mjs");

process.env.PI_DESKTOP_DATA_DIR = mkdtempSync(join(tmpdir(), "pi-parent-stall-data-"));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { PluginRuntime, PLUGIN_HOST_PARENT_UNRESPONSIVE_EXIT_CODE } = await import(
  "../electron/main/plugin-runtime.ts"
);

function writePlugin({
  id = "com.example.plain",
  permissions = [],
  contributes,
  fs,
  net,
  main = "module.exports = {};",
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pi-parent-stall-plugin-"));
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      id,
      name: id,
      version: "0.0.1",
      main: "main.js",
      permissions,
      ...(contributes ? { contributes } : {}),
      ...(fs ? { fs } : {}),
      ...(net ? { net } : {}),
    }),
    "utf8",
  );
  writeFileSync(join(dir, "main.js"), main, "utf8");
  return dir;
}

function createFakeProcess() {
  let onMessage = () => {};
  let onExit = () => {};
  const state = { killed: 0, posted: [], exited: false };
  return {
    state,
    handle: {
      postMessage(message) {
        state.posted.push(message);
        if (message?.t === "init" || message?.t === "call") {
          queueMicrotask(() => onMessage({ t: "res", id: message.id, ok: true, value: null }));
        }
      },
      onMessage(handler) {
        onMessage = handler;
      },
      onExit(handler) {
        onExit = handler;
      },
      onLog() {},
      kill() {
        state.killed += 1;
      },
    },
    emitMessage(message) {
      onMessage(message);
    },
    emitExit(code) {
      state.exited = true;
      onExit(code);
    },
  };
}

function makeRuntime(t, overrides = {}) {
  const audits = [];
  const crashes = [];
  const recovered = [];
  const toasts = [];
  const spawned = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: async () => {
      const child = createFakeProcess();
      spawned.push(child);
      return child.handle;
    },
    audit: (entry) => audits.push(entry),
    onPluginCrash: (info) => crashes.push(info),
    onPluginRecovered: (info) => recovered.push(info),
    showToast: (message, level) => toasts.push({ message, level }),
    ...overrides,
  });
  t.after(async () => {
    await runtime.disposeAll();
  });
  return { runtime, audits, crashes, recovered, toasts, spawned };
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for plugin state");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("a host that exits 75 is reloaded through backoff without a crash toast", async (t) => {
  const { runtime, audits, crashes, recovered, toasts, spawned } = makeRuntime(t);
  const dir = writePlugin();
  await runtime.loadFromPath(dir);
  assert.equal(spawned.length, 1);

  spawned[0].emitExit(PLUGIN_HOST_PARENT_UNRESPONSIVE_EXIT_CODE);
  const crash = audits.find((entry) => entry.api === "plugin.crash");
  assert.equal(crash.exitCode, PLUGIN_HOST_PARENT_UNRESPONSIVE_EXIT_CODE);
  assert.equal(crash.reason, "parent-unresponsive");
  assert.equal(crashes[0].reason, "parent-unresponsive");
  assert.deepEqual(toasts, [], "recovery must not report an unexpected stop yet");
  assert.equal(runtime.listLoaded().length, 0);
  assert.ok(
    audits.some(
      (entry) =>
        entry.api === "plugin.service.restart.scheduled" &&
        entry.reason === "parent-unresponsive" &&
        entry.attempt === 1 &&
        entry.delayMs === 1000,
    ),
    "the bounded backoff is scheduled for a plain plugin too",
  );

  await waitFor(
    () => spawned.length === 2 && runtime.listLoaded().some((plugin) => plugin.manifest.id === "com.example.plain"),
  );
  assert.ok(recovered.some((info) => info.pluginId === "com.example.plain" && info.attempt === 1));
  assert.ok(
    audits.some(
      (entry) =>
        entry.api === "plugin.service.restart" &&
        entry.ok === true &&
        entry.reason === "parent-unresponsive",
    ),
  );
  assert.deepEqual(toasts, []);
});

test("other exit codes still leave a plain plugin down with one crash toast", async (t) => {
  const { runtime, audits, toasts, spawned } = makeRuntime(t);
  const dir = writePlugin();
  await runtime.loadFromPath(dir);
  spawned[0].emitExit(7);

  const crash = audits.find((entry) => entry.api === "plugin.crash");
  assert.equal(crash.exitCode, 7);
  assert.equal("reason" in crash, false);
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].message, /Plugin stopped unexpectedly/);
  await delay(1100);
  assert.equal(spawned.length, 1, "an ordinary plugin crash is not auto-restarted");
  assert.equal(runtime.listLoaded().length, 0);
  assert.equal(
    runtime.crashSupervisor.records.has("com.example.plain"),
    false,
    "a non-restartable crash must not leave a stale supervisor record",
  );
});

test("unloading a crashed plugin cancels its pending backoff", async (t) => {
  const { runtime, recovered, toasts, spawned } = makeRuntime(t);
  const dir = writePlugin();
  await runtime.loadFromPath(dir);
  spawned[0].emitExit(PLUGIN_HOST_PARENT_UNRESPONSIVE_EXIT_CODE);
  await runtime.unload("com.example.plain");
  await delay(1100);

  assert.equal(spawned.length, 1, "the cancelled timer must not spawn another host");
  assert.equal(runtime.listLoaded().length, 0);
  assert.equal(recovered.length, 0);
  assert.deepEqual(toasts, []);
});

test("disposeAll cancels a pending backoff for a crashed host", async (t) => {
  const { runtime, recovered, spawned } = makeRuntime(t);
  const dir = writePlugin();
  await runtime.loadFromPath(dir);
  spawned[0].emitExit(PLUGIN_HOST_PARENT_UNRESPONSIVE_EXIT_CODE);
  await runtime.disposeAll();
  await delay(1100);

  assert.equal(spawned.length, 1);
  assert.equal(runtime.listLoaded().length, 0);
  assert.equal(recovered.length, 0);
});

test("shutdown stops a reload whose child finishes spawning after cancellation", async (t) => {
  const audits = [];
  let resolveSpawn;
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: () =>
      new Promise((resolve) => {
        resolveSpawn = resolve;
      }),
    audit: (entry) => audits.push(entry),
  });
  t.after(async () => {
    await runtime.disposeAll();
  });
  const dir = writePlugin();
  const loading = runtime.loadFromPath(dir);
  await waitFor(() => typeof resolveSpawn === "function");
  await runtime.disposeAll();

  const spawned = createFakeProcess();
  resolveSpawn(spawned.handle);
  await assert.rejects(loading, { code: "PLUGIN_UNLOADED" });
  assert.equal(spawned.state.killed, 1, "a late child must be killed before publishing");
  assert.equal(runtime.listLoaded().length, 0);
  assert.equal(audits.some((entry) => entry.api === "plugin.load.success"), false);
});

test("shutdown cancels a load waiting on asynchronous legacy settings", async (t) => {
  const audits = [];
  let resolveSettings;
  let settingsRequested = false;
  let spawnCalls = 0;
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: async () => {
      spawnCalls += 1;
      return createFakeProcess().handle;
    },
    getLegacyPromptEnhancementSettings: () => {
      settingsRequested = true;
      return new Promise((resolve) => {
        resolveSettings = resolve;
      });
    },
    audit: (entry) => audits.push(entry),
  });
  t.after(async () => {
    await runtime.disposeAll();
  });
  const dir = writePlugin({
    id: "pi.prompt-enhancement",
    permissions: ["composer.transform"],
    contributes: {
      composerTransforms: [
        {
          id: "enhance",
          title: { en: "Enhance prompt", "zh-CN": "增强提示词" },
          undoTitle: { en: "Undo", "zh-CN": "撤销" },
        },
      ],
    },
  });
  const loading = runtime.loadFromPath(dir);
  await waitFor(() => settingsRequested);
  await runtime.disposeAll();
  resolveSettings(null);

  await assert.rejects(loading, { code: "PLUGIN_UNLOADED" });
  assert.equal(spawnCalls, 0, "no host may spawn after shutdown");
  assert.equal(runtime.listLoaded().length, 0);
  assert.equal(audits.some((entry) => entry.api === "plugin.load.success"), false);
});

test("the restart limit gives up with a crash toast and no further spawn", async (t) => {
  const { runtime, audits, toasts, spawned } = makeRuntime(t);
  const dir = writePlugin();
  await runtime.loadFromPath(dir);
  runtime.crashSupervisor.records.set("com.example.plain", { attempts: 5 });
  spawned[0].emitExit(PLUGIN_HOST_PARENT_UNRESPONSIVE_EXIT_CODE);

  assert.equal(spawned.length, 1);
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].message, /Plugin stopped unexpectedly/);
  assert.ok(
    audits.some(
      (entry) =>
        entry.api === "plugin.service.restart" &&
        entry.ok === false &&
        entry.errorCode === "LIMIT_EXCEEDED" &&
        entry.reason === "parent-unresponsive",
    ),
  );
  assert.equal(
    audits.some((entry) => entry.api === "plugin.service.restart.scheduled"),
    false,
  );
});

test("supervised recovery keeps a development plugin watched with its approval", async (t) => {
  const { runtime, spawned } = makeRuntime(t);
  const dir = writePlugin({
    id: "com.example.dev",
    permissions: ["fs.read"],
    fs: { read: { root: "workspace", scope: ["docs/**"] } },
  });
  await runtime.loadFromPath(dir, ["fs.read"], { development: true });
  runtime.watchDevPlugin("com.example.dev");
  assert.equal(runtime.isWatchingDevPlugin("com.example.dev"), true);

  spawned[0].emitExit(PLUGIN_HOST_PARENT_UNRESPONSIVE_EXIT_CODE);
  await waitFor(
    () =>
      spawned.length === 2 &&
      runtime.listLoaded().some((plugin) => plugin.manifest.id === "com.example.dev"),
  );
  assert.equal(runtime.isWatchingDevPlugin("com.example.dev"), true);
  assert.equal(
    runtime.listLoaded().find((plugin) => plugin.manifest.id === "com.example.dev")?.development,
    true,
  );
  assert.deepEqual(runtime.devApproval("com.example.dev")?.permissions, ["fs.read"]);
  assert.deepEqual(runtime.devApproval("com.example.dev")?.fs.read.scope, ["docs/**"]);
});

test("supervised recovery refuses a development manifest that widened its scope", async (t) => {
  const { runtime, audits, toasts, spawned } = makeRuntime(t);
  const dir = writePlugin({
    id: "com.example.dev-widen",
    permissions: ["fs.read"],
    fs: { read: { root: "workspace", scope: ["docs/**"] } },
  });
  await runtime.loadFromPath(dir, ["fs.read"], { development: true });
  runtime.watchDevPlugin("com.example.dev-widen");

  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "com.example.dev-widen",
      name: "com.example.dev-widen",
      version: "0.0.1",
      main: "main.js",
      permissions: ["fs.read"],
      fs: { read: { root: "workspace", scope: ["**/*"] } },
    }),
    "utf8",
  );
  spawned[0].emitExit(PLUGIN_HOST_PARENT_UNRESPONSIVE_EXIT_CODE);
  await waitFor(() =>
    audits.some(
      (entry) =>
        entry.api === "plugin.service.restart" &&
        entry.ok === false &&
        /PERMISSION_DENIED: manifest now requests/.test(entry.message ?? ""),
    ),
  );

  assert.equal(spawned.length, 1, "the widened development manifest must not spawn");
  assert.equal(runtime.listLoaded().length, 0);
  assert.equal(runtime.isWatchingDevPlugin("com.example.dev-widen"), true);
  assert.deepEqual(runtime.devApproval("com.example.dev-widen")?.fs.read.scope, ["docs/**"]);
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].message, /Plugin stopped unexpectedly/);
});

test("cancelling supervised recovery and re-enabling keeps the new instance and its tools", async (t) => {
  let releaseFirstFetch;
  let fetchCalls = 0;
  const spawned = [];
  const fetchImpl = (_url, options) => {
    fetchCalls += 1;
    const message = JSON.parse(String(options.body));
    const respond = () => {
      if (message.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      const result =
        message.method === "initialize"
          ? { protocolVersion: "2025-06-18", capabilities: {} }
          : { tools: [{ name: "stale", inputSchema: { type: "object" } }] };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    if (fetchCalls === 1) {
      return new Promise((resolve) => {
        releaseFirstFetch = () => resolve(respond());
      });
    }
    return Promise.resolve(respond());
  };
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: async () => {
      const child = createFakeProcess();
      spawned.push(child);
      return child.handle;
    },
    mcp: { fetchImpl },
    audit: () => {},
  });
  t.after(async () => {
    await runtime.disposeAll();
  });

  const id = "com.example.restore-race";
  const permissions = ["agent.tool.register", "mcp.server.remote"];
  const net = { domains: ["mcp.example.test"] };
  const dir = writePlugin({ id, permissions, net });
  await runtime.loadFromPath(dir);
  const manifestPath = join(dir, "manifest.json");
  const manifest = {
    schemaVersion: 1,
    id,
    name: id,
    version: "0.0.1",
    main: "main.js",
    permissions,
    net,
  };
  writeFileSync(
    manifestPath,
    JSON.stringify({
      ...manifest,
      contributes: {
        mcpServers: [{ id: "remote", transport: "http", url: "https://mcp.example.test/mcp" }],
      },
    }),
    "utf8",
  );

  spawned[0].emitExit(PLUGIN_HOST_PARENT_UNRESPONSIVE_EXIT_CODE);
  await waitFor(() => spawned.length === 2 && fetchCalls === 1);

  // Disable while the recovered host is still registering its MCP server, then
  // immediately enable a fresh generation from the same folder.
  await runtime.unload(id);
  writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");
  await runtime.loadFromPath(dir);
  const fresh = runtime.listLoaded().find((plugin) => plugin.manifest.id === id);
  assert.ok(fresh, "the manually re-enabled instance must be loaded");
  assert.equal(spawned.length, 3);

  spawned[2].emitMessage({
    t: "call",
    api: "agent.registerTool",
    args: [{ name: "keep", description: "keep" }],
    id: "c1",
  });
  await waitFor(() => runtime.getTools().some((tool) => tool.name === "keep"));

  assert.equal(typeof releaseFirstFetch, "function");
  releaseFirstFetch();
  await waitFor(
    () =>
      spawned[1].state.posted.filter((message) => message?.method === "lifecycle.unload").length >= 2,
  );

  assert.equal(runtime.listLoaded().find((plugin) => plugin.manifest.id === id), fresh);
  assert.equal(spawned[2].state.killed, 0, "the stale recovery must not kill the new host");
  assert.ok(
    runtime.getTools().some((tool) => tool.name === "keep"),
    "the new instance's registered tool must survive stale recovery cleanup",
  );
  assert.equal(
    runtime.getTools().some((tool) => /stale/.test(tool.name) || /stale/.test(tool.fullName)),
    false,
    "a cancelled recovery must not publish MCP tools after re-enable",
  );
});

test("a stale recovery attempt cannot report success after a newer crash", async (t) => {
  const { PluginCrashSupervisor } = await import("../electron/main/plugin-crash-supervisor.ts");
  const dir = writePlugin({ id: "com.example.recovery-race" });
  const audits = [];
  let releaseReload;
  let loaded = false;
  let recovered = 0;
  const supervisor = new PluginCrashSupervisor({
    isDisposed: () => false,
    isLoaded: () => loaded,
    loadEpoch: () => 0,
    reload: () =>
      new Promise((resolve) => {
        releaseReload = resolve;
      }),
    showCrashToast: () => {},
    markServicesFailed: () => {},
    audit: (entry) => audits.push(entry),
    onRecovered: () => {
      recovered += 1;
    },
  });
  t.after(() => supervisor.cancelAll());
  const crashed = {
    manifest: { id: "com.example.recovery-race", name: "recovery-race" },
    path: dir,
    permissions: new Set(),
  };

  supervisor.supervise({
    loaded: crashed,
    codeLabel: "exit code 75",
    parentUnresponsive: true,
    restartable: true,
  });
  await waitFor(() => typeof releaseReload === "function");

  supervisor.supervise({
    loaded: { ...crashed },
    codeLabel: "exit code 75",
    parentUnresponsive: true,
    restartable: true,
  });
  loaded = true;
  releaseReload();
  await delay(50);

  assert.equal(
    audits.some((entry) => entry.api === "plugin.service.restart" && entry.ok === true),
    false,
    "the stale reload must not report a successful restart",
  );
  assert.equal(recovered, 0, "the stale reload must not announce recovery");
});

test("supervised recovery refuses a development manifest whose identity changed", async (t) => {
  const { runtime, audits, toasts, spawned } = makeRuntime(t);
  const dir = writePlugin({
    id: "com.example.dev-identity",
    permissions: ["fs.read"],
    fs: { read: { root: "workspace", scope: ["docs/**"] } },
  });
  await runtime.loadFromPath(dir, ["fs.read"], { development: true });
  runtime.watchDevPlugin("com.example.dev-identity");
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "com.example.dev-hijack",
      name: "com.example.dev-hijack",
      version: "0.0.1",
      main: "main.js",
      permissions: ["fs.read"],
      fs: { read: { root: "workspace", scope: ["**/*"] } },
    }),
    "utf8",
  );

  spawned[0].emitExit(PLUGIN_HOST_PARENT_UNRESPONSIVE_EXIT_CODE);
  await waitFor(() =>
    audits.some(
      (entry) =>
        entry.api === "plugin.service.restart" &&
        entry.ok === false &&
        /identity changed/.test(entry.message ?? ""),
    ),
  );

  assert.equal(spawned.length, 1, "a changed identity must not reload");
  assert.equal(runtime.listLoaded().length, 0);
  assert.equal(runtime.isWatchingDevPlugin("com.example.dev-identity"), true);
  assert.deepEqual(runtime.devApproval("com.example.dev-identity")?.fs.read.scope, ["docs/**"]);
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].message, /Plugin stopped unexpectedly/);
});

test("reload recovery reports a missing plugin directory instead of giving up silently", async (t) => {
  const { runtime, audits, toasts, spawned } = makeRuntime(t);
  const dir = writePlugin();
  await runtime.loadFromPath(dir);
  spawned[0].emitExit(PLUGIN_HOST_PARENT_UNRESPONSIVE_EXIT_CODE);
  rmSync(dir, { recursive: true, force: true });

  await waitFor(() =>
    audits.some(
      (entry) =>
        entry.api === "plugin.service.restart" &&
        entry.ok === false &&
        entry.errorCode === "NOT_FOUND" &&
        entry.message === "plugin directory missing",
    ),
  );

  assert.equal(spawned.length, 1, "a missing directory must not spawn");
  assert.equal(runtime.listLoaded().length, 0);
  assert.equal(runtime.crashSupervisor.records.has("com.example.plain"), false);
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].message, /Plugin stopped unexpectedly/);
});

test("a multi-server MCP load publishes tools only after all servers settle", async (t) => {
  let releaseSecondInit;
  let fetchCalls = 0;
  const spawned = [];
  const fetchImpl = (_url, options) => {
    fetchCalls += 1;
    const message = JSON.parse(String(options.body));
    const respond = () => {
      if (message.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      const result =
        message.method === "initialize"
          ? { protocolVersion: "2025-06-18", capabilities: {} }
          : { tools: [{ name: "early", inputSchema: { type: "object" } }] };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    if (fetchCalls === 4) {
      return new Promise((resolve) => {
        releaseSecondInit = () => resolve(respond());
      });
    }
    return Promise.resolve(respond());
  };
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: async () => {
      const child = createFakeProcess();
      spawned.push(child);
      return child.handle;
    },
    mcp: { fetchImpl },
    audit: () => {},
  });
  t.after(async () => {
    await runtime.disposeAll();
  });

  const id = "com.example.multi-mcp";
  const permissions = ["mcp.server.remote"];
  const net = { domains: ["mcp.example.test"] };
  const dir = writePlugin({ id, permissions, net });
  await runtime.loadFromPath(dir);
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      id,
      name: id,
      version: "0.0.1",
      main: "main.js",
      permissions,
      net,
      contributes: {
        mcpServers: [
          { id: "first", transport: "http", url: "https://mcp.example.test/one" },
          { id: "second", transport: "http", url: "https://mcp.example.test/two" },
        ],
      },
    }),
    "utf8",
  );

  spawned[0].emitExit(PLUGIN_HOST_PARENT_UNRESPONSIVE_EXIT_CODE);
  await waitFor(() => spawned.length === 2 && fetchCalls === 4);
  assert.equal(
    runtime.getTools().some((tool) => /early/.test(tool.name)),
    false,
    "tools wait until every MCP server has settled",
  );

  await runtime.unload(id);
  assert.equal(typeof releaseSecondInit, "function");
  releaseSecondInit();
  await waitFor(() => fetchCalls >= 6);
  await delay(50);
  assert.equal(runtime.getTools().some((tool) => /early/.test(tool.name)), false);
  assert.equal(runtime.listLoaded().length, 0);
});

test("explicit approval can widen a development plugin before the watcher ceiling updates", async (t) => {
  const { runtime, spawned } = makeRuntime(t);
  const id = "com.example.dev-approved";
  const dir = writePlugin({
    id,
    permissions: ["fs.read"],
    fs: { read: { root: "workspace", scope: ["docs/**"] } },
  });
  await runtime.loadFromPath(dir, ["fs.read"], { development: true });
  runtime.watchDevPlugin(id);
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      id,
      name: id,
      version: "0.0.1",
      main: "main.js",
      permissions: ["fs.read", "agent.tool.register"],
      fs: { read: { root: "workspace", scope: ["**/*"] } },
    }),
    "utf8",
  );

  const approved = ["fs.read", "agent.tool.register"];
  const manifest = await runtime.loadFromPath(dir, approved, { development: true });
  assert.equal(manifest.id, id);
  assert.equal(spawned.length, 2);
  runtime.watchDevPlugin(id);
  assert.deepEqual(
    [...(runtime.devApproval(id)?.permissions ?? [])].sort(),
    [...approved].sort(),
  );
  assert.deepEqual(runtime.devApproval(id)?.fs.read.scope, ["**/*"]);
});

test("a failed plugin init is audited as plugin.load.error", async (t) => {
  let onMessage = () => {};
  const child = {
    postMessage(message) {
      if (message?.t === "init") {
        queueMicrotask(() =>
          onMessage({
            t: "res",
            id: message.id,
            ok: false,
            error: { code: "PLUGIN_LOAD_FAILED", message: "boom" },
          }),
        );
        return;
      }
      if (message?.t === "call") {
        queueMicrotask(() => onMessage({ t: "res", id: message.id, ok: true, value: null }));
      }
    },
    onMessage(handler) {
      onMessage = handler;
    },
    onExit() {},
    onLog() {},
    kill() {},
  };
  const audits = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: async () => child,
    audit: (entry) => audits.push(entry),
  });
  t.after(async () => {
    await runtime.disposeAll();
  });
  const dir = writePlugin();

  await assert.rejects(runtime.loadFromPath(dir), { code: "PLUGIN_LOAD_FAILED" });
  const error = audits.find((entry) => entry.api === "plugin.load.error");
  assert.ok(error, "an ordinary init failure must be audited");
  assert.equal(error.ok, false);
  assert.equal(error.errorCode, "PLUGIN_LOAD_FAILED");
  assert.equal(error.pluginId, "com.example.plain");
});

test("a host crash during init is audited as plugin.load.error", async (t) => {
  let onExit = () => {};
  let initPosted = false;
  const child = {
    postMessage(message) {
      if (message?.t === "init") initPosted = true;
    },
    onMessage() {},
    onExit(handler) {
      onExit = handler;
    },
    onLog() {},
    kill() {},
  };
  const audits = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: async () => child,
    audit: (entry) => audits.push(entry),
  });
  t.after(async () => {
    await runtime.disposeAll();
  });
  const dir = writePlugin();

  const loading = runtime.loadFromPath(dir);
  await waitFor(() => initPosted);
  onExit(7);
  await assert.rejects(loading, { code: "PLUGIN_CRASHED" });
  assert.ok(audits.some((entry) => entry.api === "plugin.crash" && entry.exitCode === 7));
  const error = audits.find((entry) => entry.api === "plugin.load.error");
  assert.ok(error, "a crash during init must still record the failed load");
  assert.equal(error.errorCode, "PLUGIN_CRASHED");
});

test("explicit cancellation during init suppresses plugin.load.error", async (t) => {
  let onMessage = () => {};
  const state = { init: false };
  const child = {
    postMessage(message) {
      if (message?.t === "init") {
        state.init = true;
        return;
      }
      if (message?.t === "call") {
        queueMicrotask(() => onMessage({ t: "res", id: message.id, ok: true, value: null }));
      }
    },
    onMessage(handler) {
      onMessage = handler;
    },
    onExit() {},
    onLog() {},
    kill() {},
  };
  const audits = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: async () => child,
    audit: (entry) => audits.push(entry),
  });
  t.after(async () => {
    await runtime.disposeAll();
  });
  const dir = writePlugin();

  const loading = runtime.loadFromPath(dir);
  await waitFor(() => state.init);
  await runtime.unload("com.example.plain");
  await assert.rejects(loading, { code: "PLUGIN_UNLOADED" });
  assert.equal(audits.some((entry) => entry.api === "plugin.load.error"), false);
});
