import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createCatalogSlice } = await import("../src/stores/slices/catalog-slice.ts");
const { createCatalogRuntime, providerModelRetryDelayMs } = await import("../src/stores/runtime/catalog-runtime.ts");
const { api } = await import("../src/lib/api.ts");
const { resolveContextWindow } = await import("../src/lib/context-usage.ts");
const { latestTurnContextInspector } = await import("../src/lib/latest-turn-context.ts");
const { reconcileLiveContextWindows, liveContextWindowForProvider } = await import("../src/lib/live-context.ts");

// Based on the reproduction in #2232 by yg2224.

function harness(models = [], baseUrl = "https://api.example.com/v1", bindings = []) {
  let state = {
    providers: [{ id: "provider", baseUrl, models: bindings }],
    providerModels: { provider: models },
    liveContextWindows: {},
  };
  const catalogRuntime = createCatalogRuntime();
  const slice = createCatalogSlice({
    get: () => state,
    set: patch => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; },
    catalogRuntime,
  });
  Object.assign(state, slice);
  return { slice, catalogRuntime, state: () => state };
}

function liveCalls(mock) {
  return mock.mock.calls.filter(call => call.arguments[0]?.source === "refresh").length;
}

for (const cached of [[], [{ modelId: "cached" }]]) {
  test(`a failed live discovery is retried after its backoff (cached=${cached.length})`, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const h = harness(cached);
    const discovered = [{ modelId: "new-model" }];
    let live = 0;
    const listing = t.mock.method(api, "listProviderModels", async ({ source }) => {
      if (source === "cache") return { models: cached, source: "cache" };
      if (++live === 1) throw new Error("temporary network failure");
      return { models: discovered, source: "remote" };
    });
    await h.slice.loadProviderModels("provider");
    assert.deepEqual(h.state().providerModels.provider, cached);

    await h.slice.loadProviderModels("provider");
    assert.equal(liveCalls(listing), 1, "reopening within the backoff does not probe again");

    t.mock.timers.tick(providerModelRetryDelayMs(1));
    await h.slice.loadProviderModels("provider");
    assert.deepEqual(h.state().providerModels.provider, discovered);

    t.mock.timers.tick(providerModelRetryDelayMs(10));
    await h.slice.loadProviderModels("provider");
    assert.equal(liveCalls(listing), 2, "a successful discovery remains memoized");
  });
}

test("a fallback carrying a discovery error is retried, with growing backoff", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const h = harness([{ modelId: "cached" }]);
  let succeed = false;
  const listing = t.mock.method(api, "listProviderModels", async () => succeed
    ? { models: [{ modelId: "new-model" }], source: "remote" }
    : { models: [{ modelId: "catalog" }], source: "catalog", error: "gateway unavailable" });
  await h.slice.loadProviderModels("provider");
  t.mock.timers.tick(providerModelRetryDelayMs(1));
  await h.slice.loadProviderModels("provider");
  assert.equal(liveCalls(listing), 2);

  // The second failure waits longer than the first.
  t.mock.timers.tick(providerModelRetryDelayMs(1));
  await h.slice.loadProviderModels("provider");
  assert.equal(liveCalls(listing), 2);
  t.mock.timers.tick(providerModelRetryDelayMs(2) - providerModelRetryDelayMs(1));
  succeed = true;
  await h.slice.loadProviderModels("provider");
  assert.equal(liveCalls(listing), 3);
  assert.equal(h.state().providerModels.provider[0].modelId, "new-model");
});

test("callers coalesced onto a failed discovery do not each start another probe", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const h = harness([{ modelId: "cached" }]);
  let finish;
  const listing = t.mock.method(api, "listProviderModels", ({ source }) => source === "cache"
    ? Promise.resolve({ models: [{ modelId: "cached" }], source: "cache" })
    : new Promise(resolve => { finish = resolve; }));
  const callers = [1, 2, 3, 4].map(() => h.slice.loadProviderModels("provider"));
  await new Promise(resolve => setImmediate(resolve));
  finish({ models: [], source: "fallback", error: "unreachable" });
  await Promise.all(callers);
  assert.equal(liveCalls(listing), 1);
});

test("a provider refresh clears the backoff", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const h = harness([{ modelId: "cached" }]);
  const listing = t.mock.method(api, "listProviderModels", async () =>
    ({ models: [], source: "fallback", error: "bad key" }));
  await h.slice.loadProviderModels("provider");
  h.catalogRuntime.beginProviderRefresh();
  await h.slice.loadProviderModels("provider");
  assert.equal(liveCalls(listing), 2);
});

test("the retry delay grows and is capped", () => {
  assert.equal(providerModelRetryDelayMs(1), 10_000);
  assert.equal(providerModelRetryDelayMs(2), 20_000);
  assert.ok(providerModelRetryDelayMs(3) > providerModelRetryDelayMs(2));
  assert.equal(providerModelRetryDelayMs(50), 5 * 60_000);
});

