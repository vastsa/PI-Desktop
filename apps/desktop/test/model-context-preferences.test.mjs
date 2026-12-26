import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { IPC } from "@pi-desktop/shared";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { api } = await import("../src/lib/api.ts");
const { createModelContextPreferences } = await import("../src/stores/runtime/model-context-preferences.ts");
const { registerProviderIpc } = await import("../electron/main/ipc/provider-ipc.ts");

function fixture(context) {
  const writes = [], delivered = [], errors = [];
  const provider = { id: "p", enabled: true, models: ["A", "B"].map(id => ({ id, contextWindow: 1_000_000 })) };
  const state = {
    providers: [provider], activeSessionId: "s", pendingPlans: {},
    sessions: [{ id: "s", providerId: "p", modelId: "A", mode: "agent", thinkingLevel: "high" }],
    agentStatuses: { s: { currentTurnId: "turn" } }, runningSessions: { s: true },
    showToast: message => errors.push(message), configureActiveSession: async (...args) => delivered.push(args),
  };
  context.mock.method(api, "setModelContextPercent", ({ modelId, percent }) => {
    const barrier = Promise.withResolvers();
    writes.push({ modelId, percent, ...barrier });
    return barrier.promise.then(() => ({ provider: { ...provider, models: provider.models.map(model =>
      model.id === modelId ? { ...model, contextWindowPercent: percent } : model) } }));
  });
  return { ...createModelContextPreferences({ get: () => state, set: patch => Object.assign(state, patch(state)) }),
    state, writes, delivered, errors, values: () => state.providers[0].models.map(model => model.contextWindowPercent) };
}

test("optimistic per-model writes coalesce without switching to an unselected model", async context => {
  const fixtureState = fixture(context);
  const { setModelContextPercent: save, pendingModelContextSave, writes, values, delivered } = fixtureState;
  const first = save("p", "A", 80);
  const middle = save("p", "A", 50);
  const last = save("p", "A", 20);
  const other = save("p", "B", 30);
  assert.deepEqual(values(), [20, 30]);
  assert.equal(pendingModelContextSave("s"), last);
  assert.deepEqual(writes.map(item => item.percent), [80, 30]);
  writes[0].resolve();
  writes[1].resolve();
  await other;
  assert.deepEqual(values(), [20, 30]);
  assert.deepEqual(delivered, []);
  assert.equal(writes[2].percent, 20);
  writes[2].resolve();
  await Promise.all([first, middle, last]);
  assert.deepEqual(delivered, [[{ mode: "agent", providerId: "p", modelId: "A", thinkingLevel: "high" }, "s"]]);
  assert.equal(pendingModelContextSave("s"), undefined);
});

test("a rejected save restores the last durable value; a late success cannot retarget another turn", async context => {
  const { setModelContextPercent: save, writes, state, errors, delivered, values } = fixture(context);
  const first = save("p", "A", 50);
  state.agentStatuses.s.currentTurnId = "next";
  writes[0].resolve();
  await first;
  const failed = save("p", "A", 20);
  writes[1].reject(new Error("write failed"));
  assert.equal(await failed, false);
  assert.deepEqual(errors, ["write failed"]);
  assert.deepEqual(values(), [50, undefined]);
  assert.deepEqual(delivered, []);
});

test("a late save cannot restore a removed binding or hot-switch to it", async context => {
  const { state, setModelContextPercent: save, writes, delivered } = fixture(context);
  const pending = save("p", "A", 20);
  state.providers[0].models = state.providers[0].models.filter(model => model.id !== "A");
  writes[0].resolve();
  await pending;
  assert.deepEqual(state.providers[0].models.map(model => model.id), ["B"]);
  assert.deepEqual(delivered, []);
});

test("read-only, plugin-owned and approval-locked controls cannot edit bindings", async context => {
  const { state, setModelContextPercent: save, writes } = fixture(context);
  for (const source of ["remote", "pi-native"]) {
    state.sessions[0].source = source;
    assert.equal(await save("p", "A", 20), false);
  }
  delete state.sessions[0].source;
  state.pendingPlans.s = { status: "pending" };
  assert.equal(await save("p", "A", 20), false);
  delete state.pendingPlans.s;
  state.providers[0].ownerPluginId = "plugin";
  assert.equal(await save("p", "A", 20), false);
  assert.equal(writes.length, 0);
});

test("only verified account metadata can seed a missing OAuth binding", async () => {
  const handlers = new Map();
  const provider = { id: "p", authKind: "oauth", models: [] };
  const writes = [];
  const host = { call: async (method, input) => {
    if (method === "providers.get") return { provider };
    assert.equal(method, "providers.setModelContextPercent");
    writes.push(input);
    return { provider };
  } };
  registerProviderIpc({ registrar: { handle: (name, handler) => handlers.set(name, handler) }, getHost: () => host,
    bindingForModel: () => undefined, enrichProvider: row => row,
    modelsDevCatalog: { ensureLoaded: async () => {}, configureAccount: () => {} },
    vendorOAuth: { bindingFor: async (_, id) => id === "A" ? { modelConfig: { contextWindow: 400_000, maxTokens: 32_000 } } : undefined },
  });
  const save = handlers.get(IPC.invoke.providersSetModelContextPercent);
  for (const percent of [0, 2.5, 101, "10"]) await assert.rejects(save({ providerId: "p", modelId: "A", percent }));
  await assert.rejects(save({ providerId: "p", modelId: "missing", percent: 50 }));
  await save({ providerId: "p", modelId: "A", percent: 50, catalogWindow: 2_000_000 });
  assert.deepEqual(writes, [{ providerId: "p", modelId: "A", percent: 50, catalogWindow: 400_000, catalogOutput: 32_000 }]);
});
