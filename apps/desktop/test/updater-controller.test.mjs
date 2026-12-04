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

test("dismissing an in-app update hides the banner but never blocks updating to that version", async () => {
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

  // #2725: closing the banner only hides the notice. The in-flight download
  // keeps running and install-on-quit stays enabled, so dismissing can never
  // block updating to that release.
  assert.deepEqual(updater.cancellations, []);
  assert.equal(updater.autoDownload, true);
  assert.equal(updater.autoInstallOnAppQuit, true);
  assert.equal(controller.getState().status, "downloading");
  assert.equal(controller.getState().dismissed, true);
  assert.deepEqual(persisted, ["0.16.1"]);

  // Progress keeps flowing after the banner closes (#2740 review): a normal
  // event for the running download must update the percentage even though
  // the banner stays hidden — the session dismissal is not a restored
  // exit preference, so the late-progress guard does not apply.
  updater.emit("download-progress", { percent: 57.0 });
  const afterProgress = controller.getState();
  assert.equal(afterProgress.status, "downloading");
  assert.equal(afterProgress.progressPercent, 57);
  assert.equal(afterProgress.dismissed, true);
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

test("a late progress event for an opted-out release keeps the settled available state", async () => {
  const updater = new FakeUpdater();
  const { controller } = createController({
    updater,
    settings: { updatePreference: "automatic", updateDismissedVersion: "0.16.1" },
  });

  await controller.check();
  // The persisted opt-out settles this release on the manual path.
  assert.equal(controller.getState().status, "available");
  assert.equal(controller.getState().dismissed, true);

  // A late `download-progress` event (e.g. a stale staged download from the
  // previous session) must not flip back to `downloading`, which would show
  // misleading progress and block Settings' manual download.
  updater.emit("download-progress", { percent: 42.4 });
  const state = controller.getState();
  assert.equal(state.status, "available");
  assert.equal(state.progressPercent, undefined);
  assert.equal(state.dismissed, true);
  controller.dispose();
});

// #2725 review round 3: an explicit check must restore a banner the user
// closed in this session even while the release is downloading or already
// staged — those states early-return before clearDismissal() otherwise.
test("a manual check re-surfaces the banner during an active download", async () => {
  const updater = new FakeUpdater();
  const persisted = [];
  const { controller } = createController({
    updater,
    persist: async (version) => persisted.push(version),
  });

  await controller.check();
  assert.deepEqual(updater.downloadStarts, ["0.16.1"]);
  await controller.dismiss();
  assert.equal(controller.getState().dismissed, true);

  await controller.check({ manual: true });

  // The banner is back, but the in-flight download is not restarted and
  // install-on-quit stays enabled.
  assert.equal(controller.getState().dismissed, false);
  assert.equal(controller.getState().status, "downloading");
  assert.deepEqual(updater.downloadStarts, ["0.16.1"]);
  assert.equal(updater.autoInstallOnAppQuit, true);
  assert.deepEqual(updater.cancellations, []);
  assert.deepEqual(persisted, ["0.16.1"]);
  controller.dispose();
});

test("a manual check re-surfaces the banner after the update was staged", async () => {
  const updater = new FakeUpdater();
  const { controller } = createController({ updater });

  await controller.check();
  updater.emit("update-downloaded", {
    version: "0.16.1",
    files: [],
    path: "",
    sha512: "",
    releaseDate: "2026-10-03T00:00:00.000Z",
  });
  assert.equal(controller.getState().status, "downloaded");

  await controller.dismiss();
  assert.equal(controller.getState().dismissed, true);

  await controller.check({ manual: true });

  assert.equal(controller.getState().dismissed, false);
  assert.equal(controller.getState().status, "downloaded");
  assert.equal(updater.autoInstallOnAppQuit, true);
  controller.dispose();
});
