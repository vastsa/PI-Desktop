import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { PROTOCOL_VERSION } from "@pi-desktop/shared";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { api } = await import("../src/lib/api.ts");
const { useAppStore } = await import("../src/stores/app-store.ts");

test("bootstrap recovers registered project tabs when Chromium state is missing", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value),
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  });
  const responses = {
    getSettings: { defaultMode: "agent" }, getVersion: { protocolVersion: PROTOCOL_VERSION },
    health: { ok: true }, listSessions: { sessions: [] }, listProviders: { providers: [] },
    getProject: { workspace: { path: "/active", name: "Active" } }, getOnboarding: {},
    listPlugins: { plugins: [] }, listPluginViews: [],
    listNotifications: { notifications: [], unreadCount: 0 }, pendingPlans: { plans: [] },
    getSidebarPreferences: null, setSidebarPreferences: undefined,
    listProjects: { projects: [{ path: "/synthetic/alpha" }, { path: "/synthetic/beta" }] },
  };
  for (const [method, response] of Object.entries(responses)) {
    t.mock.method(api, method, async () => response);
  }
  await useAppStore.getState().bootstrap();
  const state = useAppStore.getState();
  assert.equal(state.healthOk, true, state.error);
  assert.deepEqual(state.openProjectPaths, ["/synthetic/alpha", "/synthetic/beta", "/active"]);
});
