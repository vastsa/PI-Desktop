import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createPluginModelContext } = await import("../electron/main/runtime/plugin-model-context.ts");
const { contextProviders } = await import("../electron/main/runtime/context-providers.ts");
const { sessionContextCache } = await import("../electron/main/runtime/frozen-plugin-context.ts");
const { preparePluginModelContext, contextAnchor, readAuthorizedContext } = await import("../../../packages/agent-runtime/src/plugin-model-context.ts");

function harness() {
  const plugin = {
    manifest: { id: "mem", contributes: { sessionContext: true } }, child: {}, runtimeId: "one",
    permissions: new Set(["agent.modelContext"]), sessionContextKey: "both", sessionContextGeneration: 1,
  };
  const store = new Map();
  const state = { plugin, store, project: "/first", allowed: true, facts: "initial", reads: [], failures: [] };
  const cache = sessionContextCache(async ({ snapshot, turnId, lease, anchor, ...owner }) => {
    if (state.ended) throw new Error("Unexpected snapshot access after settlement");
    if (state.failCache) throw new Error("private payload");
    const key = JSON.stringify(owner);
    const permit = JSON.stringify([turnId, lease, anchor, key]);
    if (snapshot && !store.has(key)) {
      assert.equal(snapshot.permit, permit);
      store.set(key, { text: snapshot.text, anchor });
    }
    return store.get(key) ?? { permit };
  }, (id) => state.failures.push(id));
  const call = async (_plugin, { payload }, signal) => {
    state.reads.push(payload);
    state.signal = signal;
    state.started?.resolve();
    return { text: await state.facts };
  };
  state.create = () => createPluginModelContext({
    isDispatchable: () => !state.ended, projectFor: () => state.project, inProject: () => state.allowed,
    instructionOwner: id => id === "mem" ? plugin : undefined,
    providers: () => state.turnProviders ?? [], projectId: async () => undefined, cache,
    sessionProviders: (scope) => contextProviders(new Map([["mem", plugin]]), scope, "sessionContext", call),
  });
  return state;
}

const request = { sessionId: "one", turnId: "turn", window: "", anchor: 1 };
const warming = { sessionId: request.sessionId, turnId: request.turnId };
const expected = (text, anchor = 1) => [{ text, anchor, pluginId: "mem" }];

test("after settlement only a read-only warming check can succeed, never a snapshot dispatch", async () => {
  const state = harness();
  const model = state.create();
  const { lease } = await model.read(request);
  state.ended = true;
  model.end(request.sessionId, request.turnId);
  const verify = { ...warming, verifyLease: lease };
  const result = await model.read(verify);
  assert.equal(JSON.stringify(state.reads).includes("permit"), false);
  assert.equal(result.valid, true);
  assert.deepEqual(result.contributions, []);
  assert.equal(result.references, undefined);
  for (const input of [request, { ...verify, window: "next" }, { ...verify, anchor: 2 }, { ...verify, verifyLease: null }]) {
    assert.equal((await model.read(input)).valid, false);
  }
  state.allowed = false;
  assert.equal((await model.read(verify)).valid, false);
  assert.equal(state.reads.length, 1);
  assert.equal(state.store.size, 1);
  assert.deepEqual(state.failures, []);
});

test("an unavailable authorization bridge is distinct from revocation and preserves cancellation", async () => {
  const input = { ...request, instructionOwners: [{ pluginId: "mem", runtimeId: "one:1" }] };
  const failure = new TypeError("private transport details");
  const offline = async () => { throw failure; };
  await assert.rejects(readAuthorizedContext(offline, input), error =>
    error.phase === "request-preparation" && error.cause === failure && !error.message.includes("private"));
  await assert.rejects(readAuthorizedContext(() => { throw failure; }, input), { phase: "request-preparation", cause: failure });
  await assert.rejects(readAuthorizedContext(undefined, input), { phase: "request-preparation" });
  await assert.rejects(readAuthorizedContext(offline, input, AbortSignal.abort()), { name: "AbortError" });
  assert.equal(await readAuthorizedContext(offline, request), undefined);
});

test("trusted guidance requires a live scoped extension on dispatch, retries and warming", async () => {
  const input = { ...request, instructionOwners: [{ pluginId: "mem", runtimeId: "one:1" }] };
  const warm = { ...warming, instructionOwners: input.instructionOwners };
  for (const change of ["scope", "permission", "process", "policy", "disposing"]) {
    const state = harness();
    state.plugin.permissions.add("agent.extension");
    const { read } = state.create();
    const { lease } = await readAuthorizedContext(read, input);
    for (const verifyLease of ["", lease]) assert.equal((await read({ ...warm, verifyLease })).valid, true);
    if (change === "scope") state.allowed = false;
    if (change === "permission") state.plugin.permissions.delete("agent.extension");
    if (change === "process") state.plugin.runtimeId = "replacement";
    if (change === "policy") state.plugin.sessionContextGeneration++;
    if (change === "disposing") state.plugin.disposing = true;
    for (const verifyLease of ["", lease]) assert.equal((await read({ ...warm, verifyLease })).valid, false);
    await assert.rejects(readAuthorizedContext(read, input));
  }
  await assert.rejects(readAuthorizedContext(async () => undefined, input));
  const pending = harness();
  pending.plugin.permissions.add("agent.extension");
  pending.started = Promise.withResolvers();
  const facts = Promise.withResolvers();
  pending.facts = facts.promise;
  const attempt = readAuthorizedContext(pending.create().read, input);
  await pending.started.promise;
  pending.plugin.permissions.delete("agent.extension");
  facts.resolve("late");
  await assert.rejects(attempt);
});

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
  const valid = async () => (await model.read({ ...warming, turnId: next.turnId, verifyLease: lease })).valid;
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
