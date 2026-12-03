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
    persistDismissal: persist,
  });
  return { controller, sent };
}

test("dismissing a downloading banner hides the notice without cancelling download or install on quit", async () => {
  const updater = new FakeUpdater();
  const persisted = [];
  const { controller } = createController({
    updater,
    persist: async (patch) => persisted.push(patch),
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
    persist: async (patch) => persisted.push(patch),
  });

  await controller.check();
  updater.emit("update-downloaded", { version: "0.16.1" });
  assert.equal(controller.getState().status, "downloaded");

  await controller.dismiss();

  assert.equal(controller.getState().status, "downloaded");
  assert.equal(controller.getState().dismissed, true);
  assert.equal(updater.autoDownload, true);
  assert.equal(updater.autoInstallOnAppQuit, true);
  assert.deepEqual(persisted, [{ updateBannerDismissedVersion: "0.16.1" }]);
  controller.dispose();

  // A restored banner-only dismissal keeps the banner hidden for that version,
  // without blocking automatic background download or install-on-quit.
  const restartedUpdater = new FakeUpdater();
  const restartedPersisted = [];
  let clearDismissal;
  const cleared = new Promise((resolve) => {
    clearDismissal = resolve;
  });
  const { controller: restarted } = createController({
    updater: restartedUpdater,
    settings: {
      updatePreference: "automatic",
      updateBannerDismissedVersion: "0.16.1",
    },
    persist: async (patch) => {
      restartedPersisted.push(patch);
      if (patch.updateBannerDismissedVersion === null) clearDismissal();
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

  // A newer release clears the stored banner dismissal and surfaces the banner again.
  restartedUpdater.emit("update-not-available");
  restartedUpdater.nextVersion = "0.16.2";
  await restarted.check();
  await cleared;
  assert.deepEqual(restartedUpdater.downloadStarts, ["0.16.1", "0.16.2"]);
  assert.equal(restarted.getState().dismissed, false);
  assert.deepEqual(restartedPersisted, [{ updateBannerDismissedVersion: null }]);
  restarted.dispose();
});

test("manual check and explicit download clear banner dismissal and resume in-app updates", async () => {
  const updater = new FakeUpdater();
  const persisted = [];
  const { controller } = createController({
    updater,
    persist: async (patch) => persisted.push(patch),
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
  assert.deepEqual(persisted, [{ updateBannerDismissedVersion: "0.16.1" }]);

  await controller.check({ manual: true });
  assert.equal(controller.getState().status, "downloaded");
  assert.equal(controller.getState().dismissed, false);
  assert.deepEqual(persisted, [
    { updateBannerDismissedVersion: "0.16.1" },
    { updateBannerDismissedVersion: null },
  ]);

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

test("legacy updateDismissedVersion opt-out stays suppressed across restart until a newer release ships", async () => {
  const updater = new FakeUpdater();
  const persisted = [];
  let clearLegacy;
  const cleared = new Promise((resolve) => {
    clearLegacy = resolve;
  });
  const { controller } = createController({
    updater,
    settings: {
      updatePreference: "automatic",
      updateDismissedVersion: "0.16.1",
    },
    persist: async (patch) => {
      persisted.push(patch);
      if (patch.updateDismissedVersion === null) clearLegacy();
    },
  });

  // No-action restart: automatic check sees the legacy opt-out release and must
  // neither download nor enable install-on-quit.
  await controller.check();
  assert.deepEqual(updater.downloadStarts, []);
  assert.equal(updater.autoDownload, false);
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.equal(controller.getState().status, "available");
  assert.equal(controller.getState().dismissed, true);
  assert.deepEqual(persisted, []);

  // Stray download progress or downloaded events for the opted-out release must
  // not re-enable install-on-quit or promote the state to downloaded.
  updater.emit("download-progress", { percent: 50 });
  assert.equal(controller.getState().status, "available");
  updater.emit("update-downloaded", { version: "0.16.1" });
  assert.equal(controller.getState().status, "available");
  assert.equal(controller.getState().dismissed, true);
  assert.equal(updater.autoInstallOnAppQuit, false);

  // Re-applying preference for the same version preserves the legacy opt-out.
  controller.setPreference("manual");
  controller.setPreference("automatic");
  assert.equal(updater.autoDownload, false);
  assert.equal(updater.autoInstallOnAppQuit, false);

  // A newer release supersedes the legacy opt-out and resumes normal delivery.
  updater.nextVersion = "0.16.2";
  await controller.check();
  await cleared;
  assert.deepEqual(updater.downloadStarts, ["0.16.2"]);
  assert.equal(updater.autoDownload, true);
  assert.equal(updater.autoInstallOnAppQuit, true);
  assert.equal(controller.getState().status, "downloading");
  assert.equal(controller.getState().dismissed, false);
  assert.deepEqual(persisted, [{ updateDismissedVersion: null }]);
  controller.dispose();
});

test("legacy updateDismissedVersion opt-out recovers on explicit manual check or download", async () => {
  // Recovery path 1: explicit manual check clears legacy opt-out and downloads.
  const checkUpdater = new FakeUpdater();
  const checkPersisted = [];
  const { controller: checkController } = createController({
    updater: checkUpdater,
    settings: {
      updatePreference: "automatic",
      updateDismissedVersion: "0.16.1",
    },
    persist: async (patch) => checkPersisted.push(patch),
  });

  await checkController.check();
  assert.deepEqual(checkUpdater.downloadStarts, []);
  assert.equal(checkController.getState().status, "available");
  assert.equal(checkController.getState().dismissed, true);

  await checkController.check({ manual: true });
  assert.deepEqual(checkUpdater.downloadStarts, ["0.16.1"]);
  assert.equal(checkUpdater.autoDownload, true);
  assert.equal(checkUpdater.autoInstallOnAppQuit, true);
  assert.equal(checkController.getState().status, "downloading");
  assert.equal(checkController.getState().dismissed, false);
  assert.deepEqual(checkPersisted, [{ updateDismissedVersion: null }]);

  checkUpdater.emit("update-downloaded", { version: "0.16.1" });
  assert.equal(checkController.getState().status, "downloaded");
  assert.equal(checkController.getState().dismissed, false);
  assert.equal(checkUpdater.autoInstallOnAppQuit, true);
  checkController.dispose();

  // Recovery path 2: explicit download() from Settings clears legacy opt-out.
  const downloadUpdater = new FakeUpdater();
  const downloadPersisted = [];
  const { controller: downloadController } = createController({
    updater: downloadUpdater,
    settings: {
      updatePreference: "automatic",
      updateDismissedVersion: "0.16.1",
    },
    persist: async (patch) => downloadPersisted.push(patch),
  });

  await downloadController.check();
  assert.deepEqual(downloadUpdater.downloadStarts, []);
  assert.equal(downloadController.getState().status, "available");
  assert.equal(downloadController.getState().dismissed, true);

  await downloadController.download();
  assert.deepEqual(downloadUpdater.downloadStarts, ["0.16.1"]);
  assert.equal(downloadUpdater.autoDownload, true);
  assert.equal(downloadUpdater.autoInstallOnAppQuit, true);
  assert.equal(downloadController.getState().status, "downloading");
  assert.equal(downloadController.getState().dismissed, false);
  assert.deepEqual(downloadPersisted, [{ updateDismissedVersion: null }]);

  downloadUpdater.emit("update-downloaded", { version: "0.16.1" });
  assert.equal(downloadController.getState().status, "downloaded");
  assert.equal(downloadController.getState().dismissed, false);
  assert.equal(downloadUpdater.autoInstallOnAppQuit, true);
  downloadController.dispose();
});
