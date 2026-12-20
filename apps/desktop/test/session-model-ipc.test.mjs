import assert from "node:assert/strict";
import { register } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { IPC } from "@pi-desktop/shared";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { registerSessionModelIpc } = await import("../electron/main/ipc/session-model-ipc.ts");
const { DesktopAgentRuntime } = await import("@pi-desktop/agent-runtime");
const { createSessionCoordination } = await import("../electron/main/runtime/session-coordination.ts");
const { createSessionModelResolver } = await import("../electron/main/runtime/session-model-resolution.ts");
const { createProviderCatalogRuntime } = await import("../electron/main/runtime/provider-catalog.ts");
const { ModelsDevCatalog } = await import("../electron/main/models-dev-catalog.ts");
const { mergeModelSwitchStatus } = await import("../src/lib/model-switch-status.ts");

function barrier() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
const selection = (modelId = "B") => ({ providerId: "target", modelId, thinkingLevel: "off" });
const switchStatus = (state = "queued", version = 1) => ({
  turnId: "turn", version, ...selection(), state,
});

// Production registration, serializer, binding resolution and capability enrichment;
// only Rust RPC and the sidecar transport are external fixtures.
function harness(options = {}) {
  let saved = { id: "session", providerId: "original", modelId: "A", mode: "agent",
    thinkingLevel: "off", permissionMode: "ask", fastMode: true, ...options.initial };
  const providers = ["original", "target"].map(id => ({ id, name: id, authKind: "api-key",
    hasSecret: true, baseUrl: "https://fixture.invalid/v1", models: [
      { id: id === "original" ? "A" : "B", thinkingLevels: ["off"], defaultThinkingLevel: "off", fastModeAllowed: false },
      ...(id === "target" ? [{ id: "C", thinkingLevels: ["off"], defaultThinkingLevel: "off" }] : []),
    ] }));
  const calls = [], deliveries = [], events = [], grants = new Set(["original"]);
  const activeTurns = new Map(options.idle ? [] : [["session", "turn"]]);
  const coordination = createSessionCoordination({ activeTurns, getMainWindow: () => null, getViewingSessionId: () => null });
  const host = { async call(method, input) {
    calls.push({ method, input });
    if (method === "session.get") return { session: { ...saved } };
    if (method === "settings.get") return {};
    if (method === "providers.list") {
      if (saved.modelId === "B" && options.postSaveReadError) throw options.postSaveReadError;
      return { providers };
    }
    if (method === "providers.getSecret") {
      await options.beforeSecret?.();
      if (options.secretError) throw options.secretError;
      return { value: `key-${input.id}` };
    }
    if (method === "session.configureModel") {
      if (options.saveError) throw options.saveError;
      await options.checkSave?.(input);
      saved = { ...saved, providerId: input.providerId, modelId: input.modelId, thinkingLevel: input.thinkingLevel };
      await options.afterSave?.();
      return { session: { ...saved } };
    }
    assert.fail(`Unexpected Rust RPC ${method}`);
  } };
  let connectedSidecar;
  const sidecar = { async call(method, input) {
    deliveries.push({ method, input });
    if (method === "agent.configureModel") {
      assert.equal(saved.modelId, input.provider.modelId, "durable save precedes delivery");
      assert.equal(input.provider.apiKey, "key-target");
      assert.equal(input.fastMode, false, "target binding controls fast-mode eligibility");
      return options.deliver ? options.deliver(input) : { ...switchStatus(), version: input.version, modelId: input.provider.modelId };
    }
    if (method === "agent.invalidateCacheWarming") { options.invalidate?.(); return {}; }
    if (method === "agent.getStatus") {
      if (options.statusError) throw options.statusError;
      await options.beforeStatus?.();
      // This is the actual sidecar agent.getStatus wire envelope.
      return { status: { sessionId: "session", currentTurnId: "turn", isRunning: true,
        pendingToolConfirmations: 0, modelSwitch: options.status ?? switchStatus("applied") } };
    }
    assert.fail(`Unexpected sidecar RPC ${method}`);
  }, stageVendorAuthBinding(_session, provider) {
    const added = !grants.has(provider); grants.add(provider);
    return () => { if (added) grants.delete(provider); };
  } };
  connectedSidecar = sidecar;
  const modelsDevCatalog = new ModelsDevCatalog({
    catalogPath: fileURLToPath(new URL("../resources/models.dev/api.json", import.meta.url)), providers: [],
    fetchImpl: () => assert.fail("model selection must not contact a provider"),
  });
  const catalog = createProviderCatalogRuntime({ getHost: () => host, modelsDevCatalog });
  const resolveSessionModel = createSessionModelResolver({ runtimeState: { host }, modelsDevCatalog,
    vendorOAuth: { bindingFor: () => assert.fail("API-key fixture must not resolve OAuth") },
    bindingForModel: catalog.bindingForModel, normalizeThinkingLevel: catalog.normalizeThinkingLevel,
    discoveredContextWindow: async () => undefined,
  });
  const handlers = new Map();
  registerSessionModelIpc({ registrar: { handle: (key, handler) => handlers.set(key, handler) },
    getHost: () => host, getSidecar: () => connectedSidecar, activeTurns,
    acquireSessionOperation: coordination.acquireSessionOperation, isTurnDispatchable: coordination.isTurnDispatchable,
    getTurnFinalization: (id, turn) => coordination.turnFinalizations.get(coordination.planSubmissionTurnKey(id, turn)),
    approvedExecutionIdsBySession: new Map([["session", "approved-execution"]]),
    resolveSessionModel, sessionCapabilityContext: catalog.sessionCapabilityContext, enrichSession: catalog.enrichSession,
    plugins: { broadcastEvent: (...args) => events.push(args) },
  });
  return { pick: (config = selection(), id = "session") => handlers.get(IPC.invoke.sessionConfigureModel)(id, config),
    calls, deliveries, events, grants, activeTurns, coordination, saved: () => saved,
    disconnect: () => { connectedSidecar = null; },
  };
}

