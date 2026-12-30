import assert from "node:assert/strict";
import test from "node:test";
import { IPC } from "@pi-desktop/shared";
import { slotSsr } from "./helpers/slot-ssr.mjs";

const sessionId = "session-a";
const row = { id: "waiting", sessionId, content: "ordinary", position: 1, createdAt: "2026-01-01T00:00:00Z" };
const image = { kind: "image", path: "/scratch/photo.png", name: "photo.png" };

test("Alt+Enter prefers the draft, otherwise it promotes the first ordinary follow-up", async (t) => {
  const ssr = await slotSsr(t);
  const { useComposerSubmit } = await ssr.load("/src/features/chat/composer/hooks/useComposerSubmit.ts");
  const { useAppStore } = await ssr.load("/src/stores/app-store.ts");
  const previousWindow = globalThis.window;
  t.after(() => { globalThis.window = previousWindow; });
  const calls = [];
  let reject = false;
  let degraded = false;
  let saving;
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
    if (channel === IPC.invoke.agentQueuePush && saving) return saving.promise;
    if (reject) return { ok: false, error: { code: "CONFLICT", message: "not accepted" } };
    if (channel === IPC.invoke.agentQueuePush) return { ok: true, data: {
      ...row, ...request, id: "new", ...(degraded ? { promotion: "degraded" } : {}),
    } };
    if (channel === IPC.invoke.agentQueuePrioritize) return { ok: true, data: {} };
    if (channel === IPC.invoke.agentPrompt) return { ok: true, data: { turnId: "turn" } };
    if (channel === IPC.invoke.agentSteer) return { ok: true, data: { accepted: true, turnId: "turn" } };
    throw new Error(`Unexpected IPC: ${channel}`);
  } } };
  const session = { id: sessionId, source: "desktop", title: "Task" };
  useAppStore.setState({ activeSessionId: sessionId, sessions: [session], showToast() {}, rememberModel() {} });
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

  await t.test("empty Enter does nothing and empty Alt+Enter skips promoted and uncertain rows", async () => {
    state.applyQueueChanged({ sessionId, entries: [
      { ...row, id: "priority", priority: 1 }, { ...row, id: "held", deliveryUncertain: true },
      row, { ...row, id: "second" },
    ] });
    await submit("", [], {}, false, false);
    await submit("   ");
    await submit("", [], {}, true);
    await submit("");
    state.applyQueueChanged({ sessionId, entries: [] });
    await submit("");
    assert.deepEqual(calls.splice(0), [
      [IPC.invoke.agentQueuePrioritize, { turnId: row.id }],
      [IPC.invoke.agentQueuePrioritize, { turnId: "second" }],
    ]);
    assert.deepEqual(accepted, []);
  });
  await t.test("blocked shortcuts never touch the queue", async () => {
    state.applyQueueChanged({ sessionId, entries });
    await submit("blocked", [], { sendBlocked: true });
    await submit("", [], { sendBlocked: true });
    await submit("", [], { steeringAllowed: false });
    useAppStore.setState({ runningSessions: { [sessionId]: true }, agentStatuses: { [sessionId]: { currentTurnId: "turn" } } });
    await submit("blocked", [], { steeringAllowed: false, expertConfirmationPending: true }, true);
    useAppStore.setState({ runningSessions: {}, agentStatuses: {} });
    assert.deepEqual(calls.splice(0), []);
    await state.sendQueuedNow(row.id);
    assert.deepEqual(calls.splice(0), [[IPC.invoke.agentQueuePrioritize, { turnId: row.id }]]);
    state.applyQueueChanged({ sessionId, entries });
  });
  await t.test("Enter then Alt+Enter retains a single promotion for exactly the saving row", async () => {
    useAppStore.setState({ runningSessions: { [sessionId]: true }, agentStatuses: { [sessionId]: { currentTurnId: "turn" } } });
    entries = [];
    state.applyQueueChanged({ sessionId, entries });
    saving = Promise.withResolvers();
    const pending = submit("saving", [image], {}, false, false);
    const shortcut = submit("", [], {}, true);
    const repeat = submit("", [], {}, true);
    assert.deepEqual(calls.map(([channel]) => channel), [IPC.invoke.agentQueuePush]);
    const saved = { ...row, id: "saved", content: "saving", attachments: [image] };
    entries = [row, saved];
    state.applyQueueChanged({ sessionId, entries });
    saving.resolve({ ok: true, data: saved });
    await Promise.all([pending, shortcut, repeat]);
    saving = undefined;
    assert.deepEqual(calls.splice(0).slice(1), [[IPC.invoke.agentQueuePrioritize, { turnId: "saved" }]]);
    assert.deepEqual(accepted.splice(0), [{ text: "saving", fileReferences: [image] }]);
  });
  await t.test("an older ordinary row takes precedence over the saving follow-up", async () => {
    entries = [{ ...row, id: "promoted", priority: 1 }, row];
    state.applyQueueChanged({ sessionId, entries });
    saving = Promise.withResolvers();
    const pending = submit("newer", [], {}, false, false);
    await submit("", [], {}, true);
    saving.resolve({ ok: true, data: { ...row, id: "newer" } });
    await pending;
    saving = undefined;
    assert.deepEqual(calls.splice(0).slice(1), [[IPC.invoke.agentQueuePrioritize, { turnId: row.id }]]);
    accepted.length = 0;
  });
  await t.test("an early shortcut survives model-save preprocessing before the row exists", async () => {
    entries = [];
    state.applyQueueChanged({ sessionId, entries });
    const gate = Promise.withResolvers();
    const previous = useAppStore.getState().pendingModelContextSave;
    useAppStore.setState({ runningSessions: { [sessionId]: true }, pendingModelContextSave: () => gate.promise });
    const pending = submit("early", [], {}, false, false);
    const shortcut = submit("", [], {}, true);
    gate.resolve(true);
    await Promise.all([pending, shortcut]);
    useAppStore.setState({ pendingModelContextSave: previous });
    const sent = calls.splice(0);
    assert.deepEqual(sent.map(([channel]) => channel), [IPC.invoke.agentQueuePush]);
    assert.equal(sent[0][1].immediateSend, true);
    accepted.length = 0;
  });
  await t.test("a delayed shortcut never crosses sessions, bypasses a new restriction or follows a failed save", async () => {
    for (const outcome of ["failed", "switched", "restricted", "plan", "started"]) {
      entries = [];
      state.applyQueueChanged({ sessionId, entries });
      useAppStore.setState({ activeSessionId: sessionId, sessions: [session], pendingPlans: {}, runningSessions: { [sessionId]: true } });
      saving = Promise.withResolvers();
      const pending = submit(outcome, [], {}, false, false);
      const shortcut = submit("", [], {}, true);
      if (outcome === "switched") useAppStore.setState({ activeSessionId: "other" });
      if (outcome === "restricted") useAppStore.setState({ sessions: [{ ...session, capabilities: { canSteer: false } }] });
      if (outcome === "plan") useAppStore.setState({ pendingPlans: { [sessionId]: { status: "pending" } } });
      entries = [row];
      const entry = outcome === "started" ? { ...row, id: "already-running", position: 0 } : row;
      saving.resolve(outcome === "failed" ? { ok: false, error: { code: "CONFLICT", message: "rejected" } } : { ok: true, data: entry });
      await Promise.all([pending, shortcut]);
      saving = undefined;
      assert.deepEqual(calls.splice(0).map(([channel]) => channel), [IPC.invoke.agentQueuePush]);
    }
    assert.deepEqual(restored.splice(0), [{ text: "failed", fileReferences: [] }]);
    accepted.length = 0;
    useAppStore.setState({ activeSessionId: sessionId, sessions: [session], pendingPlans: {}, runningSessions: {} });
  });
  await t.test("the /compact command releases the editor while the checkpoint RPC is outstanding", async () => {
    const started = Promise.withResolvers();
    const finished = Promise.withResolvers();
    const original = useAppStore.getState().compactContext;
    useAppStore.setState({ isRunning: false, agentStatuses: {}, compactContext: async () => {
      useAppStore.setState({ isRunning: true, runningSessions: { [sessionId]: true } });
      started.resolve();
      await finished.promise;
    } });
    const compacting = submit("/compact", [], {}, false, false);
    await started.promise;
    try {
      await submit("after checkpoint", [], {}, false, false);
      await submit("priority", [], {}, true);
      assert.deepEqual(calls.splice(0).map(([channel, request]) => [channel, request.immediateSend]), [
        [IPC.invoke.agentQueuePush, undefined], [IPC.invoke.agentQueuePush, true],
      ]);
    } finally {
      finished.resolve();
      await compacting;
      useAppStore.setState({ compactContext: original, isRunning: false, runningSessions: {} });
      accepted.length = 0;
    }
  });
  await t.test("compaction with a foreground turn queues both inputs and only prioritizes Alt+Enter", async () => {
    useAppStore.setState({ runningSessions: { [sessionId]: true }, agentStatuses: {
      [sessionId]: { currentTurnId: "turn", activity: { phase: "compacting", reason: "threshold" } },
    } });
    await submit("ordinary", [], {}, false, false);
    await submit("priority", [image], {}, true);
    const sent = calls.splice(0);
    assert.deepEqual(sent.map(([channel, payload]) => [channel, payload.content, payload.immediateSend]), [
      [IPC.invoke.agentQueuePush, "ordinary", undefined], [IPC.invoke.agentQueuePush, "priority", true],
    ]);
    assert.deepEqual(sent[1][1].attachments, [image]);
    useAppStore.setState({ runningSessions: {}, agentStatuses: {} });
    accepted.length = 0;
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
  await t.test("idle Enter and Alt+Enter with no backlog, and Enter with a backlog, send normally", async () => {
    for (const [queue, altEnter] of [[[], false], [[], true], [[row], false]]) {
      useAppStore.setState({ sessions: [session], isRunning: false, runningSessions: {}, agentStatuses: {} });
      state.applyQueueChanged({ sessionId, entries: queue });
      await submit("normal", [], {}, false, altEnter);
      const sent = calls.splice(0);
      assert.deepEqual(sent.map(([channel]) => channel), [IPC.invoke.agentPrompt]);
      assert.equal(sent[0][1].content, "normal");
      assert.equal(sent[0][1].immediateSend, undefined);
    }
    useAppStore.setState({ isRunning: false, runningSessions: {} });
  });
  await t.test("no promotion through pending plans or non-desktop and restricted sessions", async () => {
    state.applyQueueChanged({ sessionId, entries: [{ ...row, attachments: [image] }] });
    useAppStore.setState({ pendingPlans: { [sessionId]: { status: "pending" } } });
    await submit("blocked");
    await submit("");
    useAppStore.setState({ pendingPlans: {} });
    for (const restriction of [{ source: "remote" }, { source: "pi-native" },
      { capabilities: { canPrompt: false } }, { capabilities: { canAttach: false } }, { capabilities: { canSteer: false } }]) {
      useAppStore.setState({ sessions: [{ ...session, ...restriction }] });
      await submit("blocked", [image]);
      await submit("");
      useAppStore.setState({ runningSessions: { [sessionId]: true }, agentStatuses: { [sessionId]: { currentTurnId: "turn" } } });
      await submit("blocked", [image], {}, true);
      useAppStore.setState({ runningSessions: {}, agentStatuses: {} });
    }
    assert.deepEqual(calls, []);
  });
});
