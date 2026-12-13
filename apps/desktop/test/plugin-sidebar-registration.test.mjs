import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";
import { IPC } from "@pi-desktop/shared";

// Exercise the production plugin list (Electron is the external boundary).
function listFor(row, runtime) {
  const source = fs.readFileSync(new URL("../electron/main/ipc/plugin-ipc.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const exports = {};
  new Function("exports", "require", outputText)(exports, (name) => name === "@pi-desktop/shared" ? { IPC } : {});
  const routes = new Map();
  exports.registerPluginIpc({ registrar: { handle: (id, handler) => routes.set(id, handler), handleWithEvent() {} },
    getHost: () => ({ call: async () => ({ plugins: [row] }) }), rememberPluginScopes() {},
    plugins: { getAgentExtensions: () => [], rendererDescriptor: () => undefined, getComposerTransforms: () => [], getLoaded: () => runtime.loaded } });
  return async () => (await routes.get(IPC.invoke.pluginList)()).plugins[0].sessionCollaborationSidebar;
}

test("sidebar opt-in is a live, declared registration rather than an installed plugin identity", async () => {
  const row = { id: "any.team", enabled: true, status: "ready" };
  const loaded = { ready: false, disposing: false, manifest: { contributes: {} } };
  const runtime = { loaded };
  const read = listFor(row, runtime);
  assert.equal(await read(), undefined);
  loaded.manifest.contributes.sessionCollaborationSidebar = true;
  assert.equal(await read(), undefined, "initializing");
  loaded.ready = true;
  assert.equal(await read(), true);
  row.enabled = false;
  assert.equal(await read(), undefined);
  row.enabled = true; loaded.disposing = true;
  assert.equal(await read(), undefined);
  runtime.loaded = undefined;
  assert.equal(await read(), undefined);
});
