import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { register, registerHooks } from "node:module";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Only Electron is replaced; the quit handler, the confirmed-quit registry and
// the scheduled runner use their production code. `app.quit()` re-enters
// `before-quit` the way Electron does.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "electron") return { url: "test:electron", shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === "test:electron") return {
      format: "module", shortCircuit: true,
      source: `import { EventEmitter } from "node:events";
        export const app = new EventEmitter();
        app.quit = () => { app.emit("before-quit", { preventDefault() {} }); };
        export const globalShortcut = { unregister() {} };`,
    };
    return next(url, context);
  },
});
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { app } = await import("electron");
const { registerShutdownHandlers } = await import("../electron/main/bootstrap/shutdown.ts");
const { onConfirmedQuit, resetConfirmedQuitForTests } = await import(
  "../electron/main/bootstrap/confirmed-quit.ts"
);
const { createScheduledRunner } = await import("../electron/main/runtime/scheduled-runner.ts");
const { createBackgroundContinuationCoordinator } = await import("../electron/main/runtime/background-continuations.ts");

const { createSubagentContinuationCoordinator } = await import("../electron/main/runtime/subagent-continuations.ts");
const { SubagentScheduler } = await import("../../../packages/agent-runtime/src/subagent-scheduler.ts");
const { getSidecarHealth } = await import("../../../packages/agent-runtime/src/sidecar-health.ts");

const settle = () => new Promise((resolve) => setImmediate(resolve));

function installQuitHandler(answers, overrides = {}) {
  const state = {
    shutdownComplete: false, shutdownPromise: null, quitting: false,
    quitConfirmed: false, closeBehavior: "tray", tray: null,
    pluginLauncherAccelerator: null, toggleWindowAccelerator: null,
  };
  const dispose = () => undefined;
  const warnings = [];
  registerShutdownHandlers({
    hasSingleInstanceLock: true, state,
    getHost: () => null, getSidecar: () => null, getMcpControl: () => null,
    activeTurns: new Map(),
    persistenceOutbox: { flush: async () => {} },
    inflightCheckpointer: { flushAll: async () => {}, dispose },
    flushEventPersistence: async () => {},
    pluginPanels: { closeAll: async () => {} },
    plugins: { disposeAll: async () => {} }, userMcp: { disposeAll: dispose },
    browserHost: { dispose }, pluginViews: { dispose: async () => {} },
    updater: { dispose, isInstallingUpdate: () => false },
    logger: { app: (_area, level, event) => { if (level === "warn") warnings.push(event); } },
    confirmQuitDialog: async () => answers.shift(),
    disposePowerSaveBlockers: dispose,
    hasActiveSessionWork: () => true,
    ...overrides,
  });
  return { state, warnings };
}

function installIdleHandler(t, overrides = {}) {
  resetConfirmedQuitForTests();
  t.after(() => { app.removeAllListeners(); resetConfirmedQuitForTests(); });
  const calls = [];
  const host = {
    async call(method) {
      calls.push(method);
      if (method === "backgroundTasks.list") return { tasks: [{ state: "exited" }] };
    },
    async dispose() { calls.push("host"); },
  };
  const sidecar = {
    async call(method) { calls.push(method); return { busy: false }; },
    async dispose() { calls.push("sidecar"); },
  };
  const { state } = installQuitHandler([], {
    getHost: () => host,
    getSidecar: () => sidecar,
    hasActiveSessionWork: () => false,
    confirmQuitDialog: async () => { calls.push("dialog"); return false; },
    flushEventPersistence: async () => { calls.push("persist"); },
    ...overrides,
  });
  onConfirmedQuit(() => calls.push("teardown"));
  return { state, calls };
}

test("idle Quit skips the dialog and still drains persistence before stopping the host", async (t) => {
  const { state, calls } = installIdleHandler(t);
  app.quit();
  app.quit();
  await settle();
  await state.shutdownPromise;
  assert.equal(state.shutdownComplete, true);
  assert.deepEqual(calls, ["backgroundTasks.list", "sidecar.health", "teardown", "sidecar", "persist", "host"]);
});

