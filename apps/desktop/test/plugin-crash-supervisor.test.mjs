import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const {
  MAX_SERVICE_RESTARTS,
  PluginCrashSupervisor,
  SERVICE_HEALTHY_MS,
  SERVICE_RESTART_BASE_MS,
  SERVICE_RESTART_MAX_DELAY_MS,
} = await import("../electron/main/plugin-crash-supervisor.ts");

function harness() {
  const audits = [];
  const supervisor = new PluginCrashSupervisor(() => (entry) => audits.push(entry));
  return { supervisor, audits };
}

function plan(overrides = {}) {
  const calls = { reloads: 0, failures: [] };
  return {
    calls,
    plan: {
      stillNeeded: () => true,
      reload: async () => {
        calls.reloads += 1;
      },
      failed: (attempt, error) => calls.failures.push({ attempt, message: error.message }),
      ...overrides,
    },
  };
}

/** Let the reload promise chain started by a fired timer settle. */
async function settle() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

test("restarts back off exponentially and stop at the limit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { supervisor, audits } = harness();
  const delays = [];
  for (let attempt = 1; attempt <= MAX_SERVICE_RESTARTS; attempt += 1) {
    const { calls, plan: p } = plan();
    assert.deepEqual(supervisor.schedule("p", p), { limitReached: false });
    const delay = audits.at(-1).delayMs;
    delays.push(delay);
    t.mock.timers.tick(delay - 1);
    await settle();
    assert.equal(calls.reloads, 0, "reload must wait for the full backoff");
    t.mock.timers.tick(1);
    await settle();
    assert.equal(calls.reloads, 1);
  }
  assert.deepEqual(
    delays,
    [1, 2, 4, 8, 16].map((n) => Math.min(n * SERVICE_RESTART_BASE_MS, SERVICE_RESTART_MAX_DELAY_MS)),
  );
  const { calls, plan: p } = plan();
  assert.deepEqual(supervisor.schedule("p", p), { limitReached: true, attempts: MAX_SERVICE_RESTARTS });
  t.mock.timers.tick(SERVICE_RESTART_MAX_DELAY_MS);
  await settle();
  assert.equal(calls.reloads, 0);
  assert.equal(audits.at(-1).errorCode, "LIMIT_EXCEEDED");
});

test("a healthy run clears the counter so old crashes never shorten a later life", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { supervisor } = harness();
  supervisor.schedule("p", plan().plan);
  supervisor.schedule("p", plan().plan);
  assert.equal(supervisor.attempts("p"), 2);
  supervisor.scheduleHealthyReset("p");
  t.mock.timers.tick(SERVICE_HEALTHY_MS - 1);
  assert.equal(supervisor.attempts("p"), 2);
  t.mock.timers.tick(1);
  assert.equal(supervisor.attempts("p"), 0);
});

test("a crash inside the healthy window keeps the counter", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { supervisor } = harness();
  supervisor.schedule("p", plan().plan);
  supervisor.scheduleHealthyReset("p");
  assert.equal(supervisor.noteCrash("p"), 1);
  t.mock.timers.tick(SERVICE_HEALTHY_MS);
  assert.equal(supervisor.attempts("p"), 1);
});

test("cancel drops a pending reload and the counter", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { supervisor } = harness();
  const { calls, plan: p } = plan();
  supervisor.schedule("p", p);
  supervisor.cancel("p");
  t.mock.timers.tick(SERVICE_RESTART_MAX_DELAY_MS);
  await settle();
  assert.equal(calls.reloads, 0);
  assert.equal(supervisor.attempts("p"), 0);
});

test("cancelAll drops every pending restart and refuses new ones", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { supervisor } = harness();
  const a = plan();
  const b = plan();
  supervisor.schedule("a", a.plan);
  supervisor.schedule("b", b.plan);
  supervisor.scheduleHealthyReset("b");
  supervisor.cancelAll();
  t.mock.timers.tick(SERVICE_RESTART_MAX_DELAY_MS);
  await settle();
  assert.equal(a.calls.reloads, 0);
  assert.equal(b.calls.reloads, 0);
  assert.equal(supervisor.attempts("a"), 0);
  const late = plan();
  assert.equal(supervisor.schedule("c", late.plan).limitReached, true);
  t.mock.timers.tick(SERVICE_RESTART_MAX_DELAY_MS);
  await settle();
  assert.equal(late.calls.reloads, 0);
});

test("a reload that is no longer needed is skipped", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { supervisor } = harness();
  const { calls, plan: p } = plan({ stillNeeded: () => false });
  supervisor.schedule("p", p);
  t.mock.timers.tick(SERVICE_RESTART_BASE_MS);
  await settle();
  assert.equal(calls.reloads, 0);
});

test("a failed reload is reported and audited", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { supervisor, audits } = harness();
  let reloadingDuringLoad = false;
  const { calls, plan: p } = plan({
    reload: async () => {
      reloadingDuringLoad = supervisor.isReloading("p");
      throw Object.assign(new Error("boom"), { code: "PLUGIN_LOAD_FAILED" });
    },
  });
  supervisor.schedule("p", p);
  t.mock.timers.tick(SERVICE_RESTART_BASE_MS);
  await settle();
  assert.equal(reloadingDuringLoad, true);
  assert.equal(supervisor.isReloading("p"), false);
  assert.deepEqual(calls.failures, [{ attempt: 1, message: "boom" }]);
  assert.equal(audits.at(-1).api, "plugin.service.restart");
  assert.equal(audits.at(-1).ok, false);
});