test("lost configure ack reconciles the real wrapped status without replaying delivery", async () => {
  const f = harness({ deliver: () => { throw new Error("sidecar RPC timeout: agent.configureModel"); } });
  const result = await f.pick();
  assert.equal(result.session.modelId, "B");
  assert.deepEqual(result.modelSwitch, switchStatus("applied"));
  assert.deepEqual(f.deliveries.map(call => call.method), ["agent.configureModel", "agent.getStatus"]);
  assert.equal(f.events[0][0], "session:modelChanged");
});

test("durable save and delivery preserve turn and approved execution identity", async () => {
  const f = harness();
  const result = await f.pick();
  assert.equal(result.modelSwitch.state, "queued");
  assert.equal(result.session.permissionMode, "ask");
  assert.deepEqual(f.calls.find(call => call.method === "session.configureModel").input,
    { id: "session", ...selection(), turnId: "turn", executionId: "approved-execution" });
  assert.equal(f.deliveries[0].input.turnId, "turn");
});

test("validation and persistence failures leave preference, grants and pending selection intact", async () => {
  for (const failure of ["secretError", "saveError"]) {
    const error = new Error(failure);
    const f = harness({ [failure]: error });
    await assert.rejects(f.pick(), thrown => thrown === error);
    assert.equal(f.saved().modelId, "A");
    assert.deepEqual(f.deliveries, []);
    assert.deepEqual([...f.grants], ["original"]);
    assert.deepEqual(f.events, []);
    const release = await f.coordination.acquireSessionOperation("session"); release();
  }
});

test("known rejection keeps saved B and reports failed delivery while releasing its new grant", async () => {
  const f = harness({ deliver: () => { throw new Error("Model selection turn is no longer active"); } });
  const result = await f.pick();
  assert.equal(result.session.modelId, "B");
  assert.equal(result.modelSwitch.state, "failed");
  assert.match(result.modelSwitch.error, /no longer active/);
  assert.deepEqual([...f.grants], ["original"]);
  assert.deepEqual(f.deliveries.map(call => call.method), ["agent.configureModel", "agent.invalidateCacheWarming"]);
});

test("a runtime preparation failure after a lost ACK is not an RPC rejection", async () => {
  const f = harness({ status: switchStatus("failed"), deliver: () => { throw new Error("sidecar RPC timeout: agent.configureModel"); } });
  assert.equal((await f.pick()).modelSwitch.state, "failed");
  assert.equal(f.grants.has("target"), true);
});

test("settlement while awaiting the ACK discards UI status without revoking an active binding", async () => {
  const f = harness({ deliver: () => { f.activeTurns.clear(); return switchStatus("queued"); } });
  assert.equal((await f.pick()).modelSwitch, undefined);
  assert.equal(f.grants.has("target"), true);
});

