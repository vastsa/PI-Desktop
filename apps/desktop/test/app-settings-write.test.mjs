import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const stub = registerHooks({
  resolve(specifier, context, next) {
    if (!context.parentURL?.endsWith("/persist-app-settings.ts")) return next(specifier, context);
    if (specifier === "./api") {
      return { url: "data:text/javascript,export const api = { setSettings: (value) => globalThis.writeSettingsFixture(value) }", shortCircuit: true };
    }
    if (specifier === "../stores/app-store") {
      return { url: "data:text/javascript,export const useAppStore = { getState: () => globalThis.settingsFixture, setState: (update) => Object.assign(globalThis.settingsFixture, update(globalThis.settingsFixture)) }", shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { persistAppSettings } = await import("../src/lib/persist-app-settings.ts").finally(() => stub.deregister());

test("a queued notice acknowledgement preserves the latest network mode after a settings save", async (t) => {
  const writeStarted = Promise.withResolvers();
  const allowWrite = Promise.withResolvers();
  const sent = [];
  globalThis.settingsFixture = { settings: { theme: "dark", networkPolicy: { mode: "relaxed" } } };
  globalThis.writeSettingsFixture = async (value) => {
    sent.push(value);
    if (sent.length === 1) {
      writeStarted.resolve();
      await allowWrite.promise;
    }
  };
  t.after(() => {
    delete globalThis.settingsFixture;
    delete globalThis.writeSettingsFixture;
  });
  const strict = persistAppSettings({ networkPolicy: { mode: "strict" } });
  await writeStarted.promise;
  const notice = persistAppSettings(({ networkPolicy }) => ({
    networkPolicy: { ...networkPolicy, insecureNoticeAcknowledged: true },
  }));
  assert.equal(sent.length, 1);
  allowWrite.resolve();
  await Promise.all([strict, notice]);
  assert.deepEqual(sent, [
    { networkPolicy: { mode: "strict" } },
    { networkPolicy: { mode: "strict", insecureNoticeAcknowledged: true } },
  ]);
  assert.deepEqual(globalThis.settingsFixture.settings, {
    theme: "dark", networkPolicy: { mode: "strict", insecureNoticeAcknowledged: true },
  });
});

test("queued capture and module edits preserve a pending disable and sibling switches", async (t) => {
  const model = { providerId: "local", modelId: "vision" };
  globalThis.settingsFixture = {
    settings: { computerUse: { enabled: true, model }, sidebarModules: { projects: false } },
  };
  const sent = [];
  globalThis.writeSettingsFixture = async (patch) => { sent.push(patch); };
  t.after(() => {
    delete globalThis.settingsFixture;
    delete globalThis.writeSettingsFixture;
  });
  // These controls all fire before the renderer receives its first acknowledgement.
  await Promise.all([
    persistAppSettings({ computerUse: { enabled: false } }),
    persistAppSettings({ computerUse: { defaultCapture: "a11y-only" } }),
    persistAppSettings({ sidebarModules: { newTask: false } }),
    persistAppSettings({ sidebarModules: { sessions: false } }),
  ]);
  const computerUse = { enabled: false, model, defaultCapture: "a11y-only" };
  const sidebarModules = { projects: false, newTask: false, sessions: false };
  assert.deepEqual(sent[1], { computerUse });
  assert.deepEqual(sent[3], { sidebarModules });
  assert.deepEqual(globalThis.settingsFixture.settings, { computerUse, sidebarModules });
});
