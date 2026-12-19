import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import i18n from "i18next";
import { IPC } from "@pi-desktop/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const a = "session-a";
const b = "session-b";
const parent = { id: "parent-a", sessionId: a, modeId: "loop", state: "paused", stageId: "main", revision: 1 };
const child = { ...parent, id: "child-a", parentRunId: parent.id, nestedKind: "staged", state: "running" };
const row = (id, fields = {}) => ({ id, sessionId: a, content: id, position: 1, createdAt: "2026-10-13T00:00:00Z", ...fields });
const draft = { text: "Follow up", fileReferences: [{ path: "/scratch/notes.txt", name: "notes.txt", kind: "file" }] };
const ok = (data) => ({ ok: true, data });
const failure = (code) => ({ ok: false, error: { code, message: "Raw backend error" } });

async function renderer(t) {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false, logLevel: "silent",
    server: { middlewareMode: true, hmr: false, ws: false }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] }, esbuild: { jsx: "automatic" },
  });
  const previousWindow = globalThis.window;
  const entries = new Map();
  const listeners = new Map();
  const calls = [];
  const toasts = [];
  const overrides = new Map();
  const defaultInvoke = (channel, payload) => {
    if (channel === IPC.invoke.agentQueuePush) {
      const queuedStaged = payload.startGoal || state.sessions.find(({ id }) => id === payload.sessionId)?.mode === "loop";
      const entry = row(`queue-${calls.length}`, { ...payload, queuedStaged });
      entries.set(payload.sessionId, [...(entries.get(payload.sessionId) ?? []), entry]);
      return ok(entry);
    }
    if (channel === IPC.invoke.agentQueueList) return ok({ entries: entries.get(payload.sessionId) ?? [] });
    if (channel === IPC.invoke.agentQueuePrioritize) return ok({ immediate: "appended" });
    if (channel === IPC.invoke.agentSteer || channel === IPC.invoke.agentPrompt) return ok({ accepted: true, turnId: "turn" });
    if (channel === IPC.invoke.modesCatalog) return ok(catalog);
    if (channel === IPC.invoke.modesRunListOpen) return ok({ runs: [] });
    throw new Error(`Unexpected IPC: ${channel}`);
  };
  globalThis.window = { piDesktop: {
    invoke: async (channel, payload) => {
      calls.push([channel, payload]);
      return (overrides.get(channel) ?? ((value) => defaultInvoke(channel, value)))(payload);
    },
    on: (channel, listener) => {
      listeners.set(channel, listener);
      return () => listeners.delete(channel);
    },
  } };
  t.after(async () => {
    globalThis.window = previousWindow;
    await server.close();
  });
  // Load the real locale source so this renderer suite does not depend on a package build.
  const { default: zhCN } = await server.ssrLoadModule("/../../packages/i18n/src/locales/zh-CN/index.ts");
  await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: zhCN } } });
  const { createQueueSlice } = await server.ssrLoadModule("/src/stores/slices/queue-slice.ts");
  const { createModeSelectionLock } = await server.ssrLoadModule("/src/stores/runtime/mode-selection-lock.ts");
  const { messageErrorFromUnknown, withoutRecordKey } = await server.ssrLoadModule("/src/stores/helpers/store-helpers.ts");
  const modes = await server.ssrLoadModule("/src/features/modes/modes-store.ts");
  const catalog = {
    directory: "/scratch/modes", diagnostics: [], modes: [
      { id: "goal", source: "builtin", label: "Goal", available: true, enabled: true, hasStageTransition: true },
      { id: "loop", source: "user", label: "Self-loop", available: true, enabled: true, stageCount: 1, hasStageTransition: true },
      { id: "solo", source: "user", label: "Single", available: true, enabled: true, stageCount: 1, staged: true },
    ],
  };
  modes.setModeCatalog(catalog);
  const { useComposerSubmit } = await server.ssrLoadModule("/src/features/chat/composer/hooks/useComposerSubmit.ts");
  const { ComposerStatus } = await server.ssrLoadModule("/src/features/chat/composer/ComposerStatus.tsx");
  const set = (patch) => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; };
  let state = {
    activeSessionId: a,
    sessions: [{ id: a, title: "Task A", mode: "loop" }, { id: b, title: "Task B", mode: "loop" }],
    runningSessions: {}, queuedPrompts: {}, pendingPlans: {}, messages: [], latestTurnResults: {}, sessionOutcomes: {},
    agentStatuses: { [a]: { currentTurnId: "parent-turn" } },
    showToast: (message, options) => toasts.push({ message, options }),
    async refreshSessions() {}, rememberModel() {},
  };
  const slice = createQueueSlice({
    get: () => state, set, messageErrorFromUnknown, withoutRecordKey,
    assistantErrorMessage: () => assert.fail("Admission errors must be toasts, not failed turns"),
    runtime: {
      sessionModeSelections: new Map(), modeSelectionLock: createModeSelectionLock(),
      submittedComposerDrafts: new Map(), sessionTranscriptCache: new Map(),
      insertOptimisticUserMessage(sessionId, message) {
        if (sessionId === state.activeSessionId) set({ messages: [...state.messages, message] });
      },
      retractOptimisticUserMessage(sessionId, message) {
        if (sessionId === state.activeSessionId) set({ messages: state.messages.filter((row) => row !== message) });
      },
      mergeSessionConfiguration: (_, next) => next,
      pendingSessionConfigurations: new Map(),
    },
    promptAttachmentsFromDraft: (files) => files,
    viewingSessionIdForPrompt: () => a,
    flushPendingSessionConfiguration: async () => {},
  });
  set(slice);
  const setMode = (id, mode) => set({ sessions: state.sessions.map((session) => session.id === id ? { ...session, mode } : session) });
  const submit = async (steering, initial = draft) => {
    let current = initial;
    await useComposerSubmit({
      ...slice, value: initial.text, draftKey: a, activeSessionId: a, modelReady: true,
      sendBlocked: false, localCommandsAllowed: false, activeFileReferences: [], queuedPrompts: state.queuedPrompts[a] ?? [],
      t: i18n.t.bind(i18n), showToast: state.showToast, invalidateComposerTransforms() {},
      draft: {
        ref: { current: null }, draftRevision: () => 1, draftSnapshot: () => initial,
        clearDraftForKey: () => { current = null; }, restoreDraftForKey: (_, snapshot) => { current = snapshot; },
      },
    }).submit(steering);
    return current;
  };
  return { server, entries, listeners, calls, toasts, overrides, modes, slice, set, setMode, submit, zhCN,
    state: () => state,
    replaceQueue(sessionId, queued) {
      entries.set(sessionId, queued);
      slice.applyQueueChanged({ sessionId, entries: queued });
    },
    renderQueue() {
      return renderToStaticMarkup(createElement(ComposerStatus, {
        ...slice, t: (key) => key, queuedPrompts: state.queuedPrompts[a] ?? [], droppedDirectories: [],
      }));
    },
  };
}