test("unresolved timeout remains unknown and retains the possible target grant", async () => {
  for (const options of [{ statusError: new Error("agent sidecar exited") },
    { status: { ...switchStatus("applied"), turnId: "older-turn" } }]) {
    const f = harness({ ...options, deliver: () => { throw new Error("sidecar RPC timeout: agent.configureModel"); } });
    const result = await f.pick();
    assert.equal(result.modelSwitch.state, "unknown");
    assert.equal(f.grants.has("target"), true);
    assert.equal(f.deliveries.filter(call => call.method === "agent.configureModel").length, 1);
  }
});

test("idle or finalized turns save selection without issuing another model request", async () => {
  for (const idle of [false, true]) {
    let f;
    f = harness({ idle, afterSave: () => f.activeTurns.clear() });
    const result = await f.pick();
    assert.equal(result.session.modelId, "B");
    assert.equal(result.modelSwitch, undefined);
    assert.deepEqual([...f.grants], ["original"]);
    assert.deepEqual(f.deliveries.map(call => call.method), ["agent.invalidateCacheWarming"]);
  }
});

test("sidecar replacement during reconciliation cannot return the old runtime's state", async () => {
  let f;
  f = harness({ deliver: () => { throw new Error("sidecar RPC timeout: agent.configureModel"); }, beforeStatus: () => f.disconnect() });
  const result = await f.pick();
  assert.equal(result.session.modelId, "B");
  assert.equal(result.modelSwitch, undefined);
});

test("the Desktop serializer orders concurrent choices and releases after the short acknowledgement", async () => {
  const entered = barrier(), release = barrier();
  const f = harness({ deliver: async input => {
    if (input.version === 1) { entered.resolve(); await release.promise; }
    return { ...switchStatus(), version: input.version, modelId: input.provider.modelId };
  } });
  const first = f.pick(); await entered.promise;
  const second = f.pick(selection("C"));
  assert.equal(f.saved().modelId, "B");
  release.resolve();
  const results = await Promise.all([first, second]);
  assert.deepEqual(results.map(result => result.modelSwitch.version), [1, 2]);
  assert.equal(f.saved().modelId, "C");
  const unlock = await f.coordination.acquireSessionOperation("session"); unlock();
});

test("applied events win over delayed queued acknowledgements and older versions", () => {
  const applied = switchStatus("applied", 2);
  assert.equal(mergeModelSwitchStatus(applied, switchStatus("queued", 2)), applied);
  assert.equal(mergeModelSwitchStatus(applied, switchStatus("applied", 1)), applied);
  assert.equal(mergeModelSwitchStatus(switchStatus("unknown"), switchStatus("queued")).state, "queued");
});

test("narrow model IPC rejects policy fields and native sessions before persistence", async () => {
  const f = harness();
  await assert.rejects(f.pick({ ...selection(), permissionMode: "auto" }), /model-only/);
  await assert.rejects(f.pick(selection(), "native-pi:session"), /model-only/);
  assert.deepEqual(f.calls, []);
});

test("malformed model selections fail before any transport or persistence", async () => {
  const f = harness();
  for (const id of [null, {}, 12, " ", ""]) await assert.rejects(f.pick(selection(), id), /model-only/);
  for (const value of [[], { ...selection(), thinkingLevel: "turbo" },
    { ...selection(), thinkingLevel: {} }, { ...selection(), modelId: " " },
    { ...selection(), providerId: "" }]) await assert.rejects(f.pick(value), /model-only/);
  assert.deepEqual(f.calls, []);
});

test("normal acknowledgements require the exact accepted selection tuple and valid state", async () => {
  for (const patch of [{ turnId: "old" }, { version: 4 }, { modelId: "C" },
    { providerId: "other" }, { thinkingLevel: "high" }, { state: "invalid" }]) {
    const f = harness({ deliver: () => ({ ...switchStatus(), ...patch }) });
    const result = await f.pick();
    assert.equal(result.modelSwitch.state, "unknown");
    assert.equal(f.saved().modelId, "B");
    assert.equal(f.grants.has("target"), true);
  }
});

test("a committed model save returns capability metadata without rereading providers", async () => {
  const f = harness({ postSaveReadError: new Error("provider catalog disconnected after commit") });
  const result = await f.pick();
  assert.equal(f.saved().modelId, "B");
  assert.equal(result.session.modelId, "B");
  assert.equal(result.session.supportsReasoning, false);
  assert.equal(result.modelSwitch.state, "queued");
  assert.equal(f.calls.filter(call => call.method === "providers.list").length, 1);
});

