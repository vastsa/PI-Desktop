import assert from "node:assert/strict";
import test from "node:test";
import { fork } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, "..");
const hostProcessEntry = join(desktopRoot, "electron/main/plugin-host-process.mjs");

register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { createPluginSessionContext } = await import(
  "../electron/main/services/plugin-session-context.ts"
);

function forkPluginProcess({ entry }) {
  const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  return {
    postMessage: (message) => child.connected && child.send(message),
    onMessage: (handler) => child.on("message", handler),
    onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
    kill: () => child.kill(),
  };
}

/** A plugin that contributes views, so `ui.revealView` has something to name. */
function writeViewPlugin({ id, permissions, views, main, fs, manifestExtra }) {
  const dir = mkdtempSync(join(tmpdir(), "pi-session-follow-"));
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      id,
      name: id,
      version: "0.0.1",
      main: "main.js",
      permissions,
      fs,
      contributes: { views },
      ...(manifestExtra ?? {}),
    }),
    "utf8",
  );
  writeFileSync(join(dir, "main.js"), main, "utf8");
  for (const view of views) {
    const entry = join(dir, view.entry);
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, "<!doctype html><html><body></body></html>", "utf8");
  }
  return dir;
}

async function runCommand(runtime, id) {
  const command = runtime.getCommands().find((entry) => entry.id === id);
  assert.ok(command, `command not registered: ${id}`);
  await command.run();
}

const CHANGES_VIEW = { id: "changes", title: "Changes", entry: "views/changes.html" };

test("session artifacts are selected by the host, permission-gated and safe across A-B-A changes", async (context) => {
  const selection = createPluginSessionContext({ getActiveTurn: () => null, announce() {} });
  const select = sessionId => selection.setActiveSession({ sessionId, projectPath: "/same" });
  select("one");
  let active = true;
  const calls = [];
  const versionId = "43b3d211-8ea3-4bd2-9a2c-66dec5b41948";
  const input = { expectedSessionId: "one", versionId };
  const pending = Promise.withResolvers();
  const host = { call: async (method, params) => {
    calls.push([method, params]);
    if (method === "sessionArtifacts.name") return { name: "report.csv" };
    if (method === "sessionArtifacts.preview") return pending.promise;
    return { items: [], turnCount: 3, nextBeforeRevision: null };
  } };
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry, spawnProcess: forkPluginProcess,
    getActiveSession: selection.snapshot, isPluginActiveInProject: () => active,
    artifacts: {
      getHost: () => host, getSelectionRevision: selection.getSelectionRevision,
      chooseCopy: async name => { assert.equal(name, "report.csv"); select("two"); return "/tmp/copy"; },
      reveal: () => assert.fail("no file should open"),
    },
  });
  context.after(async () => { for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id); });
  const load = async (id, permissions, main = "module.exports = {}") => {
    const dir = writeViewPlugin({ id, permissions, views: [CHANGES_VIEW], main });
    await runtime.loadFromPath(dir, permissions);
    return (method, args) => runtime.invokePanelBridge(id, `session.artifacts.${method}`, args);
  };
  const basic = await load("demo.basic", ["ui.view"]);
  const read = await load("demo.read", ["ui.view", "session.artifacts.read"]);
  const full = await load("demo.full", ["ui.view", "session.artifacts.read", "session.artifacts.preview"], `
    module.exports = { async onLoad() {
      await pi.commands.register({ id: "history", title: "History", run: async () => {
        const result = await pi.session.artifacts.list({ expectedSessionId: "one", recentTurns: 2 });
        await pi.ui.showToast(String(result.turnCount));
      }});
    }};
  `);
  assert.equal(runtime.canReadArtifacts("demo.basic"), false);
  await assert.rejects(basic("list", { expectedSessionId: "one" }), { code: "PERMISSION_DENIED" });
  await assert.rejects(read("preview", input), { code: "PERMISSION_DENIED" });
  await assert.rejects(read("saveAs", input), { code: "PERMISSION_DENIED" });
  await assert.rejects(full("list", { expectedSessionId: "two" }), { code: "STALE_SESSION" });
  for (const extra of [{ sessionId: "two" }, { limit: 201 }, { recentTurns: 0 }, { beforeRevision: 1.5 }]) {
    await assert.rejects(full("list", { expectedSessionId: "one", ...extra }), { code: "INVALID_PARAMS" });
  }
  await assert.rejects(full("saveAs", { ...input, destination: "/tmp/attack" }), { code: "INVALID_PARAMS" });
  active = false;
  await assert.rejects(full("preview", input), { code: "PERMISSION_DENIED" });
  active = true;
  assert.deepEqual(calls, []);
  await runCommand(runtime, "history");
  assert.deepEqual(runtime.drainToasts(), ["3"]);
  assert.deepEqual(calls[0], ["sessionArtifacts.list", { sessionId: "one", recentTurns: 2 }]);
  const late = full("preview", input);
  assert.equal(calls.at(-1)[0], "sessionArtifacts.preview");
  select("two"); select("one");
  pending.resolve({ base64: "cHJpdmF0ZQ==" });
  await assert.rejects(late, { code: "STALE_SESSION" });
  await assert.rejects(full("saveAs", input), { code: "STALE_SESSION" });
  assert.equal(calls.at(-1)[0], "sessionArtifacts.name");
});

