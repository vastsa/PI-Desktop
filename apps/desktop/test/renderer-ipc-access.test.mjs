import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { IPC } from "@pi-desktop/shared/protocol";

register(new URL("helpers/ts-import-hooks.mjs", import.meta.url));

async function loadAccess() {
  return import("../electron/main/renderer-access.ts");
}

function surface(id, url) {
  const contents = {
    id,
    isDestroyed: () => false,
    getURL: () => contents.mainFrame.url,
    mainFrame: { url },
  };
  return {
    window: { isDestroyed: () => false, webContents: contents },
    event: () => ({ sender: contents, senderFrame: contents.mainFrame }),
  };
}

test("main IPC accepts only the current shell window's own entry frame", async () => {
  const { createRendererIpcAccess } = await loadAccess();
  const entry = "http://localhost:5173/";
  const main = surface(1, entry);
  const foreign = surface(2, entry);
  const access = createRendererIpcAccess({
    getMainWindow: () => main.window,
    getPluginLauncherWindow: () => null,
    rendererUrl: entry,
  });
  const health = IPC.invoke.appHealth;
  assert.doesNotThrow(() => access.assertCanInvoke(main.event(), health));
  assert.throws(() => access.assertCanInvoke(foreign.event(), health), { errorCode: "PERMISSION_DENIED" });
  for (const senderFrame of [null, { url: entry }]) {
    assert.throws(() => access.assertCanInvoke({ ...main.event(), senderFrame }, health), { errorCode: "PERMISSION_DENIED" });
  }
  main.window.webContents.mainFrame = { url: "http://localhost:5173/help" };
  assert.throws(() => access.assertCanInvoke(main.event(), health), { errorCode: "PERMISSION_DENIED" });
});

test("launcher and voice widget may invoke the channels their normal UI uses", async () => {
  const { createRendererIpcAccess } = await loadAccess();
  const entry = "http://localhost:5173/";
  const main = surface(1, entry);
  const launcher = surface(2, `${entry}?surface=plugin-launcher`);
  const widget = surface(3, `${entry}?surface=live-voice-widget`);
  const access = createRendererIpcAccess({
    getMainWindow: () => main.window,
    getPluginLauncherWindow: () => launcher.window,
    isLiveVoiceWidget: (id) => id === 3,
    rendererUrl: entry,
  });
  for (const channel of [
    IPC.invoke.settingsGet, IPC.invoke.pluginLauncherCatalog, IPC.invoke.pluginLauncherOpenApp,
    IPC.invoke.pluginOpenPanel, IPC.invoke.pluginLauncherContentHeight,
    IPC.invoke.pluginLauncherOpenMarket, IPC.invoke.pluginLauncherDismiss,
  ]) {
    assert.doesNotThrow(() => access.assertCanInvoke(launcher.event(), channel));
  }
  for (const channel of [IPC.invoke.settingsGet, IPC.invoke.liveVoiceWidgetAction, IPC.invoke.liveVoiceWidgetVisibility]) {
    assert.doesNotThrow(() => access.assertCanInvoke(widget.event(), channel));
  }
  for (const event of [launcher.event(), widget.event()]) {
    assert.throws(() => access.assertCanInvoke(event, IPC.invoke.appHealth), { errorCode: "PERMISSION_DENIED" });
    assert.throws(() => access.assertMainWindowSender(event), { errorCode: "PERMISSION_DENIED" });
  }
  launcher.window.webContents.mainFrame = { url: entry };
  assert.throws(() => access.assertCanInvoke(launcher.event(), IPC.invoke.settingsGet), { errorCode: "PERMISSION_DENIED" });
});

test("shell navigation only accepts its own entry and keeps child-frame redirects separate", async () => {
  const { lockRendererNavigation, rendererEntryUrl } = await loadAccess();
  const entry = rendererEntryUrl("plugin-launcher", "http://localhost:5173/app?locale=en");
  assert.equal(entry.href, "http://localhost:5173/app?locale=en&surface=plugin-launcher");
  const packaged = rendererEntryUrl("main", "");
  const mainDir = dirname(fileURLToPath(new URL("../electron/main/module-path.ts", import.meta.url)));
  assert.equal(packaged.href, pathToFileURL(join(mainDir, "../renderer/index.html")).href);

  const listeners = new Map();
  lockRendererNavigation({ on: (name, listener) => listeners.set(name, listener) }, entry);
  const prevented = (name, url, isMainFrame = true) => {
    let blocked = false;
    listeners.get(name)({ url, isMainFrame, preventDefault: () => { blocked = true; } });
    return blocked;
  };
  assert.equal(prevented("will-navigate", entry.href), false);
  assert.equal(prevented("will-navigate", "http://localhost:5173/app"), true);
  assert.equal(prevented("will-redirect", "http://localhost:5173/help"), true);
  assert.equal(prevented("will-redirect", "http://localhost:5173/help", false), false);
});
