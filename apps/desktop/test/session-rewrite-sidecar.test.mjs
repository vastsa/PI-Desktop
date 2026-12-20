import assert from "node:assert/strict";
import * as fs from "node:fs";
import { register } from "node:module";
import * as path from "node:path";
import test from "node:test";
import ts from "typescript";
import { ErrorCodes } from "../../../packages/shared/src/errors.ts";
import { IPC } from "../../../packages/shared/src/protocol.ts";

const shared = { ErrorCodes, IPC };
function load(relative, imports) {
  const url = new URL(relative, import.meta.url);
  const source = fs.readFileSync(url, "utf8").replaceAll("import.meta.url", JSON.stringify(url.href));
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: url.pathname,
  });
  const module = { exports: {} };
  new Function("require", "exports", "module", outputText)((id) => {
    assert.ok(Object.hasOwn(imports, id), `unexpected dependency: ${id}`);
    return imports[id];
  }, module.exports, module);
  return module.exports;
}

// Fake the Host and the child-process transport, not Main's IPC or RPC dispatch.
class SidecarTransport {
  constructor(options) { this.sidecarOptions = options; }
  calls = [];
  reply = async (method) => method === "agent.disposeSession" ? { ok: true } : { accepted: true };
  call(method, input, timeoutOverride) {
    this.calls.push(timeoutOverride === undefined ? [method, input] : [method, input, timeoutOverride]);
    return this.reply(method, input);
  }
  clearProjectInstructionRoot(sessionId) { this.calls.push(["clearProjectInstructionRoot", sessionId]); }
  setProjectInstructionRoot() {}
  clearVendorAuthBindings(sessionId) { this.calls.push(["clearVendorAuthBindings", sessionId]); }
}
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const modeRuns = await import("../electron/main/runtime/mode-runs.ts");
const continuationRetry = await import("../electron/main/runtime/mode-continuation-retry.ts");
const sidecarDefinition = await import("../electron/main/runtime/mode-sidecar-definition.ts");
const builtinLegacyPlan = { id: "plan", source: "builtin", version: 1, permission: "contract", stages: [] };
let effectivePlan;
const { AgentSidecar } = load("../electron/main/agent-sidecar.ts", {
  "node:fs": fs,
  "node:path": path,
  "@pi-desktop/agent-runtime": { builtinModeDefinition: () => builtinLegacyPlan },
  "@pi-desktop/shared": shared,
  "@pi-desktop/host-runtime": { AgentSidecar: SidecarTransport },
  "./logger": {},
  "./module-path": { getModuleDirectory: () => "." },
  "./runtime/mode-catalog": {
    modeDefinitionsDir: () => ".",
    createModeCatalogService: ({ composedBuiltins }) => ({ definition: async (id) => {
      assert.equal(composedBuiltins, true);
      assert.equal(id, "plan");
      return effectivePlan;
    } }),
  },
  "./runtime/mode-sidecar-definition": sidecarDefinition,
  "./runtime/mode-enablement": { modeEnablement: () => ({ assertEnabled() {} }) },
});

test("model delivery and cancellation preserve explicit transport deadlines", async () => {
  const sidecar = new AgentSidecar();
  const input = { sessionId: "session" };
  for (const method of ["agent.configureModel", "agent.getStatus", "agent.abort"]) {
    await sidecar.call(method, input, 5000);
    assert.deepEqual(sidecar.calls.at(-1), [method, input, 5000]);
  }
});