test("settlement during credential resolution saves B without delivering to the settled turn", async () => {
  const entered = barrier(), resume = barrier();
  let f;
  f = harness({ beforeSecret: async () => { entered.resolve(); await resume.promise; }, checkSave: input => {
    assert.equal(input.turnId, undefined, "Host expects an idle save after settlement");
    assert.equal(input.executionId, undefined);
  } });
  const pick = f.pick(); await entered.promise;
  f.activeTurns.delete("session");
  resume.resolve();
  const result = await pick;
  assert.equal(result.session.modelId, "B");
  assert.equal(result.modelSwitch, undefined);
  assert.deepEqual(f.deliveries.map(call => call.method), ["agent.invalidateCacheWarming"]);
  assert.equal(f.calls.filter(call => call.method === "session.configureModel").length, 1);
});

test("resolution across a replacement turn or pending approval does not change the preference", async () => {
  for (const replacement of [true, false]) {
    const entered = barrier(), resume = barrier();
    const f = harness({ beforeSecret: async () => { entered.resolve(); await resume.promise; }, checkSave: () => {
      assert.equal(replacement, false, "Main must reject a replacement turn before writing");
      throw new Error("PLAN_CONFIGURATION_BLOCKED");
    } });
    const pick = f.pick(); await entered.promise;
    if (replacement) f.activeTurns.set("session", "replacement");
    else f.activeTurns.delete("session");
    const result = assert.rejects(pick, replacement ? /turn changed/ : /PLAN_CONFIGURATION_BLOCKED/);
    resume.resolve(); await result;
    assert.equal(f.saved().modelId, "A");
    assert.deepEqual(f.deliveries, []);
  }
});

test("active extension agent cannot save a regular model but idle replacement remains eligible", async () => {
  for (const idle of [false, true]) {
    const f = harness({ idle, initial: { providerId: "extension-agent:fixture" } });
    if (idle) assert.equal((await f.pick()).session.modelId, "B");
    else {
      await assert.rejects(f.pick(), /extension agents/);
      assert.equal(f.calls.some(call => call.method === "session.configureModel"), false);
      assert.deepEqual(f.deliveries, []);
    }
  }
});

// Host commits endTurn first. Main owns the same turn until the ACK is released.
function settlingTurn(f, ack, afterAck) {
  const key = f.coordination.planSubmissionTurnKey("session", "turn");
  const finalization = ack.promise.then(() => {
    f.activeTurns.delete("session");
    f.coordination.turnFinalizations.delete(key);
    f.coordination.releaseTurnClaims("session", "turn");
    afterAck?.();
  });
  f.coordination.turnFinalizations.set(key, finalization);
  return finalization;
}

test("settling turn saves the preference after the matching endTurn ACK", async () => {
  for (const outcome of ["idle", "replacement", "approval", "disk failure"]) {
    const resolving = barrier(), resolved = barrier(), ack = barrier();
    let committed = false;
    const stale = Object.assign(new Error("MODEL_SELECTION_TURN_STALE"), { code: 1002, errorCode: "INVALID_PARAMS" });
    const failure = new Error("disk failure");
    const f = harness({ beforeSecret: async () => { resolving.resolve(); await resolved.promise; }, checkSave: input => {
      if (committed && input.turnId) throw stale;
      if (outcome === "approval") throw new Error("PLAN_CONFIGURATION_BLOCKED");
      if (outcome === "disk failure") throw failure;
    } });
    const picked = f.pick();
    const outcomePromise = outcome === "idle" ? picked : assert.rejects(picked, outcome === "replacement"
      ? /turn changed/ : outcome === "approval" ? /PLAN_CONFIGURATION_BLOCKED/ : error => error === failure);
    await resolving.promise;
    committed = true;
    const done = settlingTurn(f, ack, () => { if (outcome === "replacement") f.activeTurns.set("session", "replacement"); });
    resolved.resolve();
    // The old write is ruled out while Main still owns the settling turn.
    await new Promise(resolve => setImmediate(resolve));
    const writesBeforeAck = f.calls.filter(call => call.method === "session.configureModel");
    ack.resolve(); await done;
    try { await outcomePromise; } finally { assert.deepEqual(writesBeforeAck, []); }
    const writes = f.calls.filter(call => call.method === "session.configureModel");
    assert.equal(writes.length, outcome === "replacement" ? 0 : 1);
    assert.equal(writes[0]?.input.turnId, undefined);
    assert.equal(f.saved().modelId, outcome === "idle" ? "B" : "A");
    assert.deepEqual(f.deliveries.map(call => call.method), outcome === "idle" ? ["agent.invalidateCacheWarming"] : []);
  }
});