test("a self-transition queues under an open parent, locks as soon as pending, and blocks immediate and new Goal sends", async (t) => {
  const r = await renderer(t);
  r.modes.applyModeRun(a, parent);
  let acknowledge;
  r.overrides.set(IPC.invoke.agentQueuePush, (payload) => new Promise((resolve) => {
    acknowledge = () => {
      const entry = row("staged", { ...payload, queuedModeId: "loop", queuedStaged: true });
      r.entries.set(a, [entry]);
      resolve(ok(entry));
    };
  }));
  const saving = r.submit(false);
  assert.equal(r.calls.some(([channel]) => channel === IPC.invoke.agentQueuePush), true);
  assert.equal(await r.slice.sendPrompt("Another draft while saving"), false);
  assert.equal(r.toasts.at(-1).message, r.zhCN.chat.modeNestedStagedLocked);
  assert.equal(await r.slice.enqueuePrompt("Another stage immediately"), false);
  acknowledge();
  assert.equal(await saving, null);
  r.set({ runningSessions: { [a]: true } });
  r.setMode(a, "goal");
  assert.deepEqual(await r.submit(true), draft);
  assert.deepEqual(await r.submit(false), draft);
  assert.equal(r.toasts.at(-1).message, r.zhCN.chat.modeNestedStagedLocked);
  assert.equal(r.calls.some(([channel]) => channel === IPC.invoke.agentSteer || channel === IPC.invoke.agentPrompt), false);
  assert.match(r.renderQueue(), /aria-label="chat\.sendNowStagedUnavailable"[^>]*disabled/);
  await r.slice.sendQueuedNow("staged");
  assert.equal(r.calls.some(([channel]) => channel === IPC.invoke.agentQueuePrioritize), false);
  await r.submit(true, { text: "", fileReferences: [] });
  assert.equal(r.toasts.at(-1).message, r.zhCN.chat.sendNowStagedUnavailable);
  assert.equal(r.calls.some(([channel]) => channel === IPC.invoke.agentQueuePrioritize), false);
  r.replaceQueue(a, [row("staged", { queuedStaged: true }), row("ordinary", { queuedModeId: "solo", queuedStaged: false })]);
  await r.submit(true, { text: "", fileReferences: [] });
  assert.deepEqual(r.calls.find(([channel]) => channel === IPC.invoke.agentQueuePrioritize)?.[1], {
    turnId: "ordinary", sessionId: a, expectedTurnId: "parent-turn", composerMode: "solo",
  }, "promotion uses the row’s captured mode instead of the selected Goal");
});

