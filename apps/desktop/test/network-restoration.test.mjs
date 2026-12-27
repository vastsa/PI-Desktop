import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { observeNetworkRestoration } from "../electron/main/runtime/network-restoration.ts";

function setup(t, online = true) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const powerMonitor = new EventEmitter();
  const calls = [];
  const warnings = [];
  const state = {
    online,
    samples: 0,
    sidecar: { call: async (...args) => calls.push(args) },
  };
  const dispose = observeNetworkRestoration({
    powerMonitor,
    net: { isOnline() {
      state.samples++;
      if (state.online instanceof Error) throw state.online;
      return state.online;
    } },
    getSidecar: () => state.sidecar,
    logger: { app: (...args) => warnings.push(args) },
  });
  t.after(dispose);
  return { powerMonitor, calls, warnings, state, dispose, tick: () => t.mock.timers.tick(2000) };
}

const restored = ["agent.networkRestored", { reason: "online" }];
const resumed = ["agent.networkRestored", { reason: "resume" }];

test("steady samples stay silent and each recovery targets only the current sidecar", (t) => {
  const { calls, state, tick } = setup(t);
  tick();
  state.online = false;
  tick();
  tick();
  assert.deepEqual(calls, []);
  state.online = true;
  tick();
  tick();
  assert.deepEqual(calls, [restored]);
  state.sidecar = null;
  state.online = false;
  tick();
  state.online = true;
  tick();
  const next = [];
  state.sidecar = { call: async (...args) => next.push(args) };
  tick();
  assert.deepEqual(next, []);
  state.online = false;
  tick();
  state.online = true;
  tick();
  assert.deepEqual(next, [restored]);
  assert.deepEqual(calls, [restored]);
});

test("resume samples immediately and consumes a simultaneous restoration only once", (t) => {
  const { powerMonitor, calls, state, tick } = setup(t, false);
  powerMonitor.emit("suspend");
  state.online = true;
  tick();
  powerMonitor.emit("resume");
  assert.deepEqual(calls, [resumed]);
  tick();
  powerMonitor.emit("resume");
  state.online = false;
  powerMonitor.emit("resume");
  assert.deepEqual(calls, [resumed, resumed]);
  state.online = true;
  tick();
  assert.deepEqual(calls, [resumed, resumed, restored]);
});

test("sampling and delivery errors are bounded, redacted and do not stop monitoring", async (t) => {
  const { calls, warnings, state, tick } = setup(t);
  const failure = new Error("sensitive");
  state.online = failure;
  tick();
  tick();
  state.online = true;
  tick();
  assert.deepEqual(calls, []);
  const sidecar = state.sidecar;
  state.sidecar = { call: async () => { throw failure; } };
  state.online = false;
  tick();
  state.online = true;
  tick();
  await Promise.resolve();
  assert.equal(warnings.length, 2);
  assert.doesNotMatch(JSON.stringify(warnings), /sensitive/);
  state.sidecar = sidecar;
  state.online = false;
  tick();
  state.online = true;
  tick();
  assert.deepEqual(calls, [restored]);
});

test("disposal removes power listeners and stops sampling", (t) => {
  const { powerMonitor, calls, state, dispose, tick } = setup(t, false);
  const samples = state.samples;
  dispose();
  assert.equal(powerMonitor.listenerCount("resume"), 0);
  assert.equal(powerMonitor.listenerCount("suspend"), 0);
  state.online = true;
  tick();
  powerMonitor.emit("resume");
  assert.equal(state.samples, samples);
  assert.deepEqual(calls, []);
});
