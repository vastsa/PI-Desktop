import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fork } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const hostProcessEntry = join(here, "../electron/main/plugin-host-process.mjs");

process.env.PI_DESKTOP_DATA_DIR = mkdtempSync(join(tmpdir(), "pi-session-open-activation-data-"));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { createMcpControlController, mcpControlRendererEvent } = await import("../electron/main/mcp-control.ts");
const { createDispatchChannel } = await import("../src/plugins/renderer-host/dispatch.ts");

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

function createRuntime(t, calls, onOperation) {
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    desktopControl: {
      operations: [
        {
          id: "session/list",
          channel: "sessionList",
          description: "List durable sessions",
          risk: "read",
        },
        {
          id: "session/open",
          channel: "sessionOpen",
          description: "Open a durable session in the desktop",
          risk: "write",
        },
      ],
      invoke: async (input) => {
        if (onOperation && input.operation !== "session/open") return onOperation(input);
        calls.push(input);
        return { session: { id: input.args?.[0], projectPath: "/tmp/p" } };
      },
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  return runtime;
}

function writePlugin(id, permissions, main, extras = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pi-session-open-activation-plugin-"));
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      id,
      name: id,
      version: "0.0.1",
      main: "main.js",
      permissions,
      ...extras.manifest,
    }),
    "utf8",
  );
  writeFileSync(join(dir, "main.js"), main, "utf8");
  if (extras.renderer) {
    mkdirSync(join(dir, "renderer"));
    writeFileSync(join(dir, "renderer/index.js"), extras.renderer, "utf8");
  }
  return dir;
}

test("a user click in a plugin panel carries the host gesture into session/open only", async (t) => {
  const calls = [];
  const runtime = createRuntime(t, calls);
  const dir = writePlugin(
    "demo.session.bar",
    ["desktop.control"],
    `
    module.exports = {
      onPanelInvoke: async (channel, payload) =>
        pi.desktop.invoke({ operation: "session/open", args: [payload.sessionId] }),
    };
    `,
  );
  await runtime.loadFromPath(dir, ["desktop.control"]);

  await runtime.invokePanelBridge(
    "demo.session.bar",
    "session.status",
    { sessionId: "s-click" },
    { senderId: 7, userGesture: true },
  );
  assert.equal(calls[0].operation, "session/open");
  assert.deepEqual(calls[0].args, ["s-click"]);
  assert.equal(calls[0].source, "plugin");
  assert.equal(calls[0].userGesture, true, "the click gesture reaches the desktop controller");

  await runtime.invokePanelBridge(
    "demo.session.bar",
    "session.status",
    { sessionId: "s-background" },
    { senderId: 7 },
  );
  assert.equal(calls[1].source, "plugin");
  assert.equal(
    Object.hasOwn(calls[1], "userGesture"),
    false,
    "a background panel refresh stays focus-neutral",
  );
});

test("a background panel call running during a gesture cannot borrow it for its own session/open", async (t) => {
  const calls = [];
  let readyResolve;
  const ready = new Promise((resolve) => {
    readyResolve = resolve;
  });
  let releaseHold;
  const hold = new Promise((resolve) => {
    releaseHold = resolve;
  });
  const runtime = createRuntime(t, calls, async (input) => {
    if (input.operation === "session/list") {
      readyResolve();
      await hold;
      return { sessions: [] };
    }
    throw new Error(`unexpected operation: ${input.operation}`);
  });
  const dir = writePlugin(
    "demo.session.race",
    ["desktop.control"],
    `
    module.exports = {
      onPanelInvoke: async (channel, payload) => {
        if (payload.mode === "click") {
          const open = pi.desktop.invoke({ operation: "session/open", args: ["s-click"] });
          await pi.desktop.invoke({ operation: "session/list", args: [] });
          return open;
        }
        return pi.desktop.invoke({ operation: "session/open", args: ["s-background"] });
      },
    };
    `,
  );
  await runtime.loadFromPath(dir, ["desktop.control"]);

  const click = runtime.invokePanelBridge(
    "demo.session.race",
    "session.status",
    { mode: "click" },
    { senderId: 9, userGesture: true },
  );
  await ready;
  await runtime.invokePanelBridge(
    "demo.session.race",
    "session.status",
    { mode: "background" },
    { senderId: 9 },
  );
  releaseHold();
  await click;

  const background = calls.find((call) => call.args?.[0] === "s-background");
  const clicked = calls.find((call) => call.args?.[0] === "s-click");
  assert.ok(background, "the background call reached the controller");
  assert.ok(clicked, "the click call reached the controller");
  assert.equal(Object.hasOwn(background, "userGesture"), false, "background work never activates");
  assert.equal(clicked.userGesture, true, "the click call keeps its own gesture");
});

