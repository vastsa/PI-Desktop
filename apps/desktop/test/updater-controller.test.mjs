import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { dirname, join } from "node:path";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
register(pathToFileURL(join(here, "helpers/updater-module-stubs.mjs")));

const { AppUpdaterController } = await import("../electron/main/updater.ts");

class FakeUpdater extends EventEmitter {
  autoDownload = false;
  autoInstallOnAppQuit = false;
  allowPrerelease = false;
  logger = null;
  nextVersion = "0.16.1";
  downloadStarts = [];
  cancellations = [];

  async checkForUpdates() {
    this.emit("checking-for-update");
    const info = {
      version: this.nextVersion,
      files: [],
      path: "",
      sha512: "",
      releaseDate: "2026-10-03T00:00:00.000Z",
    };
    this.emit("update-available", info);
    const cancellationToken = {
      cancel: () => {
        this.cancellations.push(info.version);
        this.emit("update-cancelled", info);
      },
    };
    const downloadPromise = this.autoDownload
      ? (this.downloadStarts.push(info.version), Promise.resolve([]))
      : null;
    return { updateInfo: info, cancellationToken, downloadPromise };
  }

  async downloadUpdate() {
    this.downloadStarts.push(this.nextVersion);
    return [];
  }

  quitAndInstall() {}
}

function createController({ updater, settings = {}, persist = async () => {} }) {
  const logger = { app: () => {} };
  const sent = [];
  const controller = new AppUpdaterController({
    logger,
    send: (channel, payload) => sent.push({ channel, payload }),
    currentVersion: "0.16.0",
    platform: "darwin",
    isPackaged: true,
    autoUpdater: updater,
    readUpdateSettings: async () => settings,
    persistDismissedVersion: persist,
  });
  return { controller, sent };
}

test("dismissing a downloading banner hides the notice without cancelling download or install on quit", async () => {
  const updater = new FakeUpdater();
  const persisted = [];
  const { controller } = createController({
    updater,
    persist: async (version) => persisted.push(version),
  });

  await controller.check();
  assert.deepEqual(updater.downloadStarts, ["0.16.1"]);
  assert.equal(controller.getState().status, "downloading");

  await controller.dismiss();

  assert.deepEqual(updater.cancellations, []);
  assert.equal(updater.autoDownload, true);
  assert.equal(updater.autoInstallOnAppQuit, true);
  assert.equal(controller.getState().status, "downloading");
  assert.equal(controller.getState().dismissed, true);
  assert.deepEqual(persisted, []);

  // Progress updates continue for Settings while keeping the downloading banner hidden.
  updater.emit("download-progress", { percent: 42.4 });
  assert.equal(controller.getState().status, "downloading");
  assert.equal(controller.getState().progressPercent, 42);
  assert.equal(controller.getState().dismissed, true);

  // Finishing the download transitions to downloaded and notifies once ready to install.
  updater.emit("update-downloaded", { version: "0.16.1" });
  assert.equal(controller.getState().status, "downloaded");
  assert.equal(controller.getState().progressPercent, 100);
  assert.equal(controller.getState().dismissed, false);
  assert.equal(updater.autoInstallOnAppQuit, true);
  controller.dispose();
});

test("dismissing a downloaded banner persists banner quietness without blocking install or restored delivery", async () => {
  const updater = new FakeUpdater();
  const persisted = [];
  const { controller } = createController({
    updater,
    persist: async (version) => persisted.push(version),
  });

  await controller.check();
  updater.emit("update-downloaded", { version: "0.16.1" });
  assert.equal(controller.getState().status, "downloaded");

  await controller.dismiss();

  assert.equal(controller.getState().status, "downloaded");
  assert.equal(controller.getState().dismissed, true);
  assert.equal(updater.autoDownload, true);
  assert.equal(updater.autoInstallOnAppQuit, true);
  assert.deepEqual(persisted, ["0.16.1"]);
  controller.dispose();

  // A restored dismissal keeps the banner hidden for that version, but never
  // blocks automatic background download or install-on-quit.
  const restartedUpdater = new FakeUpdater();
  const restartedPersisted = [];
  let clearDismissal;
  const cleared = new Promise((resolve) => {
    clearDismissal = resolve;
  });
  const { controller: restarted } = createController({
    updater: restartedUpdater,
    settings: { updatePreference: "automatic", updateDismissedVersion: "0.16.1" },
    persist: async (version) => {
      restartedPersisted.push(version);
      if (version === null) clearDismissal();
    },
  });

  await restarted.check();
  assert.deepEqual(restartedUpdater.downloadStarts, ["0.16.1"]);
  assert.equal(restartedUpdater.autoDownload, true);
  assert.equal(restartedUpdater.autoInstallOnAppQuit, true);
  assert.equal(restarted.getState().status, "downloading");
  assert.equal(restarted.getState().dismissed, true);

  restartedUpdater.emit("update-downloaded", { version: "0.16.1" });
  assert.equal(restarted.getState().status, "downloaded");
  assert.equal(restarted.getState().dismissed, true);
  assert.equal(restartedUpdater.autoInstallOnAppQuit, true);

  // A newer release clears the stored dismissal and surfaces the banner again.
  restartedUpdater.emit("update-not-available");
  restartedUpdater.nextVersion = "0.16.2";
  await restarted.check();
  await cleared;
  assert.deepEqual(restartedUpdater.downloadStarts, ["0.16.1", "0.16.2"]);
  assert.equal(restarted.getState().dismissed, false);
  assert.deepEqual(restartedPersisted, [null]);
  restarted.dispose();
});

test("manual check and explicit download clear banner dismissal and resume in-app updates", async () => {
  const updater = new FakeUpdater();
  const persisted = [];
  const { controller } = createController({
    updater,
    persist: async (version) => persisted.push(version),
  });

  // Dismiss while downloading, then explicitly check again to re-surface banner.
  await controller.check();
  await controller.dismiss();
  assert.equal(controller.getState().dismissed, true);

  await controller.check({ manual: true });
  assert.equal(controller.getState().status, "downloading");
  assert.equal(controller.getState().dismissed, false);

  // Dismiss after downloaded, then explicitly check again to clear persisted dismissal.
  updater.emit("update-downloaded", { version: "0.16.1" });
  await controller.dismiss();
  assert.equal(controller.getState().dismissed, true);
  assert.deepEqual(persisted, ["0.16.1"]);

  await controller.check({ manual: true });
  assert.equal(controller.getState().status, "downloaded");
  assert.equal(controller.getState().dismissed, false);
  assert.deepEqual(persisted, ["0.16.1", null]);

  // If a transfer was externally cancelled into "available", explicit download()
  // starts downloading and finishes cleanly into "downloaded".
  updater.emit("update-available", { version: "0.16.1" });
  updater.emit("update-cancelled", { version: "0.16.1" });
  assert.equal(controller.getState().status, "available");

  await controller.download();
  assert.equal(controller.getState().status, "downloading");
  assert.equal(controller.getState().dismissed, false);
  assert.equal(updater.downloadStarts.at(-1), "0.16.1");

  updater.emit("update-downloaded", { version: "0.16.1" });
  assert.equal(controller.getState().status, "downloaded");
  assert.equal(updater.autoInstallOnAppQuit, true);
  controller.dispose();
});