test("Plan entry keeps the legacy override prompt, strips private bundle metadata and never substitutes an invalid override", async () => {
  const override = { ...builtinLegacyPlan, source: "user", prompt: "Use the official override" };
  const composed = { ...builtinLegacyPlan, version: 2, composition: { entry: "draft" } };
  effectivePlan = { ...override, bundle: { subagents: [{ id: "private-agent" }] } };
  const { resolvePlanEntryDefinition } = new AgentSidecar().sidecarOptions;
  const host = { call: async () => assert.fail("legacy definitions do not need workspace negotiation") };
  try {
    assert.deepEqual(await resolvePlanEntryDefinition("s", host), override);
    effectivePlan = undefined;
    assert.equal(await resolvePlanEntryDefinition("s", host), undefined);
    effectivePlan = composed;
    const local = { call: async (method, params) => {
      assert.equal(method, "session.getMetadata");
      assert.deepEqual(params, { id: "s" });
      return { session: {} };
    } };
    const remote = { call: async () => ({ session: { remoteWorkspace: { hostKey: "fixture", path: "/fixture" } } }) };
    assert.deepEqual(await resolvePlanEntryDefinition("s", local), composed);
    assert.deepEqual(await resolvePlanEntryDefinition("s", remote), builtinLegacyPlan);
  } finally {
    effectivePlan = undefined;
  }
});
const { createSessionCoordination } = load("../electron/main/runtime/session-coordination.ts", {
  "@pi-desktop/shared": shared,
  "../notification-policy": {},
});
const { registerSessionIpc } = load("../electron/main/ipc/session-ipc.ts", {
  electron: { shell: {} },
  "node:fs": fs,
  "node:path": path,
  "@pi-desktop/shared": shared,
  "../importers": {},
  "../services/session-collaboration": {},
  "../bootstrap/remote-hosts.js": {},
  "../services/session-search": {},
});

const sessionId = "private-session";
const result = { ok: true, deleted: true, deletedCount: 1 };
const launches = ["agent.prompt", "agent.compact", "agent.executeApprovedPlan", "extensions.command.run", "agent.setCacheWarmingSession"];
const disposed = [
  ["clearProjectInstructionRoot", sessionId],
  ["clearVendorAuthBindings", sessionId],
  ["agent.disposeSession", { sessionId }],
];