test("a committed save invalidates warming while Main still owns a settling turn", async () => {
  const ack = barrier();
  let f, finalization;
  f = harness({ afterSave: () => { finalization = settlingTurn(f, ack); } });
  try {
    const result = await f.pick();
    assert.equal(f.activeTurns.get("session"), "turn");
    assert.equal(result.session.modelId, "B");
    assert.equal(result.modelSwitch, undefined);
    assert.deepEqual(f.deliveries.map(call => call.method), ["agent.invalidateCacheWarming"]);
  } finally { ack.resolve(); await finalization; }
});

test("settling model-save ACK suppresses the actual armed A warming timer while a refusal retains it", async t => {
  const deadlineTimer = globalThis.setTimeout, cancelDeadline = globalThis.clearTimeout;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2026-12-03T00:00:00Z") });
  for (const saved of [false, true]) {
    const bodies = [], events = [], delays = [], timerRuns = [];
    const replayUsage = barrier();
    const schedule = globalThis.setTimeout;
    const timerSpy = t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
      delays.push(delay);
      return schedule(() => { timerRuns.push([delay, Date.now()]); callback(...args); }, delay);
    });
    t.mock.method(globalThis, "fetch", async (_url, init) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(`data: ${JSON.stringify({ model: "A", choices: [{ index: 0, delta: { content: "Complete" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 2048, completion_tokens: 4, total_tokens: 2052, prompt_tokens_details: { cached_tokens: 2048 } },
      })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    });
    const runtime = new DesktopAgentRuntime({ sessionId: "session", mode: "agent", thinkingLevel: "off",
      provider: { id: "original", name: "A", modelId: "A", apiKey: "fixture", baseUrl: "https://fixture.invalid/v1",
        supportsReasoning: false, supportedThinkingLevels: ["off"] },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      host: { async call(method) {
        if (method === "tools.fileBatchCapabilities") return { version: 1, supported: false };
        if (method === "session.appendMessage") return;
        throw new Error(`Unexpected runtime Host call ${method}`);
      } }, onEvent: value => {
        events.push(value);
        if (events.filter(({ event }) => event.type === "usage").length === 2) replayUsage.resolve();
      },
    });
    const ack = barrier();
    let f, finalization;
    f = harness({ saveError: saved ? undefined : new Error("disk failure"), invalidate: () => runtime.invalidateCacheWarming(),
      afterSave: () => { finalization = settlingTurn(f, ack); },
    });
    try {
      runtime.setCacheWarmingEnabled(true);
      runtime.setCacheWarmingForeground(true);
      await runtime.prompt("Cacheable fixture request", "user", "turn");
      assert.equal(bodies.length, 1);
      assert.equal(events.find(({ event }) => event.type === "usage")?.event.usage.cacheReadTokens, 2048);
      assert.ok(delays.includes(270_000), `Warming timer missing: ${JSON.stringify(delays)}`);
      assert.equal(runtime.getStatus().isRunning, false);
      if (saved) await f.pick();
      else await assert.rejects(f.pick(), /disk failure/);
      assert.equal(f.activeTurns.get("session"), "turn", "endTurn ACK remains paused");
      assert.equal(f.saved().modelId, saved ? "B" : "A");
      t.mock.timers.tick(270_000);
      if (!saved) {
        let timeout;
        try {
          await Promise.race([replayUsage.promise, new Promise((_, reject) => {
            timeout = deadlineTimer(() => reject(new Error(`Replay incomplete: fetches=${bodies.length}, usages=${events.filter(({ event }) => event.type === "usage").length}`)), 2000);
          })]);
        } finally { cancelDeadline(timeout); }
      }
      assert.equal(timerRuns.some(([delay]) => delay === 270_000), !saved);
      assert.deepEqual(bodies.map(body => body.model), saved ? ["A"] : ["A", "A"]);
      assert.equal(events.filter(({ event }) => event.type === "usage").length, saved ? 1 : 2);
      assert.equal(events.some(({ event }) => event.type === "status" && event.status.modelSwitch?.state === "applied"), false);
    } finally { ack.resolve(); await finalization; await runtime.dispose(); timerSpy.mock.restore(); }
  }
});
