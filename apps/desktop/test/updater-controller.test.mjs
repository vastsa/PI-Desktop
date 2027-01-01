import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import test from "node:test";
import { dirname, join } from "node:path";
import { createRequire, register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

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

function createController({ updater, settings = {}, persist = async () => {}, platform = "darwin" }) {
  const logger = { app: () => {} };
  const sent = [];
  const controller = new AppUpdaterController({
    logger,
    send: (channel, payload) => sent.push({ channel, payload }),
    currentVersion: "0.16.0",
    platform,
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

test("Manual aborts a stalled NSIS range and Automatic can download the same release", { timeout: 10_000 }, async (t) => {
  const requireUpdater = createRequire(import.meta.resolve("electron-updater/package.json"));
  const { NsisUpdater } = requireUpdater("./out/NsisUpdater.js");
  const { HttpExecutor } = requireUpdater("builder-util-runtime");
  const dir = await mkdtemp(join(tmpdir(), "updater-range-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const payload = Buffer.from("new installer");
  const sha512 = createHash("sha512").update(payload).digest("base64");
  const blockMap = (checksum) => gzipSync(JSON.stringify({
    version: "2", files: [{ name: "file", offset: 0, checksums: [checksum], sizes: [payload.length] }],
  }));
  const stalled = Promise.withResolvers();
  const closed = Promise.withResolvers();
  let first = true;
  const server = createServer((req, res) => {
    assert.equal(req.headers.range, `bytes=0-${payload.length - 1}`);
    res.writeHead(206, { "Content-Length": payload.length });
    if (!first) return res.end(payload);
    first = false;
    res.once("close", closed.resolve);
    res.write(payload.subarray(0, 3)); // Never send the next chunk.
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const appUpdateConfigPath = join(dir, "app-update.yml");
  await writeFile(appUpdateConfigPath, JSON.stringify({
    provider: "generic", url: `http://127.0.0.1:${server.address().port}/`,
    useMultipleRangeRequest: false, updaterCacheDirName: "cache",
  }));
  await mkdir(join(dir, "cache"));
  await writeFile(join(dir, "cache", "installer.exe"), "old installer");
  await writeFile(join(dir, "cache", "current.blockmap"), blockMap("old"));
  const updater = new NsisUpdater(null, {
    version: "0.16.0", isPackaged: true, userDataPath: dir, baseCachePath: dir,
    appUpdateConfigPath, whenReady: async () => {}, onQuit() {},
  });
  updater.httpExecutor = Object.assign(new HttpExecutor(), {
    request: async () => JSON.stringify({
      version: "0.16.1", files: [{ url: "setup.exe", size: payload.length, sha512 }],
    }),
    downloadToBuffer: async () => blockMap("new"),
    createRequest: (options, callback) => request(options, (response) => {
      callback(response);
      response.once("data", stalled.resolve);
    }),
  });
  const { controller } = createController({ updater, platform: "win32" });
  t.after(() => controller.dispose());
  assert.equal((await controller.check()).status, "downloading");
  await stalled.promise;
  const cancelled = once(updater, "update-cancelled");
  const recheck = once(updater, "checking-for-update");
  const downloaded = once(updater, "update-downloaded");
  controller.setPreference("manual");
  controller.setPreference("automatic");
  await Promise.all([closed.promise, cancelled, recheck, controller.download(), downloaded]);
  assert.equal(controller.getState().status, "downloaded");
  assert.deepEqual(await readFile(updater.installerPath), payload);
});