test("Quit preserves running or undelivered delegates, including Main-owned ACKs, until settled", async (t) => {
  const scheduler = new SubagentScheduler();
  const sessionId = "detached-session";
  const record = {
    delegationId: "delegate", agentName: "explorer", modelId: "fixture",
    thinkingLevel: "off", status: "running", startedAt: Date.now(),
    completion: Promise.resolve(), abort() {}, stopRequested: false,
    turns: 1, toolCalls: 0, reportDelivered: false,
  };
  scheduler.sessionDelegations(sessionId).set(record.delegationId, record);
  const runtimes = new Map([["parent", { getStatus: () => ({ isRunning: false }) }]]);
  const ackApplied = Promise.withResolvers();
  const ackResponse = Promise.withResolvers();
  const started = Promise.withResolvers();
  const admit = Promise.withResolvers();
  const host = { async call() { return { tasks: [] }; }, async dispose() {} };
  const sidecar = {
    async call(method, params) {
      if (method === "sidecar.health") return getSidecarHealth(runtimes, scheduler, false);
      if (method === "agent.listPendingSubagentDeliveries") return { sessions: scheduler.listPendingDeliveries() };
      if (method === "agent.claimSubagentDeliveries") return { deliveries: scheduler.claimDeliveries(params.sessionId, params.ids) };
      if (method === "agent.ackSubagentDeliveries") {
        const acknowledged = scheduler.ackDeliveries(params.sessionId, params.ids);
        ackApplied.resolve();
        await ackResponse.promise;
        return { ok: true, acknowledged };
      }
      assert.fail(method);
    },
    async dispose() {},
  };
  const coordinator = createSubagentContinuationCoordinator({
    getSidecar: () => sidecar, getHost: () => host, isQuitting: () => false,
    log: assert.fail, debounceMs: 0,
    async start(sid, origin) {
      assert.equal(sid, sessionId);
      assert.equal(origin.deliveries[0].report, "Finished.");
      started.resolve();
      await admit.promise;
    },
  });
  t.after(() => { admit.resolve(); ackResponse.resolve(); coordinator.dispose(); });
  const { state, calls } = installIdleHandler(t, {
    getHost: () => host, getSidecar: () => sidecar,
    hasActiveSessionWork: coordinator.hasOutstandingWork,
  });
  async function cancelQuit() {
    app.quit();
    await settle();
    assert.equal(state.quitting, false);
    assert.equal(state.shutdownComplete, false);
    assert.equal(calls.at(-1), "dialog");
  }
  // A stopped parent does not imply an idle sidecar.
  await cancelQuit();
  assert.equal(record.status, "running");
  // No active children, but a completed report has not yet been delivered.
  record.status = "completed";
  record.completedAt = Date.now();
  record.result = { status: "completed", report: "Finished." };
  scheduler.recordSettled(sessionId, record);
  assert.equal(scheduler.activeCount(sessionId), 0);
  assert.equal(scheduler.outstandingDeliveryCount(sessionId), 1);
  await cancelQuit();
  coordinator.wake();
  await started.promise;
  assert.equal(scheduler.outstandingDeliveryCount(sessionId), 1);
  await cancelQuit();
  // Scheduler ACK has been applied, but Main has not received the response.
  admit.resolve();
  await ackApplied.promise;
  assert.equal((await sidecar.call("sidecar.health")).busy, false);
  assert.equal(coordinator.hasOutstandingWork(), true);
  await cancelQuit();
  ackResponse.resolve();
  await settle();
  assert.equal(coordinator.hasOutstandingWork(), false);
  assert.equal(scheduler.outstandingDeliveryCount(sessionId), 0);
  app.quit();
  await settle();
  await state.shutdownPromise;
  assert.equal(state.shutdownComplete, true);
  assert.equal(calls.filter(item => item === "dialog").length, 4);
});

for (const alreadyFocused of [true, false]) {
  test(`Quit confirms when a secondary window is focused ${alreadyFocused ? "before" : "during"} the idle check`, async (t) => {
    let secondaryFocused = alreadyFocused;
    const response = Promise.withResolvers();
    const { state, calls } = installIdleHandler(t, {
      getHost: (() => {
        const host = { call: () => response.promise };
        return () => host;
      })(),
      requiresQuitConfirmationForFocus: () => secondaryFocused,
    });
    app.quit();
    if (!alreadyFocused) {
      secondaryFocused = true;
      response.resolve({ tasks: [] });
    }
    await settle();
    assert.equal(state.quitting, false);
    assert.deepEqual(calls, alreadyFocused ? ["dialog"] : ["sidecar.health", "dialog"]);
  });
}

