import i18n from "i18next";
import { en } from "@pi-desktop/i18n";
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { useAppStore, materializeDraftSession } = await import("../src/stores/app-store.ts");
const { api } = await import("../src/lib/api.ts");
const { runPaletteCommand } = await import("../src/lib/commands.ts");
const { sessionFastModeActive, sessionFastModeTier } = await import("../src/lib/fast-mode-command.ts");

// ADR 0334: `/fast` is a per-session switch, and model settings decide which
// models may use it.

await i18n.init({ lng: "en", keySeparator: false, resources: { en: { translation: flatten(en) } } });

function flatten(catalog, prefix = "", out = {}) {
  for (const [key, value] of Object.entries(catalog)) {
    if (value && typeof value === "object") flatten(value, `${prefix}${key}.`, out);
    else out[`${prefix}${key}`] = value;
  }
  return out;
}

const codex = {
  id: "codex", name: "ChatGPT", enabled: true, hasSecret: true, authKind: "oauth", apiStyle: "openai_codex_responses",
  models: [{ id: "gpt-codex", fastModeAllowed: true }, { id: "gpt-mini" }],
};
const relay = {
  id: "relay", name: "Relay", enabled: true, hasSecret: true, authKind: "api_key", apiStyle: "responses",
  models: [{ id: "gpt-relay", fastModeAllowed: true }],
};
const completions = {
  id: "completions", name: "Gateway", enabled: true, hasSecret: true, authKind: "api_key", apiStyle: "chat_completions",
  models: [{ id: "chat", fastModeAllowed: true }],
};
const session = (provider, modelId, extra = {}) => ({
  id: "s1", title: "Task", messageCount: 0, mode: "agent", thinkingLevel: "medium", permissionMode: "inherit",
  providerId: provider.id, modelId, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", ...extra,
});

function setup(t, state) {
  const toasts = [];
  const configures = [];
  const creates = [];
  t.mock.method(api, "configureSession", async (id, config) => {
    configures.push(config);
    return { session: { ...useAppStore.getState().sessions.find((item) => item.id === id), ...config, id } };
  });
  t.mock.method(api, "createSession", async (config) => {
    creates.push(config);
    return { session: { ...config, id: "created", title: "New task", messageCount: 0, messages: [] } };
  });
  useAppStore.setState({
    providers: [codex, relay, completions],
    sessions: [],
    activeSessionId: null,
    runningSessions: {},
    pendingPlans: {},
    recentModels: [],
    draftConfiguration: null,
    workspace: null,
    settings: { defaultProviderId: codex.id, defaultModelId: "gpt-codex", defaultMode: "agent" },
    showToast: (message, options) => { toasts.push({ message, variant: options?.variant }); },
    ...state,
  });
  return { toasts, configures, creates };
}

test("/fast toggles an allowed subscription model's session through session.configure", async (t) => {
  const { toasts, configures } = setup(t, { sessions: [session(codex, "gpt-codex")], activeSessionId: "s1" });
  await runPaletteCommand("builtin.session.fast");
  assert.equal(configures.length, 1);
  assert.equal(configures[0].fastMode, true);
  assert.equal(configures[0].thinkingLevel, "medium", "other selections are resent unchanged");
  assert.equal(useAppStore.getState().sessions[0].fastMode, true);
  assert.equal(toasts[0].message, en.chat.fastModeOn);

  await runPaletteCommand("builtin.session.fast");
  assert.equal(configures[1].fastMode, false);
  assert.equal(useAppStore.getState().sessions[0].fastMode, false);
  assert.equal(toasts[1].message, en.chat.fastModeOff);
});

test("/fast on a per-token Responses model warns about the price", async (t) => {
  const { toasts, configures } = setup(t, { sessions: [session(relay, "gpt-relay")], activeSessionId: "s1" });
  await runPaletteCommand("builtin.session.fast");
  assert.equal(configures[0].fastMode, true);
  assert.equal(toasts[0].message, en.chat.fastModeOnUsage);
});

