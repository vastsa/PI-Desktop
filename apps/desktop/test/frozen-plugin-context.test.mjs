import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createPluginModelContext } = await import("../electron/main/runtime/plugin-model-context.ts");
const { contextProviders } = await import("../electron/main/runtime/context-providers.ts");
const { sessionContextCache } = await import("../electron/main/runtime/frozen-plugin-context.ts");
const { preparePluginModelContext, contextAnchor } = await import("../../../packages/agent-runtime/src/plugin-model-context.ts");

function harness() {
  const plugin = {
    manifest: { id: "mem", contributes: { sessionContext: true } }, child: {}, runtimeId: "one",
    permissions: new Set(["agent.modelContext"]), sessionContextKey: "both", sessionContextGeneration: 1,
  };
  const store = new Map();
  const state = { plugin, store, project: "/first", allowed: true, facts: "initial", reads: [], failures: [] };
  const cache = sessionContextCache(async ({ snapshot, ...owner }) => {
    if (state.failCache) throw new Error("private payload");
    const key = JSON.stringify(owner);
    if (snapshot && !store.has(key)) store.set(key, snapshot);
    return store.get(key) ?? null;
  }, (id) => state.failures.push(id));
  const call = async (_plugin, { payload }, signal) => {
    state.reads.push(payload);
    state.signal = signal;
    state.started?.resolve();
    return { text: await state.facts };
  };
  state.create = () => createPluginModelContext({
    isDispatchable: () => true, projectFor: () => state.project, inProject: () => state.allowed,
    providers: () => state.turnProviders ?? [], projectId: async () => undefined, cache,
    sessionProviders: (scope) => contextProviders(new Map([["mem", plugin]]), scope, "sessionContext", call),
  });
  return state;
}

const request = { sessionId: "one", turnId: "turn", window: "", anchor: 1 };
const expected = (text, anchor = 1) => [{ text, anchor, pluginId: "mem" }];

test("a snapshot anchors once, survives a cold restore, and refreshes only at boundaries", async () => {
  const state = harness();
  const model = state.create();
  const initial = await model.read(request);
  assert.deepEqual(initial.references, expected("initial"));
  state.facts = "updated";
  assert.deepEqual(await model.read({ ...request, anchor: 2 }), initial);
  model.end("one", "turn");
  const next = { ...request, turnId: "next", anchor: 2 };
  assert.deepEqual((await model.read(next)).references, initial.references);
  state.plugin.runtimeId = "two";
  const restored = state.create();
  assert.deepEqual((await restored.read(next)).references, initial.references);
  assert.equal(state.reads.length, 1);
  assert.deepEqual((await restored.read({ ...next, sessionId: "two" })).references, expected("updated", 2));
  assert.deepEqual((await restored.read({ ...next, window: "checkpoint", anchor: 0 })).references, expected("updated", 0));
  assert.deepEqual(state.reads.map(({ reason }) => reason), ["initial", "initial", "after_compaction"]);
  state.project = "/second";
  state.facts = "different project";
  assert.deepEqual((await restored.read({ ...request, turnId: "new" })).references, expected(state.facts));
});

test("empty snapshots stay empty and revoked leases cannot warm or resurrect a turn", async () => {
  const state = harness();
  state.facts = "";
  const model = state.create();
  assert.deepEqual((await model.read(request)).references, []);
  state.facts = "new";
  assert.deepEqual((await model.read({ ...request, turnId: "second" })).references, []);
  assert.equal(state.reads.length, 1);
  state.plugin.sessionContextKey = "user";
  const next = { ...request, turnId: "third" };
  const { lease, references } = await model.read(next);
  assert.deepEqual(references, expected("new"));
  const valid = async () => (await model.read({ ...next, verifyLease: lease })).valid;
  assert.equal(await valid(), true);
  state.allowed = false;
  assert.equal(await valid(), false);
  assert.deepEqual((await model.read(next)).references, []);
  state.allowed = true;
  state.plugin.sessionContextGeneration++;
  assert.equal(await valid(), false);
  assert.deepEqual((await model.read(next)).references, []);
  state.plugin.permissions.clear();
  assert.equal((await state.create().read(request)).references, undefined);
  assert.equal(state.reads.length, 2);
});

test("aborted and revoked reads cannot publish; cache errors do not suppress turn context", async () => {
  for (const action of ["abort", "revoke"]) {
    const state = harness();
    const pending = Promise.withResolvers();
    state.facts = pending.promise;
    state.started = Promise.withResolvers();
    const model = state.create();
    const result = model.read(request);
    await state.started.promise;
    if (action === "abort") model.end("one", "turn");
    else state.plugin.permissions.clear();
    pending.resolve("must not publish");
    assert.equal(state.signal.aborted, action === "abort");
    assert.equal((await result).references?.length ?? 0, 0);
    assert.equal(state.store.size, 0);
  }
  const failed = harness();
  failed.failCache = true;
  failed.turnProviders = [{ pluginId: "turn", eligible: () => true, read: async () => "turn data" }];
  const result = await failed.create().read(request);
  assert.deepEqual(result.contributions, [{ pluginId: "turn", text: "turn data" }]);
  assert.deepEqual(result.references, []);
  assert.deepEqual(failed.failures, ["mem"]);
});

test("only outbound copies change; history, tool pairs, budget and user ordinals are preserved", () => {
  const messages = [{ role: "user", content: "original" }, { role: "assistant", content: [] },
    { role: "toolResult", toolCallId: "pair", content: [] }, { role: "user", content: "next" }];
  const model = { contextWindow: 128000, maxTokens: 2000 };
  const context = { messages };
  const facts = expected("memo </plugin-context>", 0);
  const turn = [{ pluginId: "recent", text: "turn context" }];
  assert.equal(contextAnchor(messages), 1);
  const first = preparePluginModelContext(model, { messages: messages.slice(0, 1) }, [], facts);
  const next = preparePluginModelContext(model, context, turn, facts);
  assert.deepEqual(next.messages[0], first.messages[0]);
  assert.match(next.messages[0].content[1].text, /memo \\u003c/);
  assert.equal(next.messages[1], messages[1]);
  assert.equal(next.messages[2], messages[2]);
  assert.match(next.messages[3].content[1].text, /turn context/);
  assert.equal(messages[0].content, "original");
  assert.equal(messages[3].content, "next");
  assert.equal(preparePluginModelContext(model, context, [], expected("absent", 4)), context);
  assert.equal(preparePluginModelContext({ contextWindow: 100 }, context, [], expected("测".repeat(1000))), context);
});