test("cancelled Quit preserves an exited task's pending continuation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let continuation = "pending";
  let active = false;
  let continuationPolls = 0;
  const debounceMs = 100;
  const starts = [];
  const errors = [];
  const host = {
    async call(method) {
      if (method === "backgroundTasks.list") return { tasks: [{ state: "exited", continuation }] };
      assert.equal(method, "backgroundContinuations.list");
      continuationPolls++;
      return { tasks: continuation === "pending" ? [{ id: "job", sessionId: "session" }] : [] };
    },
    async dispose() { continuation = undefined; },
  };
  const { state, calls } = installIdleHandler(t, {
    getHost: () => host, hasActiveSessionWork: () => active,
  });
  const coordinator = createBackgroundContinuationCoordinator({
    getHost: () => host,
    // Keep the fake-clock advance tied to the injected debounce, not a production default.
    debounceMs,
    isQuitting: () => state.quitting,
    log: (...args) => errors.push(args),
    async start(sessionId, { id }) {
      starts.push([sessionId, id]);
      active = true;
      continuation = "started";
    },
  });
  onConfirmedQuit(() => coordinator.dispose());
  t.after(() => coordinator.dispose());

  // Do not deliver the background wake until the user cancels Quit.
  app.quit();
  await settle();
  assert.ok(calls.includes("dialog"));
  assert.equal(state.shutdownPromise, null);
  assert.equal(state.quitting, false);
  assert.equal(continuation, "pending");

  for (let i = 0; i < 2; i++) {
    coordinator.wake();
    t.mock.timers.tick(debounceMs);
    await settle();
  }
  assert.equal(continuationPolls, 2);
  assert.deepEqual(starts, [["session", "job"]]);
  assert.deepEqual(errors, []);
  app.quit();
  await settle();
  assert.equal(calls.filter(call => call === "dialog").length, 2);
  assert.equal(state.shutdownPromise, null);

  active = false; // The successful claim receipt stays in task history.
  app.quit();
  await settle();
  await state.shutdownPromise;
  assert.equal(state.shutdownComplete, true);
  assert.equal(calls.filter(call => call === "dialog").length, 2);
});

test("a turn starting during the activity check requires one cancellable decision", async (t) => {
  const pending = Promise.withResolvers();
  let busy = false;
  let checks = 0;
  const host = { call: () => { checks++; return pending.promise; } };
  const { state, calls } = installIdleHandler(t, {
    getHost: () => host, hasActiveSessionWork: () => busy,
  });
  app.quit();
  app.quit();
  busy = true;
  pending.resolve({ tasks: [] });
  await settle();
  assert.equal(checks, 1);
  assert.equal(calls.filter((call) => call === "dialog").length, 1);
  assert.equal(state.shutdownPromise, null);
  app.quit();
  await settle();
  assert.equal(calls.filter((call) => call === "dialog").length, 2);
  assert.equal(checks, 1, "known activity needs no probe");
});

for (const [reason, call] of [
  ["running background task", async () => ({ tasks: [{ state: "running" }] })],
  ["unknown task state", async () => ({ tasks: [{}] })],
  ["unknown continuation state", async () => ({ tasks: [{ state: "exited", continuation: "unknown" }] })],
  ["failed check", async () => { throw new Error("unavailable"); }],
  ["timeout", () => new Promise(() => {})],
]) {
  test(`Quit asks before interrupting work on ${reason}`, async (t) => {
    if (reason === "timeout") t.mock.timers.enable({ apis: ["setTimeout"] });
    const host = { call };
    const { state, calls } = installIdleHandler(t, { getHost: () => host });
    app.quit();
    if (reason === "timeout") t.mock.timers.tick(1_000);
    await settle();
    assert.ok(calls.includes("dialog"));
    assert.equal(state.shutdownPromise, null);
  });
}

test("an idle reply from a replaced host cannot authorize Quit", async (t) => {
  const { state, calls } = installIdleHandler(t, {
    getHost: () => ({ call: async () => ({ tasks: [] }) }),
  });
  app.quit();
  await settle();
  assert.ok(calls.includes("dialog"));
  assert.equal(state.shutdownPromise, null);
});

