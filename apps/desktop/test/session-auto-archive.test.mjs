import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { PROTOCOL_VERSION } from "@pi-desktop/shared";
import { seedRunningSessionApi } from "./helpers/session-running-fixture.mjs";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { useAppStore: store } = await import("../src/stores/app-store.ts");
const { api, normalizeSettings, validateSettingsWrite } = await import("../src/lib/api.ts");
const { createProviderCatalogRuntime } = await import("../electron/main/runtime/provider-catalog.ts");
const catalog = createProviderCatalogRuntime({ getHost: () => null, modelsDevCatalog: {} });
const now = Date.parse("2026-12-16T12:00:00Z");
const day = 86_400_000;
const ago = (days) => new Date(now - days * day).toISOString();

test("both settings boundaries fail closed and Off survives a merge write", context => {
  globalThis.window = { piDesktop: { platform: "darwin" } };
  context.after(() => { delete globalThis.window; });
  for (const value of [undefined, null, 0, 1, 7.5, 31, "7", true, {}, NaN, 7, 14, 30]) {
    const settings = { sessionAutoArchiveDays: value };
    const expected = [7, 14, 30].includes(value) ? value : undefined;
    assert.equal(normalizeSettings(settings).sessionAutoArchiveDays, expected);
    assert.equal(catalog.normalizeSettings(settings).sessionAutoArchiveDays, expected);
    if (value != null && expected === undefined) {
      assert.throws(() => validateSettingsWrite(settings), { errorCode: "INVALID_PARAMS" });
      assert.throws(() => catalog.validateSettingsWrite(settings), { errorCode: "INVALID_PARAMS" });
    }
  }
  const stored = { sessionAutoArchiveDays: 7, theme: "light" };
  const update = catalog.validateSettingsWrite(validateSettingsWrite({ sessionAutoArchiveDays: null }));
  const read = normalizeSettings(catalog.normalizeSettings({ ...stored, ...JSON.parse(JSON.stringify(update)) }));
  assert.equal(read.sessionAutoArchiveDays, undefined);
  assert.equal(read.theme, "light");
});

function fixture(context, days) {
  context.mock.timers.enable({ apis: ["Date"], now });
  store.setState(store.getInitialState(), true);
  const snapshot = seedRunningSessionApi(api, PROTOCOL_VERSION);
  const example = snapshot.sessions[0];
  const add = (id, patch = {}) => snapshot.sessions.push({ ...example, id, title: id, updatedAt: ago(8), ...patch });
  const settings = { defaultMode: "agent", sessionAutoArchiveDays: days };
  let backup = { openProjectPaths: [], sessionMeta: {}, projectMeta: {}, sessionView: {} };
  const writes = [];
  api.getSettings = async () => ({ ...settings });
  api.getSidebarPreferences = async () => structuredClone(backup);
  api.setSidebarPreferences = async (value) => { backup = structuredClone(value); writes.push(backup); };
  api.listSessions = async () => structuredClone(snapshot);
  return { snapshot, settings, add, writes, meta: backup.sessionMeta };
}

test("bootstrap protects live and pending work, empty rows and the exact cutoff; restoration survives reload", async context => {
  const { add, meta, writes, settings, snapshot } = fixture(context, 7);
  for (const id of ["pinned", "permission", "ask", "queued", "active", "selecting", "manual", "old"]) add(id);
  add("cutoff", { updatedAt: ago(7) });
  add("empty", { messageCount: 0 });
  add("unknown", { messageCount: undefined });
  add("bad-date", { updatedAt: "not-a-date" });
  add("numeric-date", { updatedAt: 0 });
  add("short-date", { updatedAt: "7" });
  add("future", { updatedAt: ago(-1) });
  add("scheduled", { scheduledRun: true });
  meta.pinned = { pinned: true };
  meta.manual = { archived: true };
  meta.old = { order: 2, manualTitle: true };
  store.setState({
    activeSessionId: "active", selectingSessionId: "selecting", pendingPermissions: { permission: [{}] },
    pendingAsks: { ask: [{}] }, queuedPrompts: { queued: [{}] },
  });
  await store.getState().bootstrap();
  const state = store.getState();
  assert.equal(state.healthOk, true, state.error);
  assert.deepEqual(state.sessions.filter(session => session.archived).map(session => session.id).sort(), ["idle", "manual", "old"]);
  assert.equal(state.getVisibleSessions().some(session => session.id === "old"), false);
  state.setShowArchived(true);
  assert.ok(state.getVisibleSessions().some(session => session.id === "old"));
  state.restoreSession("old");
  state.restoreSession("manual");
  assert.equal(writes.at(-1).sessionMeta.old.manualTitle, true);
  assert.equal(writes.at(-1).sessionMeta.old.order, 2);
  store.setState(store.getInitialState(), true);
  await store.getState().bootstrap();
  const archived = id => store.getState().sessionMeta[id]?.archived === true;
  assert.equal(archived("old"), false);
  assert.equal(archived("manual"), true);
  snapshot.sessions.find(session => session.id === "old").title = "Renamed";
  context.mock.timers.tick(600_000);
  await store.getState().refreshSessions();
  assert.equal(archived("old"), false, "renaming is not activity");
  snapshot.sessions.find(session => session.id === "old").updatedAt = ago(7.5);
  context.mock.timers.tick(600_000);
  await store.getState().refreshSessions();
  assert.equal(archived("old"), true, "new activity ends the exemption");
  store.getState().toggleSessionArchived("old");
  store.getState().archiveSession("old");
  store.getState().restoreSession("old");
  settings.sessionAutoArchiveDays = 14;
  await store.getState().refreshProviders();
  settings.sessionAutoArchiveDays = 7;
  await store.getState().refreshProviders();
  assert.equal(archived("old"), true, "manual re-archive clears the auto-restore exemption");
});