test("artifact notifications disclose only the selected session and revision", async () => {
  const { artifactAnnouncements } = await import("../electron/main/services/plugin-session-artifacts.ts");
  const events = [];
  const send = artifactAnnouncements(() => ({ sessionId: "current" }), (...args) => events.push(args));
  send({ sessionId: "other", revision: 3 });
  send({ sessionId: "current", revision: 1.5 });
  send({ sessionId: "current", revision: 4, path: "/private" });
  assert.deepEqual(events, [["session:artifactsChanged", { sessionId: "current", revision: 4 }]]);
});

test("a plugin can discover only the selected directory with a workspace read grant", async (context) => {
  const directory = { sessionId: "selected", projectPath: null, path: "/scratch/selected" };
  let active = true;
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry, spawnProcess: forkPluginProcess,
    isPluginActiveInProject: () => active,
    getActiveDirectory: async () => directory,
  });
  context.after(async () => {
    for (const plugin of runtime.listLoaded()) await runtime.unload(plugin.manifest.id);
  });
  for (const granted of [true, false]) {
    const id = `demo.directory-${granted}`;
    const permissions = granted ? ["ui.view", "fs.read"] : ["ui.view"];
    const dir = writeViewPlugin({ id, permissions, views: [CHANGES_VIEW],
      fs: granted ? { read: { root: "workspace", scope: ["**"] } } : undefined,
      main: `module.exports = { async onPanelInvoke() {
        try { return await pi.session.getActiveDirectory({ sessionId: 'other' }); }
        catch (error) { return error.code; }
      } };`,
    });
    await runtime.loadFromPath(dir, permissions);
    assert.deepEqual(await runtime.invokePanelBridge(id, "inspect"), granted ? directory : "PERMISSION_DENIED");
  }
  active = false;
  assert.equal(await runtime.invokePanelBridge("demo.directory-true", "inspect"), "PERMISSION_DENIED");
});

test("session snapshot reports the selection and the running turn", () => {
  const announced = [];
  const liveTurns = new Map();
  const context = createPluginSessionContext({
    getActiveTurn: (sessionId) => liveTurns.get(sessionId) ?? null,
    announce: (event, payload) => announced.push([event, payload]),
    now: () => 1_000,
  });

  assert.equal(context.snapshot(), null);

  context.setActiveSession({ sessionId: "s1", projectPath: "/work/pi" });
  assert.deepEqual(context.snapshot(), {
    sessionId: "s1",
    projectPath: "/work/pi",
    activeTurn: null,
  });

  // A turn opening in another session is not the selected session's business.
  liveTurns.set("s2", "turn-2");
  context.noteTurnStarted("s2", "turn-2");
  liveTurns.set("s1", "turn-1");
  context.noteTurnStarted("s1", "turn-1");

  assert.deepEqual(context.snapshot(), {
    sessionId: "s1",
    projectPath: "/work/pi",
    activeTurn: { turnId: "turn-1", startedAt: 1_000 },
  });
  // Selection, then the selected session's turn start.
  assert.equal(announced.length, 2);
  assert.equal(announced[0][0], "session:activated");
  assert.equal(announced[1][1].activeTurn.turnId, "turn-1");
});

