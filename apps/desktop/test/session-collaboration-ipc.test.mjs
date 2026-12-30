import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import i18n from "i18next";
import test from "node:test";
import ts from "typescript";
import { ErrorCodes } from "../../../packages/shared/src/errors.ts";
import { IPC, IPC_WHITELIST } from "../../../packages/shared/src/protocol.ts";

function load(relative, imports, globals = {}) {
  const file = new URL(relative, import.meta.url);
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: file.pathname,
  });
  const module = { exports: {} };
  new Function("require", "exports", "module", ...Object.keys(globals), outputText)((id) => {
    assert.ok(Object.hasOwn(imports, id), `unexpected IPC dependency: ${id}`);
    return imports[id];
  }, module.exports, module, ...Object.values(globals));
  return module.exports;
}

const shared = { ErrorCodes, IPC, IPC_WHITELIST };
const collaboration = load("../electron/main/services/session-collaboration.ts", {
  "node:crypto": crypto,
  "../agent-host-bridge": {},
  "../plugin-agent-complete": {},
});
const { registerSessionIpc } = load("../electron/main/ipc/session-ipc.ts", {
  electron: { shell: {} },
  "node:fs": fs,
  "node:path": path,
  "@pi-desktop/shared": shared,
  "../importers": {},
  "../services/session-collaboration": collaboration,
  "../bootstrap/remote-hosts.js": { getActiveRemoteHostsBoot: () => null },
  "../services/session-search": { searchSessionsAcrossSources: async () => ({ hits: [], nextOffset: null }) },
  "../experts/expert-launch": { prepareExpertForTurnLaunch: async () => ({ ok: true }), validateSessionBaseModeSwitch: async () => undefined },
});
const summary = {
  sessionId: "worker-session-id",
  title: "Review",
  status: "running",
  observedAt: "2026-09-13T12:00:00.000Z",
  recentExchanges: [],
};

function harness(read = async () => summary, sidecar = null) {
  const handlers = new Map();
  const calls = [];
  let host = {
    call: async (method, input) => {
      calls.push({ method, input });
      return read(method, input);
    },
  };
  const unexpected = () => assert.fail("summary reads must not load or mutate session state");
  registerSessionIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host,
    getSidecar: () => sidecar,
    sessionCapabilityContext: unexpected,
    enrichSession: unexpected,
    acquireSessionOperation: unexpected,
    plugins: { broadcastEvent: unexpected },
    persistenceOutbox: { dropSession: unexpected },
    logger: { app: unexpected },
    activeTurns: new Map(),
    sessionProjects: new Map(),
  });
  const handle = handlers.get(IPC.invoke.sessionCollaboration);
  assert.equal(typeof handle, "function");
  const { registerSidebarCollaborationIpc } = load("../electron/main/ipc/sidebar-collaboration-ipc.ts", { "@pi-desktop/shared": shared });
  registerSidebarCollaborationIpc({
    handleWithEvent: (key, handler) => handlers.set(key, handler),
    handleMainWindow: (key, handler) => handlers.set(key, async (event, ...args) => { assert.equal(event.sender, "main"); return handler(...args); }),
    assertMainWindowSender: (event) => assert.equal(event.sender, "main"),
  }, () => host);
  return { handle, list: handlers.get(IPC.invoke.sessionCollaborationList), calls, clearHost: () => { host = null; } };
}

function rendererApi(invoke) {
  let bridge;
  const rendererHealth = load("../electron/shared/renderer-health.ts", {});
  load("../electron/preload/index.ts", {
    "./browser-element": load("../electron/preload/browser-element.ts", {
      "@pi-desktop/shared/protocol": shared,
      electron: { ipcRenderer: { on: channel => assert.equal(channel, IPC.event.composerBrowserElement) } },
    }),
    "../shared/renderer-health": rendererHealth,
    electron: {
      contextBridge: { exposeInMainWorld: (name, value) => {
        assert.equal(name, "piDesktop");
        bridge = value;
      } },
      ipcRenderer: { invoke, on(channel) { assert.equal(channel, rendererHealth.RENDERER_HEALTH_PORT); } },
      webUtils: {},
    },
    "@pi-desktop/shared": shared,
    "@pi-desktop/shared/protocol": shared,
    // The preload reads the boot-animation descriptor from its own argv
    // (D679); with no such argument there is nothing to decode.
    "@pi-desktop/shared/startup-animation": {
      decodeStartupAnimationArgument: () => null,
    },
  });
  const { api } = load("../src/lib/api.ts", {
    "@pi-desktop/shared": shared,
    "./composer-suggestion-message": load("../src/lib/composer-suggestion-message.ts", {}),
    "./plan-history": load("../src/lib/plan-history.ts", {}),
    "./plugin-view-api": load("../src/lib/plugin-view-api.ts", { "@pi-desktop/shared": shared }),
    "./remote-ipc-safety": load("../src/lib/remote-ipc-safety.ts", {
      "@pi-desktop/shared": shared,
      i18next: { default: i18n },
    }),
    "./remote-session-safety": load("../src/lib/remote-session-safety.ts", {}),
    "./session-auto-archive.ts": load("../src/lib/session-auto-archive.ts", {}),
    "./retired-settings.ts": load("../src/lib/retired-settings.ts", {}),
    "./transcript-display-mode.ts": load("../src/lib/transcript-display-mode.ts", {}),
  }, {
    window: { piDesktop: bridge },
  });
  return { api, bridge };
}

