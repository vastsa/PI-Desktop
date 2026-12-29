import {
  readMainModuleSync,
  readMainSourceSync,
} from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, "..");

const watcherSrc = readFileSync(join(desktopRoot, "electron/main/plugin-watcher.ts"), "utf8");
const runtimeSrc = readFileSync(join(desktopRoot, "electron/main/plugin-runtime.ts"), "utf8");
const devApprovalSrc = readFileSync(
  join(desktopRoot, "electron/main/plugin-dev-approval.ts"),
  "utf8",
);
const mainSrc = readMainSourceSync();
const pluginIpcSrc = readMainModuleSync("ipc/plugin-ipc.ts");
const sidecarSrc = readMainModuleSync("runtime/sidecar.ts");
const lifecycleSrc = readMainModuleSync("runtime/lifecycle.ts");
const shutdownSrc = readMainModuleSync("bootstrap/shutdown.ts");
const pluginServicesSrc = readMainModuleSync("services/plugin-services.ts");

function slice(source, from, to) {
  const start = source.indexOf(from);
  assert.ok(start >= 0, `${from} missing`);
  const end = source.indexOf(to, start);
  assert.ok(end > start, `${to} missing after ${from}`);
  return source.slice(start, end);
}

test("a save burst produces one reload, and build output produces none", () => {
  assert.match(watcherSrc, /RELOAD_DEBOUNCE_MS = 300/);
  // Each event restarts the timer, so N writes in one burst reload once.
  const onEvent = slice(watcherSrc, "private onEvent(", "\n}");
  assert.match(onEvent, /if \(existing\) clearTimeout\(existing\)/);
  assert.match(onEvent, /if \(isIgnoredWatchPath\(relative\)\) return/);
  // A plugin writing into its own dist/ must not reload itself forever.
  for (const ignored of ["node_modules", ".git", "dist"]) {
    assert.ok(
      watcherSrc.includes(`"${ignored}"`),
      `${ignored} must not trigger a reload`,
    );
  }
  // A pending reload must not keep the app alive at quit.
  assert.match(onEvent, /timer\.unref\?\.\(\)/);
});

test("watching degrades instead of failing where recursion is unavailable", () => {
  assert.match(watcherSrc, /fsWatch\(dir, \{ recursive: true \}, listener\)/);
  const fallback = slice(watcherSrc, "const defaultWatch", "/**\n * Watches");
  assert.ok(
    fallback.indexOf("recursive: true") < fallback.indexOf("fsWatch(dir, listener)"),
    "flat watch is the fallback, not the default",
  );
  assert.match(watcherSrc, /MAX_WATCHED_PLUGINS = 16/);
  assert.match(watcherSrc, /watcher limit reached/);
});

test("hot reload can never widen the permissions the user approved", () => {
  const reload = slice(runtimeSrc, "async reloadDevPlugin(", "\n  async invokePanelBridge");
  const approval = slice(
    runtimeSrc,
    "private assertDevApprovalWithinCeiling(",
    "\n  async reloadDevPlugin",
  );
  assert.match(reload, /readDeclaredAccess\(dev\.path\)/);
  assert.match(
    reload,
    /assertDevApprovalWithinCeiling\(pluginId, declared, declaredAccess\.fs\)/,
  );
  assert.match(approval, /new Set\(dev\.permissions\)/);
  assert.match(approval, /PERMISSION_DENIED: manifest now requests/);
  // The refusal comes before anything is loaded.
  assert.ok(
    reload.indexOf("assertDevApprovalWithinCeiling") < reload.indexOf("this.loadFromPath"),
    "the permission check must precede the load",
  );
  // Grants track the manifest downwards, so a removed permission goes away.
  assert.match(reload, /this\.loadFromPath\(dev\.path, declared, \{ development: true \}\)/);
  // The ceiling stays what the user approved, not what the last reload used.
  assert.match(reload, /permissions: dev\.permissions/);
  // The ceiling covers file scope too, not just permission names: a reload that
  // adds a glob is asking for more than the user approved.
  assert.match(approval, /widenedFsScope\(dev\.fs, fs\)/);
  // An unreadable manifest grants nothing.
  const declared = slice(devApprovalSrc, "function readDeclaredAccess(", "\nexport function widenedFsScope");
  assert.match(declared, /PLUGIN_INVALID: manifest\.json missing/);
});