function harness(hostReply = async () => result) {
  const handlers = new Map();
  const activeTurns = new Map();
  const coordination = createSessionCoordination({ activeTurns });
  const fenceEvents = [];
  const logs = [];
  let current = new AgentSidecar();
  registerSessionIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => ({ call: hostReply }),
    getSidecar: () => current,
    activeTurns,
    persistenceOutbox: { async prepareSessionMutation() {} },
    logger: { app: (...args) => logs.push(args) },
    acquireSessionOperation: coordination.acquireSessionOperation,
    beginTranscriptRewrite: (id) => {
      const fence = coordination.beginTranscriptRewrite(id);
      return {
        commit: () => { fenceEvents.push("commit"); fence.commit(); },
        rollback: () => { fenceEvents.push("rollback"); fence.rollback(); },
      };
    },
  });
  return {
    handlers,
    activeTurns,
    coordination,
    current: () => current,
    replaceSidecar: () => { current = new AgentSidecar(); return current; },
    lock: () => coordination.acquireSessionOperation(sessionId),
    deleteMessage: () => handlers.get(IPC.invoke.sessionDeleteMessage)({ sessionId, messageId: "private-message" }),
    fenceEvents,
    logs,
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("a rewrite waiting for a session operation invalidates the Sidecar that owns it after acquisition", async () => {
  const h = harness();
  const previous = h.current();
  const release = await h.lock();
  const rewrite = h.deleteMessage();
  const current = h.replaceSidecar();
  release();
  assert.deepEqual(await rewrite, result);
  assert.deepEqual(h.fenceEvents, ["commit"]);
  assert.deepEqual(previous.calls, []);
  assert.deepEqual(current.calls, disposed);
});

test("a Sidecar replaced while the Host is rewriting is not disposed, and neither is its replacement", async () => {
  const started = deferred();
  const hostReply = deferred();
  const h = harness(() => { started.resolve(); return hostReply.promise; });
  const previous = h.current();
  const rewrite = h.deleteMessage();
  await started.promise;
  const current = h.replaceSidecar();
  hostReply.resolve(result);
  assert.deepEqual(await rewrite, result);
  assert.deepEqual(h.fenceEvents, ["commit"]);
  assert.deepEqual(previous.calls, []);
  assert.deepEqual(current.calls, []);
});

test("a committed rewrite waits for confirmed cleanup before admitting runtime RPCs", async () => {
  const h = harness();
  const sidecar = h.current();
  const started = deferred();
  const cleanup = deferred();
  sidecar.reply = async (method) => {
    if (method !== "agent.disposeSession") return { accepted: true };
    started.resolve();
    return cleanup.promise;
  };
  const rewrite = h.deleteMessage();
  await started.promise;
  assert.deepEqual(h.fenceEvents, ["commit"]);
  const waiting = Promise.all(launches.map(method => sidecar.call(method, { sessionId })));
  assert.deepEqual(sidecar.calls, disposed);
  cleanup.resolve({ ok: true });
  assert.deepEqual(await rewrite, result);
  assert.deepEqual(await waiting, launches.map(() => ({ accepted: true })));
  assert.deepEqual(sidecar.calls, [...disposed, ...launches.map(method => [method, { sessionId }])]);
  assert.deepEqual(h.logs, []);
});

test("concurrent callers share reset failure and a later extension command retries cleanup", async () => {
  const h = harness();
  const sidecar = h.current();
  const cleanup = deferred();
  const started = deferred();
  let attempts = 0;
  sidecar.reply = async method => {
    if (method !== "agent.disposeSession") return { accepted: true };
    if (++attempts === 1) return { ok: false };
    started.resolve();
    return cleanup.promise;
  };
  await h.deleteMessage();
  const blocked = Promise.all(launches.map(method =>
    assert.rejects(sidecar.call(method, { sessionId }), { errorCode: ErrorCodes.AGENT_UNAVAILABLE })));
  await started.promise;
  assert.equal(attempts, 2);
  cleanup.resolve({ ok: false });
  await blocked;
  assert.equal(sidecar.calls.some(([method]) => launches.includes(method)), false);
  assert.deepEqual(await sidecar.call("agent.getStatus", { sessionId: "other" }), { accepted: true });
  sidecar.reply = async method => method === "agent.disposeSession" ? { ok: true } : { handled: false };
  assert.deepEqual(await sidecar.call("extensions.command.run", { sessionId }), { handled: false });
  assert.equal(sidecar.calls.filter(([method]) => method === "agent.disposeSession").length, 3);
});

for (const failure of ["transport rejection", "missing cleanup acknowledgement"]) {
  test(`a committed rewrite isolates the stale runtime on ${failure}`, async () => {
    const h = harness();
    const sidecar = h.current();
    sidecar.reply = async (method) => {
      if (method !== "agent.disposeSession") return { accepted: true };
      if (failure === "transport rejection") throw new Error("private-content in a disposal error");
      return { ok: false };
    };
    assert.deepEqual(await h.deleteMessage(), result);
    assert.deepEqual(h.fenceEvents, ["commit"]);
    assert.deepEqual(sidecar.calls, disposed);
    for (const method of launches) {
      await assert.rejects(sidecar.call(method, { sessionId }), { errorCode: ErrorCodes.AGENT_UNAVAILABLE });
    }
    assert.equal(sidecar.calls.filter(([method]) => launches.includes(method)).length, 0);
    assert.equal(sidecar.calls.filter(([method]) => method === "agent.disposeSession").length, 1 + launches.length);
    assert.equal(h.logs.length, 1);
    assert.doesNotMatch(JSON.stringify(h.logs), /private-/);

    sidecar.reply = async () => ({ accepted: true });
    for (const method of launches) {
      assert.deepEqual(await sidecar.call(method, { sessionId: "other" }), { accepted: true });
    }
    const replacement = h.replaceSidecar();
    for (const method of launches) {
      assert.deepEqual(await replacement.call(method, { sessionId }), { accepted: true });
    }
  });
}

for (const refusal of ["no-op", "Host error"]) {
  test(`a ${refusal} does not invalidate the existing session runtime`, async () => {
    const h = harness(async () => {
      if (refusal === "Host error") throw new Error("Host refused rewrite");
      return { ...result, deleted: false, deletedCount: 0 };
    });
    if (refusal === "Host error") await assert.rejects(h.deleteMessage(), /Host refused/);
    else assert.equal((await h.deleteMessage()).deleted, false);
    assert.deepEqual(h.fenceEvents, ["rollback"]);
    assert.deepEqual(h.current().calls, []);
    assert.deepEqual(await h.current().call("agent.prompt", { sessionId }), { accepted: true });
    assert.deepEqual(h.logs, []);
  });
}

test("Desktop prompt and compact handlers refuse the stale runtime after a successful delete", async () => {
  const goalStart = load("../electron/main/runtime/goal-start.ts", {});
  const { registerAgentIpc } = load("../electron/main/ipc/agent-ipc.ts", {
    "@pi-desktop/shared": { ...shared, compactionRecordId: () => null, isRpcTimeoutError: () => false },
    "@pi-desktop/host-runtime": {
      sessionMessageIdForPrompt() {}, turnCeilingParams: () => ({}),
      assertTurnCeilingRecorded() {}, resolveSessionMessageInput() {},
    },
    "@pi-desktop/agent-runtime": { visionFromModelConfig: () => false },
    "../composer-mcp": {},
    "../runtime/goal-start": goalStart,
    "../runtime/mode-runs": modeRuns,
    "../runtime/mode-continuation-retry": continuationRetry,
    "../runtime/mode-sidecar-definition": sidecarDefinition,
    "../runtime/background-continuations": { backgroundContinuationOrigin() {} },
    "../runtime/background-stop": await import("../electron/main/runtime/background-stop.ts"),
    "../prompt-attachments": {
      preparePromptAttachments: async () => [], appendPromptFallbackPaths: (text) => text,
      durableUserMessageId: () => "new-message",
    },
    "../session-references": { resolveSessionReferences: async () => [] },
    "../agent-mentions": {},
    "../runtime/user-message-provenance": load("../electron/main/runtime/user-message-provenance.ts", {}),
  });
  const host = {
    async call(method, input) {
      switch (method) {
        case "session.deleteMessage": return result;
        case "session.get": return { session: { id: input.id, mode: "agent" } };
        case "session.beginTurn": return { turnId: "new-turn" };
        case "session.appendMessage":
        case "settings.get": return {};
        default: assert.fail(`unexpected Host method: ${method}`);
      }
    },
  };
  const h = harness(host.call);
  const sidecar = h.current();
  sidecar.reply = async (method) => {
    if (method === "agent.disposeSession") throw new Error("Sidecar cleanup failed");
    return { accepted: true };
  };
  registerAgentIpc({
    registrar: { handle: (channel, handler) => h.handlers.set(channel, handler) },
    getHost: () => host, getSidecar: h.current, getAgentHostBridge: () => null,
    acquireSessionOperation: h.coordination.acquireSessionOperation,
    activeTurns: h.activeTurns, activeTurnUsages: new Map(), completionNoticeTurns: new Set(),
    recordTurnStart: h.coordination.recordTurnStart,
    modeRuns: { async assertEnabled() {}, async hasPendingDecision() { return false; }, async prepareTurn() {}, async definitionForPrompt() {} },
    resolveAgentRuntimeLaunch: async (id) => ({
      providerId: "provider", modelId: "model", sidecarParams: { sessionId: id, provider: {} },
    }),
    logger: { app() {} }, emitAgentEvent() {}, setNotificationViewingSessionId() {},
    finishTurn: async (id) => { h.activeTurns.delete(id); },
  });
  assert.deepEqual(await h.deleteMessage(), result);
  const prompt = h.handlers.get(IPC.invoke.agentPrompt);
  const compact = h.handlers.get(IPC.invoke.agentCompact);
  await assert.rejects(prompt({ sessionId, content: "hello" }), { errorCode: ErrorCodes.AGENT_UNAVAILABLE });
  await assert.rejects(compact({ sessionId }), { errorCode: ErrorCodes.AGENT_UNAVAILABLE });
  assert.equal(sidecar.calls.filter(([method]) => launches.includes(method)).length, 0);
  assert.deepEqual(await compact({ sessionId: "other" }), { accepted: true });
  assert.deepEqual(await prompt({ sessionId: "other", content: "hello" }), { accepted: true });
});

test("the next prompt retries a failed disposal before reconstructing the session", async () => {
  const h = harness();
  const sidecar = h.current();
  let attempts = 0;
  sidecar.reply = async method => {
    if (method !== "agent.disposeSession") return { accepted: true };
    if (++attempts === 1) throw new Error("lost acknowledgement");
    return { ok: true };
  };
  await h.deleteMessage();
  await sidecar.call("agent.prompt", { sessionId });
  await sidecar.call("agent.compact", { sessionId });
  assert.deepEqual(sidecar.calls, [...disposed, ["agent.disposeSession", { sessionId }],
    ["agent.prompt", { sessionId }], ["agent.compact", { sessionId }]]);
  assert.deepEqual(h.fenceEvents, ["commit"]);
});
