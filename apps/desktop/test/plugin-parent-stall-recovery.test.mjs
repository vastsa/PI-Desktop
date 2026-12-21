import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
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