test("a broken plugin stays watched so the next save can fix it", () => {
  const unload = slice(runtimeSrc, "async unload(", "\n  /**");
  assert.match(unload, /!this\.reloading\.has\(pluginId\) && !options\.preserveDevState/);
  assert.match(unload, /this\.watcher\.remove\(pluginId\)/);
  assert.match(unload, /this\.devPlugins\.delete\(pluginId\)/);
  // reloadDevPlugin works from its own record, not from the loaded map, which a
  // failed reload has already emptied.
  const reload = slice(runtimeSrc, "async reloadDevPlugin(", "\n  async invokePanelBridge");
  assert.match(reload, /const dev = this\.devPlugins\.get\(pluginId\)/);
  assert.match(reload, /this\.reloading\.add\(pluginId\)/);
  assert.match(reload, /finally \{\s*this\.reloading\.delete\(pluginId\)/);
  // Both outcomes are reported; neither throws at the watcher.
  assert.match(reload, /plugin\.reload\.success/);
  assert.match(reload, /plugin\.reload\.error/);
  assert.doesNotMatch(reload, /throw error/);
});

test("every path that loads a dev plugin arms the watcher", () => {
  // A reviewed load (folder picker, template scaffold) and the paths that load
  // without a review (agent tool import, startup restore, re-enable) all end in
  // the same watch call, so none of them can be hot-reloaded unapproved.
  assert.match(pluginIpcSrc, /if \(loaded\.plugin\?\.id\) plugins\.watchDevPlugin\(loaded\.plugin\.id\)/);
  assert.match(
    pluginIpcSrc,
    /const loadDevPlugin = async \(\s*path: string,\s*grantedPermissions: string\[\] = \[\],\s*reason: "loadDev" \| "reload",\s*\)/,
  );
  assert.match(sidecarSrc, /plugins\.watchDevPlugin\(manifest\.id\)/);
  assert.match(lifecycleSrc, /if \(plugin\.source === "dev"\) plugins\.watchDevPlugin\(plugin\.id\)/);
  assert.match(pluginIpcSrc, /if \(res\.plugin\.source === "dev"\) plugins\.watchDevPlugin\(id\)/);
});

test("manual reload measures the manifest against the approval, not the registry", () => {
  const reload = slice(mainSrc, "handle(IPC.invoke.pluginReload,", "handle(\n    IPC.invoke.pluginReloadConfirm");
  assert.match(reload, /const listed = await host\.call<\{ plugins: any\[\] \}>\("plugins\.list"\)/);
  assert.match(reload, /find\(\(candidate\) => candidate\?\.id === id\)/);
  // The comparison is the recorded approval, which is what the user answered.
  assert.match(reload, /const \{ added, widened \} = beyondApproval\(id, plugin\.path\)/);
  // A manifest that grew is a question, not a load: the plugin keeps running
  // under the old approval until the user answers.
  assert.ok(
    reload.indexOf("reviewFor(plugin.path, \"reload\"") < reload.indexOf("plugins.loadFromPath"),
    "the review must be returned before anything is loaded",
  );
  assert.match(reload, /if \(plugin\.source === "dev"\) plugins\.watchDevPlugin\(id\)/);
  assert.match(reload, /reason: "reload", pluginId: id/);
});

test("watchers are released on teardown and reloads reach the renderer", () => {
  // Quit tears the whole plugin subsystem down; watch disposal rides along
  // inside it rather than being called on its own.
  assert.match(shutdownSrc, /plugins\.disposeAll\(\)/);
  const disposeAll = slice(runtimeSrc, "async disposeAll(", "\n  }");
  assert.match(disposeAll, /this\.disposeWatchers\(\)/);
  const reported = pluginServicesSrc.slice(
    pluginServicesSrc.indexOf("onPluginReloaded:"),
  );
  assert.match(reported, /IPC\.event\.toast/);
  assert.match(reported, /await pluginPanels\.close\(pluginId,\s*\{\s*force:\s*true\s*\}\)/);
  assert.match(reported, /IPC\.event\.pluginChanged,\s*\{ reason: "reload", pluginId \}/);
  assert.ok(
    reported.indexOf("pluginPanels.close(pluginId, { force: true })") <
      reported.indexOf('IPC.event.pluginChanged,{ reason: "reload", pluginId }'),
    "panel teardown must precede notifying renderer of reload",
  );
  assert.match(reported, /Reload failed/);
});
