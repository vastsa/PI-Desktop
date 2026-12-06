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

test("dismissing a downloading update only hides the banner and keeps the download", async () => {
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
  controller.dispose();
});

test("a session dismissal survives update-downloaded for the same version and keeps installs available", async () => {
  const updater = new FakeUpdater();
  const persisted = [];
  const { controller } = createController({
    updater,
    persist: async (version) => persisted.push(version),
  });

  await controller.check();
  assert.equal(controller.getState().status, "downloading");

  // User closes the banner while the download is in flight.
  await controller.dismiss();
  assert.equal(controller.getState().dismissed, true);

  // The download completes and electron-updater emits update-downloaded for
  // the same version: the banner must stay hidden for this session, without
  // a persisted dismissal and without blocking a Settings install.
  updater.emit("update-downloaded", {
    version: updater.nextVersion,
    files: [],
    path: "",
    sha512: "",
    releaseDate: "2026-10-03T00:00:00.000Z",
  });
  const state = controller.getState();
  assert.equal(state.status, "downloaded");
  assert.equal(state.dismissed, true);
  assert.equal(state.availableVersion, "0.16.1");
  // Session banner dismissal must not disable install-on-quit at completion:
  // with automatic updates enabled the staged release still installs on quit.
  assert.equal(updater.autoInstallOnAppQuit, true);
  assert.deepEqual(updater.cancellations, []);
  assert.deepEqual(persisted, []);
  // Settings can still hand the staged release to the installer.
  assert.doesNotThrow(() => controller.install());
  controller.dispose();
});

test("a manual check clears a restored dismissal so the release can be downloaded again", async () => {
  const updater = new FakeUpdater();
  const persisted = [];
  const { controller } = createController({
    updater,
    settings: { updatePreference: "automatic", updateDismissedVersion: "0.16.1" },
    persist: async (version) => persisted.push(version),
  });

  await controller.check();
  assert.equal(controller.getState().status, "available");
  assert.equal(controller.getState().dismissed, true);
  assert.deepEqual(updater.downloadStarts, []);

  await controller.check({ manual: true });
  assert.equal(controller.getState().dismissed, false);
  assert.deepEqual(updater.downloadStarts, ["0.16.1"]);
  assert.equal(updater.autoDownload, true);
  assert.equal(updater.autoInstallOnAppQuit, true);
  assert.deepEqual(persisted, [null]);
  controller.dispose();
});

test("an explicit download clears a restored dismissal", async () => {
  const updater = new FakeUpdater();
  const persisted = [];
  const { controller } = createController({
    updater,
    settings: { updatePreference: "automatic", updateDismissedVersion: "0.16.1" },
    persist: async (version) => persisted.push(version),
  });

  await controller.check();
  assert.equal(controller.getState().dismissed, true);
  assert.equal(updater.autoDownload, false);

  await controller.download();
  assert.equal(controller.getState().dismissed, false);
  assert.deepEqual(persisted, [null]);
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

test("a manual check clears a session-only dismissal while the download is in flight", async () => {
  const updater = new FakeUpdater();
  const persisted = [];
  const { controller } = createController({
    updater,
    persist: async (version) => persisted.push(version),
  });

  await controller.check();
  assert.equal(controller.getState().status, "downloading");

  await controller.dismiss();
  assert.equal(controller.getState().dismissed, true);

  // An explicit manual check re-surfaces the banner even though the check
  // itself cannot run while a download is in flight, without restarting the
  // download or touching install-on-quit or persistence (#2725).
  await controller.check({ manual: true });

  assert.equal(controller.getState().status, "downloading");
  assert.equal(controller.getState().dismissed, false);
  assert.deepEqual(updater.downloadStarts, ["0.16.1"]);
  assert.equal(updater.autoDownload, true);
  assert.equal(updater.autoInstallOnAppQuit, true);
  assert.deepEqual(persisted, []);
  controller.dispose();
});

test("a manual check clears a session-only dismissal after the download finished", async () => {
  const updater = new FakeUpdater();
  const persisted = [];
  const { controller } = createController({
    updater,
    persist: async (version) => persisted.push(version),
  });

  await controller.check();
  await controller.dismiss();

  updater.emit("update-downloaded", {
    version: updater.nextVersion,
    files: [],
    path: "",
    sha512: "",
    releaseDate: "2026-10-03T00:00:00.000Z",
  });
  assert.equal(controller.getState().status, "downloaded");
  assert.equal(controller.getState().dismissed, true);

  // The same explicit reconsideration applies once the release is staged:
  // the manual check clears the session-only dismissal so the banner and
  // Settings entry come back, without re-running the check itself.
  await controller.check({ manual: true });

  assert.equal(controller.getState().status, "downloaded");
  assert.equal(controller.getState().dismissed, false);
  assert.deepEqual(updater.downloadStarts, ["0.16.1"]);
  assert.equal(updater.autoInstallOnAppQuit, true);
  assert.deepEqual(persisted, []);
  controller.dispose();
});

test("a session dismissal does not stop automatic updates when the same release is re-detected", async () => {
  const updater = new FakeUpdater();
  const persisted = [];
  const { controller } = createController({
    updater,
    persist: async (version) => persisted.push(version),
  });

  await controller.check();
  await controller.dismiss();
  assert.equal(controller.getState().dismissed, true);

  // The in-flight download fails; the next automatic check finds the same
  // release again. The banner stays hidden, but updating must continue.
  updater.emit("error", new Error("network reset"));
  assert.equal(controller.getState().status, "error");
  await controller.check();

  const state = controller.getState();
  assert.equal(state.status, "downloading");
  assert.equal(state.dismissed, true);
  assert.equal(updater.autoDownload, true);
  assert.equal(updater.autoInstallOnAppQuit, true);
  assert.deepEqual(updater.downloadStarts, ["0.16.1", "0.16.1"]);
  assert.deepEqual(persisted, []);
  controller.dispose();
});
