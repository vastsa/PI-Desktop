import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSessionSlice } = await import("../src/stores/slices/session-slice.ts");
const { createSessionCoordination } = await import("../src/stores/runtime/session-coordination.ts");
const { createSessionRuntime } = await import("../src/stores/runtime/session-runtime.ts");
const { api } = await import("../src/lib/api.ts");
const { withoutRecordKey } = await import("../src/stores/helpers/store-helpers.ts");

function buildStore(syncProjection = false) {
  let state = {
    activeSessionId: "session",
    sessions: [{ id: "session", mode: "agent" }],
    runningSessions: {},
    pendingPlans: {},
    sessionMeta: {},
    planningStates: {},
    retainedTranscripts: {},
    retainedSessionIds: [],
    sessionHistory: {},
    navStack: [],
    navIndex: -1,
    settings: {},
    providers: [],
    recentModels: [],
    messages: [],
    acknowledgeSessionOutcome: () => Promise.resolve(),
    restorePendingPlan: () => {},
    restorePendingInteractive: () => {},
    showToast: () => {},
  };
  const access = {
    get: () => state,
    set: patch => {
      const previous = state;
      state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
      if (syncProjection) runtime.syncTranscriptProjection(state, previous);
    },
  };
  const runtime = createSessionRuntime(access);
  const coordination = createSessionCoordination({ ...access, runtime, withoutRecordKey });
  const slice = createSessionSlice({ ...access, runtime, ...coordination });
  return { stateRef: () => state, runtime, slice, access };
}

test("a warm re-select does not commit a detail window a concurrent idle edit superseded", async t => {
  const stored = { id: "answer", role: "assistant", content: "before edit" };
  const edited = [{ ...stored, content: "after edit" }];
  const { stateRef, runtime, slice } = buildStore();
  runtime.cacheSessionTranscript("session", [stored], { messageStart: 0, hasMoreBefore: false });
  let finish;
  t.mock.method(api, "getSession", () => new Promise(resolve => { finish = resolve; }));
  const selecting = slice.selectSession("session");
  await new Promise(resolve => setImmediate(resolve));
  // The idle edit writers (deleteMessage / activateMessageRevision) replace
  // the cache entry and the visible transcript while the read is in flight.
  runtime.cacheSessionTranscript("session", edited, { messageStart: 0, hasMoreBefore: false });
  stateRef().messages = edited;
  finish({ session: { id: "session", messages: [stored], messageStart: 0, hasMoreBefore: false } });
  await selecting;
  assert.equal(runtime.sessionTranscriptCache.get("session"), edited, "the newer edit cache survives");
  assert.equal(stateRef().messages, edited, "the visible transcript keeps the edit");
  assert.deepEqual(stateRef().sessionHistory.session, { messageStart: 0, hasMoreBefore: false },
    "the window stays the edit writer's, not the stale read's");
  assert.equal(stateRef().selectingSessionId, undefined, "the selection still completes");
});

test("an uneventful warm re-select still hydrates the read window", async t => {
  const saved = { id: "answer", role: "assistant", content: "saved answer" };
  const { stateRef, runtime, slice } = buildStore();
  t.mock.method(api, "getSession", async () => ({
    session: { id: "session", messages: [saved], messageStart: 5, hasMoreBefore: true },
  }));
  await slice.selectSession("session");
  assert.deepEqual(stateRef().messages, [saved]);
  assert.deepEqual(runtime.sessionTranscriptCache.get("session"), [saved]);
  assert.deepEqual(stateRef().sessionHistory.session,
    { messageStart: 5, hasMoreBefore: true, contentLimited: true });
  assert.equal(stateRef().selectingSessionId, undefined);
});

test("a running session still merges its live tail over the detail window", async t => {
  const saved = { id: "prompt", role: "user", content: "question" };
  const streamed = { id: "live", role: "assistant", content: "partial", status: "streaming" };
  const { stateRef, runtime, slice } = buildStore();
  stateRef().runningSessions.session = true;
  runtime.cacheSessionTranscript("session", [saved, streamed], { messageStart: 0, hasMoreBefore: false });
  let finish;
  t.mock.method(api, "getSession", () => new Promise(resolve => { finish = resolve; }));
  const selecting = slice.selectSession("session");
  await new Promise(resolve => setImmediate(resolve));
  const tailed = [saved, streamed, { id: "tail", role: "assistant", content: "more" }];
  // Streaming events land in the store projection first; the cache boundary
  // mirrors them (syncTranscriptProjection).
  stateRef().messages = tailed;
  runtime.cacheSessionTranscript("session", tailed, { messageStart: 0, hasMoreBefore: false });
  finish({ session: { id: "session", messages: [saved] } });
  await selecting;
  assert.equal(runtime.sessionTranscriptCache.get("session").length, 3, "the live tail survives for running sessions");
  assert.equal(stateRef().messages.length, 3);
});