test("a saved deadline waits for the fresh catalog and protects newly running sessions", async context => {
  const { add, settings, snapshot } = fixture(context, 30);
  add("just-started");
  add("just-updated");
  add("still-idle");
  await store.getState().bootstrap();
  snapshot.runningSessionIds.push("just-started");
  snapshot.sessions.find(session => session.id === "just-updated").updatedAt = ago(1);
  settings.sessionAutoArchiveDays = 7;
  store.setState({ settings: { ...settings } });
  await store.getState().refreshProviders();
  const { sessionMeta } = store.getState();
  assert.equal(sessionMeta["just-started"], undefined);
  assert.equal(sessionMeta["just-updated"], undefined);
  assert.equal(sessionMeta["still-idle"].archived, true);
  settings.sessionAutoArchiveDays = null;
  await store.getState().refreshProviders();
  add("while-off");
  await store.getState().refreshSessions();
  assert.equal(store.getState().sessionMeta["while-off"], undefined);
  settings.sessionAutoArchiveDays = 7;
  await store.getState().refreshProviders();
  assert.equal(store.getState().sessionMeta["while-off"].archived, true);
});

test("Off is inert, changed deadlines scan immediately and unchanged list refreshes are throttled", async context => {
  const { add, settings, writes } = fixture(context);
  add("week");
  await store.getState().bootstrap();
  await store.getState().refreshSessions();
  assert.deepEqual(store.getState().sessionMeta, {});
  settings.sessionAutoArchiveDays = 30;
  await store.getState().refreshProviders();
  assert.equal(store.getState().sessionMeta.idle.archived, true);
  assert.equal(store.getState().sessionMeta.week, undefined);
  settings.sessionAutoArchiveDays = 7;
  await store.getState().refreshProviders();
  assert.equal(store.getState().sessionMeta.week.archived, true);
  const before = writes.length;
  add("later");
  add("later2");
  context.mock.timers.tick(599_999);
  await store.getState().refreshSessions();
  assert.equal(writes.length, before);
  context.mock.timers.tick(1);
  await store.getState().refreshSessions();
  assert.equal(writes.length, before + 1);
  assert.equal(writes.at(-1).sessionMeta.later.archived, true);
  assert.equal(writes.at(-1).sessionMeta.later2.archived, true);
});

test("list refresh shares unchanged rows and arrays without hiding nested changes or reordering", async context => {
  const { snapshot } = fixture(context);
  snapshot.sessions[0].capabilities = { canPrompt: true, canStop: true };
  snapshot.sessions[0].supportedThinkingLevels = ["off", "low"];
  await store.getState().bootstrap();
  const previous = store.getState().sessions;
  await store.getState().refreshSessions();
  assert.equal(store.getState().sessions, previous);
  snapshot.sessions[0].capabilities.canStop = false;
  await store.getState().refreshProviders();
  const changed = store.getState().sessions;
  assert.notEqual(changed[0], previous[0]);
  assert.equal(changed[0].capabilities.canStop, false);
  assert.equal(changed[1], previous[1]);
  snapshot.sessions.reverse();
  await store.getState().refreshSessions();
  assert.equal(store.getState().sessions[0], changed[1]);
  assert.equal(store.getState().sessions[1], changed[0]);
});
