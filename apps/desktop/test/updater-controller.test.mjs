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
  finishCancellation = (finish) => finish();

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
    const download = this.autoDownload ? Promise.withResolvers() : null;
    if (download) this.downloadStarts.push(info.version);
    const cancellationToken = {
      cancel: () => {
        this.cancellations.push(info.version);
        this.finishCancellation(() => {
          this.emit("update-cancelled", info);
          download?.reject(new Error("cancelled"));
        });
      },
    };
    const downloadPromise = download?.promise ?? null;
    return { updateInfo: info, cancellationToken, downloadPromise };
  }

  async downloadUpdate() {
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

test("dismissing an in-app update cancels its download and disables install on quit", async () => {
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

  assert.deepEqual(updater.cancellations, ["0.16.1"]);
  assert.equal(updater.autoDownload, false);
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.equal(controller.getState().status, "available");
  assert.equal(controller.getState().dismissed, true);
  assert.deepEqual(persisted, ["0.16.1"]);
  controller.dispose();
});

test("a restored dismissal blocks that release and a newer release resumes automatic delivery", async () => {
  const updater = new FakeUpdater();
  const persisted = [];
  let clearDismissal;
  const cleared = new Promise((resolve) => {
    clearDismissal = resolve;
  });
  const { controller } = createController({
    updater,
    settings: { updatePreference: "automatic", updateDismissedVersion: "0.16.1" },
    persist: async (version) => {
      persisted.push(version);
      if (version === null) clearDismissal();
    },
  });

  await controller.check();
  assert.deepEqual(updater.downloadStarts, []);
  assert.equal(updater.autoDownload, false);
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.equal(controller.getState().dismissed, true);

  updater.nextVersion = "0.16.2";
  await controller.check();
  await cleared;
  assert.deepEqual(updater.downloadStarts, ["0.16.2"]);
  assert.equal(updater.autoDownload, true);
  assert.equal(updater.autoInstallOnAppQuit, true);
  assert.equal(controller.getState().dismissed, false);
  assert.deepEqual(persisted, [null]);
  controller.dispose();
});

test("switching to manual cancels an automatic download and automatic can resume it", async (context) => {
  const updater = new FakeUpdater();
  const persisted = [];
  const { controller, sent } = createController({
    updater,
    persist: async (version) => persisted.push(version),
  });
  context.after(() => controller.dispose());

  await controller.check();
  updater.emit("download-progress", { percent: 42 });
  assert.equal(controller.getState().progressPercent, 42);

  controller.setPreference("manual");

  assert.deepEqual(updater.cancellations, ["0.16.1"]);
  assert.equal(updater.autoDownload, false);
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.equal(controller.getState().status, "available");
  assert.equal(controller.getState().progressPercent, undefined);
  assert.equal(controller.getState().dismissed, false);
  assert.equal(sent.at(-1).payload.mode, "manual");
  assert.throws(() => controller.install(), /no downloaded update/);

  updater.emit("download-progress", { percent: 60 });
  assert.equal(controller.getState().status, "available");
  assert.equal(controller.getState().progressPercent, undefined);

  await controller.check();
  assert.deepEqual(updater.downloadStarts, ["0.16.1"]);
  controller.setPreference("manual");
  assert.deepEqual(updater.cancellations, ["0.16.1"]);

  const resumed = new Promise((resolve) => updater.once("update-available", resolve));
  controller.setPreference("automatic");
  await resumed;
  assert.deepEqual(updater.downloadStarts, ["0.16.1", "0.16.1"]);
  assert.equal(controller.getState().status, "downloading");
  assert.equal(updater.autoInstallOnAppQuit, true);
  assert.deepEqual(persisted, []);
});

test("switching to manual cancels a download whose check result arrives later", async (context) => {
  const updater = new FakeUpdater();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const checkForUpdates = updater.checkForUpdates.bind(updater);
  updater.checkForUpdates = async () => {
    const result = await checkForUpdates();
    started.resolve();
    await release.promise;
    return result;
  };
  const { controller } = createController({ updater });
  context.after(() => controller.dispose());
  const checking = controller.check();
  await started.promise;
  assert.deepEqual(updater.downloadStarts, ["0.16.1"]);

  controller.setPreference("manual");
  release.resolve();
  await checking;

  assert.deepEqual(updater.cancellations, ["0.16.1"]);
  assert.equal(controller.getState().mode, "manual");
  assert.equal(controller.getState().status, "available");
  assert.equal(controller.getState().dismissed, false);
  assert.equal(updater.autoInstallOnAppQuit, false);

  await controller.dismiss();
  assert.deepEqual(updater.cancellations, ["0.16.1"]);
});

test("returning to automatic waits for cancellation cleanup before starting another download", async (context) => {
  const updater = new FakeUpdater();
  const cancellation = Promise.withResolvers();
  updater.finishCancellation = (finish) => cancellation.resolve(finish);
  const { controller } = createController({ updater });
  context.after(() => controller.dispose());
  await controller.check();

  controller.setPreference("manual");
  const finishCancellation = await cancellation.promise;
  controller.setPreference("automatic");
  const checking = controller.check();
  updater.emit("download-progress", { percent: 99 });
  assert.equal(controller.getState().status, "available");
  updater.emit("update-downloaded", { version: "0.16.1" });
  assert.equal(controller.getState().status, "available");
  assert.equal(updater.autoInstallOnAppQuit, false);

  finishCancellation();
  await checking;

  assert.deepEqual(updater.cancellations, ["0.16.1"]);
  assert.deepEqual(updater.downloadStarts, ["0.16.1", "0.16.1"]);
  assert.equal(controller.getState().status, "downloading");
  assert.equal(updater.autoInstallOnAppQuit, true);
});
