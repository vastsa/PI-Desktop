// A plugin host gives up on a main process that stops answering its pings and
// exits with a dedicated status. When the main process was only stalled, it
// sees that status afterwards and must load the plugin again (issue #2868).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, "..");
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const {
  MAX_SERVICE_RESTARTS,
  PLUGIN_HOST_PARENT_UNRESPONSIVE_EXIT_CODE,
  SERVICE_RESTART_BASE_MS,
} = await import("../electron/main/plugin-crash-supervisor.ts");
const hostEntry = join(desktopRoot, "electron/main/plugin-host-process.mjs");
const hostSrc = readFileSync(hostEntry, "utf8");

const STALL = PLUGIN_HOST_PARENT_UNRESPONSIVE_EXIT_CODE;

/** A plugin with no resident service: before #2868 it never came back. */
function writePlainPlugin() {
  const dir = mkdtempSync(join(tmpdir(), "pi-parent-stall-plugin-"));
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "com.example.plain",
      name: "Plain Plugin",
      version: "0.0.1",
      main: "main.js",
      permissions: [],
      contributes: {},
    }),
    "utf8",
  );
  writeFileSync(join(dir, "main.js"), "module.exports = {};", "utf8");
  return dir;
}

/** In-memory stand-in for the host process; `spawns` counts every (re)load. */
function setup(t) {
  const audits = [];
  const crashes = [];
  const toasts = [];
  const spawned = [];
  const runtime = new PluginRuntime({
    hostEntry,
    spawnProcess: () => {
      let onMessage = () => {};
      let onExit = () => {};
      const child = {
        postMessage: (message) => {
          if (message.t === "init") {
            queueMicrotask(() => onMessage({ t: "res", id: message.id, ok: true, value: null }));
          }
        },
        onMessage: (handler) => { onMessage = handler; },
        onExit: (handler) => { onExit = handler; },
        onLog: () => {},
        kill: () => {},
        emitExit: (code) => onExit(code),
      };
      spawned.push(child);
      return child;
    },
    audit: (entry) => audits.push(entry),
    onPluginCrash: (info) => crashes.push(info),
    showToast: (message, level) => toasts.push({ message, level }),
  });
  t.after(() => {
    // disposeAll bounds its wait with real timers; hand them back first.
    t.mock.timers.reset();
    return runtime.disposeAll();
  });
  return { runtime, audits, crashes, toasts, spawned, current: () => spawned.at(-1) };
}

/** Wait on real I/O without touching the mocked setTimeout. */
async function until(predicate, label) {
  for (let i = 0; i < 2000; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("the host exits with the stall status only when pongs stop, not when the channel breaks", () => {
  assert.match(hostSrc, new RegExp(`PARENT_UNRESPONSIVE_EXIT_CODE = ${STALL};`));
  const heartbeat = hostSrc.slice(hostSrc.indexOf("const heartbeat = setInterval"));
  const missed = heartbeat.slice(0, heartbeat.indexOf("if (!trySend"));
  assert.match(missed, /missedPings > PING_MISSES/);
  assert.match(missed, /process\.exit\(PARENT_UNRESPONSIVE_EXIT_CODE\)/);
  // A send that fails means the parent is gone for good: nobody to recover.
  assert.match(heartbeat, /if \(!trySend\(\{[^}]*\}\)\) \{\s*clearInterval\(heartbeat\);\s*process\.exit\(0\);/);
});

test("a plugin whose host gave up on a stalled main process is loaded again", async (t) => {
  const dir = writePlainPlugin();
  const { runtime, audits, crashes, toasts, spawned, current } = setup(t);
  await runtime.loadFromPath(dir, []);
  t.mock.timers.enable({ apis: ["setTimeout"] });

  current().emitExit(STALL);

  assert.equal(runtime.getLoaded("com.example.plain"), undefined);
  const crash = audits.find((a) => a.api === "plugin.crash");
  assert.deepEqual(
    { exitCode: crash.exitCode, reason: crash.reason },
    { exitCode: STALL, reason: "parent-unresponsive" },
  );
  assert.equal(crashes[0].reason, "parent-unresponsive");
  // The user has nothing to fix: no "stopped unexpectedly" toast.
  assert.deepEqual(toasts, []);

  t.mock.timers.tick(SERVICE_RESTART_BASE_MS);
  await until(() => runtime.getLoaded("com.example.plain"), "reload");
  assert.equal(spawned.length, 2);
  await until(() => audits.some((a) => a.api === "plugin.service.restart" && a.ok), "audit");
  assert.deepEqual(toasts, []);
});

test("any other exit of a plugin without services still stays down with a toast", async (t) => {
  for (const code of [0, 1, 7]) {
    const dir = writePlainPlugin();
    const { runtime, audits, toasts, spawned, current } = setup(t);
    await runtime.loadFromPath(dir, []);

    current().emitExit(code);

    assert.equal(toasts.length, 1, `exit ${code} must toast`);
    assert.match(toasts[0].message, /Plugin stopped unexpectedly/);
    assert.equal(audits.find((a) => a.api === "plugin.crash").reason, undefined);
    assert.equal(audits.some((a) => a.api?.startsWith("plugin.service.restart")), false);
    assert.equal(spawned.length, 1);
  }
});

test("disabling a plugin while its stall recovery waits keeps it down", async (t) => {
  const dir = writePlainPlugin();
  const { runtime, spawned, current } = setup(t);
  await runtime.loadFromPath(dir, []);
  t.mock.timers.enable({ apis: ["setTimeout"] });

  current().emitExit(STALL);
  await runtime.unload("com.example.plain");
  t.mock.timers.tick(SERVICE_RESTART_BASE_MS * 60);
  for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve));

  assert.equal(spawned.length, 1);
  assert.equal(runtime.getLoaded("com.example.plain"), undefined);
});

test("quitting cancels a stall restart that is still waiting out its backoff", async (t) => {
  const dir = writePlainPlugin();
  const { runtime, spawned, current } = setup(t);
  await runtime.loadFromPath(dir, []);
  t.mock.timers.enable({ apis: ["setTimeout"] });

  current().emitExit(STALL);
  await runtime.disposeAll();
  t.mock.timers.tick(SERVICE_RESTART_BASE_MS * 60);
  for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve));

  assert.equal(spawned.length, 1);
  assert.equal(runtime.getLoaded("com.example.plain"), undefined);
  await assert.rejects(runtime.loadFromPath(dir, []), /shutting down/);
});

test("repeated stalls are bounded and the final give-up is shown", async (t) => {
  const dir = writePlainPlugin();
  const { runtime, audits, toasts, current } = setup(t);
  await runtime.loadFromPath(dir, []);
  t.mock.timers.enable({ apis: ["setTimeout"] });

  for (let attempt = 1; attempt <= MAX_SERVICE_RESTARTS; attempt += 1) {
    current().emitExit(STALL);
    const { delayMs } = audits.filter((a) => a.api === "plugin.service.restart.scheduled").at(-1);
    t.mock.timers.tick(delayMs);
    await until(() => runtime.getLoaded("com.example.plain"), `reload ${attempt}`);
  }
  assert.deepEqual(toasts, []);

  current().emitExit(STALL);

  assert.equal(audits.at(-1).errorCode, "LIMIT_EXCEEDED");
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].message, /Plugin stopped unexpectedly: Plain Plugin/);
});