// A local engine's window is decided at start (VRAM), so successive loads must
// re-probe instead of memoizing the first answer — for the Base URLs users
// actually save, scheme and all, plus the bare-host control.
for (const baseUrl of [
  "http://127.0.0.1:8080/v1",
  "http://localhost:1234/v1",
  "http://[::1]:8080/v1",
  "127.0.0.1:8196/v1",
]) {
  test(`a local engine at ${baseUrl} re-probes on successive loads`, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const h = harness([{ modelId: "muse", contextWindow: 262_144 }], baseUrl);
    let window = 262_144;
    const listing = t.mock.method(api, "listProviderModels", async ({ source }) => {
      if (source === "cache") return { models: [{ modelId: "muse", contextWindow: 262_144 }], source: "cache" };
      return { models: [{ modelId: "muse", contextWindow: window }], source: "remote" };
    });
    await h.slice.loadProviderModels("provider");
    assert.equal(h.state().providerModels.provider[0].contextWindow, 262_144);
    // The engine restarts with more VRAM: the next load must see the new size.
    window = 1_048_576;
    await h.slice.loadProviderModels("provider");
    assert.equal(liveCalls(listing), 2, "local discovery is not memoized");
    assert.equal(h.state().providerModels.provider[0].contextWindow, 1_048_576);
  });
}

test("concurrent loads for a local engine still coalesce onto one probe", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const h = harness([{ modelId: "muse" }], "http://127.0.0.1:8196/v1");
  let finish;
  const listing = t.mock.method(api, "listProviderModels", ({ source }) => source === "cache"
    ? Promise.resolve({ models: [{ modelId: "muse" }], source: "cache" })
    : new Promise(resolve => { finish = resolve; }));
  const callers = [1, 2, 3].map(() => h.slice.loadProviderModels("provider"));
  await new Promise(resolve => setImmediate(resolve));
  finish({ models: [{ modelId: "muse", contextWindow: 1_048_576 }], source: "remote" });
  await Promise.all(callers);
  assert.equal(liveCalls(listing), 1);
});

test("a refreshed discovery moves the wheel for catalog bindings only", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const h = harness([], "http://127.0.0.1:8196/v1");
  let window = 262_144;
  t.mock.method(api, "listProviderModels", async ({ source }) => source === "cache"
    ? { models: [], source: "cache" }
    : { models: [{ modelId: "muse", contextWindow: window }], source: "remote" });
  await h.slice.loadProviderModels("provider");
  const catalogBinding = { id: "provider", models: [{ id: "muse", contextWindow: 1_048_576, contextWindowSource: "catalog" }] };
  const manualBinding = { id: "provider", models: [{ id: "muse", contextWindow: 1_048_576, contextWindowSource: "user" }] };
  assert.equal(resolveContextWindow("provider", "muse", h.state().providerModels, [catalogBinding]), 262_144);
  assert.equal(resolveContextWindow("provider", "muse", h.state().providerModels, [manualBinding]), 1_048_576);
  window = 1_048_576;
  await h.slice.loadProviderModels("provider");
  assert.equal(resolveContextWindow("provider", "muse", h.state().providerModels, [catalogBinding]), 1_048_576);
  assert.equal(resolveContextWindow("provider", "muse", h.state().providerModels, [manualBinding]), 1_048_576);

});

// PR #3063 regression: event -> engine/endpoint change -> successful model
// menu refresh -> updated ring, through the real slice/runtime and inspector
// instead of a freshly supplied live map.
function usageMessages() {
  return [
    { id: "u1", role: "user", content: "hi", createdAt: "2026-09-08T00:00:00.000Z" },
    {
      id: "a1", role: "assistant", content: "hello", createdAt: "2026-09-08T00:00:01.000Z",
      providerId: "provider", modelId: "muse",
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    },
  ];
}

function ringOf(h) {
  const state = h.state();
  return latestTurnContextInspector(
    usageMessages(),
    state.providerModels,
    state.providers,
    undefined,
    { providerId: "provider", modelId: "muse" },
    state.liveContextWindows,
  )?.contextWindow;
}

function localEngineHarness(t, bindings) {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  let window = 262_144;
  const h = harness([], "http://127.0.0.1:8080/v1", bindings);
  t.mock.method(api, "listProviderModels", async ({ source }) => source === "cache"
    ? { models: [], source: "cache" }
    : { models: [{ modelId: "muse", contextWindow: window }], source: "remote" });
  return { ...h, setWindow: (value) => { window = value; } };
}

