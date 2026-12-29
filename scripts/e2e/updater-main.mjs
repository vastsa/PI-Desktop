import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { app, BrowserWindow, ipcMain } from "electron";
import electronUpdater from "electron-updater";
import { IPC } from "@pi-desktop/shared";
import { AppUpdaterController } from "../../apps/desktop/electron/main/updater";
import { registerSettingsIpc } from "../../apps/desktop/electron/main/ipc/settings-ipc";
import { waitFor } from "./wait.mjs";

async function run() {
  assert.equal(app.isPackaged, true, "The fixture must run as a packaged Electron app");
  const scratch = process.env.PI_UPDATE_FIXTURE_ROOT;
  assert(scratch);
  assert.equal(process.env.APPIMAGE, join(scratch, "fixture.AppImage"));
  app.setPath("userData", join(scratch, "profile"));
  const settingsPath = join(scratch, "settings.json");
  let settings = { theme: "light", language: "en", updatePreference: "automatic" };
  try {
    settings = JSON.parse(await readFile(settingsPath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const host = {
    async call(method, input) {
      if (method === "settings.get") return { ...settings };
      assert.equal(method, "settings.set");
      settings = { ...settings, ...input };
      await writeFile(settingsPath, JSON.stringify(settings));
      return { ok: true };
    },
  };
  const registrar = {
    handle(channel, handler) {
      ipcMain.handle(channel, async (_event, ...args) => ({ ok: true, data: await handler(...args) }));
    },
  };
  const updater = new electronUpdater.AppImageUpdater();
  updater.disableDifferentialDownload = true;
  let window;
  const controller = new AppUpdaterController({
    logger: { app: (...args) => console.log(JSON.stringify(args)) },
    send: (channel, payload) => window?.webContents.send(channel, payload),
    currentVersion: app.getVersion(),
    autoUpdater: updater,
    readUpdateSettings: () => host.call("settings.get"),
    persistLastNotifiedVersion: (version) => host.call("settings.set", { lastNotifiedUpdateVersion: version }),
  });
  registerSettingsIpc({
    registrar,
    sendToRenderer: () => {},
    getHost: () => host,
    getSidecar: () => null,
    dataDir: scratch,
    normalizeSettings: (value) => value,
    validateSettingsWrite: (value) => value,
    testNetworkProxy: async () => ({}),
    applyNetworkProxyFromAppSettings: async () => {},
    currentNetworkProxy: () => null,
    applyApplicationMenuSettings: () => {},
    applyDeveloperMode: () => {},
    applyPreventScreenSleep: () => {},
    applyKeepAwakeWhileRunning: () => {},
    applyForegroundCacheWarming: () => {},
    applyUpdatePreference: (value) => controller.setPreference(value),
    resolveEffectiveCommandShell: async () => ({ choices: [], effective: null }),
  });
  registrar.handle(IPC.invoke.updatesGetState, () => controller.getState());
  registrar.handle(IPC.invoke.updatesCheck, () => controller.check({ manual: true }));
  registrar.handle(IPC.invoke.updatesInstall, () => {
    controller.install();
    assert.equal(controller.isInstallingUpdate(), true);
    console.log("UPDATER_E2E install passed");
  });
  registrar.handle(IPC.invoke.pluginScenicThemesDestinations, () => []);
  registrar.handle(IPC.invoke.providersList, () => ({ providers: [] }));
  registrar.handle(IPC.invoke.sessionList, () => ({ sessions: [] }));
  registrar.handle(IPC.invoke.appGetOnboarding, () => ({}));
  registrar.handle(IPC.invoke.appGetVersion, () => ({ version: app.getVersion(), platform: process.platform }));
  await app.whenReady();
  const feed = await readFile(join(scratch, "feed"), "utf8");
  const stats = async () => (await fetch(`${feed}stats`)).json();
  window = new BrowserWindow({
    show: false, width: 1000, height: 720,
    webPreferences: {
      preload: join(app.getAppPath(), "preload.cjs"),
      sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    },
  });
  window.webContents.on("console-message", (event) => console.error(event.message));
  await window.loadFile(join(app.getAppPath(), "index.html"));
  await window.webContents.executeJavaScript(
    'window.updateProbe ? true : new Promise(resolve => window.addEventListener("update-probe-ready", () => resolve(true), { once: true }))',
  );
  const probe = (expression) => window.webContents.executeJavaScript(`window.updateProbe.${expression}`);
  app.on("before-quit", () => controller.dispose());

  if (process.env.PI_UPDATE_FIXTURE_PHASE === "cancel") {
    await probe('preference("Automatic")');
    await probe("check()");
    await waitFor(async () => (await stats()).active === 1, 8_000, "an actual HTTP transfer");
    await probe('choose("Manual")');
    await probe("manualAvailable()");
    await waitFor(async () => (await stats()).active === 0, 8_000, "Manual to abort the HTTP transfer");
    assert.equal(controller.getState().status, "available");
    assert.equal(updater.autoInstallOnAppQuit, false);
    assert.throws(() => controller.install(), /no downloaded update/);
    assert.equal(JSON.parse(await readFile(settingsPath, "utf8")).updatePreference, "manual");
    console.log("UPDATER_E2E cancel passed");
    app.quit();
  } else {
    assert.equal(settings.updatePreference, "manual");
    await controller.check();
    await probe('preference("Manual")');
    await probe("manualAvailable()");
    assert.equal((await stats()).requests, 1, "Manual discovery after restart must not download");
    await probe('choose("Automatic")');
    await probe("downloaded()");
    await updater.downloadUpdate();
    await probe('choose("Manual")');
    await probe("manualAvailable()");
    assert.equal(updater.autoInstallOnAppQuit, false);
    await probe('choose("Automatic")');
    await probe("downloaded()");
    await probe("install()");
  }
}

run().catch((error) => {
  console.error(error);
  app.exit(1);
});
