import assert from "node:assert/strict";
import { register, registerHooks } from "node:module";
import test from "node:test";
import { IPC } from "@pi-desktop/shared/protocol";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "electron") {
      return { url: "data:text/javascript,export const app = {}, BrowserWindow = {};", shortCircuit: true };
    }
    return next(specifier, context);
  },
});
register(new URL("helpers/ts-import-hooks.mjs", import.meta.url));

test("dismissing onboarding changes just the onboarding preference", async () => {
  const { registerAppIpc } = await import("../electron/main/ipc/app-ipc.ts");
  const calls = [];
  const handlers = new Map();
  const host = {
    async call(method, params) {
      calls.push({ method, params });
      if (method === "settings.get") return { theme: "dark", onboardingDismissed: false };
      return { ok: true };
    },
  };
  registerAppIpc({
    registrar: {
      handle: (channel, handler) => handlers.set(channel, handler),
      handleWithEvent() {},
    },
    getHost: () => host,
  });

  assert.deepEqual(await handlers.get(IPC.invoke.appDismissOnboarding)(), { ok: true });
  assert.deepEqual(calls, [{ method: "settings.set", params: { onboardingDismissed: true } }]);
});