for (const entry of ["panel", "renderer"]) {
  test(`${entry} gesture does not propagate to deferred work from the same callback`, { timeout: 15_000 }, async (t) => {
    const calls = [];
    const runtime = createRuntime(t, calls, () => ({ sessions: [] }));
    const id = `demo.session.deferred.${entry}`;
    const permissions = ["renderer.extension", "desktop.control"];
    const dir = writePlugin(id, permissions, `
      const fs = require("node:fs");
      const open = (id) => pi.desktop.invoke({ operation: "session/open", args: [id] });
      const handle = async () => {
        const direct = open("direct");
        await Promise.all([
          new Promise((resolve, reject) => setTimeout(() => open("timer").then(resolve, reject), 0)),
          new Promise((resolve, reject) => {
            const interval = setInterval(() => {
              clearInterval(interval);
              open("interval").then(resolve, reject);
            }, 0);
          }),
          new Promise((resolve, reject) => fs.stat(__filename, (error) => {
            if (error) reject(error);
            else open("io").then(resolve, reject);
          })),
          Promise.resolve().then(() => open("microtask")),
          pi.desktop.invoke({ operation: "session/list", args: [] }).then(() => open("after-host-call")),
          direct,
        ]);
        return true;
      };
      module.exports = { onPanelInvoke: handle, onRendererCall: handle };
    `, {
      manifest: {
        renderer: "renderer/index.js",
        rendererActions: ["plugin.call"],
        rendererCallMethods: ["open"],
      },
      renderer: "export function onLoad() {}\n",
    });
    await runtime.loadFromPath(dir, permissions);

    if (entry === "panel") {
      await runtime.invokePanelBridge(id, "session.status", {}, { senderId: 7, userGesture: true });
    } else {
      await runtime.callRenderer(id, "open", {}, true);
    }

    const bySession = new Map(calls.map((call) => [call.args[0], call]));
    assert.equal(calls.length, 6);
    assert.equal(bySession.get("direct").userGesture, true);
    for (const session of ["timer", "interval", "io", "microtask", "after-host-call"]) {
      assert.equal(Object.hasOwn(bySession.get(session), "userGesture"), false, session);
    }
  });
}

test("a fire-and-forget session/open from the click handler still carries the gesture", async (t) => {
  const calls = [];
  const runtime = createRuntime(t, calls);
  const dir = writePlugin(
    "demo.session.void",
    ["desktop.control"],
    `
    module.exports = {
      onPanelInvoke: async (channel, payload) => {
        void pi.desktop.invoke({ operation: "session/open", args: [payload.sessionId] });
        return { ok: true };
      },
    };
    `,
  );
  await runtime.loadFromPath(dir, ["desktop.control"]);
  await runtime.invokePanelBridge(
    "demo.session.void",
    "session.status",
    { sessionId: "s-void" },
    { senderId: 3, userGesture: true },
  );
  for (let attempt = 0; attempt < 50 && calls.length === 0; attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].userGesture, true);
});

test("renderer slot clicks carry the gesture through plugin.call but timers do not", async (t) => {
  const calls = [];
  const runtime = createRuntime(t, calls);
  const dir = writePlugin(
    "demo.session.slot",
    ["renderer.extension", "desktop.control"],
    `
    module.exports = {
      onRendererCall: async (method, args) =>
        pi.desktop.invoke({ operation: "session/open", args: [args.sessionId] }),
    };
    `,
    {
      manifest: {
        renderer: "renderer/index.js",
        rendererActions: ["plugin.call"],
        rendererCallMethods: ["open"],
      },
      renderer: "export function onLoad() {}\n",
    },
  );
  await runtime.loadFromPath(dir, ["renderer.extension", "desktop.control"]);

  await runtime.callRenderer("demo.session.slot", "open", { sessionId: "s-slot" }, true);
  assert.equal(calls[0].userGesture, true);

  await runtime.callRenderer("demo.session.slot", "open", { sessionId: "s-timer" });
  assert.equal(Object.hasOwn(calls[1], "userGesture"), false);
});

test("the renderer dispatch channel forwards whether the call began inside a user gesture", async () => {
  const seen = [];
  const channel = createDispatchChannel("demo.slot", ["plugin.call"], {
    pluginCall: (...args) => {
      seen.push(args);
      return Promise.resolve({ ok: true });
    },
    composer: {},
    userGesture: () => true,
  });
  await channel.dispatch("plugin.call", { method: "open", args: { sessionId: "s1" } });
  assert.deepEqual(seen, [["demo.slot", "open", { sessionId: "s1" }, true]]);
  channel.close();
});