test("session snapshot goes idle on turn end and drops a turn the host forgot", () => {
  const announced = [];
  const liveTurns = new Map();
  const context = createPluginSessionContext({
    getActiveTurn: (sessionId) => liveTurns.get(sessionId) ?? null,
    announce: (event, payload) => announced.push([event, payload]),
  });
  context.setActiveSession({ sessionId: "s1", projectPath: null });
  liveTurns.set("s1", "turn-1");
  context.noteTurnStarted("s1", "turn-1");
  assert.equal(context.snapshot().activeTurn.turnId, "turn-1");

  // A recorded start is only reported while the host still owns that turn: a
  // turn that ended without a notice must not pin a stale "running" state.
  liveTurns.delete("s1");
  assert.equal(context.snapshot().activeTurn, null);

  liveTurns.set("s1", "turn-1");
  context.noteTurnEnded("s1", "turn-1");
  liveTurns.delete("s1");
  assert.equal(context.snapshot().activeTurn, null);
  assert.equal(announced.at(-1)[0], "session:activated");
  assert.equal(announced.at(-1)[1].activeTurn, null);
});

test("an unchanged snapshot is announced once", () => {
  const announced = [];
  const context = createPluginSessionContext({
    getActiveTurn: () => null,
    announce: (event, payload) => announced.push([event, payload]),
  });
  context.setActiveSession({ sessionId: "s1", projectPath: "/work/pi" });
  context.setActiveSession({ sessionId: "s1", projectPath: "/work/pi" });
  context.setActiveSession({ sessionId: "s1", projectPath: "/work/pi" });
  assert.equal(announced.length, 1);

  // A blank path is "no project", which is a real change, not a repeat.
  context.setActiveSession({ sessionId: "s1", projectPath: "  " });
  assert.equal(announced.length, 2);
  assert.equal(announced[1][1].projectPath, null);
  context.setActiveSession(null);
  assert.equal(announced.length, 3);
  assert.equal(announced[2][1], null);
});

test("plugin session follow reads the snapshot and refuses a stale reveal", async (t) => {
  const revealed = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    getActiveSession: () => ({
      sessionId: "s1",
      projectPath: "/work/pi",
      activeTurn: { turnId: "turn-1", startedAt: 1_000 },
    }),
    isPluginActiveInProject: () => true,
    revealView: async (request) => revealed.push(request),
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });

  const dir = writeViewPlugin({
    id: "demo.follow",
    permissions: ["ui.view"],
    views: [CHANGES_VIEW],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "exercise",
            title: "Exercise",
            run: async () => {
              const active = await pi.session.getActive();
              await pi.ui.showToast("active:" + active.sessionId + ":" + active.activeTurn.turnId);
              // No view id: the plugin contributes exactly one view.
              await pi.ui.revealView({ location: "src/App.tsx" });
              try { await pi.ui.revealView({ viewId: "changes", sessionId: "s0" }); }
              catch (error) { await pi.ui.showToast("stale:" + error.code); }
              try { await pi.ui.revealView({ viewId: "missing" }); }
              catch (error) { await pi.ui.showToast("view:" + error.code); }
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["ui.view"]);
  await runCommand(runtime, "exercise");

  assert.deepEqual(runtime.drainToasts(), [
    "active:s1:turn-1",
    "stale:INVALID_ARGUMENT",
    "view:NOT_FOUND",
  ]);
  assert.deepEqual(revealed, [
    {
      pluginId: "demo.follow",
      viewId: "changes",
      placement: "workPanel",
      sessionId: "s1",
      location: "src/App.tsx",
    },
  ]);
});