test("a cold first read also keeps an idle edit that lands during the read", async t => {
  // No cache entry exists when the read starts, so the pre-read capture is
  // undefined. An edit that lands in the window moves the cache from
  // undefined to the edit writer's entry — the same movement the #2233
  // runtime guard catches with a plain `!== previous`; the caller guard must
  // not require a defined capture to see it.
  const stored = { id: "answer", role: "assistant", content: "before edit" };
  const edited = [{ ...stored, content: "after edit" }];
  const { stateRef, runtime, slice } = buildStore();
  let finish;
  t.mock.method(api, "getSession", () => new Promise(resolve => { finish = resolve; }));
  const selecting = slice.selectSession("session");
  await new Promise(resolve => setImmediate(resolve));
  runtime.cacheSessionTranscript("session", edited, { messageStart: 0, hasMoreBefore: false });
  stateRef().messages = edited;
  finish({ session: { id: "session", messages: [stored], messageStart: 0, hasMoreBefore: false } });
  await selecting;
  assert.equal(runtime.sessionTranscriptCache.get("session"), edited, "the edit cache survives the cold read");
  assert.equal(stateRef().messages, edited, "the visible transcript keeps the edit");
  assert.equal(stateRef().selectingSessionId, undefined, "the selection still completes");
});

test("a cold first read without edits still hydrates the detail window", async t => {
  // The runtime caches this read's own detail (nothing moved before it), so
  // the guard trips on that self-write and falls back to the cache entry —
  // the same content the plain path would have committed.
  const saved = { id: "answer", role: "assistant", content: "saved answer" };
  const { stateRef, runtime, slice } = buildStore();
  t.mock.method(api, "getSession", async () => ({
    session: { id: "session", messages: [saved], messageStart: 5, hasMoreBefore: true },
  }));
  await slice.selectSession("session");
  assert.deepEqual(stateRef().messages, [saved]);
  assert.deepEqual(runtime.sessionTranscriptCache.get("session"), [saved]);
  assert.deepEqual(stateRef().sessionHistory.session,
    { messageStart: 5, hasMoreBefore: true, contentLimited: true });
});

test("an idle edit that lands during workspace alignment survives the detail commit", async t => {
  // The read starts before selectSession aligns the workspace; an edit made
  // while the project activates is just as stale-making as one made while
  // the read itself is in flight.
  const stored = { id: "answer", role: "assistant", content: "before edit" };
  const edited = [{ ...stored, content: "after edit" }];
  const { stateRef, runtime, slice } = buildStore();
  stateRef().sessions = [{ id: "session", mode: "agent", projectPath: "/project" }];
  runtime.cacheSessionTranscript("session", [stored], { messageStart: 0, hasMoreBefore: false });
  stateRef().messages = runtime.sessionTranscriptCache.get("session");
  t.mock.method(api, "getSession", async () => ({
    session: { id: "session", messages: [stored], messageStart: 0, hasMoreBefore: false },
  }));
  stateRef().activateProject = async () => {
    runtime.cacheSessionTranscript("session", edited, { messageStart: 0, hasMoreBefore: false });
    stateRef().messages = edited;
    stateRef().activeProjectPath = "/project";
    return { path: "/project" };
  };
  await slice.selectSession("session");
  assert.equal(runtime.sessionTranscriptCache.get("session"), edited, "the edit cache survives");
  assert.equal(stateRef().messages, edited, "the visible transcript keeps the edit");
});

test("selecting a retained background pane still hydrates the fresh detail", async t => {
  // selectSession commits the retained pane itself before the read settles;
  // that self-write must not be mistaken for a superseding edit.
  const retained = [{ id: "answer", role: "assistant", content: "retained" }];
  const fresh = [{ id: "answer", role: "assistant", content: "fresh" }];
  const { stateRef, runtime, slice } = buildStore();
  stateRef().activeSessionId = "other";
  stateRef().sessions = [{ id: "session", mode: "agent" }, { id: "other", mode: "agent" }];
  stateRef().retainedTranscripts = { session: retained };
  Object.assign(stateRef(), {
    workPanelOpen: false,
    workPanelTabs: [],
    activeWorkPanelTabId: null,
    workPanelContexts: {},
  });
  t.mock.method(api, "getSession", async () => ({
    session: { id: "session", messages: fresh, messageStart: 0, hasMoreBefore: false },
  }));
  await slice.selectSession("session");
  assert.equal(stateRef().activeSessionId, "session");
  assert.deepEqual(stateRef().messages, fresh);
  assert.deepEqual(runtime.sessionTranscriptCache.get("session"), fresh);
});

function previewStore() {
  const f = buildStore(true);
  Object.assign(f.stateRef(), {
    activeSessionId: "other", workPanelOpen: false, workPanelTabs: [],
    activeWorkPanelTabId: null, workPanelContexts: {},
  });
  return f;
}