test("the desktop controller reports the host gesture to completion callbacks", async () => {
  const completions = [];
  const controller = createMcpControlController({
    channels: { sessionOpen: "pi-desktop/session/open" },
    invoke: async (channel, args) => ({ session: { id: args[0], projectPath: "/tmp/p" } }),
    onOperationComplete: (operation, result, args, source, userGesture) => {
      completions.push({ operation: operation.id, source, userGesture });
    },
  });
  await controller.invoke({ operation: "session/open", args: ["s1"], source: "plugin", userGesture: true });
  await controller.invoke({ operation: "session/open", args: ["s1"], source: "plugin" });
  await controller.invoke({ operation: "session/open", args: ["s1"], source: "mcp" });
  assert.deepEqual(completions, [
    { operation: "session/open", source: "plugin", userGesture: true },
    { operation: "session/open", source: "plugin", userGesture: false },
    { operation: "session/open", source: "mcp", userGesture: false },
  ]);
});

test("a failed session/open never completes as a navigation, so nothing can activate", async () => {
  let completed = 0;
  const controller = createMcpControlController({
    channels: { sessionOpen: "pi-desktop/session/open" },
    invoke: async () => {
      throw Object.assign(new Error("Session not found"), { errorCode: "NOT_FOUND" });
    },
    onOperationComplete: () => {
      completed += 1;
    },
  });
  await assert.rejects(
    () =>
      controller.invoke({
        operation: "session/open",
        args: ["missing"],
        source: "plugin",
        userGesture: true,
      }),
    (error) => error.errorCode === "NOT_FOUND",
  );
  assert.equal(completed, 0);
});

test("only a successful plugin gesture session/open activates, and its event is delivered once after reveal", async () => {
  const { deliverControlRendererEvent, shouldActivateSessionOpen } = await import(
    "../electron/main/session-open-activation.ts"
  );
  const event = {
    reason: "plugin.session.open",
    selectSessionId: "s1",
    projectPath: "/tmp/p",
  };
  assert.equal(
    shouldActivateSessionOpen({
      operationId: "session/open",
      source: "plugin",
      userGesture: true,
      selectSessionId: event.selectSessionId,
    }),
    true,
  );
  for (const refused of [
    { operationId: "session/open", source: "mcp", userGesture: true, selectSessionId: "s1" },
    { operationId: "session/open", source: "plugin", userGesture: false, selectSessionId: "s1" },
    { operationId: "session/create", source: "plugin", userGesture: true, selectSessionId: "s1" },
    { operationId: "agent/prompt", source: "plugin", userGesture: true, selectSessionId: "s1" },
    { operationId: "session/open", source: "plugin", userGesture: true, selectSessionId: "" },
    { operationId: "session/open", source: "plugin", userGesture: true },
  ]) {
    assert.equal(shouldActivateSessionOpen(refused), false, JSON.stringify(refused));
  }

  const order = [];
  let sends = 0;
  const delivered = await deliverControlRendererEvent({
    event,
    operationId: "session/open",
    source: "plugin",
    userGesture: true,
    revealMainWindow: async () => {
      order.push("reveal-start");
      await Promise.resolve();
      order.push("reveal-done");
      return true;
    },
    send: (sent) => {
      sends += 1;
      order.push(`send:${sent.selectSessionId}`);
    },
  });
  assert.equal(delivered.activated, true);
  assert.deepEqual(order, ["reveal-start", "reveal-done", "send:s1"]);
  assert.equal(sends, 1, "one event selects the target session exactly once");

  for (const neutral of [
    { operationId: "session/open", source: "mcp", userGesture: true },
    { operationId: "session/open", source: "plugin", userGesture: false },
    { operationId: "session/create", source: "plugin", userGesture: true },
  ]) {
    let reveals = 0;
    const deliveredEvents = [];
    const result = await deliverControlRendererEvent({
      event,
      ...neutral,
      revealMainWindow: async () => {
        reveals += 1;
        return true;
      },
      send: (sent) => deliveredEvents.push(sent),
    });
    assert.equal(result.activated, false, JSON.stringify(neutral));
    assert.equal(reveals, 0, "neutral operations never focus the main window");
    assert.deepEqual(deliveredEvents, [event]);
  }

  // A reveal failure must not duplicate or drop the navigation event.
  let failedSends = 0;
  const failed = await deliverControlRendererEvent({
    event,
    operationId: "session/open",
    source: "plugin",
    userGesture: true,
    revealMainWindow: async () => {
      throw new Error("window unavailable");
    },
    send: () => {
      failedSends += 1;
    },
  });
  assert.equal(failed.activated, false);
  assert.equal(failedSends, 1);

  // No event at all (for example an invalid session response) touches nothing.
  let noEventReveals = 0;
  let noEventSends = 0;
  await deliverControlRendererEvent({
    event: mcpControlRendererEvent(
      {
        id: "session/open",
        channel: "pi-desktop/session/open",
        description: "open",
        risk: "write",
        argumentShape: ["sessionId"],
      },
      {},
      ["missing"],
      "plugin",
    ),
    operationId: "session/open",
    source: "plugin",
    userGesture: true,
    revealMainWindow: async () => {
      noEventReveals += 1;
      return true;
    },
    send: () => {
      noEventSends += 1;
    },
  });
  assert.equal(noEventReveals, 0);
  assert.equal(noEventSends, 0);
});

