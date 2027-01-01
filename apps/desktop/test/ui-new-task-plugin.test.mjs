import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const hostProcessEntry = join(here, "../electron/main/plugin-host-process.mjs");
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { createMcpControlController } = await import("../electron/main/mcp-control.ts");
const { createUiControlInvoker } = await import("../electron/main/ui-control.ts");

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

function writePlugin(id, permissions, main) {
  const dir = mkdtempSync(join(tmpdir(), "pi-ui-new-task-plugin-"));
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({ schemaVersion: 1, id, name: id, version: "0.0.1", main: "main.js", permissions }),
    "utf8",
  );
  writeFileSync(join(dir, "main.js"), main, "utf8");
  return dir;
}

function createRuntime(t, desktopControl) {
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    desktopControl,
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  return runtime;
}

const PLUGIN_MAIN = `
  module.exports = {
    onPanelInvoke: async (_, input) => {
      if (input?.mode === "list") return pi.desktop.listOperations();
      try {
        return { ok: true, result: await pi.desktop.invoke(input) };
      } catch (error) {
        return { ok: false, code: error.code };
      }
    },
  };
`;

test("a desktop.control plugin can click ui/newTask repeatedly but cannot pass a payload", async (t) => {
  const deliveries = [];
  const ipcCalls = [];
  const controller = createMcpControlController({
    channels: { projectSet: "pi-desktop/project/set" },
    invoke: async (channel, args) => {
      ipcCalls.push({ channel, args });
      return { ok: true };
    },
    invokeUiNewTask: (input) =>
      createUiControlInvoker(async () => {
        deliveries.push(input);
        return deliveries.length !== 2;
      })(input),
  });
  const runtime = createRuntime(t, controller);
  const dir = writePlugin("demo.pet.newtask", ["desktop.control"], PLUGIN_MAIN);
  await runtime.loadFromPath(dir, ["desktop.control"]);

  const listed = await runtime.invokePanelBridge("demo.pet.newtask", "desktop.test", { mode: "list" });
  assert.equal(listed.some((operation) => operation.id === "ui/newTask"), true);

  const click = { senderId: 7, userGesture: true };
  const first = await runtime.invokePanelBridge(
    "demo.pet.newtask",
    "desktop.test",
    { operation: "ui/newTask", args: [] },
    click,
  );
  assert.deepEqual(first, { ok: true, result: { ok: true } });
  assert.equal(deliveries[0].source, "plugin");
  assert.equal(deliveries[0].userGesture, true, "the click gesture reaches the desktop controller");
  assert.deepEqual(deliveries[0].pluginContext, { pluginId: "demo.pet.newtask" });
  assert.deepEqual(deliveries[0].args, []);

  // Background work from the same plugin stays focus-neutral and is refused.
  const background = await runtime.invokePanelBridge("demo.pet.newtask", "desktop.test", {
    operation: "ui/newTask",
    args: [],
  });
  assert.deepEqual(background, { ok: false, code: "PERMISSION_DENIED" });
  assert.equal(deliveries.length, 1, "a call without a gesture never reaches the native command");

  // A second click after a delivery failure is not cached: the host refuses the
  // failed delivery and the next click reaches the native command again.
  const failed = await runtime.invokePanelBridge(
    "demo.pet.newtask",
    "desktop.test",
    { operation: "ui/newTask", args: [] },
    click,
  );
  assert.deepEqual(failed, { ok: false, code: "HOST_UNAVAILABLE" });

  const third = await runtime.invokePanelBridge(
    "demo.pet.newtask",
    "desktop.test",
    { operation: "ui/newTask" },
    click,
  );
  assert.deepEqual(third, { ok: true, result: { ok: true } });

  const payload = await runtime.invokePanelBridge(
    "demo.pet.newtask",
    "desktop.test",
    { operation: "ui/newTask", args: [{ title: "injected" }] },
    click,
  );
  assert.deepEqual(payload, { ok: false, code: "INVALID_PARAMS" });
  assert.equal(deliveries.length, 3);
  assert.deepEqual(ipcCalls, []);
});

test("ui/newTask refuses a plugin without desktop.control and refuses missing plugin identity", async (t) => {
  const deliveries = [];
  const deliver = async () => {
    deliveries.push(true);
    return true;
  };
  const invoker = createUiControlInvoker(deliver);
  await assert.rejects(
    () => invoker({ operation: "ui/newTask", args: [], source: "mcp" }),
    (error) => error.code === "PERMISSION_DENIED",
  );
  await assert.rejects(
    () => invoker({ operation: "ui/newTask", args: [], source: "plugin", pluginContext: { pluginId: "" } }),
    (error) => error.code === "PERMISSION_DENIED",
  );
  await assert.rejects(
    () => invoker({ operation: "ui/newTask", args: ["x"], source: "plugin", pluginContext: { pluginId: "demo" }, userGesture: true }),
    (error) => error.code === "INVALID_PARAMS",
  );
  await assert.rejects(
    () => invoker({ operation: "ui/newTask", args: [], source: "plugin", pluginContext: { pluginId: "demo" } }),
    (error) => error.code === "PERMISSION_DENIED",
  );
  await assert.rejects(
    () => invoker({ operation: "ui/newTask", args: [], source: "plugin", pluginContext: { pluginId: "demo" }, userGesture: false }),
    (error) => error.code === "PERMISSION_DENIED",
  );
  assert.deepEqual(deliveries, []);

  const controller = createMcpControlController({
    channels: { projectSet: "pi-desktop/project/set" },
    invoke: async () => ({ ok: true }),
    invokeUiNewTask: createUiControlInvoker(deliver),
  });
  const runtime = createRuntime(t, controller);
  const dir = writePlugin("demo.pet.denied.newtask", [], PLUGIN_MAIN);
  await runtime.loadFromPath(dir, []);
  const denied = await runtime.invokePanelBridge("demo.pet.denied.newtask", "desktop.test", {
    operation: "ui/newTask",
    args: [],
  });
  assert.deepEqual(denied, { ok: false, code: "PERMISSION_DENIED" });
  assert.deepEqual(deliveries, []);
});