test("run pushes lock only their own session without an overlay, and single-stage immediate input carries no mode", async (t) => {
  const r = await renderer(t);
  const { startModesSync } = await r.server.ssrLoadModule("/src/features/modes/modes-sync.ts");
  t.after(startModesSync());
  const push = r.listeners.get(IPC.event.modesChanged);
  push({ sessionId: a, run: parent });
  r.set({ runningSessions: { [a]: true } });
  assert.deepEqual(await r.submit(true), draft);
  assert.equal(r.toasts.at(-1).message, r.zhCN.chat.sendNowStagedUnavailable);
  push({ sessionId: a, run: child });
  assert.equal(r.modes.useModesStore.getState().runs[a].length, 2, "same-mode parent and nested run coexist");
  assert.deepEqual(await r.submit(false), draft);
  assert.equal(await r.slice.sendPrompt("Independent session", draft, b), true);
  push({ sessionId: b, run: { ...child, id: "child-b", parentRunId: "parent-b", sessionId: b } });
  assert.equal(await r.slice.sendPrompt("Background session locked", draft, b), false);
  r.setMode(a, "solo");
  assert.equal(await r.submit(true), null);
  const [, steer] = r.calls.find(([channel]) => channel === IPC.invoke.agentSteer);
  assert.equal("composerMode" in steer, false);
  assert.equal(steer.expectedTurnId, "parent-turn");
  push({ sessionId: a, run: { ...parent, revision: 2, workflowDecision: { kind: "approval" } } });
  assert.equal(await r.submit(true), null, "approval keeps ordinary input in the normal queue");
  assert.equal(r.toasts.at(-1).message, r.zhCN.chat.sendNowWorkflowWaiting);
  assert.equal(r.calls.filter(([channel]) => channel === IPC.invoke.agentSteer).length, 1);
  r.setMode(a, "loop");
  push({ sessionId: a, run: { ...child, state: "stopped", revision: 2 } });
  assert.equal(await r.submit(false), null);
});

test("queue capacity is per-session and backend admission errors retain drafts", async (t) => {
  const r = await renderer(t);
  r.setMode(a, "solo");
  r.set({ runningSessions: { [a]: true, [b]: true } });
  r.replaceQueue(a, Array.from({ length: 10 }, (_, i) => row(`queued-${i}`, i === 0 ? { priority: 1 } : {})));
  assert.deepEqual(await r.submit(false), draft);
  assert.equal(r.toasts.at(-1).message, r.zhCN.chat.modeQueueFull);
  assert.equal(r.calls.length, 0);
  assert.equal(await r.slice.enqueuePrompt("Queue elsewhere", draft, b), true);
  assert.equal(await r.submit(true), null, "capacity only affects queue admission");
  const priorMessages = r.state().messages;
  r.overrides.set(IPC.invoke.agentSteer, () => ok({ accepted: false, turnId: "parent-turn" }));
  assert.deepEqual(await r.submit(true), draft, "a refused append restores the draft");
  assert.deepEqual(r.state().messages, priorMessages, "a refused append leaves no optimistic message behind");
  r.replaceQueue(a, []);
  r.overrides.set(IPC.invoke.agentQueuePush, () => failure("MODE_QUEUE_FULL"));
  assert.deepEqual(await r.submit(false), draft);
  assert.equal(r.toasts.at(-1).message, r.zhCN.chat.modeQueueFull);
  assert.equal(r.state().queuedPrompts[a], undefined);
  r.setMode(a, "goal");
  r.set({ runningSessions: {} });
  r.overrides.set(IPC.invoke.agentPrompt, () => failure("MODE_NESTED_STAGED_LOCKED"));
  assert.deepEqual(await r.submit(false), draft);
  assert.equal(r.toasts.at(-1).message, r.zhCN.chat.modeNestedStagedLocked);
  assert.equal(r.state().sessions.find(({ id }) => id === a).mode, "goal");
  assert.equal(r.state().runningSessions[a], false);
  assert.deepEqual(r.state().latestTurnResults, {});
});