test("an update restart can finish while an idle check is pending", async (t) => {
  const probe = Promise.withResolvers();
  const host = { call: () => probe.promise, dispose: async () => {} };
  let installing = false;
  const { state, calls } = installIdleHandler(t, {
    getHost: () => host,
    updater: { dispose() {}, isInstallingUpdate: () => installing },
  });
  app.quit();
  installing = true;
  app.quit();
  assert.ok(state.shutdownPromise);
  await state.shutdownPromise;
  probe.resolve({ tasks: [{ state: "running" }] });
  await settle();
  assert.equal(calls.includes("dialog"), false);
  assert.equal(state.shutdownComplete, true);
});

test("native Pi work keeps the prompt even when Desktop has no active turn", async (t) => {
  const sidecar = { call: async () => ({ busy: true }) };
  const { state, calls } = installIdleHandler(t, { getSidecar: () => sidecar });
  app.quit();
  await settle();
  assert.deepEqual(calls, ["backgroundTasks.list", "dialog"]);
  assert.equal(state.shutdownPromise, null);
});

test("repeated before-quit cannot bypass the pending renderer confirmation", async (t) => {
  resetConfirmedQuitForTests();
  t.after(() => { app.removeAllListeners(); resetConfirmedQuitForTests(); });
  const confirmations = [];
  const { state } = installQuitHandler([], {
    confirmQuitDialog: () => new Promise(resolve => confirmations.push(resolve)),
  });
  app.quit();
  app.quit();
  assert.equal(confirmations.length, 1);
  assert.equal(state.quitting, false);
  assert.equal(state.shutdownPromise, null);
  confirmations[0](false);
  await settle();
  assert.equal(state.quitConfirmed, false);
  app.quit();
  assert.equal(confirmations.length, 2);
  confirmations[1](true);
  await settle();
  assert.ok(state.shutdownPromise);
  await state.shutdownPromise;
  assert.equal(state.shutdownComplete, true);
});

test("a cancelled quit keeps scheduled tasks dispatching; a confirmed quit stops them", async (t) => {
  resetConfirmedQuitForTests();
  t.after(() => { app.removeAllListeners(); resetConfirmedQuitForTests(); });
  const { state } = installQuitHandler([false, true]);
  let duePolls = 0;
  const host = { async call(method) {
    assert.equal(method, "scheduled.due");
    duePolls++;
    return { ids: [] };
  } };
  const runner = createScheduledRunner({ getHost: () => host, execute: async () => {}, report: (error) => { throw error; } });
  onConfirmedQuit(() => runner.stop());

  await runner.tick();
  assert.equal(duePolls, 1);

  // Cmd+Q / tray Quit, then "Cancel" in the confirmation dialog.
  app.quit();
  await settle();
  assert.equal(state.quitting, false, "the cancelled quit leaves the app running");
  await runner.tick();
  assert.equal(duePolls, 2, "due tasks are still polled after a cancelled quit");

  // The user quits again and confirms.
  app.quit();
  await settle();
  assert.equal(state.quitting, true);
  await state.shutdownPromise;
  await runner.tick();
  assert.equal(duePolls, 2, "a committed quit stops the runner");
});

test("teardown registered after the quit is committed runs immediately and only once", async (t) => {
  resetConfirmedQuitForTests();
  t.after(() => { app.removeAllListeners(); resetConfirmedQuitForTests(); });
  const { state, warnings } = installQuitHandler([true]);
  const calls = [];
  onConfirmedQuit(() => { throw new Error("broken teardown"); });
  onConfirmedQuit(() => calls.push("early"));
  const unregistered = onConfirmedQuit(() => calls.push("unregistered"));
  unregistered();
  app.quit();
  await settle();
  await state.shutdownPromise;
  onConfirmedQuit(() => calls.push("late"));
  app.quit();
  await settle();
  assert.deepEqual(calls, ["early", "late"]);
  assert.deepEqual(warnings, ["quit teardown failed"]);
});

test("main-process services do not tear themselves down from a cancellable before-quit", async () => {
  // Only the shutdown handler may listen to `before-quit`: it alone knows
  // whether the quit was cancelled. Services use onConfirmedQuit instead.
  const root = fileURLToPath(new URL("../electron/main/", import.meta.url));
  const offenders = [];
  const visit = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
        const source = await readFile(path, "utf8");
        if (/\.(on|once|addListener|prependListener)\(\s*["']before-quit["']/.test(source)) {
          offenders.push(relative(root, path).replaceAll("\\", "/"));
        }
      }
    }
  };
  await visit(root);
  assert.deepEqual(offenders.sort(), ["bootstrap/shutdown.ts"]);
});