test("a successful refresh replaces the stale live window (PR #3063 reproduction)", async t => {
  const h = localEngineHarness(t, [{ id: "muse", contextWindow: 262_144, contextWindowSource: "catalog" }]);
  await h.slice.loadProviderModels("provider");
  // The same three-argument producer call that predates endpoint metadata.
  h.slice.setLiveContextWindow("provider", "muse", 262_144);
  assert.equal(ringOf(h), 262_144);
  // The engine restarts with more VRAM and the menu reopens.
  h.setWindow(1_048_576);
  await h.slice.loadProviderModels("provider");
  assert.equal(h.state().providerModels.provider[0].contextWindow, 1_048_576);
  assert.equal(ringOf(h), 1_048_576, "the refreshed discovery must not lose to the old live cache");
});

test("a changed provider endpoint retires its live window instead of reviving it", async t => {
  const h = localEngineHarness(t, [{ id: "muse", contextWindow: 262_144, contextWindowSource: "catalog" }]);
  await h.slice.loadProviderModels("provider");
  t.mock.timers.tick(1000);
  h.slice.setLiveContextWindow("provider", "muse", 800_000, {
    baseUrl: "http://127.0.0.1:8080/v1",
    probeStartedAt: Date.now(),
  });
  assert.equal(ringOf(h), 800_000);
  h.state().providers = [{ ...h.state().providers[0], baseUrl: "http://localhost:9090/v1" }];
  assert.equal(ringOf(h), 262_144, "the retired endpoint's probe must not win");
});

test("an old in-flight probe cannot revive a refresh, and a newer probe outranks it", async t => {
  const h = localEngineHarness(t, [{ id: "muse", contextWindow: 262_144, contextWindowSource: "catalog" }]);
  await h.slice.loadProviderModels("provider");
  // A probe that started before the refresh completed arrives too late.
  h.slice.setLiveContextWindow("provider", "muse", 262_144, {
    baseUrl: "http://127.0.0.1:8080/v1",
    probeStartedAt: 900_000,
  });
  assert.equal(ringOf(h), 262_144);
  // A probe that started after the refresh survives reconciliation.
  t.mock.timers.tick(1000);
  h.slice.setLiveContextWindow("provider", "muse", 800_000, {
    baseUrl: "http://127.0.0.1:8080/v1",
    probeStartedAt: Date.now(),
  });
  assert.equal(ringOf(h), 800_000);
  t.mock.timers.tick(1000);
  h.setWindow(1_048_576);
  await h.slice.loadProviderModels("provider");
  assert.equal(ringOf(h), 1_048_576, "the later discovery replaces the older probe");
  t.mock.timers.tick(1000);
  h.slice.setLiveContextWindow("provider", "muse", 900_000, {
    baseUrl: "http://127.0.0.1:8080/v1",
    probeStartedAt: Date.now(),
  });
  assert.equal(ringOf(h), 900_000, "a probe during discovery stays newer evidence");
});

test("a user-sourced binding keeps precedence over live and refreshed values", async t => {
  const h = localEngineHarness(t, [{ id: "muse", contextWindow: 1_048_576, contextWindowSource: "user" }]);
  await h.slice.loadProviderModels("provider");
  t.mock.timers.tick(1000);
  h.slice.setLiveContextWindow("provider", "muse", 800_000, {
    baseUrl: "http://127.0.0.1:8080/v1",
    probeStartedAt: Date.now(),
  });
  assert.equal("provider:muse" in h.state().liveContextWindows, false);
  assert.equal(ringOf(h), 1_048_576);
});

test("reconciliation records the saved owner when discovery resolves another candidate", () => {
  const provider = { id: "provider", baseUrl: "https://relay.example", models: [] };
  const next = reconcileLiveContextWindows(
    { "provider:muse": 512 }, "provider", provider, [{ modelId: "muse", contextWindow: 500_000 }], 5, "https://relay.example/v1",
  );
  assert.deepEqual(next["provider:muse"], {
    contextWindow: 500_000,
    baseUrl: "https://relay.example/v1",
    providerBaseUrl: "https://relay.example",
    refreshStartedAt: 5,
  });
  assert.equal(liveContextWindowForProvider(next, "provider", "muse", { baseUrl: "https://relay.example" }), 500_000);
  assert.equal(liveContextWindowForProvider(next, "provider", "muse", { baseUrl: "https://other.example" }), undefined);
});

test("probe metadata travels from the launch runtime to the composer setter", () => {
  const launch = readFileSync(
    fileURLToPath(new URL("../electron/main/runtime/session-launch.ts", import.meta.url)), "utf8",
  );
  assert.match(launch, /onLiveContextWindow\?\.\(provider\.id, modelId, live, \{\s*baseUrl,\s*probeStartedAt,\s*\}\)/);
  const composer = readFileSync(
    fileURLToPath(new URL("../src/components/Composer.tsx", import.meta.url)), "utf8",
  );
  assert.match(composer, /setLiveContextWindow\(providerId, modelId, contextWindow, \{ baseUrl, probeStartedAt \}\)/);
});