test("panel preload and main bridge only forward trusted gestures", async () => {
  const { createPluginUserGestureState, isPluginUserGestureEvent } = await import(
    "../electron/shared/plugin-user-gesture.ts"
  );
  assert.equal(isPluginUserGestureEvent({ isTrusted: true, type: "click" }), true);
  assert.equal(isPluginUserGestureEvent({ isTrusted: false, type: "click" }), false);
  assert.equal(isPluginUserGestureEvent({ isTrusted: true, type: "mousemove" }), false);
  assert.equal(isPluginUserGestureEvent(undefined), false);
  const resets = [];
  const state = createPluginUserGestureState((reset) => resets.push(reset));
  assert.equal(state.active(), false);
  state.observe({ isTrusted: true, type: "mousemove" });
  assert.equal(state.active(), false);
  state.observe({ isTrusted: true, type: "click" });
  assert.equal(state.active(), true);
  resets.shift()();
  assert.equal(state.active(), false);
  state.observe({ isTrusted: false, type: "click" });
  assert.equal(state.active(), false);

  const preload = readFileSync(new URL("../electron/preload/plugin-panel.ts", import.meta.url), "utf8");
  assert.match(preload, /createPluginUserGestureState/);
  assert.match(preload, /capture:\s*true/);
  assert.match(preload, /isGestureActive\(\)/);

  const panelHost = readFileSync(
    new URL("../electron/main/plugin-panel-host.ts", import.meta.url),
    "utf8",
  );
  const invokeHandler = panelHost.slice(
    panelHost.indexOf('"pi-plugin-panel-invoke"'),
    panelHost.indexOf('ipcMain.on("pi-plugin-panel-drop"'),
  );
  assert.match(invokeHandler, /userGesture/);
  assert.match(invokeHandler, /senderId: event\.sender\.id/);

  const rendererIpc = readFileSync(new URL("../electron/main/ipc/plugin-ipc.ts", import.meta.url), "utf8");
  assert.match(rendererIpc, /plugins\.callRenderer\(pluginId, method, args, userGesture === true\)/);
});

test("main wiring reveals the window before the one session-open event is sent", () => {
  const startup = readFileSync(
    new URL("../electron/main/bootstrap/startup.ts", import.meta.url),
    "utf8",
  );
  assert.match(
    startup,
    /onOperationComplete: async \(operation, result, args, source, userGesture\) => \{[\s\S]*?deliverControlRendererEvent\(\{[\s\S]*?operationId: operation\.id,[\s\S]*?source,[\s\S]*?userGesture,[\s\S]*?revealMainWindow: deps\.revealMainWindow,[\s\S]*?send: \(rendererEvent\) => sendToRenderer\(IPC\.event\.sessionsChanged, rendererEvent\)/,
  );

  const lifecycle = readFileSync(
    new URL("../electron/main/bootstrap/app-lifecycle.ts", import.meta.url),
    "utf8",
  );
  const reveal = lifecycle.slice(
    lifecycle.indexOf("async function revealMainWindowForUserAction"),
    lifecycle.indexOf("function createWindowForLifecycle"),
  );
  assert.ok(reveal.length > 0, "the lifecycle exposes revealMainWindowForUserAction");
  assert.match(reveal, /await ensureWindow\(\)/);
  assert.match(reveal, /await waitForMenuRenderer\(window\)/);
  assert.match(reveal, /if \(window\.isMinimized\(\)\) window\.restore\(\)/);
  assert.match(reveal, /window\.show\(\)/);
  assert.match(reveal, /window\.focus\(\)/);

  const index = readFileSync(new URL("../electron/main/index.ts", import.meta.url), "utf8");
  assert.match(index, /revealMainWindowForUserAction,/);
  assert.match(
    index,
    /ensureWindow,\s*\n\s*revealMainWindow: revealMainWindowForUserAction,\s*\n\s*bootHostStatus,/,
  );
});

test("the host advertises the session-open window activation capability", async (t) => {
  const runtime = createRuntime(t, []);
  const dir = writePlugin(
    "demo.session.caps",
    [],
    `
    module.exports = {
      onPanelInvoke: async () => pi.app.getCapabilities(),
    };
    `,
  );
  await runtime.loadFromPath(dir, []);
  const capabilities = await runtime.invokePanelBridge("demo.session.caps", "caps");
  assert.equal(capabilities.sessionOpenActivatesWindow, true);
});