test("the renderer reaches only the summary RPC through the allowed preload channel", async () => {
  const { handle, calls } = harness();
  const { api, bridge } = rendererApi(async (channel, ...args) => {
    assert.equal(channel, IPC.invoke.sessionCollaboration);
    return { ok: true, data: await handle(...args) };
  });
  assert.equal(IPC_WHITELIST.has(IPC.invoke.sessionCollaboration), true);
  assert.equal(bridge.channels.invoke.sessionCollaboration, IPC.invoke.sessionCollaboration);
  assert.equal(await api.getSessionCollaboration("worker-session-id"), summary);
  assert.deepEqual(calls, [{
    method: "session.collaboration.status",
    input: { sessionId: "worker-session-id" },
  }]);
});

test("sidebar discovery reaches only the bounded read RPC through preload", async () => {
  const data = { sessions: [{ sessionId: "w", status: "failed", createdBySession: { sessionId: "p" } }] };
  const { list, calls, clearHost } = harness(async () => data);
  const { api } = rendererApi(async (channel, ...args) => {
    assert.equal(channel, IPC.invoke.sessionCollaborationList);
    return { ok: true, data: await list({ sender: "main" }, ...args) };
  });
  await assert.rejects(list({ sender: "plugin" }));
  assert.deepEqual(calls, []);
  assert.deepEqual(await api.listSessionCollaborations(), data);
  assert.deepEqual(calls, [{ method: "session.collaboration.list", input: {} }]);
  clearHost();
  await assert.rejects(list({ sender: "main" }), /host unavailable/);
});

test("the summary handler rejects missing, non-string and oversized session IDs", async () => {
  const { handle, calls } = harness();
  const inputs = [
    undefined, null, {}, "worker-session-id", { sessionId: null },
    { sessionId: 42 }, { sessionId: ["worker-session-id"] },
    { sessionId: "" }, { sessionId: " \n\t " }, { sessionId: "s".repeat(257) },
  ];
  for (const input of inputs) {
    await assert.rejects(handle(input), { errorCode: ErrorCodes.INVALID_ARGUMENT });
  }
  assert.deepEqual(calls, []);
});

test("the handler normalizes the ID and never forwards unrelated caller fields", async () => {
  const { handle, calls } = harness();
  await handle({ sessionId: " worker-session-id ", activate: true, messageLimit: 1000 });
  assert.deepEqual(calls, [{
    method: "session.collaboration.status",
    input: { sessionId: "worker-session-id" },
  }]);
});

test("host disappearance fails without reusing an earlier summary", async () => {
  const { handle, calls, clearHost } = harness();
  assert.equal(await handle({ sessionId: summary.sessionId }), summary);
  clearHost();
  await assert.rejects(handle({ sessionId: summary.sessionId }), /host unavailable/);
  assert.equal(calls.length, 1);
});

test("missing sessions preserve the host's error instead of returning idle", async () => {
  const missing = Object.assign(new Error("Session not found"), {
    data: { errorCode: ErrorCodes.NOT_FOUND },
  });
  const { handle } = harness(async () => { throw missing; });
  await assert.rejects(handle({ sessionId: "deleted-session-id" }), (error) => error === missing);
});

test("live activity overlays durable outcomes without losing provenance", async () => {
  const stored = { ...summary, status: "completed", createdBySession: { sessionId: "parent", title: "Parent" } };
  for (const pendingToolConfirmations of [0, 1]) {
    const calls = [];
    const { handle } = harness(async () => stored, {
      call: async (method, input) => {
        calls.push({ method, input });
        return { status: { sessionId: summary.sessionId, isRunning: true, pendingToolConfirmations } };
      },
    });
    const next = await handle({ sessionId: summary.sessionId });
    assert.equal(next.status, pendingToolConfirmations ? "waiting_permission" : "running");
    assert.deepEqual(next.createdBySession, stored.createdBySession);
    assert.ok(Number.isFinite(Date.parse(next.observedAt)));
    assert.deepEqual(calls, [{ method: "agent.getStatus", input: { sessionId: summary.sessionId } }]);
  }
});

test("idle or unrelated live activity cannot replace the durable status", async () => {
  const stored = { ...summary, status: "interrupted" };
  for (const status of [
    { sessionId: summary.sessionId, isRunning: false, pendingToolConfirmations: 0 },
    { sessionId: "other-session", isRunning: true, pendingToolConfirmations: 1 },
  ]) {
    const { handle } = harness(async () => stored, { call: async () => ({ status }) });
    assert.equal(await handle({ sessionId: summary.sessionId }), stored);
  }
});

test("live read failures remain unavailable instead of pretending a stored result is current", async () => {
  const unavailable = new Error("Agent runtime restarted");
  const { handle } = harness(async () => ({ ...summary, status: "completed" }), {
    call: async () => { throw unavailable; },
  });
  await assert.rejects(handle({ sessionId: summary.sessionId }), (error) => error === unavailable);
});

test("the renderer preserves failed Result codes and details", async () => {
  const { api } = rendererApi(async () => ({
    ok: false,
    error: { code: ErrorCodes.NOT_FOUND, message: "Session not found", details: { sessionId: "deleted" } },
  }));
  await assert.rejects(api.getSessionCollaboration("deleted"), {
    message: "Session not found",
    code: ErrorCodes.NOT_FOUND,
    details: { sessionId: "deleted" },
  });
});

test("adding a summary read does not expose arbitrary preload channels", async () => {
  let calls = 0;
  const { bridge } = rendererApi(async () => { calls += 1; });
  await assert.rejects(bridge.invoke("session.collaboration.status", { sessionId: summary.sessionId }), /IPC channel not allowed/);
  assert.equal(calls, 0);
});
