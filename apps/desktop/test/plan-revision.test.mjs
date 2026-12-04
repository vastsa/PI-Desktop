import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createPlanRevisionService } = await import("../src/stores/runtime/plan-revision-service.ts");
const { pendingRevisionPlan } = await import("../src/lib/plan-mode-state.ts");

function fixture(t) {
  const plan = { id: "p1", sessionId: "s1", turnId: "t1", toolCallId: "c1", version: 1, kind: "plan", status: "pending" };
  const resolution = Promise.withResolvers();
  const state = {
    sessions: [{ id: "s1", mode: "plan" }], activeSessionId: "s1", runningSessions: {}, revisingSessions: new Set(),
    pendingPlans: { s1: plan }, planCheckpoints: { s1: plan },
    resolvePlan: t.mock.fn(() => resolution.promise), sendPrompt: t.mock.fn(async () => true),
    showToast: t.mock.fn(),
  };
  Object.assign(state, createPlanRevisionService({ get: () => state, set: update => Object.assign(state, update) }));
  const { sendPlanRevision } = state;
  return { state, plan, resolution, send: () => sendPlanRevision(plan, "Remove step two") };
}

test("sending twice rejects the displayed checkpoint once and delivers to its original session", async t => {
  const { state, plan, resolution, send } = fixture(t);
  const first = send();
  assert.equal(await send(), false);
  assert.deepEqual(state.resolvePlan.mock.calls.map(call => call.arguments[0]), [
    { proposalId: "p1", sessionId: "s1", turnId: "t1", toolCallId: "c1", version: 1, action: "reject" },
  ]);
  assert.equal(state.sendPrompt.mock.callCount(), 0);
  state.activeSessionId = "s2";
  resolution.resolve({ state: "planning", proposal: { ...plan, status: "rejected" } });
  assert.equal(await first, true);
  assert.deepEqual(state.sendPrompt.mock.calls[0].arguments, ["Remove step two", undefined, "s1", undefined, "p1"]);
});

test("a winning approval, stale checkpoint, or failed rejection keeps revision text out of execution", async t => {
  for (const outcome of ["approved", "replaced", "failed"]) {
    const { state, plan, resolution, send } = fixture(t);
    const sending = send();
    if (outcome === "replaced") state.planCheckpoints.s1 = { ...plan, id: "p2" };
    if (outcome === "failed") resolution.reject(new Error("unavailable"));
    else resolution.resolve({ state: outcome === "approved" ? "inactive" : "planning",
      proposal: { ...plan, status: outcome === "approved" ? "approved" : "rejected" } });
    assert.equal(await sending, false, outcome);
    assert.equal(state.sendPrompt.mock.callCount(), 0, outcome);
  }
});

test("a still-finishing submission leaves the first plan pending and the draft available", async t => {
  const { state, send } = fixture(t);
  state.runningSessions.s1 = true;
  assert.equal(await send(), false);
  assert.equal(state.resolvePlan.mock.callCount(), 0);
});

test("only the current editable local Plan checkpoint can be revised", async t => {
  const { state, plan, send } = fixture(t);
  const session = state.sessions[0];
  assert.equal(pendingRevisionPlan(session, plan, plan), plan);
  for (const [target, checkpoint, pending] of [
    [undefined, plan, plan],
    [{ ...session, mode: "agent" }, plan, plan],
    [{ ...session, source: "pi-native" }, plan, plan],
    [{ ...session, source: "remote" }, plan, plan],
    [{ ...session, capabilities: { canPrompt: false } }, plan, plan],
    [session, { ...plan, kind: "goal" }, plan],
    [session, { ...plan, status: "approved" }, plan],
    [session, plan, undefined],
    [session, plan, { ...plan, id: "p2" }],
  ]) {
    assert.equal(pendingRevisionPlan(target, checkpoint, pending), undefined);
    state.sessions = target ? [target] : [];
    state.planCheckpoints.s1 = checkpoint;
    state.pendingPlans.s1 = pending;
    assert.equal(await send(), false);
  }
  assert.equal(state.resolvePlan.mock.callCount(), 0);
});

test("revision text stays in its draft until delivery succeeds", async t => {
  const { slotSsr } = await import("./helpers/slot-ssr.mjs");
  const { useComposerSubmit } = await (await slotSsr(t)).load("/src/features/chat/composer/hooks/useComposerSubmit.ts");
  for (const accepted of [false, true]) {
    const delivery = Promise.withResolvers();
    const snapshot = { text: "Skip deployment", fileReferences: [] };
    const cleared = t.mock.fn();
    const { submit } = useComposerSubmit({
      value: snapshot.text, draftKey: "s1", activeSessionId: "s1", modelReady: true,
      localCommandsAllowed: false, activeFileReferences: [], invalidateComposerTransforms() {},
      sendRevision: () => delivery.promise, sendPrompt: () => assert.fail("ordinary prompt"),
      draft: { ref: { current: null }, draftRevision: () => 3, draftSnapshot: () => snapshot,
        clearDraftForKey: cleared, restoreDraftForKey: () => assert.fail("draft was never cleared") },
    });
    const sending = submit();
    assert.equal(cleared.mock.callCount(), 0);
    delivery.resolve(accepted);
    await sending;
    assert.deepEqual(cleared.mock.calls.map(call => call.arguments), accepted ? [["s1", 3, snapshot]] : []);
  }
});