test("revealView opens the plugin's own sidebar page from a panel user gesture without an active session", async (t) => {
  const revealed = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    getActiveSession: () => null,
    isPluginActiveInProject: () => true,
    revealView: async (request) => revealed.push(request),
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writeViewPlugin({
    id: "demo.sidebar-reveal",
    permissions: ["ui.view"],
    views: [
      { id: "board", title: "Board", entry: "views/board.html", placement: "sidebar" },
    ],
    main: "module.exports = { async onLoad() {} };",
  });
  await runtime.loadFromPath(dir, ["ui.view"]);
  const click = (payload, context = { userGesture: true }) =>
    runtime.invokePanelBridge("demo.sidebar-reveal", "ui.revealView", payload, context);

  // No view id: the only declared view is the sidebar page.
  await click({});
  await click({ viewId: "board", location: "a.md" });
  await assert.rejects(click({ viewId: "board", location: "x".repeat(8193) }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(click({ viewId: "board", sessionId: "s0" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(click({ viewId: "missing" }), { code: "NOT_FOUND" });
  assert.deepEqual(revealed, [
    { pluginId: "demo.sidebar-reveal", viewId: "board", placement: "sidebar", sessionId: null, location: null, userGesture: true },
    { pluginId: "demo.sidebar-reveal", viewId: "board", placement: "sidebar", sessionId: null, location: "a.md", userGesture: true },
  ]);
});

test("background and gesture-free calls open a sidebar view without gesture activation", async (t) => {
  const revealed = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    getActiveSession: () => ({ sessionId: "s1", projectPath: null, activeTurn: null }),
    isPluginActiveInProject: () => true,
    revealView: async (request) => revealed.push(request),
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writeViewPlugin({
    id: "demo.sidebar-gesture",
    permissions: ["ui.view"],
    views: [
      { id: "board", title: "Board", entry: "views/board.html", placement: "sidebar" },
      CHANGES_VIEW,
    ],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "exercise",
            title: "Exercise",
            run: async () => {
              await pi.ui.revealView({ location: "a.md" });
              await pi.ui.revealView({ viewId: "board", location: "docs/readme.md" });
              await pi.ui.showToast("background:ok");
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["ui.view"]);
  await runCommand(runtime, "exercise");
  assert.deepEqual(runtime.drainToasts(), ["background:ok"]);
  assert.deepEqual(revealed, [
    { pluginId: "demo.sidebar-gesture", viewId: "changes", placement: "workPanel", sessionId: "s1", location: "a.md" },
    { pluginId: "demo.sidebar-gesture", viewId: "board", placement: "sidebar", sessionId: null, location: "docs/readme.md" },
  ]);

  // A panel script calling the bridge outside a real input gesture also opens the page, without gesture activation.
  await runtime.invokePanelBridge("demo.sidebar-gesture", "ui.revealView", { viewId: "board" });
  assert.equal(revealed.length, 3);
  assert.equal(revealed.at(-1).userGesture, undefined);
  await runtime.invokePanelBridge(
    "demo.sidebar-gesture",
    "ui.revealView",
    { viewId: "board" },
    { userGesture: true },
  );
  assert.deepEqual(revealed.at(-1), {
    pluginId: "demo.sidebar-gesture", viewId: "board", placement: "sidebar", sessionId: null, location: null, userGesture: true,
  });
});

test("a raw host call cannot forge gesture provenance with extra arguments", async (t) => {
  const revealed = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    getActiveSession: () => ({ sessionId: "s1", projectPath: null, activeTurn: null }),
    isPluginActiveInProject: () => true,
    revealView: async (request) => revealed.push(request),
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writeViewPlugin({
    id: "demo.forged-gesture",
    permissions: ["ui.view"],
    views: [
      { id: "board", title: "Board", entry: "views/board.html", placement: "sidebar" },
      CHANGES_VIEW,
    ],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "forge",
            title: "Forge",
            run: async () => {
              const reply = await new Promise((resolve) => {
                process.on("message", (message) => {
                  if (message && message.t === "res" && message.id === "forged") resolve(message);
                });
                process.send({
                  t: "call",
                  id: "forged",
                  api: "ui.revealView",
                  args: [{ viewId: "board", location: "raw.md" }, { userGesture: true }],
                });
              });
              await pi.ui.showToast(reply.ok ? "allowed" : reply.error.code);
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["ui.view"]);
  await runCommand(runtime, "forge");
  assert.deepEqual(runtime.drainToasts(), ["allowed"]);
  assert.deepEqual(revealed, [
    { pluginId: "demo.forged-gesture", viewId: "board", placement: "sidebar", sessionId: null, location: "raw.md" },
  ]);
});

test("panel invoke and renderer.call relays pass only synchronous handler gestures to ui.revealView", async (t) => {
  const revealed = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    getActiveSession: () => ({ sessionId: "s1", projectPath: null, activeTurn: null }),
    isPluginActiveInProject: () => true,
    revealView: async (request) => revealed.push(request),
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const id = "demo.relay-gesture";
  const dir = writeViewPlugin({
    id,
    permissions: ["ui.view", "renderer.extension"],
    views: [
      { id: "board", title: "Board", entry: "views/board.html", placement: "sidebar" },
    ],
    manifestExtra: {
      renderer: "renderer/index.js",
      rendererActions: ["plugin.call"],
      rendererCallMethods: ["open-board"],
    },
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "bg-open",
            title: "Background open",
            run: async () => { await pi.ui.revealView({ viewId: "board", location: "from-command" }); }
          });
        },
        async onPanelInvoke(channel, payload) {
          if (channel === "open-board") {
            await pi.ui.revealView({ viewId: "board", location: payload.location });
            if (payload.defer) {
              setTimeout(() => { void pi.ui.revealView({ viewId: "board", location: "timer-location" }); }, 25);
            }
            return { ok: true };
          }
          return { ok: false };
        },
        async onRendererCall(method) {
          if (method === "open-board") {
            await pi.ui.revealView({ viewId: "board", location: "slot-location" });
            return { ok: true };
          }
          return { ok: false };
        }
      };
    `,
  });
  mkdirSync(join(dir, "renderer"), { recursive: true });
  writeFileSync(join(dir, "renderer/index.js"), "export function onLoad() {}\n", "utf8");
  await runtime.loadFromPath(dir, ["ui.view", "renderer.extension"]);

  await runCommand(runtime, "bg-open");
  assert.deepEqual(revealed.at(-1), {
    pluginId: id, viewId: "board", placement: "sidebar", sessionId: null, location: "from-command",
  });

  await runtime.invokePanelBridge(id, "open-board", { location: "relay-click", defer: true }, { userGesture: true });
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.deepEqual(revealed.find((entry) => entry.location === "relay-click"), {
    pluginId: id, viewId: "board", placement: "sidebar", sessionId: null, location: "relay-click", userGesture: true,
  });
  // A timer scheduled by the click handler may navigate, but never inherits the gesture.
  assert.deepEqual(revealed.find((entry) => entry.location === "timer-location"), {
    pluginId: id, viewId: "board", placement: "sidebar", sessionId: null, location: "timer-location",
  });

  await runtime.invokePanelBridge(id, "open-board", { location: "relay-background" }, {});
  assert.deepEqual(revealed.at(-1), {
    pluginId: id, viewId: "board", placement: "sidebar", sessionId: null, location: "relay-background",
  });

  await runtime.callRenderer(id, "open-board", {}, true);
  assert.deepEqual(revealed.at(-1), {
    pluginId: id, viewId: "board", placement: "sidebar", sessionId: null, location: "slot-location", userGesture: true,
  });
  await runtime.callRenderer(id, "open-board", {}, false);
  assert.deepEqual(revealed.at(-1), {
    pluginId: id, viewId: "board", placement: "sidebar", sessionId: null, location: "slot-location",
  });
});

test("ui.revealView uses userGestureContext and a clean single-argument host method", async () => {
  const { readFileSync } = await import("node:fs");
  const runtimeSource = readFileSync(join(desktopRoot, "electron/main/plugin-runtime.ts"), "utf8");
  const bridgeStart = runtimeSource.indexOf("async invokePanelBridge(");
  const bridgeEnd = runtimeSource.indexOf("private beginUserGesture(", bridgeStart);
  const bridgeBody = runtimeSource.slice(bridgeStart, bridgeEnd);
  assert.match(bridgeBody, /this\.userGestureContext\.run\(userGesture,[\s\S]*?invokePanelWithoutToolContext\(/);

  const panelSwitchStart = runtimeSource.indexOf("private async invokePanelWithoutToolContext(");
  const panelReveal = runtimeSource.slice(
    runtimeSource.indexOf('case "ui.revealView":', panelSwitchStart),
  );
  assert.match(panelReveal, /^case "ui\.revealView":\s*await api\.ui\.revealView\(payload as PluginRevealViewInput\);\s*return \{ ok: true \};/);

  const hostCallStart = runtimeSource.indexOf("private async dispatchHostCall(");
  const hostCallEnd = runtimeSource.indexOf("private handleChildExit(", hostCallStart);
  assert.equal(runtimeSource.slice(hostCallStart, hostCallEnd).includes('case "ui.revealView":'), false);

  assert.match(runtimeSource, /revealView: async \(input\?: PluginRevealViewInput\) =>\s*this\.revealPluginView\(loaded, input\)/);
  const contextType = runtimeSource.slice(
    runtimeSource.indexOf("export type PluginPanelBridgeContext = {"),
    runtimeSource.indexOf("export type PluginPanelBridgeContext = {") + 600,
  );
  assert.equal(contextType.includes("Main observed fresh real input"), false);

  const childSource = readFileSync(hostProcessEntry, "utf8");
  assert.match(childSource, /api === "desktop\.invoke" \|\| api === "ui\.revealView"/);
});

test("revealView keeps work panel naming while accepting an explicit sidebar view id", async (t) => {
  const revealed = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    getActiveSession: () => ({ sessionId: "s1", projectPath: null, activeTurn: null }),
    isPluginActiveInProject: () => true,
    revealView: async (request) => revealed.push(request),
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writeViewPlugin({
    id: "demo.sidebar-and-panel",
    permissions: ["ui.view"],
    views: [
      { id: "board", title: "Board", entry: "views/board.html", placement: "sidebar" },
      CHANGES_VIEW,
    ],
    main: "module.exports = { async onLoad() {} };",
  });
  await runtime.loadFromPath(dir, ["ui.view"]);
  const reveal = (payload) =>
    runtime.invokePanelBridge("demo.sidebar-and-panel", "ui.revealView", payload, { userGesture: true });

  // Omitting viewId still names the one docked view beside the page.
  await reveal({ location: "a.md" });
  await reveal({ viewId: "board" });
  await reveal({ viewId: "board", sessionId: "s1" });
  await assert.rejects(reveal({ viewId: "board", sessionId: "s0" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(reveal({ viewId: "missing" }), { code: "NOT_FOUND" });
  assert.deepEqual(revealed, [
    { pluginId: "demo.sidebar-and-panel", viewId: "changes", placement: "workPanel", sessionId: "s1", location: "a.md", userGesture: true },
    { pluginId: "demo.sidebar-and-panel", viewId: "board", placement: "sidebar", sessionId: null, location: null, userGesture: true },
    { pluginId: "demo.sidebar-and-panel", viewId: "board", placement: "sidebar", sessionId: null, location: null, userGesture: true },
  ]);
});

test("revealView needs a view id when the plugin declares several sidebar pages", async (t) => {
  const revealed = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    getActiveSession: () => null,
    isPluginActiveInProject: () => true,
    revealView: async (request) => revealed.push(request),
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writeViewPlugin({
    id: "demo.two-pages",
    permissions: ["ui.view"],
    views: [
      { id: "board", title: "Board", entry: "views/board.html", placement: "sidebar" },
      { id: "notes", title: "Notes", entry: "views/notes.html", placement: "sidebar" },
    ],
    main: "module.exports = { async onLoad() {} };",
  });
  await runtime.loadFromPath(dir, ["ui.view"]);
  const reveal = (payload) =>
    runtime.invokePanelBridge("demo.two-pages", "ui.revealView", payload, { userGesture: true });
  await assert.rejects(reveal({}), { code: "INVALID_ARGUMENT" });
  await reveal({ viewId: "notes" });
  assert.deepEqual(revealed, [
    { pluginId: "demo.two-pages", viewId: "notes", placement: "sidebar", sessionId: null, location: null, userGesture: true },
  ]);
});

test("revealing a sidebar page still needs ui.view and the plugin's activation scope", async (t) => {
  const revealed = [];
  let active = true;
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    getActiveSession: () => null,
    isPluginActiveInProject: () => active,
    revealView: async (request) => revealed.push(request),
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const views = [
    { id: "board", title: "Board", entry: "views/board.html", placement: "sidebar" },
  ];
  const main = "module.exports = { async onLoad() {} };";
  const noGrant = writeViewPlugin({ id: "demo.sidebar-no-grant", permissions: [], views, main });
  await runtime.loadFromPath(noGrant, []);
  await assert.rejects(
    runtime.invokePanelBridge("demo.sidebar-no-grant", "ui.revealView", { viewId: "board" }, { userGesture: true }),
    { code: "PERMISSION_DENIED" },
  );
  await runtime.unload("demo.sidebar-no-grant");

  active = false;
  const scoped = writeViewPlugin({ id: "demo.sidebar-scoped", permissions: ["ui.view"], views, main });
  await runtime.loadFromPath(scoped, ["ui.view"]);
  await assert.rejects(
    runtime.invokePanelBridge("demo.sidebar-scoped", "ui.revealView", { viewId: "board" }, { userGesture: true }),
    { code: "PERMISSION_DENIED" },
  );
  active = true;
  await runtime.invokePanelBridge("demo.sidebar-scoped", "ui.revealView", { viewId: "board" }, { userGesture: true });
  assert.deepEqual(revealed, [
    { pluginId: "demo.sidebar-scoped", viewId: "board", placement: "sidebar", sessionId: null, location: null, userGesture: true },
  ]);
});
test("revealing a work-panel view requires the view permission", async (t) => {
  const revealed = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    getActiveSession: () => ({ sessionId: "s1", projectPath: null, activeTurn: null }),
    isPluginActiveInProject: () => true,
    revealView: async (request) => revealed.push(request),
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writeViewPlugin({
    id: "demo.no-view-grant",
    permissions: [],
    views: [CHANGES_VIEW],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "exercise",
            title: "Exercise",
            run: async () => {
              try { await pi.ui.revealView(); }
              catch (error) { await pi.ui.showToast(error.code); }
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, []);
  await runCommand(runtime, "exercise");
  assert.deepEqual(runtime.drainToasts(), ["PERMISSION_DENIED"]);
  assert.deepEqual(revealed, []);
});

test("a docked view reads the same snapshot through the panel bridge", async (t) => {
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    getActiveSession: () => ({ sessionId: "s7", projectPath: "/work/pi", activeTurn: null }),
    isPluginActiveInProject: () => true,
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writeViewPlugin({
    id: "demo.view-bridge",
    permissions: ["ui.view"],
    views: [CHANGES_VIEW],
    main: "module.exports = { async onLoad() {} };",
  });
  await runtime.loadFromPath(dir, ["ui.view"]);
  const snapshot = await runtime.invokePanelBridge("demo.view-bridge", "session.getActive");
  assert.deepEqual(snapshot, { sessionId: "s7", projectPath: "/work/pi", activeTurn: null });
});

test("a project-scoped plugin cannot follow or reveal outside its project", async (t) => {
  const revealed = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    getActiveSession: () => ({ sessionId: "s9", projectPath: "/work/other", activeTurn: null }),
    isPluginActiveInProject: () => false,
    revealView: async (request) => revealed.push(request),
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  const dir = writeViewPlugin({
    id: "demo.out-of-scope",
    permissions: ["ui.view"],
    views: [CHANGES_VIEW],
    main: `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: "exercise",
            title: "Exercise",
            run: async () => {
              try { await pi.session.getActive(); }
              catch (error) { await pi.ui.showToast("active:" + error.code); }
              try { await pi.ui.revealView(); }
              catch (error) { await pi.ui.showToast("reveal:" + error.code); }
            }
          });
        }
      };
    `,
  });
  await runtime.loadFromPath(dir, ["ui.view"]);
  await runCommand(runtime, "exercise");
  assert.deepEqual(runtime.drainToasts(), [
    "active:PERMISSION_DENIED",
    "reveal:PERMISSION_DENIED",
  ]);
  assert.deepEqual(revealed, []);
});

test("turn start times stay bounded when a turn ends without a notice", () => {
  const announced = [];
  const liveTurns = new Map();
  const context = createPluginSessionContext({
    getActiveTurn: (sessionId) => liveTurns.get(sessionId) ?? null,
    announce: (event, payload) => announced.push([event, payload]),
  });
  // Far more sessions than the cap: the map must not grow with the app's life.
  for (let index = 0; index < 500; index += 1) {
    context.noteTurnStarted(`session-${index}`, `turn-${index}`);
  }
  for (const sessionId of ["session-0", "session-100", "session-499"]) {
    liveTurns.set(sessionId, sessionId.replace("session", "turn"));
  }
  context.setActiveSession({ sessionId: "session-499", projectPath: null });
  assert.equal(context.snapshot().activeTurn.turnId, "turn-499");
  assert.equal(typeof context.snapshot().activeTurn.startedAt, "number");
  // The oldest insertions were dropped, so switching back reports no turn start
  // rather than a start time that no longer exists.
  context.setActiveSession({ sessionId: "session-0", projectPath: null });
  assert.equal(context.snapshot().activeTurn, null);
});

test("broadcastEvent's filter keeps an out-of-scope plugin from receiving the session push", async (t) => {
  const sent = [];
  const spawnWithSpy = (options) => {
    const proc = forkPluginProcess(options);
    const ownerId = currentId;
    const originalPostMessage = proc.postMessage;
    proc.postMessage = (message) => {
      sent.push({ plugin: ownerId, message });
      originalPostMessage(message);
    };
    return proc;
  };
  let currentId = "demo.in-scope";
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: spawnWithSpy,
    isPluginActiveInProject: (pluginId) => pluginId === "demo.in-scope",
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });

  await runtime.loadFromPath(
    writeViewPlugin({
      id: "demo.in-scope",
      permissions: ["ui.view"],
      views: [CHANGES_VIEW],
      main: "module.exports = { async onLoad() {} };",
    }),
    ["ui.view"],
  );
  currentId = "demo.out-of-scope";
  await runtime.loadFromPath(
    writeViewPlugin({
      id: "demo.out-of-scope",
      permissions: ["ui.view"],
      views: [CHANGES_VIEW],
      main: "module.exports = { async onLoad() {} };",
    }),
    ["ui.view"],
  );

  const payload = { sessionId: "s-other", projectPath: "/work/other" };
  runtime.broadcastEvent(
    "session:activated",
    [payload],
    (pluginId) => pluginId === "demo.in-scope",
  );
  await new Promise((resolve) => setImmediate(resolve));

  const events = sent.filter((entry) => entry.message?.event === "session:activated");
  assert.equal(events.length, 1, "exactly the in-scope plugin process received the push");
  assert.equal(events[0].plugin, "demo.in-scope");
  assert.deepEqual(events[0].message.args, [payload]);
});

test("the session-push gate restarts with the renderer's boot id and the payload carries it", async () => {
  const { readMainSource, readStoreModule } = await import("./helpers/source-contracts.mjs");
  const { readFile } = await import("node:fs/promises");
  const gateSource = await readFile(
    new URL("../electron/main/plugin-session-push-gate.ts", import.meta.url),
    "utf8",
  );

  // The gate module owns the boot-id reset (#1753): a new renderer boot
  // restarts the high-water mark, and within a boot the out-of-order guard
  // still ignores older sequences.
  assert.match(
    gateSource,
    /push\.bootId !== activeSessionBootId[\s\S]*?activeSessionSeq = push\.seq;[\s\S]*?return \{ ok: true, ignored: true \};/,
    "the gate must reset the high-water mark on a new renderer boot and keep the out-of-order guard within a boot",
  );

  // The production handler gates every push through the shared gate.
  const ipcSource = await readMainSource("ipc/plugin-ui-ipc.ts");
  assert.match(
    ipcSource,
    /const sessionPushGate = createSessionPushGate\(\);[\s\S]*?sessionPushGate\(\{ seq, bootId \}\)\.ignored/,
    "plugin-ui-ipc must route session pushes through the shared gate",
  );

  // Renderer: the push carries the boot id the gate compares.
  const runtimeSource = await readStoreModule("../../src/features/app/useAppShellRuntime.tsx");
  assert.match(
    runtimeSource,
    /sessionPushBootId\s*=\s*useRef\(crypto\.randomUUID\(\)\)/,
    "the renderer must own a per-load boot id",
  );
  assert.match(
    runtimeSource,
    /bootId:\s*sessionPushBootId\.current/,
    "the push must carry the boot id",
  );
});

test("the session-push gate accepts a new renderer boot and still rejects an older sequence within it (#1753)", async (t) => {
  const { createSessionPushGate } = await import(
    "../electron/main/plugin-session-push-gate.ts"
  );
  const gate = createSessionPushGate();

  // Within one boot: in-order accepted, out-of-order ignored.
  assert.deepEqual(gate({ seq: 3, bootId: "boot-1" }), { ok: true });
  assert.deepEqual(gate({ seq: 5, bootId: "boot-1" }), { ok: true });
  assert.deepEqual(gate({ seq: 4, bootId: "boot-1" }), {
    ok: true,
    ignored: true,
  });

  // A reload restarts the renderer counter: the new boot resets the mark and
  // the low sequences flow again.
  assert.deepEqual(gate({ seq: 1, bootId: "boot-2" }), { ok: true });
  assert.deepEqual(gate({ seq: 2, bootId: "boot-2" }), { ok: true });
  assert.deepEqual(gate({ seq: 1, bootId: "boot-2" }), {
    ok: true,
    ignored: true,
  });

  // Zero-sequence pushes (no selection) never touch the mark.
  assert.deepEqual(gate({ seq: 0, bootId: "boot-2" }), { ok: true });
  assert.deepEqual(gate({ seq: 2, bootId: "boot-2" }), { ok: true });
});
