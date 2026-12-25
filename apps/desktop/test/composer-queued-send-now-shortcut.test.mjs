import assert from "node:assert/strict";
import test from "node:test";
import { IPC } from "@pi-desktop/shared";
import { slotSsr } from "./helpers/slot-ssr.mjs";

const sessionId = "session-a";
const row = { id: "waiting", sessionId, content: "ordinary", createdAt: "2026-01-01T00:00:00Z" };
const image = { kind: "image", path: "/scratch/photo.png", name: "photo.png" };

test("the steer shortcut acts only on the draft; only Send now promotes a waiting row", async (t) => {
  const ssr = await slotSsr(t);
  const { useComposerSubmit } = await ssr.load("/src/features/chat/composer/hooks/useComposerSubmit.ts");
  const { useAppStore } = await ssr.load("/src/stores/app-store.ts");
  const previousWindow = globalThis.window;
  t.after(() => { globalThis.window = previousWindow; });
  const calls = [];
  let reject = false;
  let degraded = false;
  let entries = [row];
  globalThis.window = { piDesktop: { invoke: async (channel, request) => {
    if (channel === IPC.invoke.agentQueueList) return { ok: true, data: { entries } };
    if (channel === IPC.invoke.composerCommands) return { ok: true, data: { commands: [
      { name: "compact", title: "Compact", kind: "builtin", id: "builtin.agent.compact" },
      { name: "goal", title: "Goal", kind: "builtin", id: "builtin.task.goal" },
    ] } };
    if (channel === IPC.invoke.composerImportFiles) return { ok: true, data: { files: request.adopt.map((path) => ({
      kind: "image", path: `/scratch/${path.split(":").pop()}.png`, name: "pasted.png",
    })) } };
    calls.push([channel, request]);
    if (reject) return { ok: false, error: { code: "CONFLICT", message: "not accepted" } };
    if (channel === IPC.invoke.agentQueuePush) return { ok: true, data: {
      ...row, ...request, id: "new", ...(degraded ? { promotion: "degraded" } : {}),
    } };
    if (channel === IPC.invoke.agentQueuePrioritize) return { ok: true, data: {} };
    if (channel === IPC.invoke.agentSteer) return { ok: true, data: { accepted: true, turnId: "turn" } };
    throw new Error(`Unexpected IPC: ${channel}`);
  } } };
  const session = { id: sessionId, source: "desktop", title: "Task" };
  useAppStore.setState({ activeSessionId: sessionId, sessions: [session], showToast() {} });
  const state = useAppStore.getState();
  state.applyQueueChanged({ sessionId, entries });
  const restored = [];
  const accepted = [];
  const submit = (value, fileReferences = [], options = {}, steering = false, altEnter = true) => {
    const controller = useComposerSubmit({
      value, draftKey: sessionId, activeSessionId: sessionId,
      modelReady: true, sendBlocked: false, steeringAllowed: true,
      invalidateComposerTransforms() {}, pasting: false, activeFileReferences: fileReferences,
      t: (key) => key, showToast() {},
      sendPrompt: state.sendPrompt, steerPrompt: state.steerPrompt,
      draft: {
        ref: { current: null }, draftRevision: () => 1,
        draftSnapshot: (text) => ({ text, fileReferences }),
        clearDraftForKey() {}, restoreDraftForKey: (_, snapshot) => restored.push(snapshot),
      },
      recordHistory: snapshot => accepted.push(snapshot),
      ...options,
    });
    return controller.submit(steering === true, altEnter && steering !== true);
  };

  await t.test("empty, whitespace and blocked drafts never touch the queue", async () => {
    await submit("");
    await submit("   ");
    await submit("blocked", [], { sendBlocked: true });
    useAppStore.setState({ runningSessions: { [sessionId]: true }, agentStatuses: { [sessionId]: { currentTurnId: "turn" } } });
    await submit("blocked", [], { steeringAllowed: false, expertConfirmationPending: true }, true);
    useAppStore.setState({ runningSessions: {}, agentStatuses: {} });
    assert.deepEqual(calls.splice(0), []);
    await state.sendQueuedNow(row.id);
    assert.deepEqual(calls.splice(0), [[IPC.invoke.agentQueuePrioritize, { turnId: row.id }]]);
    state.applyQueueChanged({ sessionId, entries });
  });
  await t.test("with no active turn and a waiting queue, Alt+Enter promotes only the new draft at priority", async () => {
    useAppStore.setState({ runningSessions: {}, agentStatuses: {} });
    await submit("correction", [image]);
    const sent = calls.splice(0);
    assert.deepEqual(sent.map(([channel]) => channel), [IPC.invoke.agentQueuePush]);
    assert.equal(sent[0][1].immediateSend, true);
    assert.equal(sent[0][1].sessionId, sessionId);
    assert.deepEqual(sent[0][1].attachments, [image]);
    assert.deepEqual(accepted.pop(), { text: "correction", fileReferences: [image] });
  });
  await t.test("a valid foreground turn takes precedence over the existing queue and pending steering", async () => {
    useAppStore.setState({ runningSessions: { [sessionId]: true }, agentStatuses: {
      [sessionId]: { currentTurnId: "turn", activity: { phase: "steering-pending", since: 1 } },
    } });
    await submit("again", [], {}, true);
    const sent = calls.splice(0);
    assert.deepEqual(sent.map(([channel]) => channel), [IPC.invoke.agentSteer]);
    assert.equal(sent[0][1].expectedTurnId, "turn");
    assert.equal(sent[0][1].content, "again");
    reject = true;
    await submit("declined", [image], {}, true);
    reject = false;
    assert.deepEqual(calls.splice(0).map(([channel]) => channel), [IPC.invoke.agentSteer]);
    assert.deepEqual(restored.pop(), { text: "declined", fileReferences: [image] });
    await state.sendPrompt("ordinary follow-up");
    const ordinary = calls.splice(0);
    assert.deepEqual(ordinary.map(([channel]) => channel), [IPC.invoke.agentQueuePush]);
    assert.ok(!Object.hasOwn(ordinary[0][1], "immediateSend"));
    useAppStore.setState({ runningSessions: {}, agentStatuses: {} });
  });
  entries = [];
  state.applyQueueChanged({ sessionId, entries });
  await t.test("a pending report after agent_end has no current turn, queue, or live task metadata", async () => {
    useAppStore.setState({ runningSessions: { [sessionId]: true }, agentStatuses: {}, isRunning: true });
    restored.length = accepted.length = 0;
    reject = true;
    await submit("retry", [image], {}, true);
    reject = false;
    const sent = calls.splice(0);
    assert.deepEqual(sent.map(([channel]) => channel), [IPC.invoke.agentQueuePush]);
    assert.equal(sent[0][1].immediateSend, true);
    assert.deepEqual(restored, [{ text: "retry", fileReferences: [image] }]);
    assert.deepEqual(accepted, []);
    assert.equal(useAppStore.getState().queuedPrompts[sessionId], undefined);
    await submit("retry", [image], {}, true);
    assert.equal(calls.splice(0)[0]?.[1].immediateSend, true);
    useAppStore.setState({ runningSessions: {}, isRunning: false });
  });
  await t.test("idle Alt+Enter keeps slash dispatch and model-ready checks before promoting", async () => {
    useAppStore.setState({ runningSessions: {}, agentStatuses: {}, isRunning: false });
    state.applyQueueChanged({ sessionId, entries: [row] });
    await submit("needs model", [], { modelReady: false });
    assert.deepEqual(calls.splice(0), []);
    let compacted = 0;
    const compactContext = useAppStore.getState().compactContext;
    useAppStore.setState({ compactContext: async () => { compacted += 1; } });
    try {
      await submit("/compact");
    } finally {
      useAppStore.setState({ compactContext });
    }
    assert.equal(compacted, 1);
    assert.deepEqual(calls.splice(0), []);
  });
  await t.test("idle Alt+Enter promotes a task slash draft without counting its task chip as an attachment", async () => {
    useAppStore.setState({
      runningSessions: {}, agentStatuses: {}, isRunning: false,
      sessions: [{ ...session, capabilities: { canPrompt: true, canSteer: true, canAttach: false } }],
    });
    state.applyQueueChanged({ sessionId, entries: [row] });
    await submit("/goal ship it");
    const sent = calls.splice(0);
    assert.deepEqual(sent.map(([channel]) => channel), [IPC.invoke.agentQueuePush]);
    assert.equal(sent[0][1].content, "ship it");
    assert.equal(sent[0][1].startGoal, true);
    assert.equal(sent[0][1].immediateSend, true);
    assert.equal(sent[0][1].attachments, undefined);
    useAppStore.setState({ sessions: [session] });
  });
  await t.test("empty Alt+Enter keeps the expert confirmation hint without touching the queue", async () => {
    useAppStore.setState({
      runningSessions: { [sessionId]: true }, agentStatuses: { [sessionId]: { currentTurnId: "turn" } }, sessions: [session],
    });
    const toasts = [];
    await submit("", [], {
      steeringAllowed: false, expertConfirmationPending: true,
      showToast: (message) => toasts.push(message),
    }, true);
    assert.deepEqual(toasts, ["errors.EXPERT_CONFIRMATION_PENDING"]);
    assert.deepEqual(calls.splice(0), []);
    useAppStore.setState({ runningSessions: {}, agentStatuses: {} });
  });
  await t.test("background-report fallback waits for pending model save and adopts draft attachments", async () => {
    useAppStore.setState({
      runningSessions: { [sessionId]: true }, agentStatuses: {}, isRunning: true, sessions: [session],
    });
    entries = [row];
    state.applyQueueChanged({ sessionId, entries });
    const previousSave = useAppStore.getState().pendingModelContextSave;
    let releaseSave;
    useAppStore.setState({
      pendingModelContextSave: () => new Promise((resolve) => { releaseSave = () => resolve(true); }),
    });
    const draftRef = { kind: "image", path: "pi-draft:pasted", name: "pasted.png" };
    const pending = submit("report wait", [draftRef], {}, true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(typeof releaseSave, "function");
    assert.deepEqual(calls.splice(0), []);
    releaseSave();
    await pending;
    const sent = calls.splice(0);
    assert.deepEqual(sent.map(([channel]) => channel), [IPC.invoke.agentQueuePush]);
    assert.equal(sent[0][1].immediateSend, true);
    assert.deepEqual(sent[0][1].attachments, [{ kind: "image", path: "/scratch/pasted.png", name: "pasted.png" }]);
    useAppStore.setState({
      pendingModelContextSave: previousSave, runningSessions: {}, agentStatuses: {}, isRunning: false,
    });
  });
  await t.test("a degraded immediate promotion keeps the editable draft snapshot", async () => {
    useAppStore.setState({ runningSessions: {}, agentStatuses: {}, isRunning: false, sessions: [session] });
    entries = [row];
    state.applyQueueChanged({ sessionId, entries });
    degraded = true;
    const fileRef = {
      kind: "file", path: "src/app.ts", name: "app.ts", token: "\uE000", lineRange: { start: 1, end: 2 },
    };
    await submit("degraded", [fileRef]);
    degraded = false;
    const sent = calls.splice(0);
    assert.deepEqual(sent.map(([channel]) => channel), [IPC.invoke.agentQueuePush]);
    assert.equal(sent[0][1].immediateSend, true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    entries = [row, {
      ...row, id: "new", content: "degraded",
      attachments: [{ kind: "file", path: "src/app.ts", name: "app.ts" }],
    }];
    await state.refreshQueuedPrompts(sessionId);
    const item = useAppStore.getState().queuedPrompts[sessionId]?.find((candidate) => candidate.id === "new");
    assert.deepEqual(item?.draft.fileReferences, [fileRef]);
  });
  await t.test("no promotion through pending plans or non-desktop and restricted sessions", async () => {
    state.applyQueueChanged({ sessionId, entries: [row] });
    useAppStore.setState({ pendingPlans: { [sessionId]: { status: "pending" } } });
    await submit("blocked");
    useAppStore.setState({ pendingPlans: {} });
    for (const restriction of [{ source: "remote" }, { source: "pi-native" },
      { capabilities: { canPrompt: false } }, { capabilities: { canAttach: false } }, { capabilities: { canSteer: false } }]) {
      useAppStore.setState({ sessions: [{ ...session, ...restriction }] });
      await submit("blocked", [image]);
    }
    assert.deepEqual(calls, []);
  });
});
