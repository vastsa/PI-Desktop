import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { IPC } from "@pi-desktop/shared";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");
const { createSessionCoordination } = await import("../electron/main/runtime/session-coordination.ts");

const target = { runId: "run", stageId: "draft", turnId: "turn", expectedRevision: 5 };
const current = { sessionId: "s", id: "run", stageId: "draft", activeTurnId: "turn", state: "running", revision: 6, composition: {} };
const conflict = () => Object.assign(new Error("revision changed"), { errorCode: "MODE_REVISION_CONFLICT" });

function fixture({ change, latest = current, fail = conflict, second } = {}) {
  const activeTurns = new Map([["s", "turn"]]);
  const handlers = new Map(), calls = [], effects = [];
  const coordination = createSessionCoordination({ activeTurns, getMainWindow: () => null, getViewingSessionId: () => null });
  const host = { async call(method, params) {
    calls.push([method, params]);
    if (method === "modes.get") {
      change?.(activeTurns);
      return { run: latest };
    }
    assert.equal(method, "modes.interruptStage");
    if (calls.length === 1 && fail) throw fail();
    if (second) throw second;
    return { changed: true, interruptTurnId: "turn" };
  } };
  const sidecar = { async call(method, params) { effects.push([method, params]); return { ok: true }; } };
  registerAgentIpc({ ...coordination, registrar: { handle: (key, fn) => handlers.set(key, fn) },
    getHost: () => host, getSidecar: () => sidecar, getAgentHostBridge: () => null,
    modeRuns: { isInterlude: () => false }, logger: { app() {} },
    approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(),
    agentExtensions: { cancelPrompts() { effects.push("prompts"); } }, cancelSessionTools() { effects.push("tools"); },
    async finishTurn(id, reason, code, { turnId }) { effects.push([reason, turnId]); activeTurns.delete(id); },
  });
  return { calls, effects, stop: (modeInterrupt = target) => handlers.get(IPC.invoke.agentAbort)({ sessionId: "s", modeInterrupt }) };
}

for (const change of [{ maxTurns: 19 }, { input: "updated objective", revision: 8 }]) {
  test("Stop retries only the original live stage after " + Object.keys(change)[0] + " changes", async () => {
    const latest = { ...current, ...change };
    const f = fixture({ latest });
    await f.stop();
    const original = { sessionId: "s", ...target };
    assert.deepEqual(f.calls, [["modes.interruptStage", original], ["modes.get", { sessionId: "s" }],
      ["modes.interruptStage", { ...original, expectedRevision: latest.revision }]]);
    assert.deepEqual(f.effects, ["prompts", "tools", ["agent.abort", { sessionId: "s", scope: "turn", turnId: "turn" }], ["aborted", "turn"]]);
  });
}

for (const [name, delta] of Object.entries({ session: { sessionId: "other" }, run: { id: "other" }, stage: { stageId: "implement" },
  turn: { activeTurnId: "next" }, settled: { activeTurnId: undefined }, paused: { state: "paused" }, blocked: { waitReason: "blocked" },
  approval: { workflowDecision: { kind: "approval" } }, start: { workflowDecision: { kind: "start" } },
  unchanged: { revision: 5 }, older: { revision: 4 }, legacy: { composition: undefined } })) {
  test("Stop cannot retarget a stale click: " + name, async () => {
    const f = fixture({ latest: { ...current, ...delta } });
    await assert.rejects(f.stop(), { errorCode: "MODE_REVISION_CONFLICT" });
    assert.equal(f.calls.filter(([method]) => method === "modes.interruptStage").length, 1);
    assert.deepEqual(f.effects, []);
  });
}

test("a turn replaced during refresh is never cancelled", async () => {
  const f = fixture({ change: turns => turns.set("s", "newer") });
  await assert.rejects(f.stop(), { errorCode: "MODE_REVISION_CONFLICT" });
  assert.deepEqual(f.effects, []);
});

test("a second conflict remains visible without cancelling tools or settling", async () => {
  const second = conflict();
  const f = fixture({ second });
  await assert.rejects(f.stop(), error => error === second);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.effects, []);
});

test("no refresh for an unbound click, unrelated failure or normal Stop", async () => {
  const unbound = fixture();
  await assert.rejects(unbound.stop({ ...target, turnId: undefined }));
  const failed = fixture({ fail: () => new Error("offline") });
  await assert.rejects(failed.stop(), /offline/);
  const normal = fixture({ fail: null });
  await normal.stop();
  for (const f of [unbound, failed, normal]) assert.equal(f.calls.length, 1);
});

test("a double click does not cancel or settle a second time after the first retry succeeds", async () => {
  const f = fixture();
  const results = await Promise.all([f.stop(), f.stop()]);
  assert.equal(results[0].ok, true);
  assert.equal(results[1].aborted, false);
  assert.deepEqual(f.effects, ["prompts", "tools", ["agent.abort", { sessionId: "s", scope: "turn", turnId: "turn" }], ["aborted", "turn"]]);
});