test("/fast refuses a model the user has not allowed, and a wire without the tier", async (t) => {
  const notAllowed = setup(t, { sessions: [session(codex, "gpt-mini")], activeSessionId: "s1" });
  await runPaletteCommand("builtin.session.fast");
  assert.equal(notAllowed.configures.length, 0);
  assert.deepEqual(notAllowed.toasts, [{ message: en.chat.fastModeNotAllowed, variant: "warning" }]);

  const unsupported = setup(t, { sessions: [session(completions, "chat")], activeSessionId: "s1" });
  await runPaletteCommand("builtin.session.fast");
  assert.equal(unsupported.configures.length, 0);
  assert.deepEqual(unsupported.toasts, [{ message: en.chat.fastModeUnsupported, variant: "warning" }]);
});

test("/fast points to model settings instead of toggling a stale switch on an unconfigured model", async (t) => {
  const { configures, toasts } = setup(t, {
    sessions: [session(codex, "gpt-mini", { fastMode: true })],
    activeSessionId: "s1",
  });
  await runPaletteCommand("builtin.session.fast");
  assert.equal(configures.length, 0);
  assert.deepEqual(toasts, [{ message: en.chat.fastModeNotAllowed, variant: "warning" }]);
});

for (const command of ["fast", "ultrafast"]) {
  test(`/${command} refuses remote sessions`, async (t) => {
    const { configures, toasts } = setup(t, {
      sessions: [session(codex, "gpt-codex", { id: "remote:host:s1", source: "remote" })],
      activeSessionId: "remote:host:s1",
    });
    await runPaletteCommand(`builtin.session.${command}`);
    assert.equal(configures.length, 0);
    assert.deepEqual(toasts, [{ message: en.chat.fastModeRemote, variant: "warning" }]);
  });
}

test("/fast on the new-task draft carries the switch into the created session", async (t) => {
  const { configures, creates } = setup(t, {});
  await runPaletteCommand("builtin.session.fast");
  assert.equal(configures.length, 0);
  assert.deepEqual(useAppStore.getState().draftConfiguration, { fastMode: true, fastModeTier: "fast" });

  // Choosing a model on the draft keeps the switch.
  await useAppStore.getState().configureActiveSession({
    mode: "agent", providerId: codex.id, modelId: "gpt-codex", thinkingLevel: "high",
  });
  assert.equal(useAppStore.getState().draftConfiguration.fastMode, true);

  await materializeDraftSession();
  assert.equal(creates.length, 1);
  assert.equal(creates[0].fastMode, true);
  assert.equal(creates[0].thinkingLevel, "high");
});

test("a draft without /fast creates a session on the default tier and default thinking", async (t) => {
  const { creates } = setup(t, {});
  await materializeDraftSession();
  assert.equal(creates.length, 1);
  assert.equal("fastMode" in creates[0], false);
});

test("the Composer marks Fast only when the switch is on for an allowed model", () => {
  assert.equal(sessionFastModeActive(codex, "gpt-codex", { fastMode: true }), true);
  assert.equal(sessionFastModeActive(codex, "gpt-codex", { fastMode: false }), false);
  assert.equal(sessionFastModeActive(codex, "gpt-mini", { fastMode: true }), false);
  assert.equal(sessionFastModeActive(completions, "chat", { fastMode: true }), false);
  assert.equal(sessionFastModeActive(undefined, undefined, { fastMode: true }), false);
});

// #2507: `/ultrafast` is the same switch and the same model opt-in as `/fast`;
// only the requested tier differs.
test("/ultrafast and /fast share one switch: the named tier turns on, the same tier again turns off", async (t) => {
  const { toasts, configures } = setup(t, { sessions: [session(codex, "gpt-codex")], activeSessionId: "s1" });
  await runPaletteCommand("builtin.session.ultrafast");
  assert.equal(configures[0].fastMode, true);
  assert.equal(configures[0].fastModeTier, "ultrafast");
  assert.equal(useAppStore.getState().sessions[0].fastModeTier, "ultrafast");
  assert.equal(toasts[0].message, en.chat.ultrafastModeOn);

  // `/fast` while Ultrafast is on switches tiers instead of turning off.
  await runPaletteCommand("builtin.session.fast");
  assert.equal(configures[1].fastMode, true);
  assert.equal(configures[1].fastModeTier, "fast");
  assert.equal(toasts[1].message, en.chat.fastModeOn);

  await runPaletteCommand("builtin.session.ultrafast");
  await runPaletteCommand("builtin.session.ultrafast");
  assert.equal(configures[3].fastMode, false);
  assert.equal(useAppStore.getState().sessions[0].fastMode, false);
  assert.equal(toasts[3].message, en.chat.ultrafastModeOff);
});