function page(id, length, width = 1) {
  const messages = Array.from({ length }, (_, i) => ({
    id: String(500 - length + i), role: "assistant", content: "x".repeat(width),
  }));
  return { session: { id, messages, messageStart: 500 - length, hasMoreBefore: true, messageCount: 500 } };
}

test("selection can paint a completed preview but still reads the normal page", async t => {
  const { runtime, slice, stateRef } = previewStore();
  const normal = Promise.withResolvers();
  const limits = [];
  t.mock.method(api, "getSession", async (id, { messageLimit }) => {
    limits.push(messageLimit);
    return limits.length === 1 ? page(id, messageLimit) : normal.promise;
  });
  await slice.prefetchSession("session");
  const selecting = slice.selectSession("session");
  assert.deepEqual(limits, [30, 100]);
  assert.equal(stateRef().messages.length, 30);
  assert.equal(stateRef().sessionHistory.session.messageStart, 470);
  normal.resolve(page("session", 100));
  await selecting;
  assert.equal(stateRef().messages.length, 100);
  assert.equal(runtime.sessionTranscriptCache.get("session").length, 100);
  assert.equal(stateRef().sessionHistory.session.messageStart, 400);
});

test("selection bypasses an in-flight preview and a late preview cannot replace an edit", async t => {
  const { runtime, slice, stateRef } = previewStore();
  const preview = Promise.withResolvers();
  const limits = [];
  t.mock.method(api, "getSession", async (id, { messageLimit }) => {
    limits.push(messageLimit);
    return limits.length === 1 ? preview.promise : page(id, messageLimit);
  });
  const loading = slice.prefetchSession("session");
  const selecting = slice.selectSession("session");
  assert.deepEqual(limits, [30, 100]);
  await selecting;
  assert.equal(stateRef().messages.length, 100);
  const edit = [{ id: "499", role: "assistant", content: "edited" }];
  runtime.cacheSessionTranscript("session", edit);
  preview.resolve(page("session", 30));
  await loading;
  assert.equal(runtime.sessionTranscriptCache.get("session"), edit);
  assert.equal(runtime.sessionPreviews.take("session"), undefined);
});

test("previews keep visited history and bound both count and nested payload size", async t => {
  const { runtime, slice } = previewStore();
  const visited = page("visited", 100).session.messages;
  runtime.cacheSessionTranscript("visited", visited);
  t.mock.method(api, "getSession", async (id, { messageLimit }) => {
    const detail = page(id, messageLimit);
    if (id.startsWith("heavy")) detail.session.messages[0].toolResult = { text: "a".repeat(600_000) };
    return detail;
  });
  for (let i = 0; i < 20; i++) await slice.prefetchSession(String(i));
  assert.equal(runtime.sessionTranscriptCache.get("visited"), visited);
  assert.equal(runtime.sessionPreviews.take("15"), undefined);
  for (let i = 16; i < 20; i++) assert.equal(runtime.sessionPreviews.take(String(i)).messages.length, 30);
  await slice.prefetchSession("heavy1");
  await slice.prefetchSession("heavy2");
  assert.equal(runtime.sessionPreviews.take("heavy1"), undefined);
  assert.equal(runtime.sessionPreviews.take("heavy2").messages.length, 30);
});

test("duplicate previews share a slot, extra reads are skipped and invalidated replies stay gone", async t => {
  const { createProjectSlice } = await import("../src/stores/slices/project-slice.ts");
  const { runtime, slice, stateRef, access } = previewStore();
  Object.assign(stateRef(), {
    pendingAsks: {}, pendingPermissions: {}, askDrafts: {}, refreshSessions: async () => {},
  });
  const projects = createProjectSlice({ ...access, runtime, withoutRecordKey, persistCurrentSidebar() {} });
  t.mock.method(api, "deleteSession", async () => {});
  t.mock.method(api, "pluginViewClose", async () => {});
  const gates = [];
  t.mock.method(api, "getSession", id => {
    const gate = Promise.withResolvers();
    gates.push({ id, ...gate });
    return gate.promise;
  });
  stateRef().sessions.push({ id: "a", mode: "agent" });
  const loading = ["a", "a", "b", "c"].map(id => slice.prefetchSession(id));
  assert.deepEqual(gates.map(g => g.id), ["a", "b"]);
  await projects.deleteSession("a");
  gates[0].resolve(page("a", 30));
  gates[1].resolve(page("b", 0));
  await Promise.all(loading);
  assert.equal(runtime.sessionPreviews.take("a"), undefined);
  assert.equal(runtime.sessionPreviews.take("b"), undefined);
  const retry = slice.prefetchSession("b");
  gates[2].resolve(page("b", 30));
  await retry;
  assert.equal(runtime.sessionPreviews.take("b").messages.length, 30);
});