test("a tier switch the session refuses is not announced as on", async (t) => {
  const refusals = [
    { pendingPlans: { s1: { status: "pending" } } },
    { capabilities: { canConfigureModel: false } },
  ];
  for (const { pendingPlans = {}, ...extra } of refusals) {
    const { toasts, configures } = setup(t, {
      sessions: [session(codex, "gpt-codex", { fastMode: true, fastModeTier: "fast", ...extra })],
      activeSessionId: "s1",
      pendingPlans,
    });
    await runPaletteCommand("builtin.session.ultrafast");
    assert.equal(configures.length, 0);
    assert.equal(useAppStore.getState().sessions[0].fastModeTier, "fast");
    assert.deepEqual(toasts, []);
  }
});

test("turning the switch off resets the tier, so a later plain Fast is not Ultrafast", async (t) => {
  const { configures } = setup(t, {
    sessions: [session(codex, "gpt-codex", { fastMode: true, fastModeTier: "ultrafast" })], activeSessionId: "s1",
  });
  await runPaletteCommand("builtin.session.ultrafast");
  assert.equal(configures[0].fastMode, false);
  assert.equal(configures[0].fastModeTier, "fast");

  setup(t, { draftConfiguration: { fastMode: true, fastModeTier: "ultrafast" } });
  await runPaletteCommand("builtin.session.ultrafast");
  assert.deepEqual(useAppStore.getState().draftConfiguration, { fastMode: false, fastModeTier: "fast" });
});

test("/ultrafast needs the same Fast mode opt-in as /fast", async (t) => {
  const notAllowed = setup(t, { sessions: [session(codex, "gpt-mini")], activeSessionId: "s1" });
  await runPaletteCommand("builtin.session.ultrafast");
  assert.equal(notAllowed.configures.length, 0);
  assert.deepEqual(notAllowed.toasts, [{ message: en.chat.fastModeNotAllowed, variant: "warning" }]);

  const usage = setup(t, { sessions: [session(relay, "gpt-relay")], activeSessionId: "s1" });
  await runPaletteCommand("builtin.session.ultrafast");
  assert.equal(usage.configures[0].fastModeTier, "ultrafast");
  assert.equal(usage.toasts[0].message, en.chat.ultrafastModeOnUsage);
});

test("/ultrafast on the new-task draft creates the session on the ultrafast tier", async (t) => {
  const { creates } = setup(t, {});
  await runPaletteCommand("builtin.session.ultrafast");
  await materializeDraftSession();
  assert.equal(creates[0].fastMode, true);
  assert.equal(creates[0].fastModeTier, "ultrafast");
});

test("the Composer shows the tier only while the switch is active", () => {
  assert.equal(sessionFastModeTier(codex, "gpt-codex", { fastMode: true }), "fast");
  assert.equal(sessionFastModeTier(codex, "gpt-codex", { fastMode: true, fastModeTier: "ultrafast" }), "ultrafast");
  assert.equal(sessionFastModeTier(codex, "gpt-codex", { fastMode: false, fastModeTier: "ultrafast" }), undefined);
  assert.equal(sessionFastModeTier(codex, "gpt-mini", { fastMode: true, fastModeTier: "ultrafast" }), undefined);
});

test("session configure rejects an unknown speed tier before it reaches the Host (#2507)", async () => {
  const { registerSessionConfigureIpc } = await import("../electron/main/ipc/session-configure-ipc.ts");
  const calls = [];
  let configure;
  registerSessionConfigureIpc({
    registrar: { handle: (_channel, handler) => { configure = handler; } },
    getHost: () => ({ call: async (method, params) => { calls.push([method, params]); return { session: null }; } }),
    getSidecar: () => null,
    activeTurns: new Map(),
    acquireSessionOperation: async () => () => {},
    modeCatalog: { snapshotFor: async () => undefined },
  });
  await assert.rejects(configure("s1", { mode: "agent", fastModeTier: "turbo" }), { errorCode: "INVALID_ARGUMENT" });
  assert.deepEqual(calls.filter(([method]) => method === "session.configure"), []);
  await configure("s1", { mode: "agent", fastMode: true, fastModeTier: "ultrafast" });
  assert.equal(calls.find(([method]) => method === "session.configure")[1].fastModeTier, "ultrafast");
});
